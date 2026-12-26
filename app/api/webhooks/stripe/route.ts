import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import type Stripe from "stripe";

import { audit } from "@/app/_lib/audit";
import { logError } from "@/app/_lib/log";
import {
  markPaymentExpired,
  markPaymentPaid,
  transitionPayment,
} from "@/app/_lib/payments/lifecycle";
import { db } from "@/app/_lib/prisma";
import { stripe } from "@/app/_lib/stripe";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Stripe webhook receiver.
 *
 * Stripe pushes asynchronous events here when payment state changes
 * (PIX confirmed, card charged, refund processed, etc). The signature
 * header is HMAC'd with `STRIPE_WEBHOOK_SECRET` so we can trust the body
 * actually came from Stripe.
 *
 * Idempotency: Stripe can deliver an event more than once and out of order. The
 * handlers find the Payment by `externalId` and change it through
 * `payments/lifecycle.ts`, which only allows forward transitions (PENDING →
 * PAID, never PAID → FAILED).
 *
 * Dev: run `stripe listen --forward-to localhost:3000/api/webhooks/stripe` —
 * the CLI prints the webhook signing secret to put in STRIPE_WEBHOOK_SECRET.
 */
export async function POST(req: Request) {
  const signature = req.headers.get("stripe-signature");
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!signature || !webhookSecret) {
    logError("stripe-webhook", new Error("missing signature or webhook secret"), {
      hasSignature: Boolean(signature),
      hasSecret: Boolean(webhookSecret),
    });
    return NextResponse.json({ error: "Webhook misconfigured" }, { status: 400 });
  }

  // Read the raw body — `req.text()` is required because constructEvent
  // verifies the signature against the exact bytes Stripe sent.
  const rawBody = await req.text();

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (err) {
    logError("stripe-webhook", err, { phase: "signature-verification" });
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // Idempotency: dedupe by Stripe event.id. If we've already processed this
  // event, skip silently and return 200 so Stripe stops retrying.
  try {
    await db.webhookEvent.create({
      data: { id: event.id, type: event.type },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return NextResponse.json({ received: true, deduplicated: true });
    }
    throw err;
  }

  try {
    switch (event.type) {
      case "payment_intent.succeeded":
        await handlePaymentSucceeded(event.data.object as Stripe.PaymentIntent);
        break;
      case "payment_intent.payment_failed":
        await handlePaymentFailed(event.data.object as Stripe.PaymentIntent);
        break;
      case "payment_intent.canceled":
        await handlePaymentCanceled(event.data.object as Stripe.PaymentIntent);
        break;
      case "charge.refunded":
        await handleChargeRefunded(event.data.object as Stripe.Charge);
        break;
      default:
        // No-op for events we don't care about — return 200 so Stripe doesn't retry.
        break;
    }
  } catch (err) {
    logError("stripe-webhook", err, { eventType: event.type, eventId: event.id });
    // Roll back the dedup row so a retry can re-process.
    await db.webhookEvent.delete({ where: { id: event.id } }).catch(() => {});
    return NextResponse.json({ error: "Handler failed" }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}

const findPayment = (intent: Stripe.PaymentIntent) =>
  db.payment.findUnique({
    where: { externalId: intent.id },
    select: { id: true, method: true },
  });

const handlePaymentSucceeded = async (intent: Stripe.PaymentIntent) => {
  const payment = await findPayment(intent);
  if (!payment) {
    // Money without a Payment row needs a person to look at it.
    logError("stripe-webhook", new Error("PaymentIntent succeeded without a Payment row"), {
      intentId: intent.id,
    });
    return;
  }
  await markPaymentPaid(payment.id, intent.latest_charge?.toString());
};

const handlePaymentFailed = async (intent: Stripe.PaymentIntent) => {
  const payment = await findPayment(intent);
  if (!payment) return;
  const reason = intent.last_payment_error?.message ?? "Pagamento recusado";

  // This is also how Stripe reports a Pix that expired. The QR code is dead, so
  // an order must give its stock back.
  // https://docs.stripe.com/payments/pix/accept-a-payment
  if (payment.method === "PIX") {
    await markPaymentExpired(payment.id, reason);
    return;
  }

  // A declined card can be tried again on the same intent, so the order stays.
  await transitionPayment(payment.id, "FAILED", { failedAt: new Date(), failureReason: reason });
};

const handlePaymentCanceled = async (intent: Stripe.PaymentIntent) => {
  const payment = await findPayment(intent);
  if (payment) await markPaymentExpired(payment.id, "intent_canceled");
};

const handleChargeRefunded = async (charge: Stripe.Charge) => {
  const intentId =
    typeof charge.payment_intent === "string"
      ? charge.payment_intent
      : charge.payment_intent?.id;
  if (!intentId) return;

  const payment = await db.payment.findUnique({ where: { externalId: intentId } });
  if (!payment) return;

  const refundedCents = charge.amount_refunded;
  const totalCents = charge.amount;
  const isFullRefund = refundedCents >= totalCents;
  const newStatus = isFullRefund ? "REFUNDED" : "PARTIAL_REFUND";

  // `amount_refunded` is a running total, so an older event carries a smaller
  // number. Only move forward.
  const refundedAmount = (refundedCents / 100).toFixed(2);
  const moved = await transitionPayment(
    payment.id,
    newStatus,
    { refundedAmount, refundedAt: new Date() },
    { refundedAmount: { lt: refundedAmount } }
  );
  if (!moved) return;

  // Always revalidate both order + booking paths — payment.bookingId may have
  // been nulled out by Booking deletion (onDelete: SetNull) before this webhook
  // arrives, so we can't rely on the FK to know which view to refresh.
  revalidatePath("/orders");
  revalidatePath("/bookings");
  revalidatePath(`/admin/${payment.barbershopId}/orders`);
  revalidatePath(`/admin/${payment.barbershopId}/bookings`);

  await audit({
    userId: payment.userId,
    action: "PAYMENT_REFUNDED",
    barbershopId: payment.barbershopId,
    targetType: payment.orderId ? "Order" : "Booking",
    targetId: payment.orderId ?? payment.bookingId ?? "",
    metadata: {
      paymentId: payment.id,
      refundedCents,
      totalCents,
      isFullRefund,
      chargeId: charge.id,
    },
  });
};
