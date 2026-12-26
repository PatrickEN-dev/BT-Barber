import path from "node:path";
import { defineConfig } from "vitest/config";

const alias = { "@": path.resolve(__dirname) };

export default defineConfig({
  test: {
    // The integration files share one database. Vitest ignores this option
    // inside a project, so it has to be here.
    fileParallelism: false,
    coverage: {
      provider: "v8",
      // The code where a mistake costs money or a booking. The UI is covered
      // by the end-to-end tests.
      include: [
        "app/_actions/{order,payment,payout}.ts",
        "app/_lib/payments/**",
        "app/_lib/rateLimit.ts",
        "app/admin/_actions/bookings.ts",
        "app/api/{cron,webhooks}/**",
        "app/barber/_actions/bookings.ts",
        "app/barbershop/**/_actions/{saveBooking,getDayBookings}.ts",
        "app/barbershop/**/_helpers/**",
      ],
      reporter: ["text", "html", "json-summary"],
      thresholds: { lines: 80, branches: 75, functions: 75 },
    },
    projects: [
      {
        resolve: { alias },
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
          // Barbershops are in Brazil. CI runs in UTC.
          env: { TZ: "America/Sao_Paulo", STRIPE_SECRET_KEY: "sk_test_unit" },
        },
      },
      {
        resolve: { alias },
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          globalSetup: ["tests/support/global-setup.ts"],
          setupFiles: ["tests/support/setup-integration.ts"],
          // Same as the server in production.
          env: { TZ: "UTC" },
        },
      },
    ],
  },
});
