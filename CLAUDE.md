# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

Package manager: **pnpm** (see `pnpm-lock.yaml`). UI strings are in **Portuguese (pt-BR)**.

```bash
pnpm install                # installs deps; postinstall runs `prisma generate`
pnpm dev                    # next dev on :3000
pnpm build                  # next build
pnpm start                  # next start
pnpm lint                   # next lint (eslint-config-next)
pnpm typecheck              # tsc --noEmit

# Tests
pnpm test:db                # starts the test Postgres (Docker, port 5433) and applies the migrations
pnpm test                   # unit + integration
pnpm test:unit              # unit only, needs no database
pnpm test:coverage          # what CI runs
pnpm test:e2e               # Playwright: builds the app, starts it on :3100 and tests desktop + mobile

# Prisma / DB
pnpm prisma migrate dev               # create/apply a migration locally
pnpm prisma generate                  # regenerate the client (also runs via `prepare` script)
pnpm prisma db seed                   # runs prisma/seed.ts (10 shops + 60 services)
npx ts-node prisma/seed-barbers.ts    # seeds 3 barbers per shop, idempotent (skips shops that already have barbers)
npx ts-node prisma/seed-products.ts            # seeds 11 products per shop, idempotent (skips shops that already have products)
npx ts-node prisma/seed-products.ts --reset    # wipes OrderItem + Order + Product first, then re-seeds
pnpm prisma studio                    # GUI for the DB
```

### Tests

- `tests/unit/` — pure rules: fees, refund policy, time slots. Runs in the `America/Sao_Paulo` time zone.
- `tests/integration/` — server actions, the Stripe webhook and the cron against a **real Postgres**, in UTC like production. Only the session and the Next.js cache are mocked.
- `tests/support/fake-stripe.ts` — an in-memory Stripe on a local port. The real SDK talks to it through `STRIPE_API_BASE` (ignored with a live key). Events are queued, so a test chooses when and in which order they arrive (`deliver`, `deliverAll`).
- `tests/e2e/` — Playwright on the production build. `loginAs` creates a real NextAuth session in the database and sets its cookie; there is no login bypass in the app. The fake Stripe runs inside the test process on port 3101, and Stripe.js is stubbed. One worker, because the database is shared.
- `tests/integration/panel-access.test.ts` calls every action in `app/admin/_actions` and `app/barber/_actions` as the wrong person. A new action there needs a line in its `PANELS` table, or the test fails.
- The integration and end-to-end tests wipe every table, so they refuse a database whose name doesn't end in `_test`. They never read `DATABASE_URL` from `.env`.
- A change to payments, bookings, stock or access control needs a test. Prefer asserting on the outcome (`stripeApi.customerBalance`, rows in the database) over which functions were called.

## Architecture

**Stack:** Next.js 15 App Router (RSC) + TypeScript (strict) + Tailwind + shadcn/ui (Radix) + Prisma 6 + PostgreSQL + NextAuth (Google) + Zustand (with `persist` middleware) + react-hook-form/Zod + sonner + next-themes + Sora font.

**Path alias:** `@/*` → repo root, so imports look like `@/app/_lib/auth`, `@/app/_components/ui/button`. shadcn `components.json` aliases components to `@/app/_components` and utils to `@/app/_lib/utils`.

### App Router layout conventions

Everything lives under `app/`. The codebase uses two folder conventions to keep route segments separate from co-located code:

- **Route groups** in parentheses, e.g. `app/(home)/` — URL is `/`, but groups its own `_components` and `_actions`.
- **Private folders** prefixed with `_` (Next ignores them in routing) used to co-locate code with the route or globally:
  - `app/_actions/` — global server actions (`"use server"`): `barberShop`, `booking`, `order`, `product`, `user`. Errors live in `_errors.ts` (a non-`"use server"` file — server-action files cannot export classes).
  - `app/_components/` — shared components, including `ui/` (shadcn primitives), `desktop/` (desktop-only shells like `DesktopTopNav`), `errors/`, `orders/`, and `skeletons/`.
  - `app/_lib/` — `prisma.ts` (singleton `db` client cached on `global` in dev), `auth.ts` (NextAuth `authOptions`), `utils.ts` (`cn` helper), `serializers.ts` (Decimal → string serializers).
  - `app/_providers/` — `auth.tsx` (SessionProvider), `loading.tsx` (LoadingContext + `useLoading`), `theme.tsx` (next-themes wrapper).
  - `app/_stores/` — Zustand stores that need to be shared across multiple routes (currently `cart.ts` for the shop feature).
  - `app/_hooks/`, `app/_utils/`, `app/_types/` — cross-cutting helpers and global type declarations (see `_types/_globals/*.d.ts`).
  - Routes also nest their own `_components`, `_actions`, `_hooks`, `_helpers` (e.g. `app/barbershop/[id]/_components/_BookingMenu/_hooks/`). Prefer co-locating new code at the deepest scope where it's used, and only promote it upward when reused.

Each route segment provides `loading.tsx` and `error.tsx`.

`params` and `searchParams` are Promises since Next 15: `await` them in pages and layouts.

### Data layer

- `prisma/schema.prisma` defines `User`, `Barbershop`, `Service`, `Booking`, `BookingService`, `Barber`, `BarberBlock`, `BarberClientNote`, `Product`, `Order`, `OrderItem`. **Hard delete only** — `deletedAt` columns were removed (the column existed but no query honored it; foot-gun). Use `db.X.delete(...)` and trust `onDelete` cascades.
- **Enums:** `UserRole` (CUSTOMER | OWNER | BARBER), `Theme` (LIGHT | DARK | SYSTEM), `ProductCategory` (DRINK | HAIR_CARE | BEARD_CARE | ACCESSORY | OTHER), `OrderStatus` (PENDING | CONFIRMED | READY | COMPLETED | CANCELLED).
- **Booking is normalized**: `Booking` has `(userId, barbershopId, barberId, date)`, **without `serviceId`**. The services for a booking live in `BookingService` (junction table, `1 Booking → N services`). One physical reservation = one `Booking` row + N `BookingService` rows. Cancelling a `Booking` cascades into its services.
- **Two unique constraints on `Booking`** prevent double-booking by constraint (not by client check):
  - `@@unique([barberId, date])` — same barber can't be booked twice at the same instant.
  - `@@unique([userId, date])` — same client can't be in two places at once (different barbers, same time). Also covers the unique index that `(userId, date)` lookups would have used anyway.
  Both raise `P2002`. `saveBooking` catches `Prisma.PrismaClientKnownRequestError` with code `P2002` and rethrows `BookingSlotTakenError` (defined in `app/barbershop/[id]/_actions/_errors.ts`, not in the action file — `"use server"` files cannot export classes).
- `Booking.barberId` is **NOT NULL** — the booking flow always picks a barber. There are no legacy `null` rows after the normalization migration.
- `Barber` ↔ `Service` is M:N via the implicit `_BarberServices` join table — a barber only does the services they're connected to. The booking flow filters services by the selected barber's offerings; do not assume all services are bookable with all barbers.
- **FK onDelete behavior** is explicit on every relation we created/edited:
  - `Booking.user` → `Cascade`, `Booking.barber` → `Cascade`, `Booking.barbershop` → `Restrict`
  - `Service.barbershop` → `Cascade`, `Barber.barbershop` → `Cascade`
  - `BookingService.booking` → `Cascade`, `BookingService.service` → `Restrict`
  - `Barbershop.owner` → `SetNull`
  - `Product.barbershop` → `Cascade`
  - `Order.user` → `Cascade`, `Order.barbershop` → `Restrict`
  - `OrderItem.order` → `Cascade`, `OrderItem.product` → `Restrict` (preserves order history; deleting a referenced product does soft-delete instead — see `deleteProduct` in `_actions/product.ts`)
- **Indexes**: every FK we query has an index — `Booking(barbershopId, date)`, `Product(barbershopId)`, `Product(barbershopId, active)`, `Product(barbershopId, category)`, `Order(userId)`, `Order(barbershopId, status)`, `Order(barbershopId, createdAt)`, plus single-column indexes on `Service.barbershopId`, `Barber.barbershopId`, `Account.userId`, `Session.userId`, `Barbershop.ownerId`, `BookingService.serviceId`, `OrderItem.orderId`, `OrderItem.productId`. The unique constraints `(barberId, date)` and `(userId, date)` on `Booking` double as indexes for the lookups Prisma actually does. Postgres does not auto-index FKs; declare them in the schema.
- The Postgres datasource expects both `DATABASE_URL` and `DIRECT_URL` (Supabase pooler pattern).
- Always import the Prisma client from `@/app/_lib/prisma` (`import { db } from ...`). Do **not** instantiate `new PrismaClient()` directly — the file caches a single instance on `globalThis` to avoid connection storms in dev.
- Mutations live in server actions (`"use server"` at top of the file). After writes, call `revalidatePath(...)` for affected routes — see `app/_actions/booking.ts`, `app/_actions/order.ts` and `app/_actions/product.ts` for the pattern. **Server-action files can only export async functions** — non-function exports (classes, types-as-values, etc.) belong in sibling non-`"use server"` files (see `app/_actions/_errors.ts`).
- **Seeds:**
  - `prisma/seed.ts` creates 10 `Barbershop` + 60 `Service` (6 per shop).
  - `prisma/seed-barbers.ts` adds 3 `Barber` per shop with random rating + 3–5 connected services. Idempotent (skips shops that already have barbers).
  - `prisma/seed-products.ts` adds 11 `Product` per shop (4 drinks + 4 hair-care + 2 beard-care + 1 accessory) with verified Wikimedia Commons image URLs. Idempotent skip by default; pass `--reset` to wipe `OrderItem` + `Order` + `Product` and re-create. Run only after `seed.ts`.
  - None of the seeds create users, owners, sessions, or bookings.

### Security posture

This is a SaaS handling user PII, bookings and orders. The threat model + invariants:

**1. Server actions are the only mutation surface.** No public REST endpoints (other than NextAuth). Every server action that mutates state must:

- Check `getServerSession(authOptions)` first (or use one of the `require*` helpers).
- Validate ownership of the target resource — never trust an `id` parameter at face value. Either:
  - Use a scoped `where` clause that includes the owner constraint atomically (e.g. `db.booking.deleteMany({ where: { id, userId: session.user.id } })` and check `result.count`), or
  - Read the resource first, compare the FK to `session.user.id` (or shop ownership), and throw `UnauthorizedError` if mismatched.
- Throw `UnauthorizedError` (not return silently) on auth failures, so the client gets a consistent error and the action never silently no-ops.

**2. IDOR review checklist for new actions:**

- Reads that take `userId`/`shopId`/`barbershopId` as a param: enforce that param matches the session's user/owned-shop. Don't trust the caller — server actions are POST endpoints exposed to the network and can be hit directly with arbitrary JSON.
- Existing patterns to copy:
  - User-scoped reads (e.g. `findConfirmedBookings`, `findUserOrders`): `requireOwnUserId(userId)` style — fetch session, fail if `session.user.id !== userId`.
  - Shop-scoped reads (e.g. `findShopOrders`): inline `db.barbershop.findFirst({ where: { id, ownerId } })` ownership check, OR call `requireShopAccess(shopId)` from `app/admin/_utils/requireOwner.ts` (cached per request).
  - Single-resource mutations (cancel, update, delete): scope the `where` clause atomically and check the affected row count when possible (see the stock update in `createOrder`).

**3. Input validation lives in the server action**, not in the client form. Validate length, type, ranges, and **URL protocol** (`http:`/`https:` only) for any user-supplied URL — owners paste image URLs and `javascript:`/`data:` URIs would otherwise reach `<Image>`.

**4. Database isolation (Supabase + Prisma).** The app connects via Prisma using the `postgres` superuser role (the pooler URLs in `DATABASE_URL`/`DIRECT_URL`), which **bypasses RLS by design**. Defense-in-depth comes from:

- All public tables have RLS **enabled** but **no policies**, so direct access through Supabase REST API with `anon`/`authenticated` roles is **deny-all**. The `rls_auto_enable()` event trigger keeps this invariant when new tables are created. (Don't disable RLS on tables — even if Prisma bypasses it, RLS is what makes leaking the anon key non-fatal.)
- `EXECUTE` on `public.rls_auto_enable()` is granted only to `postgres` and `service_role`, not to `anon`/`authenticated`.
- All authorization decisions therefore live **in application code** (server actions). Adding RLS policies in the future is fine, but do not rely on RLS as the sole gate — Prisma still uses the bypass role.

**5. Security headers** (`next.config.mjs`): `Content-Security-Policy` (allow-list for Supabase/Google/Wikimedia/Unsplash/etc, `frame-ancestors 'none'`, `object-src 'none'`, with `'unsafe-inline'` for scripts/styles because Next inline boot + Tailwind), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Strict-Transport-Security` for two years, `Permissions-Policy` denying camera/microphone/geolocation/interest-cohort, `X-XSS-Protection`, `poweredByHeader: false`. CSP allows `'unsafe-eval'` in dev only (Next HMR). Tightening CSP further means switching to nonces via `middleware.ts` and removing `'unsafe-inline'` — that's a future hardening pass.

**6. Audit log** (`app/_lib/audit.ts` + `AuditLog` table). Mutations write a fire-and-forget audit record with `userId`, `action`, optional `barbershopId` + `targetType` + `targetId` + `metadata`. Helper **never throws** (audit failures are logged but don't break the action). Currently instrumented on: `BOOKING_CREATE`/`CANCEL`, `ORDER_CREATE`/`STATUS_UPDATE`/`CANCEL`, `PRODUCT_CREATE`/`UPDATE`/`TOGGLE_ACTIVE`/`DELETE`, `SHOP_SETTINGS_UPDATE`, `SERVICE_CREATE`/`UPDATE`/`DELETE`. Read via Prisma Studio for now (no admin UI yet).

**7. Rate limiting** (`app/_lib/rateLimit.ts` + `RateLimit` table). Postgres-backed (no Redis dep) — one atomic `INSERT ... ON CONFLICT` per call, fixed window per `key`. Throws `RateLimitExceededError` (extends Error) when budget exhausted; the message includes `retryAfterSeconds`. Apply with `await rateLimit(key, { max, windowMs })`. Conventions:
  - User-scoped key: `user:${session.user.id}:actionName`. Current limits: `cancelBooking` 10/min, `cancelOrder` 20/min, `createOrder` 15/min, `saveBooking` 10/min, `updateOrderStatus` 60/min (admin can do bulk).
  - Shop-scoped key: `shop:${shopId}:productMutate` 30/min (covers create/update/toggle/delete combined), `shop:${shopId}:serviceMutate` 30/min, `shop:${shopId}:settings` 10/min.
  - The `RateLimit` table grows over time — `cleanupExpiredRateLimits()` is exposed for occasional batch cleanup; call from a cron when traffic justifies it.

**8. Threats explicitly out of scope (documented gaps):**
  - No admin UI for the audit log yet (read via Prisma Studio).
  - No CSP nonces — `'unsafe-inline'` is allowed for scripts/styles. Tightening to nonces is the next CSP iteration.
  - User-pasted product image URLs are validated for `http(s)://` protocol but not for actual image content-type. We use `<Image unoptimized>` so no server-side proxy fetch happens; the click target is always the parent `<Link>`, so phishing surface is small but non-zero. Long-term mitigation: switch product images to UploadThing-hosted uploads (utfs.io already whitelisted).

### Payments (Stripe) + monetization (platform fee)

Both `Order` (lojinha) and `Booking` (serviço) support online payment via **PIX** or **Cartão**, processed by **Stripe Brazil** (BRL settlement). The platform uses a **single Stripe account model** — money lands in BT-Barber's account, owner gets paid out-of-band via PIX/TED. Stripe Connect (split payments per shop) is the next step when scaling.

**Monetization: transparent platform fee.** When a customer pays online:
- `subtotal` = price of services/products (what the barbershop earns)
- `platformFeeAmount` = `subtotal × Barbershop.platformFeePercent / 100` (default **5%**)
- `total` (= `Payment.amount`) = `subtotal + platformFeeAmount` — what the customer is charged
- Customer sees the breakdown in `<CheckoutDialog>` ("Subtotal R$ 50 + Taxa de serviço R$ 2,50 = Total R$ 52,50"). Transparent by design — different from Uber/iFood (hidden fee taken from the merchant) and matching AirBnB-style booking fees.
- `platformFeeAmount` is **always retained** by the platform, even on cancellation/refund. Customer paid for the platform's transaction service, we keep that work even if the rest is refunded.
- `Barbershop.platformFeePercent` is `Decimal(5,2)`. Default 5.00 globally; override per shop manually via Prisma Studio. Don't expose to shop owners — it's a platform-level decision.

**Schema** ([prisma/schema.prisma](prisma/schema.prisma)):
- `Payment` model — 1:1 with either `Booking` or `Order` (XOR via two unique nullable FKs). Fields: `amount` (= total), `subtotalAmount` (shop's cut), `platformFeeAmount` (platform's cut), `refundedAmount` (running total of refunds), `externalId` (Stripe `payment_intent_id`), `method` (PIX|CARD), `status` (PENDING|PAID|FAILED|EXPIRED|REFUNDED|PARTIAL_REFUND|CANCELED), QR fields for PIX.
- `Booking.holdUntil` — set to `now + 30min` on `saveBooking`. Slot is "held" while customer goes through checkout. If payment confirms, webhook clears `holdUntil`. If user abandons, the cleanup cron deletes the booking and frees the slot.
- `WebhookEvent` table — idempotency log keyed on Stripe `event.id`. Webhook handler attempts to insert before processing; if duplicate (P2002), skips silently.
- `Payout` model — record of out-of-band PIX/TED transfers from platform to shop. Single-account model bookkeeping.

**Server actions** ([app/_actions/payment.ts](app/_actions/payment.ts), [app/_actions/payout.ts](app/_actions/payout.ts)):
- `quoteCheckoutFee({kind, targetId})` — returns `{ subtotalBRL, feeBRL, totalBRL }` for the UI to display before the user clicks pay. No DB writes; no Stripe call.
- `createOrderCheckout({orderId, method})` / `createBookingCheckout({bookingId, method})` — thin wrappers over `openCheckout` ([app/_lib/payments/checkout.ts](app/_lib/payments/checkout.ts)): creates a Stripe `PaymentIntent` for `total` (= subtotal + fee) and persists the Payment row. **Invariant: at most one payable intent per booking/order.** Reopening the dialog reuses the intent; switching method, changing the amount or an expired Pix closes the old one first.
- `getPaymentStatus(paymentId)` — polling fallback in case the webhook is slow. Asks Stripe and applies the same transition as the webhook.
- `cancelBookingWithRefund(bookingId)` — customer-facing booking cancel. Refund tier applies to **subtotal only**: `≥24h before → 100%` / `2–24h → 50% (other 50% retained by shop as cancellation fee)` / `<2h → 0% (full subtotal kept by shop)`. **Platform fee is always retained**. Issues partial Stripe refund with `amount: refundCents`; webhook flips Payment to REFUNDED/PARTIAL_REFUND.
- `cancelShopBooking` / `cancelBarberBooking` — the shop cancels: always 100% of the subtotal back, only before the booking time. All three share `cancelBookingAndSettle` ([app/_lib/payments/cancelBooking.ts](app/_lib/payments/cancelBooking.ts)), which closes or refunds the payment **before** deleting the booking.
- `markBookingNoShow(bookingId)` — owner-only, post-booking-time. Sets `Booking.noShow = true`, retains 100% of payment as no-show fee.
- `refundPaymentByOwner(paymentId)` — manual override for owners; refunds whatever's left after partial refunds.
- `getShopBalance(shopId)` — owner-facing aggregation: `pendingBRL` = `totalEarned - totalPaidOut`. Used by `/admin/[shopId]/payouts` page.
- `recordPayout({barbershopId, amountBRL, notes})` — records an out-of-band transfer from platform to shop. **Platform-admin only** — gated via `requirePlatformAdmin()` ([app/_lib/platformAdmin.ts](app/_lib/platformAdmin.ts)) which checks the session email against the `PLATFORM_ADMIN_EMAILS` allowlist (comma-separated env var). Shop owners must NOT be allowed to record their own payouts (would let them zero out their pending balance without ever receiving a transfer).

**Webhook** ([app/api/webhooks/stripe/route.ts](app/api/webhooks/stripe/route.ts)):
- Endpoint: `/api/webhooks/stripe`. Verifies HMAC signature with `STRIPE_WEBHOOK_SECRET`.
- **Idempotent two ways**: dedup by `event.id` via `WebhookEvent` insert (returns early on P2002), AND `Payment.status` only changes through [app/_lib/payments/lifecycle.ts](app/_lib/payments/lifecycle.ts), which allows forward transitions only. Stripe doesn't guarantee event order, so never write `status` directly.
- On handler error, deletes the dedup row so Stripe's retry can re-process.
- Handles `payment_intent.succeeded`, `payment_intent.payment_failed`, `payment_intent.canceled`, `charge.refunded`.
- On `payment_intent.succeeded` for an Order, automatically transitions `Order.status` from PENDING → CONFIRMED.
- On `payment_intent.succeeded` for a Booking, clears `holdUntil` (booking is now permanent).
- On `payment_intent.succeeded` for a booking or order that is already gone, refunds everything, platform fee included.
- `payment_intent.payment_failed` is also how Stripe reports an **expired Pix**: the order is cancelled and its stock returned. A declined card keeps the order, since it can be tried again.
- Dev: run `stripe listen --forward-to localhost:3000/api/webhooks/stripe` — the CLI prints the `whsec_*` secret to put in `STRIPE_WEBHOOK_SECRET`.

**Hold cleanup** ([app/api/cron/cleanup-bookings/route.ts](app/api/cron/cleanup-bookings/route.ts)):
- Frees bookings whose hold ended 15+ minutes ago without a confirmed payment. Closes the open PaymentIntent first (an abandoned card form stays PENDING forever).
- Auth: `Authorization: Bearer $CRON_SECRET` header.
- Scheduled by [vercel.json](vercel.json) once a day (`0 6 * * *`, between 03:00 and 03:59 in São Paulo). **Don't make it more frequent on the Hobby plan:** Vercel rejects the whole deploy, so nothing reaches production. Until the next run, an abandoned slot stays taken. Vercel auto-injects `Authorization: Bearer ${CRON_SECRET}` on scheduled runs when the env var is set, so the route handler's bearer check works out of the box on Vercel. On other hosts, point any cron (cron-job.org, GitHub Actions, etc.) at `/api/cron/cleanup-bookings` with the same header.

**UI** ([app/_components/checkout/](app/_components/checkout/)):
- `<CheckoutDialog>` — modal with PIX/Cartão tabs. Generic over `kind: "order" | "booking"` + `targetId`. Shows the fee breakdown above the tabs by calling `quoteCheckoutFee` on open.
- `<PixPanel>` — renders QR + copia-cola code, polls `getPaymentStatus` every 3s as a fallback (webhook is the primary signal), countdown to expiration (30min default).
- `<StripeCardForm>` — Stripe `<PaymentElement>` (handles card + 3DS challenges). Locale `pt-BR`, BRL.
- Order checkout: triggered from `CartSheet` after `createOrder` returns. Cart is preserved until payment lands.
- Booking checkout: triggered from `BookingMenu` after `saveBooking` returns. The booking row is created with `holdUntil = now + 30min` so the slot is held during checkout.

**Status badges** ([app/_components/orders/](app/_components/orders/)): `<OrderStatusBadge>` for the order lifecycle, `<PaymentStatusBadge>` for the payment lifecycle. Admin shows both stacked; customer order card shows both.

**Owner payouts UI** ([app/admin/[shopId]/payouts/page.tsx](app/admin/%5BshopId%5D/payouts/page.tsx)):
- 4 KPI cards: A receber, Total recebido bruto, Estornado, Taxa retida pela plataforma.
- Histórico de Payout entries with date + amount + notes.
- Linked from AdminHeader Sheet (mobile) and DesktopTopNav (desktop). Not in AdminBottomNav (already at 6 items).

**Cancellation policy hard-coded constants** in `app/_lib/payments/refundPolicy.ts`:
- `HOURS_BEFORE_FULL_REFUND = 24`
- `HOURS_BEFORE_HALF_REFUND = 2`
- `HOLD_DURATION_MS = 30 * 60 * 1000` (in `saveBooking`)
Per-shop overrides are a future feature.

**Env vars** (see `.env.example`):
- `STRIPE_SECRET_KEY` (`sk_test_*` / `sk_live_*`)
- `STRIPE_WEBHOOK_SECRET` (`whsec_*` from `stripe listen` in dev, or from Dashboard > Webhooks in prod)
- `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` (`pk_test_*` / `pk_live_*`)
- `CRON_SECRET` — bearer token for `/api/cron/*` endpoints. Generate with `openssl rand -hex 32`. On Vercel, setting this is enough — Vercel cron auto-attaches the header.
- `PLATFORM_ADMIN_EMAILS` — comma-separated allowlist of platform-admin emails. Required for `recordPayout` to work in prod.
- CSP in `next.config.mjs` allows `js.stripe.com`, `api.stripe.com`, `hooks.stripe.com`, `m.stripe.network`, and images from `*.stripe.com` (the Pix QR code). Don't remove without verifying card flow.

**Legal pages.** [app/termos/page.tsx](app/termos/page.tsx), [app/privacidade/page.tsx](app/privacidade/page.tsx), and [app/cancelamento/page.tsx](app/cancelamento/page.tsx) all share [app/(legal)/_components/LegalPage.tsx](app/(legal)/_components/LegalPage.tsx) which provides the typography wrapper. Linked from `<CheckoutDialog>` (privacy + terms before pay button, cancellation policy collapsible) and the global `<Footer>`. Placeholders inside `[...]` (CNPJ, razão social, foro, e-mails de DPO/contato) need to be filled before going live.

**Logging** ([app/_lib/log.ts](app/_lib/log.ts)). `logError(scope, err, context?)` / `logWarn(scope, msg, context?)` emit single-line JSON for Vercel/Datadog log search. Used by `stripe-webhook`, `payment` (polling fallback). Replace with Sentry by swapping the implementation here — call sites stay the same.

**Future: Stripe Connect migration.** When 5+ active shops or R$5k+/month volume:
1. Add `Barbershop.stripeAccountId String?` (Connect Express account id)
2. Owner onboarding: `stripe.accounts.create({ type: 'express' })` + `stripe.accountLinks.create()` → KYC flow
3. Update PaymentIntent creation: `transfer_data: { destination: shop.stripeAccountId }, application_fee_amount: feeCents`
4. Funds flow directly to shop's Connect account; platform retains application_fee
5. Refunds: `stripe.refunds.create({ payment_intent, reverse_transfer: true })` reverses both legs
6. The `Payout` table becomes a bookkeeping mirror of automatic transfers.

### Auth model

NextAuth with `PrismaAdapter` and Google provider, configured in `app/_lib/auth.ts`. `debug: true` is enabled only when `NODE_ENV === "development"`.

**Auth is capability-based, not role-based.** The session callback queries the User along with `ownedShops { take: 1 }` and `barberProfile { id, barbershopId }`, then injects derived flags onto `session.user.capabilities`:

```ts
session.user.capabilities = {
  isOwner: ownedShops.length > 0,
  isBarber: !!barberProfile,
  barberShopId: barberProfile?.barbershopId ?? null,
};
```

This means the same User can be **simultaneously owner of one shop and barber of another** (or even of their own shop). Don't gate routes on `User.role` — the enum still exists for legacy/display semantics but the redirects all use capabilities. `Session.user` type augmentation lives in `app/_types/_globals/next-auth.d.ts` and includes `capabilities: SessionCapabilities`.

Server-side gates (use `cache()` for request-level dedup so multiple call sites in one request don't refetch):

1. **`requireCustomer()`** in `app/_utils/redirectIfOwner.ts` — for any authenticated route (`/bookings`, `/profile`, `/orders`). Just checks for a session and redirects to `/` if missing. **Does not redirect by capability** — owners and barbers can browse the customer side freely.
2. **`requireOwner()` / `requireShopAccess(shopId)`** in `app/admin/_utils/requireOwner.ts` — gate for `/admin/[shopId]/*`. Redirects to `/` if `!capabilities.isOwner`; `requireShopAccess` additionally validates that the shop's `ownerId` matches the user. Both wrapped in React `cache()`.
3. **`requireBarber()` / `requireBarberContext(shopId)`** in `app/barber/_utils/requireBarber.ts` — gate for `/barber/[shopId]/*`. Redirects to `/` if `!capabilities.isBarber`; `requireBarberContext` further validates the user's `Barber.userId === session.user.id` for the given `barbershopId`.
4. **`redirectIfOwner()`** in `app/_utils/redirectIfOwner.ts` is now a **no-op** kept for back-compat (some files still call it). Don't add new calls — it does nothing intentionally, because owners are valid customers too.
5. **`useAuthGuard()` hook** in `app/_hooks/useAuthGuard.ts` — for **client event handlers** that need auth before proceeding. Returns `{ user, session, isAuthenticated, isLoading, ensureAuth }`. Call `ensureAuth()` inside the handler — if not authenticated, it triggers `signIn("google", { callbackUrl: <current url> })` automatically (no toast, no manual redirect). The user comes back to the same page after Google OAuth completes. Used by `BarbershopServices.openSheetAndVerifyUser` (the "Reservar" button), `BookingMenu.handleBookingSubmit` (final booking submit) and `CartSheet.handleCheckout` (shop order submit).

Don't add a sixth pattern. The deleted relics from the old design (`app/_components/AuthGuard.tsx`, `app/_utils/authUtils.ts`, `app/_utils/verifyAuthentication.ts`) are gone — don't reintroduce them.

**Dual-role UX:** the `<SideMenu>` shows "Painel da barbearia" if `capabilities.isOwner` AND "Painel do barbeiro" if `capabilities.isBarber` — both can render simultaneously. Inside the admin panel's Sheet menu, a link to `/barber` appears for users with `capabilities.isBarber`; the barber Sheet menu mirrors this with a link to `/admin` for owners. Both panels also include "Site do cliente" → `/` so dual-role users can jump back into the customer experience.

**Why `ensureAuth()` triggers `signIn("google")` directly instead of redirecting to `/`:** the previous flow showed a "Acesso negado" toast and `router.push("/")`, which forced the user to find the login button on the home page. Going straight to Google with `callbackUrl` is one less click and lands them back where they were trying to act. Don't add toast warnings before — `signIn` redirects the page immediately and the toast wouldn't render anyway.

**Why there's no `middleware.ts`:** an earlier version had `withAuth` middleware protecting `/bookings/:path*`, but `withAuth` requires the **JWT** session strategy to decode the cookie. This app uses `PrismaAdapter` which defaults to **database** sessions (the cookie holds an opaque UUID, not a signed JWT), so the middleware always saw `token=null`, redirected to signin, and broke any in-app navigation to `/bookings` (e.g. the toast's "Visualizar reserva" link). `protectRoute()` server-side already covers `/bookings` and works correctly with database sessions, so the middleware was removed. **Don't reintroduce it without first switching to `session: { strategy: "jwt" }` in `authOptions`** — the two pieces are coupled.

### Theme system

`next-themes` drives light/dark, with the user's preference persisted to `User.theme` (enum `LIGHT | DARK | SYSTEM`).

- Provider: `app/_providers/theme.tsx` mounts `<ThemeProvider attribute="class" defaultTheme="dark" enableSystem disableTransitionOnChange>` in the root layout.
- Sync DB → next-themes: `app/_components/ThemeSync.tsx` is a null-rendering client component mounted under `AuthProvider`. On the first authenticated session it calls `setTheme(session.user.theme.toLowerCase())` once (tracked by `hasSyncedRef` keyed on user id) so subsequent local toggles don't get clobbered.
- Toggle UI: `app/_components/ThemeToggle.tsx` exposes `variant="icon" | "full"`. When the user is logged in, every toggle fires `updateUserTheme(theme)` (server action in `app/_actions/user.ts`) inside `useTransition` so the click stays responsive. Anonymous users still get the local `next-themes` localStorage persistence.
- Tokens: `app/globals.css` defines two complete CSS-variable palettes — light (warm beige/coffee/caramel/cognac) and dark (slate gray/electric blue/cyan). Tokens (`--background`, `--foreground`, `--primary`, `--accent`, etc.) flip with the `.dark` class.
- Body: `body { @apply flex min-h-screen flex-col bg-background ... }` — `flex flex-col` is required so `Footer`'s `mt-auto` sticks the footer to the bottom of short pages.

### Responsive strategy: CSS-driven mobile/desktop split

The app has two UIs, switched at the `lg:` breakpoint (1024px) **purely by CSS** — never by `useWindowSize` / UA detection / dynamic import. Both versions render in the HTML; `hidden lg:block` and `lg:hidden` decide which is visible. This avoids hydration mismatches and keeps RSC streaming clean.

- **Container** (`app/_components/Container.tsx`) is the canonical width-limiting wrapper: `mx-auto px-5 lg:px-8` with `size="default" | "narrow" | "wide" | "full"` (max widths `7xl` / `3xl` / `1500px` / none) and `as` polymorphic prop accepting any HTML5 sectioning element.
- **DesktopTopNav** (`app/_components/desktop/DesktopTopNav.tsx`) is a parameterized horizontal top nav (`hidden lg:block`). Takes `brand` (left), `items: NavItem[]` (centered nav links with active underline), `centerSlot` (optional, e.g. global search), `trailing` (right, theme + user). `NavItem` supports `matchPaths?: string[]` for routes that should highlight the same item (e.g. `/admin/[shopId]/orders` and `/admin/[shopId]/products` both light up "Loja").
- **Customer Header** (`app/_components/Header.tsx`) renders `<DesktopTopNav>` for `lg+` and a compact mobile sticky header (logo + theme + hamburger Sheet) for `<lg`, side by side in JSX.
- **Admin Header** (`app/admin/[shopId]/_components/AdminHeader.tsx`) follows the same pattern: `<DesktopTopNav>` with shop badge as `brand` + 6 nav items + theme/avatar trailing for desktop, plus the mobile sticky-header-with-Sheet for `<lg`.
- **Admin Bottom Nav** (`app/admin/[shopId]/_components/AdminBottomNav.tsx`) is `lg:hidden` — the desktop nav lives in the top bar.
- **Pages** with significantly different desktop layouts have separate components, e.g. `app/(home)/_components/HomeMobile.tsx` and `HomeDesktop.tsx`, both rendered by `app/(home)/page.tsx` with `lg:hidden` / `hidden lg:block`. Pages that just need width constraints wrap content in `<Container>` and use `lg:` modifiers inline.
- **Hero/sticky bars** mirror the same pattern: e.g. `BarberShopInfos` shows mobile info block (`lg:hidden`) and a desktop overlay over the hero (`hidden lg:block` inside an absolutely-positioned Container).

When adding a new page, default to inline `lg:` modifiers (Container + responsive grid). Only split into Mobile/Desktop files when the layouts diverge structurally (e.g. mobile bottom-bar vs desktop sticky sidebar).

### State management

Zustand stores live close to their consumers — no central `stores/` directory unless they cross route boundaries.

- **Booking flow stores** (`app/barbershop/[id]/_components/_ServiceComponent/model.ts`): `useStore` (sheet open/close), `useSelectedServices`, `useSelectedBarberStore`, all composed by the `useBarbershopServices()` hook.
- **Date/hour stores** (`app/barbershop/[id]/_components/_hooks/useDate.ts`): `useDateStore`, `useHourStore`. Canonical.
- **Day bookings store** (`app/barbershop/[id]/_components/_BookingMenu/_hooks/bookingMenuHook.ts`): `dayBookingsStore`. Holds the bookings already on the calendar so `TimeListComponent` can grey out taken slots. **Per-barber filtered**: when a barber is selected, only that barber's bookings count as conflicts (see `getDayBookings`).
- **Cart store** (`app/_stores/cart.ts`, persisted to localStorage as `btbarber-cart`): the single store that crosses route boundaries. `barbershopId` + `items: CartItem[]`. Cart is **per-shop** — adding a product from a different shop sets `pendingShop`/`pendingProduct` and the user must confirm via `<SwitchCartShopDialog>` (the cart wipes on confirm). Mutators: `addItem`, `removeItem`, `setQuantity`, `increment`, `decrement`, `clear`. Selector: `useCartTotals()` returns `{ count, total }`.

Global async loading state lives in the `LoadingProvider` context (`useLoading()`), not Zustand.

**Selection state contracts (mutate through `useBarbershopServices`, not the raw stores):**

- **Services:** call `toggleService(service)` (idempotent: adds if absent, removes if present) or `clearSelectedServices()`. `setSelectedServices` is exposed as an escape hatch but `toggleService` is what cards should use; it dedupes and uses a functional updater so rapid clicks don't drop selections.
- **Barber:** call `selectBarber(barber)` — a wrapper that `setSelectedBarber(barber)` **and** `clearSelectedServices()`, since services are filtered to a barber's offerings and stale selections from a previous barber would otherwise count toward the total. The raw `setSelectedBarber` is exposed but should not be used from UI code; profile-page and step-page handlers all use `selectBarber`.

`selectedBarber` and `selectedServices` are **global** Zustand state — they survive navigation. `BarbershopServices` resets both on `useEffect` only when `selectedBarber.barbershopId !== currentShop.id` (mismatch detection). This is intentional: clicking "Ver perfil" → "Selecionar este barbeiro" navigates `/barbershop/X` → `/barbershop/X/barbers/Y` → `/barbershop/X`, and an unmount-cleanup pattern would wipe the barber the profile button just set (especially under React 18 Strict Mode's mount/unmount/mount cycle).

### Barbershop detail page (Serviços + Loja tabs)

`app/barbershop/[id]` renders `BarberShopInfos` (hero with desktop overlay) followed by `BarbershopTabs`.

`BarbershopTabs` (`app/barbershop/[id]/_components/BarbershopTabs.tsx`) gates on `barbershopData.hasShop`:

- If `false`: renders only `<BarbershopServices>` (no tabs at all).
- If `true`: renders `<Tabs>` with two `<TabsContent forceMount>` panels ("Serviços" and "Loja"). `forceMount` keeps both subtrees alive when switching tabs so the Zustand stores in the booking flow and the cart don't lose state. `<FloatingCartButton>` is mounted once at the page level; it's only visible when the cart has items from this shop.

#### Booking flow (Serviços tab) — two-step

`BarbershopServices` is a **gate**: it renders one of two states based on `selectedBarber`.

1. **Barber step** (`selectedBarber == null`) — `BarberSelectStep` shows a grid of `BarberCard`s (`grid-cols-2 lg:grid-cols-2 xl:grid-cols-3`). The first card is "Qualquer barbeiro" (clicking it picks a random barber via `selectBarber`). Each barber card has a "Ver perfil" link to `/barbershop/[id]/barbers/[barberId]` — clicking the link does NOT select the barber (the link `stopPropagation`s the card's click), but the profile page has its own "Selecionar este barbeiro" button that calls `selectBarber` and routes back. **One click anywhere else on a barber card selects** them and advances to the service step.

2. **Service step** (`selectedBarber != null`) — services list filtered to `selectedBarber.services`, "Trocar barbeiro" link in the header (clears barber + services). Layout differs by viewport:
   - **Desktop (`lg:`)**: 2-col `[1fr_360px]` grid — services list on the left, sticky summary card on the right (`top-24`) with selected services list, total, and "Reservar" button.
   - **Mobile**: services list, then a sticky bottom bar (`sticky bottom-0 lg:hidden`) with total + "Reservar".
   - **The `<Sheet>` + `<BookingMenu>` is mounted exactly once** at the root of `BarbershopServices`, not per service card or per CTA. Both desktop and mobile triggers control the same Sheet via the controlled `open`/`onOpenChange` props on the shared `<Sheet>` parent.

`ServiceCard` (`_ServiceCardComponents/_BarberShopServiceCard/ServiceCard.tsx`) is a `<button role="checkbox" aria-checked={...}>` — click anywhere on the card toggles selection. Selected state shows a filled accent circle with a check icon, accent border + glow, accent gradient overlay, and the price color shifts from `text-primary` to `text-accent`. **Don't put a separate `<Checkbox>` inside the card** — the entire card is the toggle.

A booking submit calls `saveBooking` **once** with `serviceIds: string[]` — the action creates one `Booking` row plus N `BookingService` rows in a single Prisma `create` (atomic). Multi-service is **not** N parallel calls anymore (the previous design produced N `Booking` rows that broke `@@unique([barberId, date])`). After success, both `selectedServices` and the date/hour are cleared; `selectedBarber` is **kept** (lets the user immediately make a follow-up booking with the same barber if they want).

If the slot is taken between the calendar render and submit, Postgres returns `P2002` on the unique constraint and the action throws `BookingSlotTakenError` (from `app/barbershop/[id]/_actions/_errors.ts`). `BookingMenu` catches it and shows a sonner error toast.

#### Shop flow (Loja tab)

`BarbershopShop` (`_ShopComponent/BarbershopShop.tsx`) groups `<ProductCard>`s by category in sections (`grid-cols-2 md:grid-cols-3 xl:grid-cols-4`). Each `ProductCard` adds itself to the cart on click; if it's already there, the card morphs to show inline +/- quantity controls capped at `product.stock`. Out-of-stock products show an "Esgotado" overlay and disable the add button.

`<FloatingCartButton>` (in `_ShopComponent/CartSheet.tsx`) is a fixed-position FAB (`bottom-6 right-6 lg:bottom-8 lg:right-8`) that only renders when the cart has items belonging to the current shop (`cartShopId === shopId && count > 0`). It triggers `<CartSheet>` (slides from right) which renders the items list, an optional `notes` field, total, and a "Reservar pedido" button that calls `createOrder` after `ensureAuth()`.

Switching shops with a non-empty cart shows `<SwitchCartShopDialog>` (an `AlertDialog` triggered by the cart store's `pendingShop` state) — confirm wipes the cart and starts fresh, cancel keeps the existing items.

### Order lifecycle (lojinha)

- `Order.status` flows: `PENDING` → `CONFIRMED` → `READY` → `COMPLETED`, with `CANCELLED` reachable from any state except `COMPLETED`.
- `createOrder` (server action in `app/_actions/order.ts`) runs in a Prisma transaction: validates session, looks up the products, validates stock for each line, calculates `total` from snapshot prices, decrements `Product.stock` line by line, then creates the `Order` + `OrderItems`. Throws `OutOfStockError`, `EmptyCartError`, or `UnauthorizedError` (all in `app/_actions/_errors.ts`).
- `OrderItem.unitPrice` is a **price snapshot** taken at order creation. Don't recompute totals from `Product.price` later — it would lie about historical orders.
- `cancelOrder` restores stock (increments `Product.stock` for each line item) and sets status to `CANCELLED`. Both customers (only their own) and owners (only for their shops) can cancel `PENDING`/`CONFIRMED`. Owners can also cancel `READY` orders.
- `updateOrderStatus` is owner-only and validates ownership via `Barbershop.ownerId === session.user.id`.
- `deleteProduct` is **smart**: if the product has any `OrderItem`s linking to it (preserving order history is mandatory because `OrderItem.product` is `Restrict`), it does soft-delete (`active = false`); otherwise hard-delete.

### Data loaders for the booking & shop flows

- `findBarbershopWithBarbers(id)` (`app/barbershop/[id]/_actions/findBarbershopWithBarbers.ts`) → shop + `Service[]` + `Barbers` (ordered by rating desc, including each barber's `services`). Includes `hasShop` (Prisma's `findUnique` returns all scalar fields by default). Exports the `BarbershopWithBarbers` and `BarberWithServices` types that the Zustand store types against.
- `findBarberWithServices(barberId, barbershopId)` (in the nested `barbers/[barberId]/_actions/`) → barber + services + `{ barbershop: { id, name } }`. Used by the profile page; double-keyed lookup so a barber from another shop can't be opened via URL.
- `findShopProducts(shopId, { includeInactive })` — customer-facing default returns only `active` products; admin passes `includeInactive: true` to manage everything.
- `findUserOrders(userId)` / `findShopOrders(barbershopId)` — both include barbershop + items.product (with serialized prices via `serializeOrderWithRelations`).

The legacy `findUniqueBarberShop` was removed long ago — `findBarbershopWithBarbers` is its replacement.

### Decimal serialization across the RSC boundary

`Service.price`, `Product.price`, `Order.total`, and `OrderItem.unitPrice` are all `Prisma.Decimal` — class instances, not plain objects. Passing them from a Server Component to a Client Component triggers Next 15's `Only plain objects can be passed to Client Components from Server Components. Decimal objects are not supported.` warning. **Always serialize at the data-loader boundary**, not inside components.

The convention lives in `app/_lib/serializers.ts`:

- `serializeService(service)` → `SerializedService` (`Omit<Service, "price"> & { price: string }`).
- `serializeBookingWithRelations(booking)` → `SerializedBookingWithRelations` (a Booking with `barbershop`, `barber`, and `services: Array<{ ..., service: SerializedService }>` — the M:N junction expanded with serialized prices).
- `serializeProduct(product)` → `SerializedProduct`.
- `serializeOrderWithRelations(order)` → `SerializedOrderWithRelations` with `total: string`, `items: Array<{ unitPrice: string, product: SerializedProduct }>`.

Every server action that returns rows containing decimal columns runs them through one of these. Type aliases derived via `Awaited<ReturnType<typeof X>>` give the rest of the codebase the right shapes without manual annotation. Consumers (Zustand store, cards, lists, etc.) type against the `Serialized*` shapes rather than Prisma's raw types.

If you add a new server action that returns rows with decimal fields, run them through the appropriate serializer before returning. Forgetting this won't fail the build — it shows up at runtime as the warning above when the value crosses into a `"use client"` component.

### Booking timeslots

`app/barbershop/[id]/_helpers/hours.ts` (`getAvailableSlots`) offers **45-minute slots from 09:00 to 21:00**, in the customer's time zone, with at least one hour of notice. The hours are global constants — should be per-barbershop config eventually.

`saveBooking` drops seconds and milliseconds before writing: the unique constraints compare the exact instant, so without that two bookings for "17:00" could both be accepted.

Slot conflicts are computed per-barber: `getDayBookings(barbershopId, dayStart, barberId)` returns the booked times and the barber's blocked periods, never who booked or why. `dayStart` is midnight in the browser, because the server can't know the customer's time zone.

**Server time zone:** `instrumentation.ts` sets it to `America/Sao_Paulo`. Server components format dates and dashboards compute "today" with the server's clock, and hosts run in UTC. A booking with barber A at 14:00 does NOT block barber B at 14:00 — the calendar correctly shows different availability per barber.

### Images

`next.config.mjs` whitelists for `next/image` remote patterns:

- `utfs.io` — UploadThing CDN (intended target for owner-uploaded shop/product images in the future).
- `picsum.photos`, `fastly.picsum.photos` — placeholder service (used by older seeds).
- `images.unsplash.com` — generic stock photo source.
- `loremflickr.com` — themed Flickr CC search (used briefly, replaced by Wikimedia for accuracy).
- `upload.wikimedia.org` — current source for seeded product photos. URLs hard-coded in `prisma/seed-products.ts` and verified to return 200.

For **user-generated image URLs** (owner-pasted product/shop images), use `<Image unoptimized>` so Next doesn't try to proxy and require the source domain in the whitelist. This is the convention in `ProductCard`, `CartSheet`, `AdminProductsList`, and `ProductFormDialog`. For seed/demo images and other URLs you control, leave `unoptimized` off and let Next optimize.

Add new hosts to `next.config.mjs` only when they're under your control or part of a deliberate vendor integration.

### Logo + favicon

- `app/_components/Logo.tsx` — single source of truth for the wordmark. Renders an inline SVG `ScissorsIcon` over a `bg-gradient-primary` rounded square + "BT-Barber" wordmark (with the "Barber" half clipped to the same gradient via `bg-clip-text`). Has a `group/logo` so internal hover effects (icon rotation, box glow) work without polluting parent hover state. Sizes: `sm` / `md` / `lg`. Pass `showWordmark={false}` for icon-only.
- `app/icon.svg` — the favicon. Same scissors-on-gradient mark in 32×32. The legacy `app/favicon.ico` was deleted because Next.js prioritizes `favicon.ico` over `icon.svg` and the old PNG-based brand was the wrong one. Don't recreate `favicon.ico`.

### UI primitives & visual conventions

- **Font:** `Sora` (variable, self-hosted in `app/_fonts/`), exposed as `--font-sora` and consumed via `font-sans` / `font-display` in `tailwind.config.ts`.
- **Border radius:** base `--radius: 0.75rem`, with extended scale (`xl` = 1rem, `2xl` = 1.25rem, `3xl` = 1.75rem). Cards default to `rounded-2xl`, buttons to `rounded-xl`, product/barbershop cards to `rounded-3xl`.
- **Shadows (multi-layer for natural depth):** `shadow-soft` (1 layer subtle), `shadow-card` (3 layers), `shadow-card-hover` (3 layers amplified), `shadow-floating` (heavier — for floating buttons), `shadow-glow` (ring + accent glow — for focused inputs and logo hover), `shadow-inset-highlight` (subtle 1px top inset). Defined in `tailwind.config.ts`.
- **Animations:** `animate-fade-in`, `animate-slide-up`, `animate-slide-down`, `animate-scale-in`, `animate-shimmer`, `animate-float`, all using easing `cubic-bezier(0.16, 1, 0.3, 1)` (exposed as `ease-smooth` utility). Pages cascade their entry with `style={{ animationDelay: \`${i * 60}ms\` }}` for staggered reveals.
- **Skeletons:** the `<Skeleton>` primitive uses a CSS pseudo-element (`::before`) sliding `translateX(-100% → 100%)` over a muted background (the `shimmer` keyframe drives this). Don't fall back to the default `animate-pulse` — it looks dated next to the rest of the UI.
- **Theme toggle:** reuse `<ThemeToggle>` (icon variant default, `variant="full"` for menu rows). Don't call `useTheme()` directly from a UI component — the toggle handles the DB sync via `updateUserTheme`.
- **Tabs primitive:** `app/_components/ui/tabs.tsx` (Radix) — used in the barbershop detail page. Wrap content in `<TabsContent forceMount className="data-[state=inactive]:hidden">` when child state needs to survive tab switches.
- **Dialog primitive:** `app/_components/ui/dialog.tsx` (Radix). Distinct from the older `alert-dialog.tsx`: use `Dialog` for forms (e.g. `ProductFormDialog`), `AlertDialog` for destructive confirmations (e.g. cancel order, switch cart shop).

## Environment

Required env vars (see `.env.example` and `app/_types/_globals/env.d.ts`):

```
DATABASE_URL=          # Postgres connection (pooled, port 6543)
DIRECT_URL=            # Postgres direct connection (port 5432, used by Prisma migrations)
GOOGLE_CLIENT_ID=
GOOGLE_CLIENT_SECRET=
NEXTAUTH_URL=
NEXTAUTH_SECRET=       # canonical name (no underscore between NEXT and AUTH)
```

**Heads-up on `NEXTAUTH_SECRET`:** NextAuth (and any v4 helper that needs to decode the cookie) reads `process.env.NEXTAUTH_SECRET` by default. An earlier version of this repo used `NEXT_AUTH_SECRET` with an underscore, which made `authOptions.secret = process.env.NEXT_AUTH_SECRET` work but caused middleware/edge helpers to silently fail with `[next-auth][error][NO_SECRET]`. Stick with the canonical name.

**Heads-up on `NEXTAUTH_URL` in production:** must be the deployed origin without trailing slash (e.g. `https://bt-barber.vercel.app`). A trailing slash produces `//api/auth/...` URLs which break OAuth callbacks intermittently. Also remember to add the production callback URL (`<NEXTAUTH_URL>/api/auth/callback/google`) to the Google Cloud Console OAuth client — the dev redirect URI staying alone is the most common cause of 500-on-login after deploy.

The auth route handler (`app/api/auth/[...nextauth]/route.ts`) **throws at import time** if `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET` is missing — the dev server will fail to start without them.

A Supabase MCP server is configured in `.mcp.json` for this project, so Supabase tools (SQL, migrations, advisors, types) are available when working against the live DB.

**MCP `project_ref` and `.env` `DATABASE_URL` must point to the same Supabase project.** The `project_ref` query param in `.mcp.json` and the project ref baked into `DATABASE_URL`/`DIRECT_URL` are independent — if they drift, the app reads from one DB while the MCP shows another. If `mcp__supabase__list_tables` returns an empty `public` schema, suspect this drift before suspecting that migrations didn't run.

**Supabase IPv4 caveat (sa-east-1):** the legacy direct host `db.<ref>.supabase.co:5432` is IPv6-only on this project, so on an IPv4-only network Prisma fails with `P1001`. Use the pooler hostnames instead:

- `DATABASE_URL` → `aws-1-sa-east-1.pooler.supabase.com:6543/postgres?pgbouncer=true` (transaction pooler, runtime)
- `DIRECT_URL` → `aws-1-sa-east-1.pooler.supabase.com:5432/postgres` (session pooler, used by `prisma migrate`)

The username for pooler URLs is `postgres.<project_ref>` (not just `postgres`). The Supabase dashboard sometimes only surfaces the transaction pooler — the session pooler is the same host with port `5432`.

## Conventions

- Server actions only — there are no REST handlers under `app/api/` other than NextAuth. New mutations should be `"use server"` files in the nearest `_actions/` folder.
- Dates use `date-fns` with `ptBR` locale for any user-facing formatting.
- Toasts use `sonner` (`import { toast } from "sonner"`); the `<Toaster />` is mounted in the root layout. **Don't toast before triggering `signIn("google")`** — the redirect happens before the toast can render.
- The root layout uses `next-themes` with `defaultTheme="dark"` — both light and dark themes are fully supported. Never hardcode dark/light-only colors; always use semantic tokens (`bg-background`, `text-foreground`, `border-border`, `text-muted-foreground`, `text-accent`, etc.) so the design flips correctly.
- Prefer `text-muted-foreground` over hardcoded `text-gray-*`. Some legacy admin/barber files still use `text-gray-400` in spots — replacing them is welcome cleanup.
- Animate page entries with `animate-slide-up` / `animate-scale-in` and stagger via `style={{ animationDelay }}`. Be tasteful — multiple competing animations make the UI feel slow.
- For interactive cards (services, products, barbers), prefer making the **whole card** the click target via `role="button"` / `role="checkbox"` + keyboard handlers rather than placing tiny buttons inside. Confirm/destructive actions go through `<AlertDialog>` so the click area itself stays generous.
