import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createBarberBlock, deleteBarberBlock, listBarberBlocks } from "@/app/barber/_actions/blocks";
import { listBarberBookings } from "@/app/barber/_actions/bookings";
import { getBarberClientDetail, listBarberClients } from "@/app/barber/_actions/clients";
import { getBarberDashboard } from "@/app/barber/_actions/dashboard";
import { addClientNote, deleteClientNote } from "@/app/barber/_actions/notes";
import { updateBarberProfile } from "@/app/barber/_actions/profile";
import { listBarberServices, toggleBarberService } from "@/app/barber/_actions/services";
import { getTeamComparison } from "@/app/barber/_actions/team";
import { saveBooking } from "@/app/barbershop/[id]/_actions/saveBooking";
import { findBarberWithServices } from "@/app/barbershop/[id]/barbers/[barberId]/_actions/findBarber";
import { register as setServerTimeZone } from "@/instrumentation";

import {
  createBooking,
  createColleague,
  createShop,
  db,
  hoursFromNow,
  type Shop,
} from "../support/db";
import { loginAs } from "../support/session";

let s: Shop;
let shopId: string;

const loginAsBarber = () => loginAs(s.barberUser, { isBarber: true });

beforeEach(async () => {
  s = await createShop();
  shopId = s.shop.id;
  loginAsBarber();
});

afterEach(() => {
  vi.useRealTimers();
});

/** A time in São Paulo, for example "2026-03-10 21:00". */
const at = (local: string) => new Date(`${local.replace(" ", "T")}:00-03:00`);

const setNow = (local: string) => {
  setServerTimeZone();
  vi.useFakeTimers({ toFake: ["Date"], now: at(local) });
};

const book = (date: Date, serviceIds = [s.haircut.id]) => {
  loginAs(s.ana);
  return saveBooking({
    barbershopId: shopId,
    barberId: s.barber.id,
    userId: s.ana.id,
    date,
    serviceIds,
  });
};

describe("blocked times", () => {
  it("close the agenda from the start to the end, in the shop's time zone", async () => {
    setNow("2026-03-10 08:00");
    // What the form sends: a local time, without a time zone.
    await createBarberBlock(shopId, {
      startAt: "2026-03-10T12:00",
      endAt: "2026-03-10T13:30",
      reason: " Almoço ",
    });
    const [block] = await listBarberBlocks(shopId);
    expect(block).toMatchObject({ startAt: at("2026-03-10 12:00"), reason: "Almoço" });

    await expect(book(at("2026-03-10 12:00"))).rejects.toThrow();
    await expect(book(at("2026-03-10 12:45"))).rejects.toThrow();
    await expect(book(at("2026-03-10 13:30"))).resolves.toMatchObject({ isNew: true });

    loginAsBarber();
    await deleteBarberBlock(shopId, block.id);
    await expect(book(at("2026-03-10 12:00"))).resolves.toMatchObject({ isNew: true });
  });

  it.each([
    ["one that ends before it starts", 5, 4],
    ["one in the past", -5, -4],
    ["one without a date", Number.NaN, 4],
  ])("refuse %s", async (_, start, end) => {
    const iso = (hours: number) => (Number.isNaN(hours) ? "" : hoursFromNow(hours).toISOString());
    await expect(
      createBarberBlock(shopId, { startAt: iso(start), endAt: iso(end) })
    ).rejects.toThrow();
    expect(await db.barberBlock.count()).toBe(0);
  });
});

describe("services the barber offers", () => {
  it("one that is turned off can't be booked until it is back on", async () => {
    await toggleBarberService(shopId, s.beard.id);
    expect(
      (await listBarberServices(shopId)).map(({ name, enabled }) => [name, enabled])
    ).toEqual([
      ["Barba", false],
      ["Corte", true],
    ]);
    await expect(book(hoursFromNow(24), [s.beard.id])).rejects.toThrow("não é oferecido");

    loginAsBarber();
    await toggleBarberService(shopId, s.beard.id);
    await expect(book(hoursFromNow(24), [s.beard.id])).resolves.toMatchObject({ total: "30.00" });
  });
});

describe("clients and notes", () => {
  it("lists the barber's own clients, VIP after five visits", async () => {
    const { barber } = await createColleague(s);
    for (let visit = 1; visit <= 5; visit++) {
      await createBooking(s, { date: hoursFromNow(-24 * visit) });
    }
    await createBooking(s, { date: hoursFromNow(-3), user: s.bia });
    await createBooking(s, { date: hoursFromNow(-2), user: s.owner, barber });

    const { clients } = await listBarberClients({ shopId });
    expect(clients.map((c) => [c.user.name, c.bookingsCount, c.isVip])).toEqual([
      ["bia", 1, false],
      ["ana", 5, true],
    ]);
    const found = await listBarberClients({ shopId, search: "ANA" });
    expect(found.clients.map((c) => c.user.id)).toEqual([s.ana.id]);
  });

  it("keeps private notes about a client", async () => {
    await createBooking(s, { date: hoursFromNow(-24), services: [s.haircut, s.beard] });
    await addClientNote(shopId, s.ana.id, " Máquina 2 ");

    const detail = await getBarberClientDetail(shopId, s.ana.id);
    expect(detail).toMatchObject({
      client: { name: "ana" },
      bookingsCount: 1,
      notes: [{ note: "Máquina 2" }],
    });
    expect(detail!.history[0].services.map(({ name }) => name).sort()).toEqual(["Barba", "Corte"]);

    await deleteClientNote(shopId, detail!.notes[0].id);
    expect((await getBarberClientDetail(shopId, s.ana.id))!.notes).toEqual([]);
  });

  it("still opens a client whose only booking was cancelled, if there is a note", async () => {
    const { id } = await createBooking(s, { date: hoursFromNow(24) });
    await addClientNote(shopId, s.ana.id, "Alergia a lâmina");
    await db.booking.delete({ where: { id } });
    expect(await getBarberClientDetail(shopId, s.ana.id)).toMatchObject({ bookingsCount: 0 });
  });

  it.each([
    ["empty", " "],
    ["longer than 500 characters", "a".repeat(501)],
  ])("refuses a note that is %s", async (_, note) => {
    await createBooking(s, { date: hoursFromNow(-24) });
    await expect(addClientNote(shopId, s.ana.id, note)).rejects.toThrow();
    expect(await db.barberClientNote.count()).toBe(0);
  });
});

describe("profile", () => {
  it("changes what customers see", async () => {
    await updateBarberProfile(shopId, { name: " Rafa ", description: "Degradê", imageUrl: "" });
    expect(await findBarberWithServices(s.barber.id, shopId)).toMatchObject({
      name: "Rafa",
      description: "Degradê",
      imageUrl: null,
    });
    await expect(
      updateBarberProfile(shopId, { name: "R", description: "", imageUrl: "" })
    ).rejects.toThrow("Nome muito curto");
  });
});

describe("agenda and numbers", () => {
  it("shows the barber's own day, next client and place in the team", async () => {
    setNow("2026-03-10 21:30"); // Already the 11th in UTC.
    const { barber: caio } = await createColleague(s);
    await createBooking(s, { date: at("2026-03-05 10:00"), services: [s.beard] });
    await createBooking(s, { date: at("2026-03-10 21:00"), user: s.bia });
    await createBooking(s, { date: at("2026-03-11 09:00") });
    await createBooking(s, { date: at("2026-03-10 09:00"), barber: caio });

    expect(await getBarberDashboard(shopId)).toMatchObject({
      todayCount: 1,
      todaysAgenda: [{ date: at("2026-03-10 21:00"), user: { name: "bia" } }],
      next7Count: 1,
      nextBooking: { date: at("2026-03-11 09:00"), user: { name: "ana" } },
      lastVisitOfNext: { date: at("2026-03-05 10:00"), services: ["Barba"] },
      finishedLast7Count: 2,
      revenueLast7: 80,
      teamRank: 1,
      teamSize: 2,
    });

    const dates = async (filter: object) =>
      (await listBarberBookings({ shopId, ...filter })).bookings.map(({ date }) => date);
    expect(await dates({ range: "today" })).toEqual([at("2026-03-10 21:00")]);
    expect(await dates({ range: "tomorrow" })).toEqual([at("2026-03-11 09:00")]);
    expect(await dates({ status: "past" })).toHaveLength(2);
  });

  it("compares the team without showing what each one earns", async () => {
    const { barber: caio } = await createColleague(s);
    await createBooking(s, { date: hoursFromNow(-24), barber: caio });

    const { barbers } = await getTeamComparison(shopId);
    expect(barbers.map((b) => [b.name, b.last7Bookings, b.clientsCount, b.isMe])).toEqual([
      ["Caio", 1, 1, false],
      ["Rafael", 0, 0, true],
    ]);
    expect(JSON.stringify(barbers)).not.toMatch(/revenue|price|email/i);
  });

  it("opens the last page when the page asked for is gone", async () => {
    await createBooking(s, { date: hoursFromNow(1) });
    expect(await listBarberBookings({ shopId, page: 2 })).toMatchObject({ page: 1, total: 1 });
    expect((await listBarberBookings({ shopId, page: 2 })).bookings).toHaveLength(1);
  });
});
