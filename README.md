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

- **No double booking, enforced by the database.** Unique constraints on `(barberId, date)` and `(userId, date)` reject a conflicting booking even when two requests arrive together.
- **Payments with Stripe.** Card and Pix (Brazil's instant payments), idempotent webhooks, partial refunds and a cancellation policy with time limits.
- **Booking holds.** A slot stays reserved while the customer pays, and a cron job releases the ones that expire.
- **Security.** Role-based access per shop, rate limits, an audit log and security headers.
- **CI.** Prisma schema validation, lint and build on every pull request, plus a dependency audit.

## Stack

Next.js 14 (App Router, Server Actions) · TypeScript (strict) · PostgreSQL · Prisma 6 · NextAuth (Google) · Stripe · Tailwind CSS · shadcn/ui · Zustand · Zod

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
prisma/          schema, migrations and seeds
```

[`CLAUDE.md`](CLAUDE.md) documents the architecture and data model in detail.

## License

MIT
