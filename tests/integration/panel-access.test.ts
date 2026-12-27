import { readdirSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { findConfirmedBookings, findFinishedBookings } from "@/app/_actions/booking";
import {
  createProduct as addProduct,
  deleteProduct,
  toggleProductActive,
  updateProduct,
} from "@/app/_actions/product";
import { acceptTerms, updateUserTheme } from "@/app/_actions/user";

import {
  createBooking,
  createColleague,
  createProduct,
  createShop,
  db,
  hoursFromNow,
  type Shop,
} from "../support/db";
import { loginAs, logout } from "../support/session";

type Action = (...args: never[]) => Promise<unknown>;
type Args = (shop: Shop, ids: Ids) => unknown[];

interface Ids {
  booking: string;
  block: string;
  note: string;
}

const SERVICE = { name: "Sobrancelha", description: "Na navalha", price: 15, imageUrl: "/s.png" };
const SETTINGS = { name: "Invadida", address: "Rua 2", phone: "", imageUrl: "https://a.dev/i.png" };
const BLOCK = { startAt: hoursFromNow(1).toISOString(), endAt: hoursFromNow(2).toISOString() };
const PROFILE = { name: "Invasor", description: "", imageUrl: "" };

// Every action of each panel, with arguments that work for the right person.
const PANELS = {
  admin: {
    listShopBarbers: (s) => [s.shop.id],
    listShopBookings: (s) => [{ shopId: s.shop.id }],
    cancelShopBooking: (s, ids) => [s.shop.id, ids.booking],
    listShopClients: (s) => [{ shopId: s.shop.id }],
    getDashboardMetrics: (s) => [s.shop.id],
    listShopServices: (s) => [s.shop.id],
    createShopService: (s) => [s.shop.id, SERVICE],
    updateShopService: (s) => [s.shop.id, s.haircut.id, SERVICE],
    deleteShopService: (s) => [s.shop.id, s.beard.id],
    updateShopSettings: (s) => [s.shop.id, SETTINGS],
  },
  barber: {
    listBarberBlocks: (s) => [s.shop.id],
    createBarberBlock: (s) => [s.shop.id, BLOCK],
    deleteBarberBlock: (s, ids) => [s.shop.id, ids.block],
    listBarberBookings: (s) => [{ shopId: s.shop.id }],
    cancelBarberBooking: (s, ids) => [s.shop.id, ids.booking],
    listBarberClients: (s) => [{ shopId: s.shop.id }],
    getBarberClientDetail: (s) => [s.shop.id, s.ana.id],
    getBarberDashboard: (s) => [s.shop.id],
    addClientNote: (s) => [s.shop.id, s.ana.id, "Corte baixo"],
    deleteClientNote: (s, ids) => [s.shop.id, ids.note],
    updateBarberProfile: (s) => [s.shop.id, PROFILE],
    listBarberServices: (s) => [s.shop.id],
    toggleBarberService: (s) => [s.shop.id, s.beard.id],
    getTeamComparison: (s) => [s.shop.id],
  },
} satisfies Record<string, Record<string, Args>>;

const loadActions = async (panel: string): Promise<Record<string, Action>> => {
  const folder = path.resolve(__dirname, `../../app/${panel}/_actions`);
  const modules = await Promise.all(
    readdirSync(folder).map((file) => import(/* @vite-ignore */ path.join(folder, file)))
  );
  return Object.assign({}, ...modules);
};

/** Everything a panel can change. */
const snapshot = async () =>
  JSON.stringify(
    await Promise.all([
      db.barbershop.findMany({ orderBy: { id: "asc" } }),
      db.barber.findMany({ orderBy: { id: "asc" }, include: { services: { orderBy: { id: "asc" } } } }),
      db.service.findMany({ orderBy: { id: "asc" } }),
      db.product.findMany({ orderBy: { id: "asc" } }),
      db.booking.findMany({ orderBy: { id: "asc" } }),
      db.barberBlock.findMany({ orderBy: { id: "asc" } }),
      db.barberClientNote.findMany({ orderBy: { id: "asc" } }),
    ])
  );

let mine: Shop;
let other: Shop;
let ids: Ids;

beforeEach(async () => {
  mine = await createShop();
  other = await createShop();
  const barberId = mine.barber.id;
  ids = {
    booking: (await createBooking(mine, { date: hoursFromNow(48) })).id,
    block: (
      await db.barberBlock.create({
        data: { barberId, startAt: hoursFromNow(5), endAt: hoursFromNow(6) },
      })
    ).id,
    note: (
      await db.barberClientNote.create({
        data: { barberId, clientId: mine.ana.id, note: "Máquina 2" },
      })
    ).id,
  };
});

describe.each(["admin", "barber"] as const)("the %s panel", (panel) => {
  const cases: Record<string, Args> = PANELS[panel];

  it("has an access test for every action", async () => {
    expect(Object.keys(await loadActions(panel)).sort()).toEqual(Object.keys(cases).sort());
  });

  it.each(Object.keys(cases))("%s works only for the right person", async (name) => {
    const action = (await loadActions(panel))[name] as (...args: unknown[]) => Promise<unknown>;
    const run = () => action(...cases[name](mine, ids));
    const before = await snapshot();

    const refused = {
      "nobody logged in": logout,
      "a customer": () => loginAs(mine.ana),
      "the same role in another shop":
        panel === "admin"
          ? () => loginAs(other.owner, { isOwner: true })
          : () => loginAs(other.barberUser, { isBarber: true }),
      "the other role in the same shop":
        panel === "admin"
          ? () => loginAs(mine.barberUser, { isBarber: true })
          : () => loginAs(mine.owner, { isOwner: true }),
    };
    for (const [who, login] of Object.entries(refused)) {
      login();
      await expect(run(), who).rejects.toThrow("NEXT_REDIRECT");
    }
    expect(await snapshot()).toBe(before);

    if (panel === "admin") loginAs(mine.owner, { isOwner: true });
    else loginAs(mine.barberUser, { isBarber: true });
    await run();
  });
});

describe("an id from another shop, sent with the person's own shop", () => {
  it("doesn't let an owner change another shop's services", async () => {
    loginAs(other.owner, { isOwner: true });
    const { updateShopService, deleteShopService } = await import("@/app/admin/_actions/services");
    const before = await snapshot();

    await expect(updateShopService(other.shop.id, mine.haircut.id, SERVICE)).rejects.toThrow();
    await expect(deleteShopService(other.shop.id, mine.beard.id)).rejects.toThrow();
    expect(await snapshot()).toBe(before);
  });

  it("doesn't show an owner the agenda of another shop's barber", async () => {
    loginAs(other.owner, { isOwner: true });
    const { listShopBookings } = await import("@/app/admin/_actions/bookings");
    const filter = { shopId: other.shop.id, barberId: mine.barber.id };
    expect((await listShopBookings(filter)).total).toBe(0);
  });

  it("doesn't let a barber offer another shop's service", async () => {
    loginAs(other.barberUser, { isBarber: true });
    const { toggleBarberService } = await import("@/app/barber/_actions/services");
    await expect(toggleBarberService(other.shop.id, mine.haircut.id)).rejects.toThrow(
      "Serviço inválido"
    );
  });
});

describe("barbers of the same shop", () => {
  beforeEach(async () => {
    loginAs((await createColleague(mine)).user, { isBarber: true });
  });

  it("don't see each other's bookings, clients, blocks or notes", async () => {
    const { listBarberBookings } = await import("@/app/barber/_actions/bookings");
    const { listBarberBlocks } = await import("@/app/barber/_actions/blocks");
    const { listBarberClients } = await import("@/app/barber/_actions/clients");

    expect((await listBarberBookings({ shopId: mine.shop.id })).total).toBe(0);
    expect((await listBarberClients({ shopId: mine.shop.id })).total).toBe(0);
    expect(await listBarberBlocks(mine.shop.id)).toEqual([]);
  });

  it("don't change each other's bookings, blocks or notes", async () => {
    const { cancelBarberBooking } = await import("@/app/barber/_actions/bookings");
    const { deleteBarberBlock } = await import("@/app/barber/_actions/blocks");
    const { deleteClientNote } = await import("@/app/barber/_actions/notes");
    const before = await snapshot();

    await expect(cancelBarberBooking(mine.shop.id, ids.booking)).rejects.toThrow();
    await expect(deleteBarberBlock(mine.shop.id, ids.block)).rejects.toThrow();
    await expect(deleteClientNote(mine.shop.id, ids.note)).rejects.toThrow();
    expect(await snapshot()).toBe(before);
  });

  it("can't open or write about a person they never attended", async () => {
    const { getBarberClientDetail } = await import("@/app/barber/_actions/clients");
    const { addClientNote } = await import("@/app/barber/_actions/notes");

    // The detail has the person's name and e-mail.
    expect(await getBarberClientDetail(mine.shop.id, mine.ana.id)).toBeNull();
    await expect(addClientNote(mine.shop.id, mine.ana.id, "Oi")).rejects.toThrow(
      "Cliente não atendido por você"
    );
  });
});

describe("products", () => {
  const input = {
    name: "Óleo",
    imageUrl: "https://a.dev/o.png",
    price: 1,
    stock: 1,
    category: "OTHER",
  } as const;

  it.each([
    ["nobody logged in", logout],
    ["a customer", () => loginAs(mine.ana)],
    ["a barber of the shop", () => loginAs(mine.barberUser, { isBarber: true })],
    ["the owner of another shop", () => loginAs(other.owner, { isOwner: true })],
  ])("%s can't change them", async (_, login) => {
    const { id } = await createProduct(mine, 5);
    const before = await snapshot();
    login();

    await expect(addProduct(mine.shop.id, input)).rejects.toThrow("Não autorizado");
    await expect(updateProduct(id, input)).rejects.toThrow("Não autorizado");
    await expect(toggleProductActive(id)).rejects.toThrow("Não autorizado");
    await expect(deleteProduct(id)).rejects.toThrow("Não autorizado");
    expect(await snapshot()).toBe(before);
  });
});

describe("a customer's own data", () => {
  it("shows bookings only to the person who made them", async () => {
    const past = await createBooking(mine, { date: hoursFromNow(-48) });

    loginAs(mine.ana);
    expect(await findConfirmedBookings(mine.ana.id)).toMatchObject([{ id: ids.booking }]);
    expect(await findFinishedBookings(mine.ana.id)).toMatchObject([{ id: past.id }]);

    for (const login of [logout, () => loginAs(mine.bia)]) {
      login();
      await expect(findConfirmedBookings(mine.ana.id)).rejects.toThrow("Não autorizado");
      await expect(findFinishedBookings(mine.ana.id)).rejects.toThrow("Não autorizado");
    }
  });

  it("records the theme and the accepted terms for the person logged in", async () => {
    await expect(acceptTerms()).rejects.toThrow("Não autorizado");
    await expect(updateUserTheme("DARK")).rejects.toThrow("Não autorizado");

    loginAs(mine.ana);
    await updateUserTheme("DARK");
    const { version } = await acceptTerms();

    const user = (id: string) => db.user.findUniqueOrThrow({ where: { id } });
    expect(await user(mine.ana.id)).toMatchObject({ theme: "DARK", termsVersion: version });
    expect(await user(mine.bia.id)).toMatchObject({ theme: "SYSTEM", termsVersion: null });
    // Proof of consent, which the privacy law asks for.
    expect(await db.auditLog.findMany()).toMatchObject([
      { userId: mine.ana.id, action: "TERMS_ACCEPTED", metadata: { version } },
    ]);
  });
});
