import { beforeEach, describe, expect, it } from "vitest";

import { createOrder, findShopOrders, updateOrderStatus } from "@/app/_actions/order";
import { getShopBalance, recordPayout } from "@/app/_actions/payout";
import { listShopBookings } from "@/app/admin/_actions/bookings";

import { createProduct, createShop, db, stockOf, type Shop } from "../support/db";
import { loginAs } from "../support/session";

let mine: Shop;
let other: Shop;
let orderId: string;
let productId: string;

beforeEach(async () => {
  mine = await createShop();
  other = await createShop();
  productId = (await createProduct(mine, 5)).id;
  loginAs(mine.ana);
  ({ id: orderId } = await createOrder({
    barbershopId: mine.shop.id,
    items: [{ productId, quantity: 2 }],
  }));
});

describe("a shop's data belongs to its owner", () => {
  it.each([
    ["the owner of another shop", () => loginAs(other.owner, { isOwner: true })],
    ["a barber of the same shop", () => loginAs(mine.barberUser, { isBarber: true })],
    ["a customer", () => loginAs(mine.ana)],
  ])("%s can't read or change it", async (_, login) => {
    login();
    await expect(findShopOrders(mine.shop.id)).rejects.toThrow("Não autorizado");
    await expect(getShopBalance(mine.shop.id)).rejects.toThrow("Não autorizado");
    await expect(listShopBookings({ shopId: mine.shop.id })).rejects.toThrow("NEXT_REDIRECT");
    await expect(updateOrderStatus(orderId, "COMPLETED")).rejects.toThrow("Não autorizado");
  });

  it("the owner can move an order forward, and cancelling it returns the stock", async () => {
    loginAs(mine.owner, { isOwner: true });
    await updateOrderStatus(orderId, "READY");
    expect(await findShopOrders(mine.shop.id)).toMatchObject([{ id: orderId, status: "READY" }]);

    await updateOrderStatus(orderId, "CANCELLED");
    expect(await stockOf(productId)).toBe(5);
  });
});

describe("recording a payout", () => {
  const payout = { amountBRL: "10.00" };

  it("is for the platform team only, not for the shop owner", async () => {
    loginAs(mine.owner, { isOwner: true });
    await expect(recordPayout({ ...payout, barbershopId: mine.shop.id })).rejects.toThrow(
      "Não autorizado"
    );
    expect(await db.payout.count()).toBe(0);
  });

  it("lowers what the platform owes the shop", async () => {
    const admin = await db.user.create({ data: { email: "admin@platform.test" } });
    loginAs(admin);
    await recordPayout({ ...payout, barbershopId: mine.shop.id });
    await expect(
      recordPayout({ barbershopId: mine.shop.id, amountBRL: "-10" })
    ).rejects.toThrow("Valor inválido");

    loginAs(mine.owner, { isOwner: true });
    expect((await getShopBalance(mine.shop.id)).pendingBRL).toBe("-10.00");
  });
});
