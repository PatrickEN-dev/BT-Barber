import { Prisma, type Payment, type PaymentMethod } from "@prisma/client";

import { logError } from "@/app/_lib/log";
import { db } from "@/app/_lib/prisma";
import { stripe } from "@/app/_lib/stripe";

import { AlreadyPaidError, CheckoutConflictError } from "./errors";
import { closeOpenPayment, markPaymentPaid, OPEN_STATUSES, SETTLED_STATUSES } from "./lifecycle";
import type { FeeBreakdown } from "./pricing";

const PIX_EXPIRATION_SECONDS = 30 * 60;

interface OpenCheckoutInput {
  target: { kind: "booking"; id: string } | { kind: "order"; id: string };
  /** The payment row the target already has, if any. */
  existing: Payment | null;
  method: PaymentMethod;
  fee: FeeBreakdown;
  description: string;
  userId: string;
  barbershopId: string;
  receiptEmail?: string | null;
}

export interface OpenCheckoutResult {
  payment: Payment;
  /** Used by the card form (Stripe Elements). */
  clientSecret?: string;
}

/**
 * Opens a Stripe PaymentIntent for a booking or an order.
 *
 * Each target has one Payment row and at most one intent that can be paid.
 * Without that rule, a customer who generates a Pix, looks at the card tab and
 * then pays the Pix would be paying an intent that no row points to any more.
 */
export const openCheckout = async (input: OpenCheckoutInput): Promise<OpenCheckoutResult> => {
  const { target, existing, method, fee } = input;

  if (existing && SETTLED_STATUSES.includes(existing.status)) {
    throw new AlreadyPaidError(target.kind);
  }

  if (existing && OPEN_STATUSES.includes(existing.status)) {
    const reused = await reuseIntent(existing, input);
    if (reused) return reused;
    if ((await closeOpenPayment(existing)) === "paid") throw new AlreadyPaidError(target.kind);
  }

  const intent = await stripe.paymentIntents.create({
    amount: fee.totalCents,
    currency: "brl",
    description: input.description,
    payment_method_types: method === "PIX" ? ["pix"] : ["card"],
    // Stripe emails the receipt to this address.
    ...(input.receiptEmail ? { receipt_email: input.receiptEmail } : {}),
    metadata: {
      [target.kind === "booking" ? "bookingId" : "orderId"]: target.id,
      barbershopId: input.barbershopId,
      userId: input.userId,
      kind: target.kind,
    },
    ...(method === "PIX"
      ? {
          payment_method_data: { type: "pix" as const },
          confirm: true,
          payment_method_options: { pix: { expires_after_seconds: PIX_EXPIRATION_SECONDS } },
        }
      : {}),
  });

  const pix =
    intent.next_action?.type === "pix_display_qr_code"
      ? intent.next_action.pix_display_qr_code
      : null;

  const data = {
    externalId: intent.id,
    amount: fee.totalBRL,
    subtotalAmount: fee.subtotalBRL,
    platformFeeAmount: fee.feeBRL,
    method,
    status: "PENDING" as const,
    qrCodeImage: pix?.image_url_png ?? null,
    qrCodeText: pix?.data ?? null,
    expiresAt: pix?.expires_at != null ? new Date(pix.expires_at * 1000) : null,
    paidAt: null,
    failedAt: null,
    failureReason: null,
  };

  try {
    const payment = existing
      ? await replaceIntent(existing, data)
      : await db.payment.create({
          data: {
            ...data,
            currency: "BRL",
            ...(target.kind === "booking" ? { bookingId: target.id } : { orderId: target.id }),
            userId: input.userId,
            barbershopId: input.barbershopId,
          },
        });
    return { payment, clientSecret: intent.client_secret ?? undefined };
  } catch (err) {
    // No row points to this intent, so it must not stay payable.
    await stripe.paymentIntents
      .cancel(intent.id)
      .catch((e) => logError("payment", e, { phase: "cancel-unused-intent", intentId: intent.id }));
    const lostRace = err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
    throw lostRace ? new CheckoutConflictError() : err;
  }
};

/** Reopening the dialog shows the same Pix or card form instead of creating another one. */
const reuseIntent = async (
  existing: Payment,
  { method, fee, target }: OpenCheckoutInput
): Promise<OpenCheckoutResult | null> => {
  const stillValid = !existing.expiresAt || existing.expiresAt > new Date();
  const reusable =
    existing.status === "PENDING" &&
    existing.method === method &&
    existing.amount.equals(fee.totalBRL) &&
    stillValid;
  if (!reusable || !existing.externalId) return null;

  const intent = await stripe.paymentIntents.retrieve(existing.externalId);
  if (intent.status === "succeeded") {
    await markPaymentPaid(existing.id, intent.latest_charge?.toString());
    throw new AlreadyPaidError(target.kind);
  }
  if (intent.status === "canceled") return null;
  return { payment: existing, clientSecret: intent.client_secret ?? undefined };
};

/** Points the row to the new intent, unless another request already changed it. */
const replaceIntent = async (
  existing: Payment,
  data: Prisma.PaymentUpdateManyMutationInput
): Promise<Payment> => {
  const { count } = await db.payment.updateMany({
    where: {
      id: existing.id,
      externalId: existing.externalId,
      status: { notIn: SETTLED_STATUSES },
    },
    data,
  });
  if (count === 0) throw new CheckoutConflictError();
  return db.payment.findUniqueOrThrow({ where: { id: existing.id } });
};
