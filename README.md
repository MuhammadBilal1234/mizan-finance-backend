# Mizan Finance — Backend

Node.js + TypeScript + Express 5 + Drizzle ORM + PostgreSQL (Neon/Supabase free tier) + Clerk auth.
REST API for the Mizan personal finance app (`/api/v1`). See the full contract in the main repo's `ARCHITECTURE.md`.

## Quick start

```bash
cp .env.example .env        # fill DATABASE_URL + CLERK_SECRET_KEY
npm install
npm run db:push             # create tables on your database
npm run dev                 # http://localhost:4000
```

| Script | What it does |
| --- | --- |
| `npm run dev` | Watch mode via `tsx` |
| `npm run build` / `npm start` | Compile to `dist/` and run |
| `npm run db:push` | Sync the Drizzle schema to `DATABASE_URL` |
| `npm run db:generate` | Generate SQL migrations into `drizzle/` |
| `npm test` | Typecheck + Vitest unit & Supertest API tests (in-memory PGlite) |
| `npm run test:live` | Same API tests against `DATABASE_URL` (cleans up its own users) |

## Auth

- `Authorization: Bearer <Clerk session JWT>` — verified with `@clerk/backend` `verifyToken` (`CLERK_SECRET_KEY` or `CLERK_JWT_KEY`).
- Dev/QA: when `NODE_ENV !== 'production'` and `ALLOW_DEV_AUTH=true`, send `x-dev-user-id: <any-id>` instead (optional `x-dev-user-email`, `x-dev-user-name`).
- First authenticated request provisions the `users` row and 12 default categories.

## Endpoints

`GET /health` · `GET|PATCH /api/v1/me` · `POST /api/v1/me/seed-demo`
`/api/v1/categories` · `/api/v1/transactions` (`month,type,categoryId,search,limit,offset`)
`/api/v1/budgets` (GET with `spentAmount`/`percentUsed`, PUT upsert, DELETE)
`/api/v1/loans` + `POST /:id/payments` + `GET /:id/simulate?extraMonthly=`
`/api/v1/assets` (portfolio summary) · `/api/v1/goals` (+ `PATCH {contribute}` / `POST /:id/contribute`)
`/api/v1/analytics/{overview,compare,trends,snapshot,export}` (export: `format=json|csv|xlsx&period=all|month|last_month|3m|6m|ytd`, editor+)

Conventions: money is `numeric(14,2)` serialized as JSON numbers; months are `YYYY-MM` in UTC;
errors are `{ "error": { "message", "issues"? } }`; compare deltas are `monthB − monthA`.
