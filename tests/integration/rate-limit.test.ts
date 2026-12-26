import { describe, expect, it } from "vitest";

import { rateLimit } from "@/app/_lib/rateLimit";

import { db } from "../support/db";

const limit = { max: 5, windowMs: 60_000 };

describe("rateLimit", () => {
  it("counts simultaneous requests without failing the ones within the limit", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => rateLimit("user:1:test", limit))
    );
    const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason.name] : []));

    expect(errors).toEqual(Array(3).fill("RateLimitExceededError"));
  });

  it("starts again when the window ends, and keeps a counter per key", async () => {
    for (let i = 0; i < 5; i++) await rateLimit("user:1:test", limit);
    await expect(rateLimit("user:1:test", limit)).rejects.toThrow("Muitas tentativas");
    await rateLimit("user:2:test", limit);

    await db.rateLimit.update({ where: { key: "user:1:test" }, data: { resetAt: new Date(0) } });
    await rateLimit("user:1:test", limit);
  });
});
