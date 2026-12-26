import { type Payment, type PaymentStatus, type Prisma } from "@prisma/client";
import { revalidatePath } from "next/cache";

import { audit } from "@/app/_lib/audit";
import { logWarn } from "@/app/_lib/log";
import { db } from "@/app/_lib/prisma";
import { stripe } from "@/app/_lib/stripe";

import { PaymentInProgressError } from "./errors";

/**
 * Every change of `Payment.status` goes through this file.
 *
 * Stripe doesn't guarantee the order of its events, and the webhook, the
 * status polling and a user action can all touch the same payment at once. So
 * a status only changes if the payment is in one of the states listed here, and
 * the check and the write happen in a single UPDATE.
 */
const ALLOWED_FROM: Record<PaymentStatus, PaymentStatus[]> = {
  PENDING: [], // only set when a checkout is opened, see checkout.ts
  // Money that arrived is always recorded, even if we had given up on it.
  PAID: ["PENDING", "FAILED", "EXPIRED", "CANCELED"],
  FAILED: ["PENDING"],
  EXPIRED: ["PENDING", "FAILED"],
  CANCELED: ["PENDING", "FAILED"],
  // A refund event can arrive before the event of the payment it refunds.
  PARTIAL_REFUND: ["PENDING", "FAILED", "EXPIRED", "CANCELED", "PAID", "PARTIAL_REFUND"],
  REFUNDED: ["PENDING", "FAILED", "EXPIRED", "CANCELED", "PAID", "PARTIAL_REFUND"],
};

/** The customer may still pay these. */
export const OPEN_STATUSES: PaymentStatus[] = ["PENDING", "FAILED"];
/** Money was received at some point. */
export const SETTLED_STATUSES: PaymentStatus[] = ["PAID", "PARTIAL_REFUND", "REFUNDED"];

export const transitionPayment = async (
  paymentId: string,
  to: PaymentStatus,
  data: Omit<Prisma.PaymentUpdateManyMutationInput, "status"> = {},
  where: Prisma.PaymentWhereInput = {}
): Promise<boolean> => {
  const { count } = await db.payment.updateMany({
    where: { ...where, id: paymentId, status: { in: ALLOWED_FROM[to] } },
    data: { ...data, status: to },
  });
  return count === 1;
};

const revalidateTarget = (payment: Payment) => {
  revalidatePath("/orders");
  revalidatePath("/bookings");
  revalidatePath(`/admin/${payment.barbershopId}/orders`);
  revalidatePath(`/admin/${payment.barbershopId}/bookings`);
};

/** False when the booking or order behind the payment no longer exists or was cancelled. */
const isTargetAlive = async (payment: Payment): Promise<boolean> => {
  if (payment.orderId) {
    const order = await db.order.findUnique({
      where: { id: payment.orderId },
      select: { status: true },
    });
    return !!order && order.status !== "CANCELLED";
  }
  // Deleting a booking sets `bookingId` to null and keeps the payment row.
  if (!payment.bookingId) return false;
  return (await db.booking.count({ where: { id: payment.bookingId } })) === 1;
};

/**
 * The customer paid for something that is already gone, for example a Pix paid
 * in the same second as the cancellation. They get everything back, platform
 * fee included. The fee is zeroed first so the shop's balance nets to zero.
 */
const refundDeadTarget = async (payment: Payment) => {
  await db.payment.update({
    where: { id: payment.id },
    data: { subtotalAmount: payment.amount, platformFeeAmount: 0 },
  });
  await stripe.refunds.create(
    { payment_intent: payment.externalId!, metadata: { reason: "target_gone" } },
    { idempotencyKey: `dead-target-${payment.externalId}` }
  );
  logWarn("payment", "Refunded a payment whose booking or order was gone", {
    paymentId: payment.id,
  });
};

/**
 * Records a successful payment and confirms its booking or order. Used by the
 * webhook and by the polling fallback, so both have the same side effects.
 */
export const markPaymentPaid = async (paymentId: string, chargeId?: string | null) => {
  const payment = await db.payment.findUnique({ where: { id: paymentId } });
  if (!payment || !ALLOWED_FROM.PAID.includes(payment.status)) return;

  // Refund before changing the status: if Stripe fails here, the webhook
  // answers 500 and the retry finds the payment still open.
  const alive = await isTargetAlive(payment);
  if (!alive) await refundDeadTarget(payment);

  const moved = await transitionPayment(payment.id, "PAID", {
    paidAt: new Date(),
    metadata: { ...(payment.metadata as object | null), chargeId: chargeId ?? null },
  });
  if (!moved) return;

  if (alive && payment.orderId) {
    await db.order.updateMany({
      where: { id: payment.orderId, status: "PENDING" },
      data: { status: "CONFIRMED" },
    });
  }
  if (alive && payment.bookingId) {
    // The booking is permanent from now on.
    await db.booking.updateMany({
      where: { id: payment.bookingId },
      data: { holdUntil: null },
    });
  }
  revalidateTarget(payment);

  await audit({
    userId: payment.userId,
    action: "PAYMENT_SUCCEEDED",
    barbershopId: payment.barbershopId,
    targetType: payment.orderId ? "Order" : "Booking",
    targetId: payment.orderId ?? payment.bookingId ?? "",
    metadata: {
      paymentId: payment.id,
      method: payment.method,
      amount: payment.amount.toString(),
      targetAlive: alive,
    },
  });
};

/**
 * The payment ended without money. An order gives its stock back and is
 * cancelled. A booking is left for the cleanup cron, which frees the slot.
 */
export const markPaymentExpired = async (paymentId: string, reason: string) => {
  const moved = await transitionPayment(paymentId, "EXPIRED", { failureReason: reason });
  if (!moved) return;

  const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
  if (!payment.orderId) return;
  const orderId = payment.orderId;

  const cancelled = await db.$transaction(async (tx) => {
    const { count } = await tx.order.updateMany({
      where: { id: orderId, status: "PENDING" },
      data: { status: "CANCELLED" },
    });
    if (count === 0) return false;
    const items = await tx.orderItem.findMany({ where: { orderId } });
    for (const item of items) {
      await tx.product.update({
        where: { id: item.productId },
        data: { stock: { increment: item.quantity } },
      });
    }
    return true;
  });
  if (!cancelled) return;

  revalidateTarget(payment);
  await audit({
    userId: payment.userId,
    action: "ORDER_CANCEL",
    barbershopId: payment.barbershopId,
    targetType: "Order",
    targetId: orderId,
    metadata: { reason, paymentId },
  });
};

/**
 * Makes sure the customer can't pay this intent any more. Call it before
 * dropping whatever the payment was for, or before opening another intent.
 *
 * Returns "paid" when the customer was faster than us: the payment is then
 * recorded as PAID and the caller must treat it as such.
 */
export const closeOpenPayment = async (
  payment: Pick<Payment, "id" | "externalId">
): Promise<"closed" | "paid"> => {
  if (payment.externalId) {
    try {
      await stripe.paymentIntents.cancel(payment.externalId);
    } catch (err) {
      const intent = await stripe.paymentIntents.retrieve(payment.externalId);
      if (intent.status === "succeeded") {
        await markPaymentPaid(payment.id, intent.latest_charge?.toString());
        return "paid";
      }
      if (intent.status === "processing") throw new PaymentInProgressError();
      if (intent.status !== "canceled") throw err;
    }
  }
  await transitionPayment(payment.id, "CANCELED");
  return "closed";
};
