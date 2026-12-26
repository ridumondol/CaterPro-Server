# CaterPro – Server

## Project Purpose
CaterPro is a catering service management platform connecting customers with catering businesses. This repository is the Express.js + TypeScript REST API implementing catalogue management, server-side booking pricing, pay-after-completion payments, reviews, role-scoped analytics, contact messages, and the CaterPro Assistant.

## Live URL
https://caterpro-server.onrender.com

## Key Features
- BetterAuth JWT/JWKS verification with `jose`; roles are `customer`, `manager`, and `admin`.
- Admin user listing/search, manager account creation, role changes, and activation control.
- Categories and packages CRUD with embedded menu items; packages linked to bookings are archived instead of hard-deleted.
- Public catalogue search, category/price filters, sorting, featured filter, and pagination.
- Booking requests with totals calculated on the server and stored price/menu/manager snapshots.
- Manager accept/reject and `Confirmed → Preparation → In Progress → Completed` workflow.
- SSLCommerz and Stripe payment initiation for confirmed active bookings, gateway-side validation, duplicate-payment prevention, and transaction history. Manual payment status changes are rejected.
- Customer reviews restricted to completed and paid bookings.
- MongoDB aggregation analytics for customer, manager, and admin scopes.
- Grounded Gemini CaterPro Assistant using only published catalogue data.
- Public contact submission with an admin-only inbox.
- Shared Zod schemas, serializers, error handling, and dependency injection for tests.
- Production environment validation that requires named variables and rejects localhost origins and connection strings; CORS origins are the exact `CLIENT_URL` list.

## NPM Packages Used
- Runtime: `express`, `cors`, `helmet`, `morgan`, `dotenv`, `mongodb`, `jose`, `zod`, `@google/genai`
- Development/test: `typescript`, `tsx`, `vitest`, `supertest`, `mongodb-memory-server`, `@types/cors`, `@types/express`, `@types/morgan`, `@types/node`, `@types/supertest`, `@better-auth/utils`

## Implemented API Endpoints
All routes are prefixed with `/api/v1`.

### Health and authentication
- `GET /api/v1/health` — public service health check.
- `GET /auth/me` — authenticated user profile.
- `GET /auth/customer-zone`, `GET /auth/manager-zone`, `GET /auth/admin-zone` — role-scoped checks.
- `GET /auth/ownership-check/:ownerId` — owner or admin.
- `PATCH /users/profile` — update the authenticated user's safe profile fields; privileged fields are rejected.

### Admin
- `GET /admin/users`, `GET /admin/users/:id` — list and detail.
- `POST /admin/managers` — create a manager account.
- `PATCH /admin/users/:id/role` — change role; self-role change is blocked.
- `PATCH /admin/users/:id/status` — activate/deactivate; self-deactivation is blocked.

### Categories and packages
- `GET /categories/active` — public active categories.
- `GET /categories`, `GET /categories/:id` — paginated list and detail.
- `POST /categories`, `PATCH /categories/:id`, `DELETE /categories/:id` — admin only.
- `GET /packages` — public published catalogue with `search`, `category`, `minPrice`, `maxPrice`, `sort`, `featured`, `page`, `limit`.
- `GET /packages/mine` — manager/admin package list, including archived items.
- `GET /packages/:id` — public package detail with embedded menu and business information.
- `POST /packages`, `PATCH /packages/:id`, `DELETE /packages/:id` — manager owns the package or admin moderates it.

### Bookings
- `GET /bookings`, `GET /bookings/:id` — role- and ownership-scoped reads using stored snapshots.
- `POST /bookings` — customer request; total is calculated server-side from the package price.
- `POST /bookings/:id/cancel` — customer cancels only a pending request.
- `POST /bookings/:id/accept`, `POST /bookings/:id/reject` — manager decision on a pending request.
- `PATCH /bookings/:id/status` — manager-only event status workflow.

### Payments
- `POST /payments/initiate` — booking owner only; allowed for `Confirmed`, `Preparation`, `In Progress`, or `Completed` bookings.
- `POST /payments/verify` — customer owner only; backend validates the transaction with SSLCommerz.
- `POST /payments/sslcommerz/ipn` — gateway callback; returns a `verified` flag.
- `GET /payments/transactions`, `GET /payments/transactions/:id` — role/ownership-scoped history.
- `PATCH /payments/transactions/:id/status` — intentionally always returns `403 MANUAL_PAYMENT_FORBIDDEN`.

### Reviews, analytics, assistant, and contact
- `GET /reviews` — public list with `packageId`, `featured`, and pagination.
- `POST /reviews` — customer, once per completed and paid booking.
- `DELETE /reviews/:id` — review owner or admin.
- `GET /analytics/customer`, `GET /analytics/manager`, `GET /analytics/admin` — role-scoped aggregation results.
- `POST /ai/assistant` — customer-only grounded CaterPro Assistant.
- `POST /contact` — public contact message; `GET /contact` is admin-only.

Authentication uses BetterAuth JWTs verified against the configured JWKS endpoint. `BETTER_AUTH_ISSUER`, `BETTER_AUTH_AUDIENCE`, and `BETTER_AUTH_JWKS_URL` must match the Next.js BetterAuth configuration. Application indexes are created by `ensureAppIndexes()`; BetterAuth-owned collections and their indexes remain managed by the MongoDB adapter.

## Local Setup
1. Copy `.env.example` to `.env`.
2. Set `MONGODB_URI` and `MONGODB_DB_NAME` to a local development database, or use a remote connection string when required.
3. Set `BETTER_AUTH_URL`, `BETTER_AUTH_JWKS_URL`, `BETTER_AUTH_ISSUER`, and `BETTER_AUTH_AUDIENCE` to match the client's BetterAuth configuration.
4. Set `CLIENT_URL` to the allowed browser origin list; `PORT` and `NODE_ENV` control the local runtime.
5. Install dependencies with `npm install`, then start the development server with `npm run dev`.
6. Checks: `npm run typecheck`, `npm test`, `npm run build`.
7. To create the initial admin, set `SEED_ADMIN_NAME`, `SEED_ADMIN_EMAIL`, and `SEED_ADMIN_PASSWORD` locally and run `npm run seed:admin`.
8. For a local Manager seed, set `SEED_MANAGER_EMAIL`, `SEED_MANAGER_NAME`, and `SEED_MANAGER_PASSWORD` in the server environment. The one-shot script reads `BETTER_AUTH_SECRET` from `client/.env.local` only when it is absent from the process environment. Remote targets and the `caterpro` database require `--confirm-production`; never use this flag without separate explicit authorization.
9. To prepare realistic sample categories and packages after a manager account exists, set the intended database environment and run `npm run seed:samples`.

`SSLCZ_STORE_ID`, `SSLCZ_STORE_PASSWD`, and `SSLCZ_IS_LIVE` are the canonical SSLCommerz settings. Use `SSLCZ_IS_LIVE=false` for sandbox credentials or `true` for live credentials; production requires the mode to be explicit whenever credentials are configured. `SSLCZ_STORE_PASSWORD` is not read. Missing credentials leave payment initiation unavailable with a clear `503`. `GEMINI_API_KEY` and `GEMINI_MODEL` may be left blank or defaulted. Most tests use injected in-memory repositories and environments. The MongoDB transaction integration tests use a disposable in-memory replica set and do not connect to the configured production URI.

## Verification
- `npm test`: 15 test files, 159 tests passed, including isolated MongoDB integration tests.
- `npm run typecheck`: passed.
- `npm run build`: passed.
- Lint: no `lint` script is configured.

## Category migration manifest storage

The category migration requires `CATERPRO_SOURCE_DB_NAME=caterpro_local`; missing, empty, `caterpro`, and other names are rejected before database connection. Its target remains `caterpro`, and the validated source name is the one written to the manifest. Before dry-run or execution, the source must contain exactly five category documents. Each must have a valid ObjectId, a valid category name and slug, and unique normalized IDs, names, and slugs. The read-only dry-run prints the five selected IDs, names, and slugs; fewer or more than five, invalid fields, or duplicates stop the process. Extra documents are never removed or modified.

The category migration stores rollback manifests at `CATERPRO_MIGRATION_MANIFEST_PATH` and keeps an append-only write-ahead journal beside it at `<manifest path>.journal`. Render's ordinary filesystem is ephemeral, so neither file is suitable for production rollback records. Configure both on explicitly provisioned durable storage (for example, an attached persistent disk) and set `CATERPRO_MIGRATION_MANIFEST_DURABLE=YES` before execution. This opt-in is an operator assertion; the program checks write access but cannot prove that storage is persistent. Persistence and backup are not verified by this repository.

Before every category insert, the migration appends and syncs a checksummed intent record. If intent persistence fails, that insert is not attempted. After insertion, it appends a confirmed record with the inserted ID. The journal is never rewritten; interrupted operations remain pending and block a duplicate operation for that source category. The manifest remains a convenience rollback index; the journal is the recovery record if manifest persistence fails.

Recovery procedure:

1. Stop category migration attempts and inspect the durable journal and its latest entries.
2. Run `npm run migrate:categories -- --reconcile` with the required durable manifest settings. This reads the target categories and prints `target-matches-intent`, `target-absent`, or `target-conflict`; every result requires operator review. It does not modify MongoDB or the journal.
3. After reviewing an exact matching target, explicitly resolve it with `npm run migrate:categories -- --resolve-intent <operationId> --resolution confirmed` and `CATERPRO_CONFIRM_CATEGORY_JOURNAL_RESOLUTION=YES`. For an absent target, the reviewed resolution may be `abandoned`, which leaves history intact and permits a later migration attempt. Conflicting documents cannot be confirmed or abandoned by this command; investigate them manually and retain the unresolved intent until the conflict is understood.
4. Rerun only after pending intents have been reviewed. Rollback requires its separate explicit confirmation, validates the manifest and journal identities, and checks category `_id`, `name`, and `slug` before deletion. Package records store the category reference in `categoryId`; rollback checks `packages.categoryId` for every candidate and refuses all deletion if references exist, reporting only affected category IDs. It never edits package references.

Before any future production migration or rollback, the operator must take a verified backup of the target database and complete a restore test using the organization's approved backup process. Keep the backup isolated and retain its restore evidence. This repository does not create, verify, or restore backups, and no backup or restore operation has been performed as part of this work.
