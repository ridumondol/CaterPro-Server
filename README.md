# CaterPro – Backend Server

## Project Purpose
CaterPro is a catering service management platform connecting customers with catering businesses. This server is the Express.js + TypeScript REST API for Phase 4 business logic: catalogue management, server-side booking pricing, pay-after-completion payments, reviews, role-scoped analytics, contact messages, and the CaterPro Assistant.

This phase uses **local MongoDB (`caterpro_local`) only**. Atlas/`mongodb+srv://` connections are rejected by configuration. No deployment or live URL is part of this phase.

## Key Features (Implemented)
- BetterAuth JWT/JWKS verification with `admin`, `manager`, and `customer` roles.
- Admin user listing/search, manager account creation, role changes, and activation control.
- Categories and packages CRUD; menu items are embedded in package documents.
- Backend package search, category/price filters, sorting, featured filter, and pagination.
- Booking requests with server-calculated totals and stored price/menu/manager snapshots.
- Manager accept/reject and `Confirmed → Preparation → In Progress → Completed` workflow.
- SSLCommerz pay-after-completion initiation, backend validation, duplicate-payment prevention, and transaction history.
- Customer reviews restricted to completed and paid bookings.
- MongoDB aggregation analytics for customer, manager, and admin scopes.
- Grounded Gemini CaterPro Assistant using only published catalogue data.
- Public contact submission with an admin-only inbox.
- Shared Zod schemas, serializers, error handling, and dependency injection for tests.

## NPM Packages Used
- Runtime: `express`, `cors`, `helmet`, `morgan`, `dotenv`, `mongodb`, `jose`, `zod`, `@google/genai`
- Development/test: `typescript`, `tsx`, `vitest`, `supertest`, `@types/*`, `@better-auth/utils`

## Implemented API Endpoints
All routes are prefixed with `/api/v1`.

### Health and authentication
- `GET /health` — public service health check.
- `GET /auth/me` — authenticated user profile.
- `GET /auth/customer-zone` — customer/admin.
- `GET /auth/manager-zone` — manager/admin.
- `GET /auth/admin-zone` — admin only.
- `GET /auth/ownership-check/:ownerId` — owner or admin.
- `PATCH /users/profile` — update the authenticated user's safe profile fields.

### Admin
- `GET /admin/users` — list/search users by role, name, or email.
- `GET /admin/users/:id` — user detail.
- `POST /admin/managers` — create a manager with a BetterAuth-compatible credential account.
- `PATCH /admin/users/:id/role` — change role; self-role change is blocked.
- `PATCH /admin/users/:id/status` — activate/deactivate; self-deactivation is blocked.

### Categories and packages
- `GET /categories/active` — public active categories.
- `GET /categories` — paginated category list.
- `GET /categories/:id` — category detail.
- `POST /categories`, `PATCH /categories/:id`, `DELETE /categories/:id` — admin only.
- `GET /packages` — public published catalogue with `search`, `category`, `minPrice`, `maxPrice`, `sort`, `featured`, `page`, `limit`.
- `GET /packages/mine` — manager/admin package list, including archived items.
- `GET /packages/:id` — public package detail with embedded menu and business information.
- `POST /packages`, `PATCH /packages/:id`, `DELETE /packages/:id` — manager owns the package or admin moderates it. Packages linked to bookings are archived instead of hard-deleted.

### Bookings
- `GET /bookings` — customer's own, manager's assigned, or all bookings for admin.
- `POST /bookings` — customer booking request; total is calculated server-side.
- `GET /bookings/:id` — ownership/RBAC-scoped detail using stored snapshots.
- `POST /bookings/:id/cancel` — customer cancels only a pending request.
- `POST /bookings/:id/accept`, `POST /bookings/:id/reject` — manager decision on a pending request.
- `PATCH /bookings/:id/status` — manager-only event status workflow.

### Payments
- `POST /payments/initiate` — booking owner only; allowed after `Completed`; uses the stored total.
- `POST /payments/verify` — backend validation via SSLCommerz; customer owner or admin.
- `POST /payments/sslcommerz/ipn` — gateway callback; returns a `verified` flag.
- `GET /payments/transactions`, `GET /payments/transactions/:id` — role/ownership-scoped history.
- `PATCH /payments/transactions/:id/status` — intentionally always returns `403 MANUAL_PAYMENT_FORBIDDEN`.

### Reviews, analytics, assistant, and contact
- `GET /reviews` — public list with `packageId`, `featured`, and pagination.
- `POST /reviews` — customer, once per completed and paid booking.
- `DELETE /reviews/:id` — review owner or admin.
- `GET /analytics/customer`, `GET /analytics/manager`, `GET /analytics/admin` — role-scoped aggregation results.
- `POST /ai/assistant` — customer-only grounded CaterPro Assistant.
- `POST /contact` — public contact message.
- `GET /contact` — admin-only inbox.

Authentication uses BetterAuth JWTs verified with `jose` against the configured JWKS endpoint. Roles and ownership are enforced in server middleware and services. `BETTER_AUTH_ISSUER`, `BETTER_AUTH_AUDIENCE`, and `BETTER_AUTH_JWKS_URL` must match the Next.js BetterAuth configuration. Application indexes are created by `ensureAppIndexes()`; BetterAuth-owned collections and their indexes remain managed by the MongoDB adapter.

## Local Setup
1. Copy `.env.example` to `.env`.
2. Keep `MONGODB_URI` local (`mongodb://127.0.0.1:27017` by default) and `MONGODB_DB_NAME=caterpro_local`.
3. Install dependencies: `npm install`.
4. Start development server: `npm run dev`.
5. Typecheck and build: `npm run typecheck && npm run build`.
6. Run tests: `npm test`.
7. To create the initial admin, set `SEED_ADMIN_*` locally and run `npm run seed:admin`.

`SSLCZ_*` and `GEMINI_API_KEY` may be left blank: payment initiation or assistant requests then return a clear `503` instead of exposing credentials. Tests use injected in-memory repositories and mocked services; they do not connect to MongoDB or insert fake database records.

## Verification
- `npm test`: 9 test files, 55 tests passed.
- `npm run typecheck`: passed.
- `npm run build`: passed.
- Lint: no `lint` script is configured.

Out of scope for this phase: deployment, live URLs, Phase 5 frontend wiring/UI, PDF quotation, email notifications, wishlist, and event calendar UI.
