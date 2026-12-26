import { assertTestDatabase, TEST_DATABASE_URL } from "../support/env";
import { FakeStripe } from "../support/fake-stripe";

assertTestDatabase(TEST_DATABASE_URL);

export const APP_URL = "http://localhost:3100";
export const FAKE_STRIPE_PORT = 3101;

/** Everything the app needs. Set explicitly, so a local `.env` is never used. */
export const APP_ENV = {
  DATABASE_URL: TEST_DATABASE_URL,
  DIRECT_URL: TEST_DATABASE_URL,
  NEXTAUTH_URL: APP_URL,
  NEXTAUTH_SECRET: "test-secret",
  GOOGLE_CLIENT_ID: "test",
  GOOGLE_CLIENT_SECRET: "test",
  STRIPE_SECRET_KEY: FakeStripe.SECRET_KEY,
  STRIPE_WEBHOOK_SECRET: FakeStripe.WEBHOOK_SECRET,
  STRIPE_API_BASE: `http://127.0.0.1:${FAKE_STRIPE_PORT}`,
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY: "pk_test_fake",
  CRON_SECRET: "test-cron-secret",
};
