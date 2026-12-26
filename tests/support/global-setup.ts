import { assertTestDatabase, TEST_DATABASE_URL } from "./env";
import { FakeStripe } from "./fake-stripe";

export default async function setup() {
  assertTestDatabase(TEST_DATABASE_URL);

  // The app reads these when its modules load, so they must exist before that.
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.DIRECT_URL = TEST_DATABASE_URL;
  process.env.STRIPE_SECRET_KEY = FakeStripe.SECRET_KEY;
  process.env.STRIPE_WEBHOOK_SECRET = FakeStripe.WEBHOOK_SECRET;
  process.env.CRON_SECRET = "test-cron-secret";
  process.env.PLATFORM_ADMIN_EMAILS = "admin@platform.test";
}
