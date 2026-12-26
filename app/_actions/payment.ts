"use server";

import { PaymentMethod } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { getServerSession } from "next-auth";

import { authOptions } from "@/app/_lib/auth";
import { audit } from "@/app/_lib/audit";
import { logError } from "@/app/_lib/log";
import { cancelBookingAndSettle, type CancelBookingResult } from "@/app/_lib/payments/cancelBooking";
import { openCheckout } from "@/app/_lib/payments/checkout";
import { markPaymentExpired, markPaymentPaid } from "@/app/_lib/payments/lifecycle";
import { computeFee, type FeeBreakdown } from "@/app/_lib/payments/pricing";
import { db } from "@/app/_lib/prisma";
import { rateLimit } from "@/app/_lib/rateLimit";
import { serializePayment, type SerializedPayment } from "@/app/_lib/serializers";
import { stripe, toStripeAmount } from "@/app/_lib/stripe";

import { UnauthorizedError } from "./_errors";

interface CreateOrderCheckoutInput {
  orderId: string;
  method: PaymentMethod;
}

interface CreateBookingCheckoutInput {
  bookingId: string;
  method: PaymentMethod;
}

interface CheckoutResult {
  payment: SerializedPayment;
  /** Stripe client_secret — used by Card flow with Stripe Elements/PaymentElement. */
  clientSecret?: string;
}

/**
 * Quote the breakdown without creating any DB row or Stripe intent. Useful
 * for the UI to show "subtotal + taxa = total" before the user clicks pay.
 */
export const quoteCheckoutFee = async (input: {
  kind: "order" | "booking";
  targetId: string;
}): Promise<FeeBreakdown> => {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) throw new UnauthorizedError();
  const userId = session.user.id;

  if (input.kind === "order") {
    const order = await db.order.findUnique({
      where: { id: input.targetId },
      include: { barbershop: { select: { platformFeePercent: true } } },
    });
    if (!order || order.userId !== userId) throw new UnauthorizedError();
    return computeFee(order.total.toString(), order.barbershop.platformFeePercent.toString());
  }

  const booking = await db.booking.findUnique({
    where: { id: input.targetId },
    include: {
      barbershop: { select: { platformFeePercent: true } },
      services: { include: { service: { select: { price: true } } } },
    },
  });
  if (!booking || booking.userId !== userId) throw new UnauthorizedError();
  const subtotal = booking.services.reduce((sum, bs) => sum + Number(bs.service.price), 0);
  return computeFee(subtotal, booking.barbershop.platformFeePercent.toString());
};

/**
 * Opens a checkout for an existing Order. See `openCheckout` for the rules on
 * reusing, replacing and closing PaymentIntents.
 */
export const createOrderCheckout = async (
  input: CreateOrderCheckoutInput
): Promise<CheckoutResult> => {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) throw new UnauthorizedError();
  const userId = session.user.id;

  await rateLimit(`user:${userId}:checkout`, { max: 20, windowMs: 60_000 });

  const order = await db.order.findUnique({
    where: { id: input.orderId },
    include: {
      payment: true,
      _count: { select: { items: true } },
      barbershop: { select: { platformFeePercent: true } },
    },
  });
  if (!order) throw new Error("Pedido não encontrado.");
  if (order.userId !== userId) throw new UnauthorizedError();
  if (order.status === "CANCELLED" || order.status === "COMPLETED") {
    throw new Error("Esse pedido não pode mais ser pago.");
  }

  const fee = computeFee(order.total.toString(), order.barbershop.platformFeePercent.toString());
  const itemCount = order._count.items;

  const { payment, clientSecret } = await openCheckout({
    target: { kind: "order", id: order.id },
    existing: order.payment,
    method: input.method,
    fee,
    description: `Pedido ${order.id.slice(0, 8)} — ${itemCount} ${itemCount === 1 ? "item" : "itens"}`,
    userId,
    barbershopId: order.barbershopId,
    receiptEmail: session.user.email,
  });

  await audit({
    userId,
    action: "ORDER_CREATE",
    barbershopId: order.barbershopId,
    targetType: "Order",
    targetId: order.id,
    metadata: {
      paymentId: payment.id,
      method: input.method,
      subtotal: fee.subtotalBRL,
      fee: fee.feeBRL,
      total: fee.totalBRL,
    },
  });

  revalidatePath("/orders");
  revalidatePath(`/admin/${order.barbershopId}/orders`);

  return { payment: serializePayment(payment), clientSecret };
};

/**
 * Polling fallback for clients that don't catch the webhook fast enough.
 * Returns the current Payment row (status may still be PENDING; the client
 * loops every few seconds until it sees PAID/FAILED/EXPIRED).
 */
export const getPaymentStatus = async (paymentId: string): Promise<SerializedPayment> => {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) throw new UnauthorizedError();

  const payment = await db.payment.findUnique({ where: { id: paymentId } });
  if (!payment) throw new Error("Pagamento não encontrado.");
  if (payment.userId !== session.user.id) throw new UnauthorizedError();

  // Still PENDING here: ask Stripe, which is the source of truth, and apply the
  // same transition the webhook would.
  if (payment.status === "PENDING" && payment.externalId) {
    try {
      const intent = await stripe.paymentIntents.retrieve(payment.externalId);
      if (intent.status === "succeeded") {
        await markPaymentPaid(payment.id, intent.latest_charge?.toString());
      } else if (intent.status === "canceled") {
        await markPaymentExpired(payment.id, "intent_canceled");
      }
      return serializePayment(await db.payment.findUniqueOrThrow({ where: { id: payment.id } }));
    } catch (err) {
      logError("payment", err, { phase: "polling-stripe", paymentId: payment.id });
    }
  }

  return serializePayment(payment);
};

/**
 * Booking checkout — same rules as createOrderCheckout, but the Payment row is
 * linked to a Booking and the total comes from its services.
 */
export const createBookingCheckout = async (
  input: CreateBookingCheckoutInput
): Promise<CheckoutResult> => {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) throw new UnauthorizedError();
  const userId = session.user.id;

  await rateLimit(`user:${userId}:checkout`, { max: 20, windowMs: 60_000 });

  const booking = await db.booking.findUnique({
    where: { id: input.bookingId },
    include: {
      payment: true,
      services: { include: { service: true } },
      barbershop: { select: { platformFeePercent: true } },
    },
  });
  if (!booking) throw new Error("Reserva não encontrada.");
  if (booking.userId !== userId) throw new UnauthorizedError();

  const subtotal = booking.services.reduce((sum, bs) => sum + Number(bs.service.price), 0);
  const fee = computeFee(subtotal, booking.barbershop.platformFeePercent.toString());
  const serviceCount = booking.services.length;

  const { payment, clientSecret } = await openCheckout({
    target: { kind: "booking", id: booking.id },
    existing: booking.payment,
    method: input.method,
    fee,
    description: `Reserva ${booking.id.slice(0, 8)} — ${serviceCount} serviço${
      serviceCount === 1 ? "" : "s"
    }`,
    userId,
    barbershopId: booking.barbershopId,
    receiptEmail: session.user.email,
  });

  await audit({
    userId,
    action: "BOOKING_CREATE",
    barbershopId: booking.barbershopId,
    targetType: "Booking",
    targetId: booking.id,
    metadata: {
      paymentId: payment.id,
      method: input.method,
      subtotal: fee.subtotalBRL,
      fee: fee.feeBRL,
      total: fee.totalBRL,
    },
  });

  revalidatePath("/bookings");
  revalidatePath(`/admin/${booking.barbershopId}/bookings`);

  return { payment: serializePayment(payment), clientSecret };
};

/**
 * Customer-facing booking cancellation. The refund depends on how close the
 * booking is, see `refundPolicy.ts`. Returns the tier so the UI can explain it.
 */
export const cancelBookingWithRefund = async (bookingId: string): Promise<CancelBookingResult> => {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) throw new UnauthorizedError();

  await rateLimit(`user:${session.user.id}:cancelBooking`, {
    max: 10,
    windowMs: 60_000,
  });

  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    include: { payment: true },
  });
  if (!booking) throw new Error("Reserva não encontrada.");
  if (booking.userId !== session.user.id) throw new UnauthorizedError();

  return cancelBookingAndSettle({
    booking,
    cancelledBy: "customer",
    actorId: session.user.id,
  });
};

/**
 * Owner action: mark a booking as no-show. The customer doesn't get a refund
 * — the full payment amount stays as a no-show fee.
 *
 * The booking row stays (with `noShow=true`) so the owner has a record. The
 * service slot is already in the past at this point so freeing it is moot.
 */
export const markBookingNoShow = async (bookingId: string) => {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) throw new UnauthorizedError();

  const booking = await db.booking.findUnique({
    where: { id: bookingId },
    include: { barbershop: { select: { ownerId: true } } },
  });
  if (!booking) throw new Error("Reserva não encontrada.");
  if (booking.barbershop.ownerId !== session.user.id) throw new UnauthorizedError();
  if (booking.date.getTime() > Date.now()) {
    throw new Error("Só é possível marcar no-show após o horário da reserva.");
  }

  await rateLimit(`user:${session.user.id}:markNoShow`, { max: 30, windowMs: 60_000 });

  await db.booking.update({
    where: { id: bookingId },
    data: { noShow: true },
  });

  revalidatePath(`/admin/${booking.barbershopId}/bookings`);
  revalidatePath("/bookings");

  await audit({
    userId: session.user.id,
    action: "BOOKING_CANCEL",
    barbershopId: booking.barbershopId,
    targetType: "Booking",
    targetId: bookingId,
    metadata: { noShow: true },
  });
};

/**
 * Owner-initiated refund (override). For exceptional cases — e.g. they want
 * to give a full refund despite the policy saying half. Refunds the full
 * remaining balance (subtotal + platform fee — owner is overriding policy,
 * so they eat the platform fee too if Stripe allows).
 *
 * Side effects: also cancels the linked Order (with restock) or deletes the
 * linked Booking (frees the slot). Without these, the owner-refunded order
 * would stay listed as CONFIRMED and confuse staff.
 */
export const refundPaymentByOwner = async (paymentId: string, reason?: string) => {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) throw new UnauthorizedError();

  const payment = await db.payment.findUnique({
    where: { id: paymentId },
    include: {
      barbershop: { select: { ownerId: true } },
      order: { include: { items: true } },
    },
  });
  if (!payment) throw new Error("Pagamento não encontrado.");
  if (payment.barbershop.ownerId !== session.user.id) throw new UnauthorizedError();
  if (payment.status !== "PAID" && payment.status !== "PARTIAL_REFUND") {
    throw new Error("Esse pagamento não pode ser estornado.");
  }
  if (!payment.externalId) throw new Error("Pagamento sem referência Stripe.");

  await rateLimit(`shop:${payment.barbershopId}:refund`, { max: 20, windowMs: 60_000 });

  // Refund whatever's left after partial refunds.
  const remainingCents =
    toStripeAmount(payment.amount.toString()) -
    toStripeAmount(payment.refundedAmount.toString());
  if (remainingCents <= 0) throw new Error("Já estornado integralmente.");

  await stripe.refunds.create(
    {
      payment_intent: payment.externalId,
      amount: remainingCents,
      reason: "requested_by_customer",
      metadata: { paymentId, ownerOverride: "true", reason: reason ?? "" },
    },
    { idempotencyKey: `owner-refund-${paymentId}` }
  );
  // Webhook handleChargeRefunded will flip Payment.status to REFUNDED.

  // Cancel the underlying Order (restock + status flip) so the owner doesn't
  // see a "CONFIRMED" order that was actually refunded. Conditional on status
  // != CANCELLED so a re-run is idempotent. For Bookings, we delete the row
  // to free the slot — same as the customer-initiated cancel flow.
  if (payment.order && payment.order.status !== "CANCELLED" && payment.order.status !== "COMPLETED") {
    await db.$transaction(async (tx) => {
      const flip = await tx.order.updateMany({
        where: { id: payment.orderId!, status: { not: "CANCELLED" } },
        data: { status: "CANCELLED" },
      });
      if (flip.count === 0) return;
      for (const item of payment.order!.items) {
        await tx.product.update({
          where: { id: item.productId },
          data: { stock: { increment: item.quantity } },
        });
      }
    });
  }
  if (payment.bookingId) {
    // Delete to free the slot. onDelete:SetNull on Payment.bookingId means
    // the Payment row stays for accounting.
    await db.booking.deleteMany({ where: { id: payment.bookingId } });
  }

  revalidatePath(`/admin/${payment.barbershopId}/orders`);
  revalidatePath(`/admin/${payment.barbershopId}/bookings`);
  revalidatePath("/orders");
  revalidatePath("/bookings");

  await audit({
    userId: session.user.id,
    action: payment.orderId ? "ORDER_CANCEL" : "BOOKING_CANCEL",
    barbershopId: payment.barbershopId,
    targetType: payment.orderId ? "Order" : "Booking",
    targetId: payment.orderId ?? payment.bookingId ?? "",
    metadata: { paymentId, ownerRefund: true, reason, refundedCents: remainingCents },
  });
};

