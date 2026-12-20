# admin-api-server

Admin backend for the **bouc.io AI assistant platform**. Manages global and
org-level instructions, LLM providers & model assignments, organizations, MCP
server configs, and system settings. Its config is fetched at run time by
`agent-api-server` (LLM assignments) and consumed by `monochrome-admin-ui`.

Part of the [bouc.io AI platform](../../../documentation/getting-started/README.md#ai-assistant-platform).

## Role in the platform

`admin-api-server` owns the `/v1/admin/*` surface, guarded by `ADMIN_PORTAL_ROLES` (all but
`/v1/admin/me`, which any valid token may call)
(roles from the verified access token's `realm_access.roles` only, never from request headers;
see `src/lib/roles.ts`). The `/v1/config/*` routes answer any valid token, scoped to
the caller's org, and never return a secret. The secret-bearing variants live under
`/v1/config/internal/*` (provider API keys, MCP bearer tokens) for `agent-api-server`,
`memory-api-server` and `memory-distiller`; the Istio policy on admin-api admits only
those three workload identities there.

## API

The endpoints are documented in the aggregated API docs at `api.<domain>/v1/api-docs`.
This server serves its own interactive docs at `/api-docs` unconditionally, and the raw spec at
`/openapi.json`. Neither path is routed at the edge: access is gated by Istio and oauth2-proxy,
not by `NODE_ENV`. `apidocs-api-server` reads the spec in-mesh and aggregates it.

Mutating routes are validated with zod (`src/middleware/validate.ts`); errors
return the platform-standard `{ error: { code, message, details? } }` shape.

## Audit trail and log correlation

Every change to organizations, members, LLM providers and assignments, MCP servers,
SSO configs and admin instructions writes one audit line through the logger
(`src/lib/audit.ts`, `component: "audit"`, `audit: true`), refusals included:
`action`, `outcome` (`success`, `denied`, `failed`), `actor` (`sub` and
`preferred_username` from the verified token), `subject`, `org_id`, `session_id`,
`trace_id`. Secret fields are named in `details.changed`, never valued. Adding a
member also writes `keycloak.user.org_id` with the previous and new org, since that
write moves the user's identity in Keycloak.

`request_id` on the HTTP log lines is the request's trace id (a random UUID only
when tracing is off), and every line logged inside an authenticated request carries
`user_id` and `org_id`.

## Prerequisites

- Node.js 22.12+, npm
- PostgreSQL 14+ (Prisma-managed schema)

## Local development

```bash
npm install
cp .env.example .env        # then edit values
npm run db:generate         # Prisma client → src/generated/prisma (gitignored)
npm run db:migrate          # dev migrations
npm run db:generate         # again after any schema change: migrate no longer generates
npm run db:seed:dev         # seeding is explicit too: migrate no longer seeds
npm run dev                 # nodemon
npm run build               # prisma generate + tsc → dist/
npm test                    # vitest
```

### Prisma

Prisma ORM 7, with the `prisma-client` generator and CommonJS output. A few rules to keep in mind:

- **Connection settings live in `prisma.config.ts`, not in the schema.** It loads `.env` itself
  and reads `DATABASE_URL`.
- **The app connects through the `pg` driver adapter (`@prisma/adapter-pg`)**, created in
  `src/lib/prisma.ts`. Import `PrismaClient`, `Prisma` and model types from
  `src/generated/prisma/client`, never from `@prisma/client`.
- **Upgrade `prisma`, `@prisma/client` and `@prisma/adapter-pg` together.** They are pinned to the
  same exact version because they are released in lockstep. Check the result with
  `npm ls prisma @prisma/client @prisma/adapter-pg pg`.

## Seeding a fresh database

`npm run db:seed` creates the rows the platform expects from day one:

- **The two default organizations**, `bouc-io` and `public`. Their IDs are fixed, and every other
  service's seed and migrations use the same IDs.
- **One LLM assignment row per use case** for each of those organizations.

It is safe to re-run: existing organizations and assignments are left alone.

**Kubernetes.** Migrations run at container start, so seed once the pod is up:

```bash
kubectl exec -n default deploy/admin-api-chart -c admin-api-chart -- npm run db:seed
```

`-c admin-api-chart` selects the app container; the pod also runs the Istio sidecar.

**Local.** Use `npm run db:seed:dev` (ts-node, no build needed), or `npm run build && npm run db:seed`.

**Order on a fresh cluster.** Seed in this order:

1. **admin-api-server** (this service): organizations and LLM assignment use cases.
2. **portal-api-server**: organization subscriptions, which use admin's organization IDs.
3. **agent-api-server**: the Tool table.

## Environment variables

Every variable is listed and commented in [`.env.example`](./.env.example).

## Quality Gates

```bash
npm run lint          # ESLint (flat config)
npm run lint:fix      # auto-fix what is mechanically fixable
npm run format:check  # prettier, check only
npm run format        # prettier, write
npm run build         # prisma generate + tsc
npm test              # vitest, unit tests only
npm run test:ci       # vitest + coverage, writes junit.xml and coverage/
```

CI runs `lint` and `unit-test` from the shared `bouc-io/ci-templates` project.

- **Lint allows zero warnings.** Every ESLint rule is an error, and `max_warnings` in
  `.gitlab-ci.yml` is `"0"` as a second guard, so any finding fails the build. Fix the
  code; never silence a rule repo-wide or add `eslint-disable` to get green.
- **Formatting is enforced.** `format:check` gates, using prettier defaults with no config
  file. The generated Prisma client is excluded via `.prettierignore` (and from ESLint and
  coverage).

Two things to know before you ever run a bulk reformat here:

- **Prettier needs two passes.** It breaks some method chains across lines on the first
  pass and collapses them back on the second, so a single
  `npm run format` can leave `format:check` failing.
- **Prettier can wrap a statement out from under an `eslint-disable-next-line`.** That is
  why the suppressions in this repo use block `/* eslint-disable rule */ ... /* eslint-enable rule */`
  pairs, which survive re-wrapping. Keep them that way.

## License

[Elastic License 2.0](./LICENSE) — source-available; not OSI open source.
