import { beforeEach, describe, expect, it } from "vitest";

import { cancelOrder, createOrder } from "@/app/_actions/order";
import {
  cancelBookingWithRefund,
  createBookingCheckout,
  createOrderCheckout,
  markBookingNoShow,
  refundPaymentByOwner,
} from "@/app/_actions/payment";
import { getShopBalance } from "@/app/_actions/payout";
import { cancelShopBooking } from "@/app/admin/_actions/bookings";
import { cancelBarberBooking } from "@/app/barber/_actions/bookings";
import { saveBooking } from "@/app/barbershop/[id]/_actions/saveBooking";

import { createProduct, createShop, db, hoursFromNow, stockOf, type Shop } from "../support/db";
import { loginAs } from "../support/session";
import { stripeApi } from "../support/setup-integration";
import { deliverAll } from "../support/webhook";

const FEE = 250;

let s: Shop;
beforeEach(async () => {
  s = await createShop();
});

const openPix = async (hours: number) => {
  loginAs(s.ana);
  const { bookingId } = await saveBooking({
    barbershopId: s.shop.id,
    barberId: s.barber.id,
    userId: s.ana.id,
    date: hoursFromNow(hours),
    serviceIds: [s.haircut.id],
  });
  const { payment } = await createBookingCheckout({ bookingId, method: "PIX" });
  const { externalId } = await db.payment.findUniqueOrThrow({ where: { id: payment.id } });
  return { bookingId, paymentId: payment.id, intent: externalId! };
};

const paidBooking = async (hours: number) => {
  const booking = await openPix(hours);
  stripeApi.pay(booking.intent);
  await deliverAll();
  return booking;
};

const balance = async () => {
  loginAs(s.owner, { isOwner: true });
  return getShopBalance(s.shop.id);
};

describe("customer cancels a paid booking", () => {
  it.each([
    [25, "FULL", 5000],
    [23, "HALF", 2500],
    [1, "NONE", 0],
  ] as const)("%ih before: %s refund, the platform fee stays", async (hours, tier, refunded) => {
    const { bookingId, paymentId } = await paidBooking(hours);

    expect(await cancelBookingWithRefund(bookingId)).toEqual({ tier, refundedCents: refunded });
    await deliverAll();

    expect(stripeApi.customerBalance).toBe(5000 - refunded + FEE);
    expect(await db.booking.count()).toBe(0);
    expect((await db.payment.findUniqueOrThrow({ where: { id: paymentId } })).status).toBe(
      refunded ? "PARTIAL_REFUND" : "PAID"
    );
    expect((await balance()).pendingBRL).toBe(((5000 - refunded) / 100).toFixed(2));
  });

  it("refunds once when the button is clicked twice", async () => {
    const { bookingId } = await paidBooking(48);
    await Promise.allSettled([
      cancelBookingWithRefund(bookingId),
      cancelBookingWithRefund(bookingId),
    ]);
    expect(stripeApi.refunds).toHaveLength(1);
  });

  it("keeps the booking when Stripe is down, so it can be tried again", async () => {
    const { bookingId } = await paidBooking(48);
    stripeApi.failNextRequest(/refunds/);

    await expect(cancelBookingWithRefund(bookingId)).rejects.toThrow();
    expect(await db.booking.count()).toBe(1);

    await cancelBookingWithRefund(bookingId);
    expect(stripeApi.customerBalance).toBe(FEE);
  });

  it("can't be done by another customer", async () => {
    const { bookingId } = await paidBooking(48);
    loginAs(s.bia);
    await expect(cancelBookingWithRefund(bookingId)).rejects.toThrow("Não autorizado");
    expect(await db.booking.count()).toBe(1);
  });
});

describe("customer cancels with a Pix still open", () => {
  it("makes the QR code stop working", async () => {
    const { bookingId } = await openPix(48);
    await cancelBookingWithRefund(bookingId);
    expect(stripeApi.payableIntents).toEqual([]);
  });

  it("applies the refund policy when the Pix was paid a moment earlier", async () => {
    const { bookingId, intent } = await openPix(23);
    stripeApi.pay(intent); // the webhook hasn't arrived yet

    expect(await cancelBookingWithRefund(bookingId)).toEqual({ tier: "HALF", refundedCents: 2500 });
    await deliverAll();
    expect(stripeApi.customerBalance).toBe(2500 + FEE);
  });

  it("asks to try again while the bank is processing the payment", async () => {
    const { bookingId, intent } = await openPix(48);
    stripeApi.setProcessing(intent);
    await expect(cancelBookingWithRefund(bookingId)).rejects.toThrow("sendo processado");
    expect(await db.booking.count()).toBe(1);
  });
});

describe("shop cancels a paid booking", () => {
  it.each(["owner", "barber"] as const)(
    "by the %s: the customer gets the whole subtotal back, even at the last minute",
    async (who) => {
      const { bookingId } = await paidBooking(1);
      if (who === "owner") {
        loginAs(s.owner, { isOwner: true });
        await cancelShopBooking(s.shop.id, bookingId);
      } else {
        loginAs(s.barberUser, { isBarber: true });
        await cancelBarberBooking(s.shop.id, bookingId);
      }
      await deliverAll();

      expect(stripeApi.customerBalance).toBe(FEE);
      expect(await db.booking.count()).toBe(0);
      expect((await balance()).pendingBRL).toBe("0.00");
      const log = await db.auditLog.findFirstOrThrow({ where: { action: "BOOKING_CANCEL" } });
      expect(log.metadata).toMatchObject({ cancelledBy: "shop", refundedCents: 5000 });
    }
  );

  it("isn't possible after the booking time", async () => {
    const { bookingId } = await paidBooking(1);
    await db.booking.update({ where: { id: bookingId }, data: { date: hoursFromNow(-1) } });
    loginAs(s.owner, { isOwner: true });
    await expect(cancelShopBooking(s.shop.id, bookingId)).rejects.toThrow("antes do horário");
  });

  it("isn't possible for the owner or barber of another shop", async () => {
    const { bookingId } = await paidBooking(48);
    const other = await createShop();

    loginAs(other.owner, { isOwner: true });
    await expect(cancelShopBooking(s.shop.id, bookingId)).rejects.toThrow("NEXT_REDIRECT");
    await expect(cancelShopBooking(other.shop.id, bookingId)).rejects.toThrow("não encontrada");
    loginAs(other.barberUser, { isBarber: true });
    await expect(cancelBarberBooking(other.shop.id, bookingId)).rejects.toThrow("não encontrada");
    expect(stripeApi.refunds).toEqual([]);
  });
});

describe("no-show and owner refund", () => {
  it("a no-show keeps the money with the shop", async () => {
    const { bookingId } = await paidBooking(1);
    loginAs(s.owner, { isOwner: true });
    await expect(markBookingNoShow(bookingId)).rejects.toThrow("após o horário");

    await db.booking.update({ where: { id: bookingId }, data: { date: hoursFromNow(-1) } });
    await markBookingNoShow(bookingId);
    expect(stripeApi.customerBalance).toBe(5000 + FEE);
  });

  it("the owner can refund everything, only once and only in their shop", async () => {
    const { paymentId } = await paidBooking(1);
    loginAs(s.bia);
    await expect(refundPaymentByOwner(paymentId)).rejects.toThrow("Não autorizado");

    loginAs(s.owner, { isOwner: true });
    await refundPaymentByOwner(paymentId);
    await deliverAll();
    expect(stripeApi.customerBalance).toBe(0);
    await expect(refundPaymentByOwner(paymentId)).rejects.toThrow("não pode ser estornado");
  });
});

describe("orders", () => {
  it("never sells more than the stock", async () => {
    const product = await createProduct(s, 1);
    const buy = (user: Shop["ana"]) => {
      loginAs(user);
      return createOrder({
        barbershopId: s.shop.id,
        items: [{ productId: product.id, quantity: 1 }],
      });
    };
    // The race is short, so give it several chances to happen.
    for (let round = 0; round < 10; round++) {
      await db.product.update({ where: { id: product.id }, data: { stock: 1 } });
      const results = await Promise.allSettled([buy(s.ana), buy(s.bia)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(await stockOf(product.id)).toBe(0);
    }
  });

  it("cancelling a paid order refunds the subtotal and puts the stock back once", async () => {
    const product = await createProduct(s, 3, 50);
    loginAs(s.ana);
    const order = await createOrder({
      barbershopId: s.shop.id,
      items: [{ productId: product.id, quantity: 1 }],
    });
    const { payment } = await createOrderCheckout({ orderId: order.id, method: "CARD" });
    stripeApi.pay(
      (await db.payment.findUniqueOrThrow({ where: { id: payment.id } })).externalId!
    );
    await deliverAll();

    const asCustomer = cancelOrder(order.id);
    loginAs(s.owner, { isOwner: true });
    const asOwner = cancelOrder(order.id);
    await Promise.allSettled([asCustomer, asOwner]);

    expect(stripeApi.customerBalance).toBe(FEE);
    expect(await stockOf(product.id)).toBe(3);
  });

  it("cancelling an order closes its open Pix", async () => {
    const product = await createProduct(s, 3);
    loginAs(s.ana);
    const order = await createOrder({
      barbershopId: s.shop.id,
      items: [{ productId: product.id, quantity: 2 }],
    });
    await createOrderCheckout({ orderId: order.id, method: "PIX" });
    await cancelOrder(order.id);
    await deliverAll();

    expect(stripeApi.payableIntents).toEqual([]);
    expect(await stockOf(product.id)).toBe(3);
  });
});
