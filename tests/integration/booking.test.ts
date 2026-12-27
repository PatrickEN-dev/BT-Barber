import { beforeEach, describe, expect, it } from "vitest";

import { createBookingCheckout } from "@/app/_actions/payment";
import { getDayBookings } from "@/app/barbershop/[id]/_actions/getDayBookings";
import { saveBooking } from "@/app/barbershop/[id]/_actions/saveBooking";

import { createShop, db, hoursFromNow, type Shop } from "../support/db";
import { loginAs, logout } from "../support/session";

let s: Shop;
beforeEach(async () => {
  s = await createShop();
});

const request = (overrides: Partial<Parameters<typeof saveBooking>[0]> = {}) => ({
  barbershopId: s.shop.id,
  barberId: s.barber.id,
  userId: s.ana.id,
  date: hoursFromNow(48),
  serviceIds: [s.haircut.id],
  ...overrides,
});

describe("double booking", () => {
  it("gives the slot to exactly one of two customers who ask at the same time", async () => {
    const date = hoursFromNow(48);
    loginAs(s.ana);
    const ana = saveBooking(request({ date }));
    loginAs(s.bia);
    const bia = saveBooking(request({ date, userId: s.bia.id }));

    const results = await Promise.allSettled([ana, bia]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.booking.count()).toBe(1);
  });

  // The calendar starts on "now", so the date can carry seconds.
  it("treats 17:00:12 and 17:00:48 as the same slot", async () => {
    const slot = new Date("2099-03-10T20:00:00.000Z").getTime();
    loginAs(s.ana);
    await saveBooking(request({ date: new Date(slot + 12_345) }));
    loginAs(s.bia);

    await expect(
      saveBooking(request({ date: new Date(slot + 48_111), userId: s.bia.id }))
    ).rejects.toThrow("Esse horário acabou de ser ocupado");
  });

  it("lets two barbers work at the same time", async () => {
    const other = await db.barber.create({
      data: {
        name: "Lucas",
        barbershopId: s.shop.id,
        services: { connect: { id: s.haircut.id } },
      },
    });
    const date = hoursFromNow(48);
    loginAs(s.ana);
    await saveBooking(request({ date }));
    loginAs(s.bia);
    await saveBooking(request({ date, userId: s.bia.id, barberId: other.id }));

    expect(await db.booking.count()).toBe(2);
  });
});

describe("what saveBooking refuses", () => {
  it("someone who isn't logged in, or who books in another person's name", async () => {
    logout();
    await expect(saveBooking(request())).rejects.toThrow("Não autorizado");
    loginAs(s.bia);
    await expect(saveBooking(request({ userId: s.ana.id }))).rejects.toThrow("Não autorizado");
  });

  it("a time in the past", async () => {
    loginAs(s.ana);
    await expect(saveBooking(request({ date: hoursFromNow(-1) }))).rejects.toThrow("futuro");
  });

  it("a barber from another shop", async () => {
    const other = await createShop();
    loginAs(s.ana);
    await expect(saveBooking(request({ barberId: other.barber.id }))).rejects.toThrow("barbeiro");
  });

  it("a service that this barber doesn't offer", async () => {
    const massage = await db.service.create({
      data: { name: "M", price: 9, description: "", imageUrl: "", barbershopId: s.shop.id },
    });
    loginAs(s.ana);
    await expect(saveBooking(request({ serviceIds: [massage.id] }))).rejects.toThrow("serviço");
  });

  it("a time the barber has blocked", async () => {
    const date = hoursFromNow(48);
    await db.barberBlock.create({
      data: { barberId: s.barber.id, startAt: hoursFromNow(47), endAt: hoursFromNow(49) },
    });
    loginAs(s.ana);
    await expect(saveBooking(request({ date }))).rejects.toThrow("ocupado");
  });

  it("more than 10 attempts in a minute", async () => {
    loginAs(s.ana);
    const date = hoursFromNow(48);
    for (let i = 0; i < 10; i++) await saveBooking(request({ date }));
    await expect(saveBooking(request({ date }))).rejects.toThrow("Muitas tentativas");
  });
});

describe("coming back to an unpaid booking", () => {
  it("charges for the services picked the second time", async () => {
    loginAs(s.ana);
    const date = hoursFromNow(48);
    const first = await saveBooking(request({ date }));
    await createBookingCheckout({ bookingId: first.bookingId, method: "PIX" });

    const second = await saveBooking(
      request({ date, serviceIds: [s.haircut.id, s.beard.id] })
    );
    const { payment } = await createBookingCheckout({ bookingId: second.bookingId, method: "PIX" });

    expect(second).toEqual({ bookingId: first.bookingId, total: "80.00", isNew: false });
    expect(payment.subtotalAmount).toBe("80");
  });
});

describe("getDayBookings", () => {
  const midnightInSaoPaulo = new Date("2099-03-10T03:00:00Z");
  const book = (iso: string) =>
    db.booking.create({
      data: {
        date: new Date(iso),
        userId: s.ana.id,
        barberId: s.barber.id,
        barbershopId: s.shop.id,
      },
    });

  it("uses the customer's day, so the 21:00 slot isn't lost to UTC", async () => {
    await book("2099-03-10T00:00:00Z"); // 21:00 of the day before in São Paulo
    await book("2099-03-11T00:00:00Z"); // 21:00 of the selected day

    const { bookings } = await getDayBookings(s.shop.id, midnightInSaoPaulo, s.barber.id);
    expect(bookings).toEqual([new Date("2099-03-11T00:00:00Z")]);
  });

  it("includes the barber's blocked periods that touch the day, without the reason", async () => {
    const block = (startAt: string, endAt: string) =>
      db.barberBlock.create({
        data: {
          barberId: s.barber.id,
          startAt: new Date(startAt),
          endAt: new Date(endAt),
          reason: "Médico",
        },
      });
    await block("2099-03-09T12:00:00Z", "2099-03-10T15:00:00Z"); // Ends on this day
    await block("2099-03-11T03:00:00Z", "2099-03-11T15:00:00Z"); // The day after

    const { blocks } = await getDayBookings(s.shop.id, midnightInSaoPaulo, s.barber.id);
    expect(blocks).toEqual([
      { startAt: new Date("2099-03-09T12:00:00Z"), endAt: new Date("2099-03-10T15:00:00Z") },
    ]);
  });
});
