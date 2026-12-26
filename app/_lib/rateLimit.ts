import { db } from "./prisma";

export class RateLimitExceededError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super(
      `Muitas tentativas. Tente novamente em ${retryAfterSeconds} segundo${
        retryAfterSeconds === 1 ? "" : "s"
      }.`
    );
    this.name = "RateLimitExceededError";
  }
}

interface RateLimitOptions {
  /** Max requests within the window. */
  max: number;
  /** Window duration in milliseconds. */
  windowMs: number;
}

/**
 * Postgres-backed rate limiter. The check and the count happen in one
 * statement, so requests that arrive together are all counted and none fails
 * because of the others.
 *
 * Usage inside a server action:
 *   await rateLimit(`user:${userId}:createOrder`, { max: 10, windowMs: 60_000 });
 *
 * Throws `RateLimitExceededError` when the budget is exhausted. The action
 * caller is responsible for surfacing the error (we let it bubble — the toast
 * UX in the client catches `error.message`).
 *
 * Why Postgres and not in-memory: the app runs on Vercel serverless and
 * in-memory state doesn't survive across instances. Why not Upstash/Redis:
 * adding another infra dep wasn't worth it for the current scale.
 */
export const rateLimit = async (
  key: string,
  { max, windowMs }: RateLimitOptions
): Promise<void> => {
  const now = new Date();
  // `resetAt` is a timestamp without time zone, in UTC. Text avoids a
  // conversion through the time zone of the database session.
  const nowUtc = now.toISOString();
  const resetUtc = new Date(now.getTime() + windowMs).toISOString();

  const [{ count, resetAt }] = await db.$queryRaw<{ count: number; resetAt: Date }[]>`
    INSERT INTO "RateLimit" AS r ("key", "count", "resetAt")
    VALUES (${key}, 1, CAST(${resetUtc}::text AS timestamp))
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE
        WHEN r."resetAt" < CAST(${nowUtc}::text AS timestamp) THEN 1
        ELSE r."count" + 1
      END,
      "resetAt" = CASE
        WHEN r."resetAt" < CAST(${nowUtc}::text AS timestamp) THEN EXCLUDED."resetAt"
        ELSE r."resetAt"
      END
    RETURNING "count", "resetAt"`;

  if (count > max) {
    throw new RateLimitExceededError(
      Math.max(1, Math.ceil((resetAt.getTime() - now.getTime()) / 1000))
    );
  }
};

/**
 * Best-effort cleanup. Called occasionally — not a hot path. Stale keys also
 * get reset naturally on the next call, so this is just to keep the table
 * small.
 */
export const cleanupExpiredRateLimits = async () => {
  await db.rateLimit.deleteMany({ where: { resetAt: { lt: new Date() } } });
};
