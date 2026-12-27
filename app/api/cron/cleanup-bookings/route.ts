import { NextResponse } from "next/server";

import { logError, logInfo } from "@/app/_lib/log";
import { closeOpenPayment, OPEN_STATUSES } from "@/app/_lib/payments/lifecycle";
import { db } from "@/app/_lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Cron endpoint that frees booking slots whose hold expired without payment.
 *
 * A booking is "held" while the customer goes through the checkout flow.
 * `holdUntil` is set to ~30 minutes after creation. If the user closes the
 * checkout dialog or the PIX QR expires, this endpoint deletes the booking
 * so the slot becomes available again.
 *
 * Auth: bearer token in `Authorization` header matching `CRON_SECRET`.
 *
 * Schedule: once a day via Vercel Cron (see `vercel.json`), because the Hobby
 * plan rejects any deploy with a more frequent cron. An abandoned slot can stay
 * taken until the next run. To free slots sooner, use the Pro plan or call this
 * endpoint from another scheduler.
 *
 * Vercel auto-injects `Authorization: Bearer ${CRON_SECRET}` on scheduled runs
 * when the env var is set, so the bearer check works out of the box.
 *
 * Manual trigger:
 *   curl -X POST -H "Authorization: Bearer $CRON_SECRET" \
 *     https://<host>/api/cron/cleanup-bookings
 */

/**
 * Grace period after holdUntil expires before we delete. Prevents a race
 * where:
 *   - User pays at the very edge of the 30-min PIX window.
 *   - Stripe processes the payment.
 *   - Cron runs in the same second and deletes the booking.
 *   - Webhook arrives a moment later trying to confirm a booking that no
 *     longer exists.
 *
 * 15 min is generous — Stripe webhooks usually arrive in <1s. With this grace
 * period, an abandoned slot can be freed ~45min after the booking creation
 * (30min holdUntil + 15min grace), on the next cron run.
 */
const GRACE_MS = 15 * 60 * 1000;

/** Each booking may need a Stripe call, so keep a run well under the function timeout. */
const BATCH_SIZE = 50;

export async function POST(req: Request) {
  const auth = req.headers.get("authorization");
  const expected = `Bearer ${process.env.CRON_SECRET}`;
  if (!process.env.CRON_SECRET || auth !== expected) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const cutoff = new Date(Date.now() - GRACE_MS);

  const expired = await db.booking.findMany({
    where: {
      holdUntil: { lt: cutoff },
      OR: [
        { payment: { is: null } },
        { payment: { status: { notIn: ["PAID", "PARTIAL_REFUND"] } } },
      ],
    },
    include: { payment: true },
    orderBy: { holdUntil: "asc" },
    take: BATCH_SIZE,
  });

  let deleted = 0;
  for (const booking of expired) {
    try {
      // An abandoned card form never fails or expires by itself: its payment
      // stays PENDING. Close it, so the slot can be freed and nobody can pay
      // for a booking that is gone.
      if (booking.payment && OPEN_STATUSES.includes(booking.payment.status)) {
        if ((await closeOpenPayment(booking.payment)) === "paid") continue;
      }
      // The customer may have come back and renewed the hold in the meantime.
      const { count } = await db.booking.deleteMany({
        where: { id: booking.id, holdUntil: { lt: cutoff } },
      });
      deleted += count;
    } catch (err) {
      // One bad booking must not keep the others blocked. Next run retries it.
      logError("cron-cleanup", err, { bookingId: booking.id });
    }
  }

  if (deleted > 0) {
    logInfo("cron-cleanup", "freed expired booking holds", { deleted });
  }

  return NextResponse.json({ deleted });
}

// Allow GET for ad-hoc invocation from a browser/curl in dev. Production
// crons should still POST.
export async function GET(req: Request) {
  return POST(req);
}
