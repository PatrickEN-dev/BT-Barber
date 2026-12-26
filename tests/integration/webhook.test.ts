import { beforeEach, describe, expect, it } from "vitest";

import { createBookingCheckout } from "@/app/_actions/payment";
import { getShopBalance } from "@/app/_actions/payout";
import { POST as cleanup } from "@/app/api/cron/cleanup-bookings/route";
import { saveBooking } from "@/app/barbershop/[id]/_actions/saveBooking";

import { createShop, db, hoursFromNow, type Shop } from "../support/db";
import { loginAs } from "../support/session";
import { stripeApi } from "../support/setup-integration";
import { deliver, deliverAll } from "../support/webhook";

let s: Shop;
let bookingId: string;
let paymentId: string;
let intent: string;

beforeEach(async () => {
  s = await createShop();
  loginAs(s.ana);
  ({ bookingId } = await saveBooking({
    barbershopId: s.shop.id,
    barberId: s.barber.id,
    userId: s.ana.id,
    date: hoursFromNow(48),
    serviceIds: [s.haircut.id],
  }));
  const { payment } = await createBookingCheckout({ bookingId, method: "CARD" });
  paymentId = payment.id;
  intent = (await db.payment.findUniqueOrThrow({ where: { id: paymentId } })).externalId!;
});

const status = async () =>
  (await db.payment.findUniqueOrThrow({ where: { id: paymentId } })).status;

describe("Stripe webhook", () => {
  it("rejects a request that Stripe didn't sign", async () => {
    stripeApi.pay(intent);
    const response = await deliver(stripeApi.events[0], "t=1,v1=forged");
    expect(response.status).toBe(400);
    expect(await status()).toBe("PENDING");
  });

  it("processes a repeated event once", async () => {
    stripeApi.pay(intent);
    const [event] = stripeApi.events;
    await deliver(event);
    expect(await (await deliver(event)).json()).toEqual({ received: true, deduplicated: true });
    expect(await db.auditLog.count({ where: { action: "PAYMENT_SUCCEEDED" } })).toBe(1);
  });

  it("keeps a payment PAID when an older failure arrives late", async () => {
    stripeApi.fail(intent);
    stripeApi.pay(intent);
    const [failed, succeeded] = stripeApi.events;

    await deliver(succeeded);
    await deliver(failed);

    expect(await status()).toBe("PAID");
  });

  it("ends in the same state whatever the order of the refund events", async () => {
    stripeApi.pay(intent);
    const base = { object: "charge", payment_intent: intent, amount: 5250 };
    const refund = (id: string, amount_refunded: number) => ({
      id,
      object: "event" as const,
      type: "charge.refunded",
      data: { object: { ...base, amount_refunded } },
    });

    await deliver(refund("evt_full", 5250)); // before the payment itself
    await deliver(refund("evt_partial", 1000));
    await deliverAll();

    const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
    expect(payment).toMatchObject({ status: "REFUNDED" });
    expect(Number(payment.refundedAmount)).toBe(52.5);
  });

  it("gives everything back when the booking is already gone", async () => {
    await db.booking.delete({ where: { id: bookingId } });
    stripeApi.pay(intent);
    await deliverAll();

    expect(stripeApi.customerBalance).toBe(0);
    expect(await status()).toBe("REFUNDED");
    loginAs(s.owner, { isOwner: true });
    expect((await getShopBalance(s.shop.id)).pendingBRL).toBe("0.00");
  });

  it("retries that refund when Stripe was down the first time", async () => {
    await db.booking.delete({ where: { id: bookingId } });
    stripeApi.pay(intent);
    const [event] = stripeApi.events;

    stripeApi.failNextRequest(/refunds/);
    expect((await deliver(event)).status).toBe(500);
    expect((await deliver(event)).status).toBe(200);

    expect(stripeApi.customerBalance).toBe(0);
    expect(stripeApi.refunds).toHaveLength(1);
  });

  it("ignores payments that aren't ours", async () => {
    const response = await deliver({
      id: "evt_other",
      object: "event",
      type: "payment_intent.succeeded",
      data: { object: { id: "pi_other" } },
    });
    expect(response.status).toBe(200);
    expect(await status()).toBe("PENDING");
  });
});

describe("cleanup of abandoned bookings", () => {
  const run = (secret = "test-cron-secret") =>
    cleanup(
      new Request("http://localhost/api/cron/cleanup-bookings", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
      })
    );
  const expireHold = (minutesAgo: number) =>
    db.booking.update({
      where: { id: bookingId },
      data: { holdUntil: hoursFromNow(-minutesAgo / 60) },
    });

  it("needs the secret", async () => {
    await expireHold(60);
    expect((await run("wrong")).status).toBe(401);
    expect(await db.booking.count()).toBe(1);
  });

  it("frees the slot of an abandoned card form and closes its payment", async () => {
    await expireHold(16);
    expect(await (await run()).json()).toEqual({ deleted: 1 });
    expect(stripeApi.payableIntents).toEqual([]);
  });

  it("waits 15 minutes after the hold ends", async () => {
    await expireHold(14);
    expect(await (await run()).json()).toEqual({ deleted: 0 });
  });

  it("keeps a booking paid at the last second, even if the webhook is late", async () => {
    await expireHold(60);
    stripeApi.pay(intent);
    expect(await (await run()).json()).toEqual({ deleted: 0 });
    expect(await status()).toBe("PAID");
  });

  it("doesn't let one failure block the other bookings", async () => {
    await expireHold(60);
    await db.booking.create({
      data: {
        date: hoursFromNow(72),
        holdUntil: hoursFromNow(-0.5),
        userId: s.bia.id,
        barberId: s.barber.id,
        barbershopId: s.shop.id,
      },
    });
    stripeApi.failNextRequest(/cancel/);
    stripeApi.failNextRequest(new RegExp(intent));

    expect(await (await run()).json()).toEqual({ deleted: 1 });
    expect(await (await run()).json()).toEqual({ deleted: 1 });
  });
});
