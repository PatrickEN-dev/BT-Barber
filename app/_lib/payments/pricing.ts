import { toStripeAmount } from "@/app/_lib/stripe";

/**
 * Platform fee math. The shop's `platformFeePercent` is added on top of the
 * subtotal: the customer pays subtotal + fee, the shop earns the subtotal and
 * the platform keeps the fee.
 *
 * Everything is computed in cents to avoid floating-point drift.
 */
export interface FeeBreakdown {
  subtotalBRL: string;
  feeBRL: string;
  totalBRL: string;
  subtotalCents: number;
  feeCents: number;
  totalCents: number;
}

const toBRL = (cents: number) => (cents / 100).toFixed(2);

export const computeFee = (
  subtotalBRL: number | string,
  feePercent: number | string
): FeeBreakdown => {
  const subtotalCents = toStripeAmount(subtotalBRL);
  const feeCents = Math.round((subtotalCents * Number(feePercent)) / 100);
  const totalCents = subtotalCents + feeCents;
  return {
    subtotalCents,
    feeCents,
    totalCents,
    subtotalBRL: toBRL(subtotalCents),
    feeBRL: toBRL(feeCents),
    totalBRL: toBRL(totalCents),
  };
};
