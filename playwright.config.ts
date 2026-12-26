import { defineConfig, devices } from "@playwright/test";

import { APP_ENV, APP_URL } from "./tests/e2e/env";

// The tests use the same database as the app, through the same Prisma client.
Object.assign(process.env, APP_ENV);

export default defineConfig({
  testDir: "./tests/e2e",
  // The tests share one database and one fake Stripe.
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: APP_URL,
    locale: "pt-BR",
    // Customers are in Brazil. The server below runs in UTC, like production.
    timezoneId: "America/Sao_Paulo",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  // The app has a different layout below 1024px.
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "mobile", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    command: `pnpm build && pnpm start --port ${new URL(APP_URL).port}`,
    url: `${APP_URL}/termos`,
    env: { ...APP_ENV, TZ: "UTC" },
    timeout: 240_000,
    reuseExistingServer: false,
  },
});
