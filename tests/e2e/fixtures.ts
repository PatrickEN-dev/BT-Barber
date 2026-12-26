import { randomUUID } from "node:crypto";

import { test as base, expect, type BrowserContext, type Page } from "@playwright/test";

import { TERMS_VERSION } from "@/app/_lib/terms";

import { createShop, db, resetDatabase, type Shop } from "../support/db";
import { FakeStripe } from "../support/fake-stripe";
import { APP_URL, FAKE_STRIPE_PORT } from "./env";

/** Stripe.js runs in an iframe from Stripe. The card form itself isn't ours to test. */
const STRIPE_JS_STUB = `
  window.Stripe = () => {
    const element = { mount() {}, unmount() {}, destroy() {}, update() {}, on() {}, off() {} };
    const elements = { create: () => element, getElement: () => null, update() {}, on() {} };
    return {
      elements: () => elements,
      createToken() {}, createPaymentMethod() {}, confirmCardPayment() {},
      _registerWrapper() {}, registerAppInfo() {},
    };
  };`;

interface Fixtures {
  shop: Shop;
  /** Logs the browser in with a real NextAuth session, created in the database. */
  loginAs: (user: { id: string }, context?: BrowserContext) => Promise<void>;
}

interface WorkerFixtures {
  stripeApi: FakeStripe;
}

export const test = base.extend<Fixtures, WorkerFixtures>({
  stripeApi: [
    async ({}, use) => {
      const stripeApi = new FakeStripe();
      await stripeApi.start(FAKE_STRIPE_PORT);
      await use(stripeApi);
      await stripeApi.stop();
    },
    { scope: "worker" },
  ],

  page: async ({ page }, use) => {
    await page.route("https://js.stripe.com/**", (route) =>
      route.fulfill({ contentType: "text/javascript", body: STRIPE_JS_STUB })
    );
    await page.route("https://qr.stripe.com/**", (route) =>
      route.fulfill({ path: "public/images/01.png" })
    );
    await use(page);
  },

  shop: [
    async ({ stripeApi }, use) => {
      await resetDatabase();
      stripeApi.reset();
      const shop = await createShop();
      const imageUrl = "/images/01.png";
      await db.barbershop.updateMany({ data: { imageUrl } });
      await db.service.updateMany({ data: { imageUrl } });
      await use(shop);
    },
    { auto: true },
  ],

  loginAs: async ({ context }, use) => {
    await use(async (user, target = context) => {
      const sessionToken = randomUUID();
      const expires = new Date(Date.now() + 60 * 60 * 1000);
      await db.user.update({
        where: { id: user.id },
        data: { termsAcceptedAt: new Date(), termsVersion: TERMS_VERSION },
      });
      await db.session.create({ data: { sessionToken, userId: user.id, expires } });
      await target.addCookies([
        { name: "next-auth.session-token", value: sessionToken, url: APP_URL, httpOnly: true },
      ]);
    });
  },
});

export { db, expect };
export type { Page, Shop };

/** Delivers every event Stripe has queued to the running app. */
export const deliverWebhooks = async (stripeApi: FakeStripe) => {
  while (stripeApi.events.length > 0) {
    const { payload, signature } = FakeStripe.sign(stripeApi.events.shift()!);
    const response = await fetch(`${APP_URL}/api/webhooks/stripe`, {
      method: "POST",
      body: payload,
      headers: { "stripe-signature": signature },
    });
    expect(response.status).toBe(200);
  }
};

/**
 * 15:00 on the 15th of next month, in São Paulo (UTC-3 all year). The 15th is
 * never repeated in the calendar, unlike the days around the end of a month.
 */
export const BOOKING_DATE = (() => {
  const today = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 15, 18, 0));
})();

/** A paid booking, as the app leaves it after the webhook. */
export const createPaidBooking = async (shop: Shop, stripeApi: FakeStripe) => {
  const { id: externalId } = stripeApi.createPaidIntent(5250);
  return db.booking.create({
    data: {
      date: BOOKING_DATE,
      userId: shop.ana.id,
      barberId: shop.barber.id,
      barbershopId: shop.shop.id,
      services: { create: { serviceId: shop.haircut.id } },
      payment: {
        create: {
          externalId,
          amount: "52.50",
          subtotalAmount: "50.00",
          platformFeeAmount: "2.50",
          method: "PIX",
          status: "PAID",
          paidAt: new Date(),
          userId: shop.ana.id,
          barbershopId: shop.shop.id,
        },
      },
    },
  });
};
