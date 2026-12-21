# Relay architecture and release runbook

Relay is incomplete and is not approved for real customer data. This document records the current implementation and remaining release work.

## Data flow and boundaries

```mermaid
flowchart LR
  Browser -->|Supabase session| Next[Next.js server actions]
  Next -->|user session and RLS| DB[(Supabase Postgres)]
  Next -->|explicit analysis, server key| AI[OpenAI]
  Next -->|approved action| Local[Relay sandbox database]
  Next -. disabled worker .-> Jobs[Inngest]
  Jobs -. synthetic records only .-> CRM[Separate loopback sandbox CRM]
  Next -. owner consent and selection, disabled .-> Gmail[Gmail MCP]
```

Customer messages, documents, model output and tool responses are untrusted text. Database functions enforce role and action-state checks; RLS restricts authenticated reads. AI output is schema-checked and quotes must match the input, but citation membership does not establish that a generated statement is supported. A human must review the evidence. Approval of a CRM change applies to its exact before/after state; knowledge changes, including document deletion, invalidate older action approvals. Draft approval applies to the saved text and is displayed as out of date if knowledge changes. Nothing sends email. Owners and operators can manually enter requests; manual records have no automatic expiry; owners can delete individual manual or imported requests, or delete the workspace. Deleting an imported request does not delete the original email. This path must not be used with real customer data until the release gates are satisfied.

The separate synthetic CRM is a local test service. The Inngest path, Gmail OAuth and Gmail import remain disabled; do not interpret flags or code presence as a working hosted connection. Gmail's read-only OAuth scope can cover the entire mailbox even though Relay requires explicit selection for each import.

## Disposable demo

Use the README walkthrough in a clean checkout. The launcher refuses Next development environment files, passes only basic system variables and synthetic settings to the child process, and binds both servers to loopback on temporary ports. Use the printed URL for each run. Stop with Ctrl+C before starting another instance. Restart after a stale session or interrupted run. All browsers share one operator identity and signing in again replaces the previous session.

The demo adapter only supports the local walkthrough and a subset of workspace queries. Its extra ticket table and trigger live in memory. Never apply them to a hosted database. Run `npm run test:demo:db` and `npm run test:demo` to check this path. PGlite serializes database work, so overlapping requests here do not establish multi-connection behavior. Supabase Auth, PostgREST and hosted RLS still require separate verification.

## Local verification

1. Install Node.js 22.13 or later and run `npm ci` in the project directory.
2. Run `npm run lint`, `npm test`, `npm run test:db`, and `npm run build`.
3. Install a Playwright Chromium browser with `npx playwright install chromium`; then run `npm run test:e2e:mock`. This uses a synthetic local backend, not a real Supabase instance.
4. Run `npm audit --omit=dev --audit-level=high`. The current install reports moderate advisories and no high findings, using an Inngest-scoped Zod override outside its declared range. Local Dev Server synthetic execution, duplicate-event suppression, and recovery from one simulated RPC 503 passed; keep durable jobs disabled until hosted compatibility and recovery are verified.
5. `npm run eval:baseline` evaluates the deterministic keyword baseline; it is not an AI quality or customer-outcome measurement. The paid live evaluation is separately guarded and should use only synthetic fixtures.

## Hosted setup and recovery

- Use a disposable Supabase project to test all migrations and authorization checks before changing a hosted project. For a new, empty project, apply `supabase/fresh-project.sql` in the SQL Editor, copy `.env.verify.example` to `.env.verify.local`, fill in the disposable project values, and run `npm run verify:hosted -- --confirm`. The script creates temporary synthetic users and workspaces, checks tables, fixtures, cross-organization reads and writes, draft review, approval, execution, audit, knowledge search, viewer permissions and the latest migration columns, then removes what it created. It must never receive a production service key. Migration 001 was applied manually to the existing project; inspect the actual schema and migration history before using a migration tool. Do not blindly replay migration 001 or mark migration history as applied without verifying the schema.
- The generated `supabase/hosted-existing-project.sql` contains migrations 002 onward in one transaction and is only for a project with migration 001 fully applied and no later Relay migration. `npm run db:bundle` regenerates it; `npm run test:bundle` checks its contents, local rollback and a simulated existing-workspace upgrade. Inspect the actual hosted schema first: the guard detects some partial states but cannot prove schema equivalence. The bundle does not update Supabase CLI migration history. Do not run CLI migrations blindly after manual SQL; reconcile history only after verifying the actual schema and consulting Supabase documentation.
- Back up and verify recovery procedures before applying any migration to an existing project. Apply reviewed pending migrations in order, then test sign-in, role boundaries, cross-organization access, knowledge replacement, action approval and retry on disposable records. Local PGlite success does not prove hosted Supabase behavior.
- Shared demo: set `RELAY_ENABLE_DEMO_LOGIN=true`, `RELAY_DEMO_EMAIL`, `RELAY_DEMO_PASSWORD` and the server-only `SUPABASE_SERVICE_ROLE_KEY`. Run `npm run demo:reset -- --confirm` after deployment and on a schedule (Supabase cron or a protected GitHub Actions workflow). `.github/workflows/demo-reset.yml` runs nightly at 02:17 UTC and on manual dispatch; configure repository secrets `RELAY_SUPABASE_URL`, `RELAY_SUPABASE_PUBLISHABLE_KEY`, `RELAY_SUPABASE_SERVICE_ROLE_KEY`, `RELAY_DEMO_EMAIL`, and `RELAY_DEMO_PASSWORD`. The workflow fails closed if any secret is missing. The reset recreates one synthetic workspace, seeds 50 cases and knowledge, and demotes the demo account to operator. Operators can review and execute actions but cannot delete the workspace, knowledge or requests. Treat the demo account as public: never put real customer data in that workspace, never grant it owner access, and rotate the password if it is exposed. The reset script must only receive a disposable/demo service key. See `docs/HOSTED_VERIFICATION.md`, `docs/DEMO_SCRIPT.md`, and `docs/PORTFOLIO.md`.
- Keep `.env.local` and service-role, OAuth, encryption, worker and model keys server-side and out of source control. Revoke and replace credentials exposed in chat. Configure deployment secrets through the hosting provider, not in repository files.
- Enable only the features whose service configuration, security review and end-to-end tests have passed. In particular, Gmail import also requires a verified retention worker; environment flags are assertions, not proof of retention.
- For an uncertain external CRM dispatch, inspect the action and reconcile by its action ID. Do not blindly resend a write that may already have succeeded. Workspace deletion is intentionally blocked when external sandbox dispatch records exist because coordinated cleanup is not implemented.
- A deployment rollback can restore a previous application version, but it does not automatically undo database changes or external writes. Restore data only from a verified backup with a separately reviewed recovery plan.

## Remaining release gates

Review the provisional dependency override and remaining advisories, validate migrations and RLS in hosted Supabase, connect and test live OpenAI with bounded quota, verify durable job failure and recovery on the hosted worker, complete a real browser end-to-end run, and review the security and retention controls. Gmail additionally requires Google's access prerequisites, privacy review and a test identity. Public hosting and a recorded walkthrough remain outstanding.
