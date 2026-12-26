# BT Barber

Multi-tenant SaaS for barbershops: customers book online, barbers manage their schedule, and owners run the shop.

**[Live demo](https://bt-barber.vercel.app/)** (the interface is in Portuguese)

## What it does

| Role | Features |
|---|---|
| Customer | Find a shop, pick a barber and services, book a time, buy products, pay by card or Pix |
| Barber | Own schedule, blocked times and client notes |
| Owner | Bookings, services, products, orders, payment status, refunds and payouts |

## Technical highlights

- **No double booking, enforced by the database.** Unique constraints on `(barberId, date)` and `(userId, date)` reject a conflicting booking even when two requests arrive together ([test](tests/integration/booking.test.ts)).
- **Payments that survive bad timing.** Card and Pix (Brazil's instant payments) through Stripe. Webhooks can arrive twice, late or out of order, and a customer can pay in the same second they cancel ([tests](tests/integration/webhook.test.ts)).
- **Booking holds.** A slot stays reserved while the customer pays, and a cron job releases the ones that expire.
- **Security.** Role-based access per shop, rate limits, an audit log and security headers.
- **Tested where it matters.** Payment, booking, stock and access rules run against a real PostgreSQL and a fake Stripe API on every pull request.
- **CI.** Lint, types, tests with a coverage floor, migrations from zero and build, plus a dependency audit.

## Stack

Next.js 15 (App Router, Server Actions) · TypeScript (strict) · PostgreSQL · Prisma 6 · NextAuth (Google) · Stripe · Tailwind CSS · shadcn/ui · Zustand · Zod · Vitest · Playwright

## Run it locally

Requires Node 20, pnpm and a PostgreSQL database.

```bash
pnpm install
cp .env.example .env          # fill in the database, Google OAuth and Stripe test keys
pnpm prisma migrate dev
pnpm prisma db seed           # sample shops and services
npx ts-node prisma/seed-barbers.ts
npx ts-node prisma/seed-products.ts
pnpm dev                      # http://localhost:3000
```

To receive Stripe webhooks locally:

```bash
stripe listen --forward-to localhost:3000/api/webhooks/stripe
```

## Tests

Requires Docker for the test database.

```bash
pnpm test:db         # starts PostgreSQL on port 5433 and applies the migrations
pnpm test            # unit and integration tests
pnpm test:coverage   # same, with the coverage floor used in CI

pnpm exec playwright install chromium   # once
pnpm test:e2e        # builds the app and tests it in a browser
```

| Layer | What it checks | How |
|---|---|---|
| Unit | Fees, refund policy, time slots | Pure functions, edge cases around each limit |
| Integration | Server actions, Stripe webhook, cleanup job | Real PostgreSQL and the real Stripe SDK, pointed at a [local fake of its API](tests/support/fake-stripe.ts) |
| End to end | Book and pay, cancel with a refund, owner panel | Playwright on the production build, desktop and mobile, with a real login session |

The fake Stripe follows the rules that matter for money: a paid intent can't be cancelled and a refund can't exceed the charge. It queues events instead of sending them, so each test decides when they arrive. Most tests then check one number: how much the customer is out of pocket.

## Project structure

```
app/
  (home)/        shop search and listing
  barbershop/    shop page, booking flow and store
  bookings/      customer bookings
  orders/        customer orders
  barber/        barber dashboard
  admin/         owner dashboard
  api/           auth, Stripe webhook and cron routes
  _actions/      shared server actions
  _lib/          database client, auth and helpers
    payments/    fees, refund policy, checkout and payment status rules
prisma/          schema, migrations and seeds
tests/           unit, integration and end-to-end tests
```

[`CLAUDE.md`](CLAUDE.md) documents the architecture and data model in detail.

## License

MIT
