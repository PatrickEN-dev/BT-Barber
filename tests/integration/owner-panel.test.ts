import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createOrder } from "@/app/_actions/order";
import {
  createProduct as addProduct,
  deleteProduct,
  findShopProducts,
  toggleProductActive,
  updateProduct,
} from "@/app/_actions/product";
import { listShopBarbers } from "@/app/admin/_actions/barbers";
import { listShopBookings } from "@/app/admin/_actions/bookings";
import { listShopClients } from "@/app/admin/_actions/clients";
import { getDashboardMetrics } from "@/app/admin/_actions/dashboard";
import {
  createShopService,
  deleteShopService,
  listShopServices,
  updateShopService,
} from "@/app/admin/_actions/services";
import { updateShopSettings } from "@/app/admin/_actions/settings";
import { register as setServerTimeZone } from "@/instrumentation";

import {
  createBooking,
  createColleague,
  createProduct,
  createShop,
  db,
  hoursFromNow,
  type Shop,
} from "../support/db";
import { loginAs } from "../support/session";

let s: Shop;
let shopId: string;

beforeEach(async () => {
  s = await createShop();
  shopId = s.shop.id;
  loginAs(s.owner, { isOwner: true });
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

const customers = (count: number) =>
  Promise.all(
    Array.from({ length: count }, (_, i) =>
      db.user.create({ data: { name: `Cliente ${i}`, email: `c${i}@test.dev` } })
    )
  );

describe("services", () => {
  const input = { name: " Sobrancelha ", description: "Na navalha", price: "15.5", imageUrl: "/s.png" };

  it("can be added, changed and removed", async () => {
    await createShopService(shopId, input);
    const added = (await listShopServices(shopId)).find((service) => service.name === "Sobrancelha")!;
    expect(added).toMatchObject({ price: "15.5", barbersCount: 0, bookingsCount: 0 });

    await updateShopService(shopId, added.id, { ...input, price: 18 });
    expect((await listShopServices(shopId)).map(({ name, price }) => [name, price])).toEqual([
      ["Barba", "30"],
      ["Corte", "50"],
      ["Sobrancelha", "18"],
    ]);

    await deleteShopService(shopId, added.id);
    expect(await db.service.count()).toBe(2);
  });

  it("can't be removed while a booking uses them", async () => {
    await createBooking(s, { date: hoursFromNow(24) });
    await expect(deleteShopService(shopId, s.haircut.id)).rejects.toThrow(
      "já está vinculado a agendamentos"
    );
    expect(await db.service.count()).toBe(2);
  });

  it.each([
    ["a free service", { price: 0 }],
    ["a negative price", { price: -10 }],
    ["a price that isn't a number", { price: "dez" }],
    ["a name with one letter", { name: " a " }],
    ["no image", { imageUrl: " " }],
  ])("refuse %s", async (_, change) => {
    await expect(createShopService(shopId, { ...input, ...change })).rejects.toThrow();
    await expect(updateShopService(shopId, s.beard.id, { ...input, ...change })).rejects.toThrow();
    expect(await db.service.count()).toBe(2);
    expect(await db.service.findUnique({ where: { id: s.beard.id } })).toMatchObject({
      name: "Barba",
    });
  });
});

describe("products", () => {
  const input = {
    name: " Óleo ",
    imageUrl: "https://a.dev/o.png",
    price: 25.9,
    stock: 3,
    category: "BEARD_CARE",
  } as const;

  it("can be added and changed, and hidden from customers", async () => {
    const { id } = await addProduct(shopId, input);
    expect(await findShopProducts(shopId)).toMatchObject([{ name: "Óleo", price: "25.9" }]);

    await updateProduct(id, { ...input, price: 30, stock: 8 });
    await toggleProductActive(id);
    expect(await findShopProducts(shopId)).toEqual([]);
    expect(await findShopProducts(shopId, { includeInactive: true })).toMatchObject([
      { price: "30", stock: 8, active: false },
    ]);
  });

  it("removing one that was sold keeps the customer's order", async () => {
    const [sold, unsold] = [await createProduct(s, 5), await createProduct(s, 5)];
    loginAs(s.ana);
    await createOrder({ barbershopId: shopId, items: [{ productId: sold.id, quantity: 1 }] });

    loginAs(s.owner, { isOwner: true });
    await deleteProduct(sold.id);
    await deleteProduct(unsold.id);

    expect(await findShopProducts(shopId)).toEqual([]);
    expect(await db.product.findMany()).toMatchObject([{ id: sold.id, active: false }]);
    expect(await db.orderItem.count()).toBe(1);
  });

  it.each([
    ["a negative price", { price: -1 }],
    ["a price that isn't a number", { price: Number.NaN }],
    ["half a unit in stock", { stock: 1.5 }],
    ["negative stock", { stock: -1 }],
    ["no name", { name: "  " }],
    ["an image that isn't a web address", { imageUrl: "javascript:alert(1)" }],
  ])("refuse %s", async (_, change) => {
    await expect(addProduct(shopId, { ...input, ...change })).rejects.toThrow();
    expect(await db.product.count()).toBe(0);
  });
});

describe("settings", () => {
  const input = {
    name: " Navalha Nova ",
    address: "Rua 2",
    phone: "",
    imageUrl: "https://a.dev/shop.png",
  };
  const saved = () => db.barbershop.findUniqueOrThrow({ where: { id: shopId } });

  it("saves the shop's details, and the store switch only when it is sent", async () => {
    await updateShopSettings(shopId, { ...input, hasShop: false });
    await updateShopSettings(shopId, input);
    expect(await saved()).toMatchObject({ name: "Navalha Nova", phone: null, hasShop: false });
  });

  it.each([
    ["an image that isn't a web address", { imageUrl: "javascript:alert(1)" }],
    ["a name with one letter", { name: "N" }],
    ["no address", { address: "" }],
  ])("refuses %s", async (_, change) => {
    await expect(updateShopSettings(shopId, { ...input, ...change })).rejects.toThrow();
    expect(await saved()).toMatchObject({ name: "Navalha", address: "Rua 1" });
  });
});

describe("clients", () => {
  it("counts each person once, the most recent first, and only from this shop", async () => {
    const other = await createShop();
    await createBooking(other, { date: hoursFromNow(5) });
    await createBooking(s, { date: hoursFromNow(-72) });
    await createBooking(s, { date: hoursFromNow(-48) });
    await createBooking(s, { date: hoursFromNow(-24), user: s.bia });

    const { clients, total } = await listShopClients({ shopId });
    expect(total).toBe(2);
    expect(clients.map(({ user, bookingsCount }) => [user.name, bookingsCount])).toEqual([
      ["bia", 1],
      ["ana", 2],
    ]);
  });

  it("finds people by name or e-mail, whatever the case", async () => {
    await createBooking(s, { date: hoursFromNow(1) });
    await createBooking(s, { date: hoursFromNow(2), user: s.bia });
    for (const search of ["BIA", s.bia.email!.toUpperCase()]) {
      const { clients } = await listShopClients({ shopId, search });
      expect(clients.map(({ user }) => user.id)).toEqual([s.bia.id]);
    }
  });
});

describe("bookings", () => {
  it("filters by day, in the shop's time zone", async () => {
    setNow("2026-03-10 20:00");
    const users = await customers(4);
    const days = ["2026-03-10 09:00", "2026-03-10 21:00", "2026-03-11 21:00", "2026-03-20 09:00"];
    for (const [i, day] of days.entries()) await createBooking(s, { date: at(day), user: users[i] });

    const dates = async (filter: object) =>
      (await listShopBookings({ shopId, ...filter })).bookings.map(({ date }) => date);

    expect(await dates({ range: "today" })).toEqual([at(days[0]), at(days[1])]);
    expect(await dates({ range: "tomorrow" })).toEqual([at(days[2])]);
    expect(await dates({ range: "week" })).toEqual([at(days[1]), at(days[2])]);
    expect(await dates({ range: "month" })).toEqual([at(days[1]), at(days[2]), at(days[3])]);
    expect(await dates({ status: "past" })).toEqual([at(days[0])]);
    expect(await dates({ status: "upcoming" })).toHaveLength(3);
  });

  it("filters by barber", async () => {
    const { barber } = await createColleague(s);
    await createBooking(s, { date: hoursFromNow(1) });
    await createBooking(s, { date: hoursFromNow(2), barber });
    const { bookings } = await listShopBookings({ shopId, barberId: barber.id });
    expect(bookings).toMatchObject([{ barber: { name: "Caio" } }]);
  });

  it("opens the last page when the page asked for is gone", async () => {
    for (let hour = 1; hour <= 16; hour++) await createBooking(s, { date: hoursFromNow(hour) });
    expect((await listShopBookings({ shopId, page: 2 })).bookings).toHaveLength(1);

    await db.booking.deleteMany({ where: { date: { gt: hoursFromNow(15.5) } } });
    const { bookings, page } = await listShopBookings({ shopId, page: 2 });
    expect([bookings.length, page]).toEqual([15, 1]);
    expect((await listShopBookings({ shopId, page: -1 })).page).toBe(1);
  });
});

describe("numbers", () => {
  it("adds up the shop's last seven days, with the days of São Paulo", async () => {
    setNow("2026-03-10 21:30"); // Already the 11th in UTC.
    const { barber: caio } = await createColleague(s);
    const both = [s.haircut, s.beard];
    await createBooking(s, { date: at("2026-03-01 10:00") }); // The week before: 50
    await createBooking(s, { date: at("2026-03-04 09:00"), services: both }); // 80
    await createBooking(s, { date: at("2026-03-09 21:00"), user: s.bia }); // 50
    await createBooking(s, { date: at("2026-03-10 21:00"), barber: caio, services: [s.beard] }); // 30
    await createBooking(s, { date: at("2026-03-11 09:00") });
    await createBooking(await createShop(), { date: at("2026-03-10 10:00") });

    const metrics = await getDashboardMetrics(shopId);
    expect(metrics).toMatchObject({
      todayCount: 1,
      todayDelta: 0,
      next7Count: 1,
      totalClients: 2,
      finishedTotal: 4,
      finishedLast7Count: 3,
      revenueLast7: 160,
      revenueDelta: expect.closeTo(220),
    });
    expect(metrics.avgTicket).toBeCloseTo(160 / 3);
    expect(metrics.todaysAgenda.map(({ date }) => date)).toEqual([at("2026-03-10 21:00")]);
    expect(metrics.upcoming.map(({ date }) => date)).toEqual([at("2026-03-11 09:00")]);
    expect(metrics.revenueByDay.map(({ label, revenue }) => [label, revenue])).toEqual([
      ["qua", 80],
      ["qui", 0],
      ["sex", 0],
      ["sáb", 0],
      ["dom", 0],
      ["seg", 50],
      ["ter", 30],
    ]);
    expect(metrics.bookingsByBarber.map(({ name, count }) => [name, count])).toEqual([
      ["Rafael", 2],
      ["Caio", 1],
    ]);

    expect(await listShopBarbers(shopId)).toMatchObject([
      { name: "Caio", last7: 1, upcoming: 0, revenueLast7: 30 },
      { name: "Rafael", last7: 2, upcoming: 1, revenueLast7: 130, totalBookings: 4 },
    ]);
  });

  it("shows zeros, not errors, to a new shop", async () => {
    expect(await getDashboardMetrics(shopId)).toMatchObject({
      todayCount: 0,
      avgTicket: 0,
      revenueDelta: 0,
      bookingsByBarber: [],
      upcoming: [],
    });
  });
});
