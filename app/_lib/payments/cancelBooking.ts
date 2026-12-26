import type { Booking, Payment } from "@prisma/client";
import { revalidatePath } from "next/cache";

import { audit } from "@/app/_lib/audit";
import { db } from "@/app/_lib/prisma";
import { stripe, toStripeAmount } from "@/app/_lib/stripe";

import { closeOpenPayment, OPEN_STATUSES } from "./lifecycle";
import { computeRefund, type CancelledBy, type RefundTier } from "./refundPolicy";

export interface CancelBookingResult {
  tier: RefundTier;
  refundedCents: number;
}

/**
 * Cancels a booking for the customer, the owner or the barber. The caller must
 * have checked that `actorId` may cancel it.
 *
 * The money is settled before the booking is deleted. If Stripe fails, nothing
 * is lost and the person can try again.
 */
export const cancelBookingAndSettle = async ({
  booking,
  cancelledBy,
  actorId,
}: {
  booking: Booking & { payment: Payment | null };
  cancelledBy: CancelledBy;
  actorId: string;
}): Promise<CancelBookingResult> => {
  let payment = booking.payment;

  if (payment && OPEN_STATUSES.includes(payment.status)) {
    const outcome = await closeOpenPayment(payment);
    // The customer paid while the cancellation was running: refund by the policy.
    if (outcome === "paid") {
      payment = await db.payment.findUniqueOrThrow({ where: { id: payment.id } });
    }
  }

  const result: CancelBookingResult = { tier: "FULL", refundedCents: 0 };
  let shopFeeCents = 0;

  if (payment?.externalId && (payment.status === "PAID" || payment.status === "PARTIAL_REFUND")) {
    const decision = computeRefund({
      subtotalCents: toStripeAmount(payment.subtotalAmount.toString()),
      bookingDate: booking.date,
      cancelledBy,
    });
    const alreadyRefunded = toStripeAmount(payment.refundedAmount.toString());
    result.tier = decision.tier;
    result.refundedCents = Math.max(0, decision.refundCents - alreadyRefunded);
    shopFeeCents = decision.shopFeeCents;

    if (result.refundedCents > 0) {
      await stripe.refunds.create(
        {
          payment_intent: payment.externalId,
          amount: result.refundedCents,
          reason: "requested_by_customer",
          metadata: { bookingId: booking.id, tier: decision.tier, cancelledBy },
        },
        // One key per booking: a double click, or the customer and the shop
        // cancelling together, can't refund twice.
        { idempotencyKey: `booking-cancel-${booking.id}` }
      );
      // The charge.refunded webhook updates the Payment row.
    }
  }

  await db.booking.deleteMany({ where: { id: booking.id } });

  revalidatePath("/");
  revalidatePath("/bookings");
  revalidatePath(`/admin/${booking.barbershopId}/bookings`);
  revalidatePath(`/admin/${booking.barbershopId}/dashboard`);
  revalidatePath(`/barber/${booking.barbershopId}/bookings`);
  revalidatePath(`/barber/${booking.barbershopId}/dashboard`);

  await audit({
    userId: actorId,
    action: "BOOKING_CANCEL",
    barbershopId: booking.barbershopId,
    targetType: "Booking",
    targetId: booking.id,
    metadata: {
      cancelledBy,
      tier: result.tier,
      refundedCents: result.refundedCents,
      shopFeeCents,
    },
  });

  return result;
};
