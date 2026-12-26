import { afterAll, beforeEach, vi } from "vitest";

import { FakeStripe } from "./fake-stripe";
import { session } from "./session";

// Only the edges are replaced: who is logged in and the Next.js cache. The
// database is real, and the real Stripe SDK talks to a local fake of its API.
vi.mock("next-auth", () => ({ getServerSession: async () => session.current }));
vi.mock("@/app/_lib/auth", () => ({ authOptions: {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT ${url}`);
  },
}));
// `cache` only exists in the React build that Next.js bundles for the server.
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  cache: <T>(fn: T) => fn,
}));

export const stripeApi = new FakeStripe();

// Not in a hook: the app reads this when the test file imports it.
process.env.STRIPE_API_BASE = await stripeApi.start();

beforeEach(async () => {
  const { resetDatabase } = await import("./db");
  await resetDatabase();
  stripeApi.reset();
  session.current = null;
});

afterAll(() => stripeApi.stop());
