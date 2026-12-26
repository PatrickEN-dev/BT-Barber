/**
 * Refund policy for paid bookings, as published in /cancelamento.
 *
 * Customer cancels:
 * - 24h or more before the booking: 100% of the subtotal
 * - from 2h up to 24h before: 50% of the subtotal, the shop keeps the rest
 * - less than 2h before, or no-show: nothing
 *
 * Shop cancels: 100% of the subtotal, whatever the time.
 *
 * The platform fee is never part of the refund.
 */
export const HOURS_BEFORE_FULL_REFUND = 24;
export const HOURS_BEFORE_HALF_REFUND = 2;

const HOUR_MS = 60 * 60 * 1000;

export type RefundTier = "FULL" | "HALF" | "NONE";
export type CancelledBy = "customer" | "shop";

export interface RefundDecision {
  tier: RefundTier;
  /** Part of the subtotal that goes back to the customer. */
  refundCents: number;
  /** Part of the subtotal that the shop keeps. */
  shopFeeCents: number;
}

export const computeRefund = ({
  subtotalCents,
  bookingDate,
  cancelledBy,
  now = new Date(),
}: {
  subtotalCents: number;
  bookingDate: Date;
  cancelledBy: CancelledBy;
  now?: Date;
}): RefundDecision => {
  const hoursUntil = (bookingDate.getTime() - now.getTime()) / HOUR_MS;

  if (cancelledBy === "shop" || hoursUntil >= HOURS_BEFORE_FULL_REFUND) {
    return { tier: "FULL", refundCents: subtotalCents, shopFeeCents: 0 };
  }
  if (hoursUntil >= HOURS_BEFORE_HALF_REFUND) {
    const refundCents = Math.floor(subtotalCents / 2);
    return { tier: "HALF", refundCents, shopFeeCents: subtotalCents - refundCents };
  }
  return { tier: "NONE", refundCents: 0, shopFeeCents: subtotalCents };
};
