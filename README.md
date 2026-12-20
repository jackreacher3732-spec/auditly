# SEO Audit & Checkup

React / Express / tRPC / Drizzle starter, adapted from the Sandbox web-db-user template.

- `pnpm dev`: development server; honors `PORT` (default 3000).
- `pnpm build` / `pnpm start`: build and serve `dist/index.js` and `dist/public/`.
- `pnpm db:migrate`: apply checked-in migrations. `pnpm db:push`: generate and apply new schema changes.
- `pnpm check` / `pnpm test`: types and application tests.

Start with the Webdev skill's default-template guide. Platform login, storage, payments and service contracts live in its shared references; read the relevant capability before extending its helper.

`server/_core/publicConfig.ts` exposes only named public runtime values. Private keys stay server-side. The platform serves managed `/manus-storage/` assets; the application does not register a second proxy.

Platform configuration is readable and editable through `webdev.config`. Default settings are initial values, not enforced constraints. The agent may modify the files, commands and configuration or follow the flexible guide for another stack.

## Vercel deployment and audit limits

The project uses Node.js 24 and pnpm 10.34.5. `pnpm build` fails if
TypeScript checks fail. Run `pnpm test` before deploying. GitHub CI repeats
the build/check/test sequence and dependency security audit on pull requests and branch pushes.
Enable required status checks for main in GitHub settings to enforce this gate.

Configure `PAGESPEED_API_KEY` as a sensitive server-only Vercel environment
variable (use a separate, quota-limited key for preview testing). Without it,
the audit continues and explicitly marks PageSpeed as not configured.

The public audit deliberately leaves headroom under the 60-second function
limit: network calls have a shared 42-second budget, and crawls sample up to
25 pages with bounded DNS, redirects, response bodies and link checks.
A partial report is expected on slow or large sites; unavailable checks are
not counted as successful SEO measurements. An optional deep-audit workspace is described below.

The audit only connects to validated public HTTP(S) addresses, pins DNS
answers to connections, revalidates redirects and limits concurrent audits
per warm instance. For internet-scale traffic, enable the database-backed
rate limits below, configure PageSpeed quotas, and add alerts/runtime-log retention.

## Optional deep-audit workspace

Quick audits still run with no database, up to 25 pages per audit; the
browser keeps up to 20 quick reports in IndexedDB where storage is allowed.
Deep audits support up to 100 attempted page URLs, with bounded discovery,
crawl checkpoints, and separate report finalization. The UI advances
checkpoints while the progress screen is open; a durable database lease
allows resuming interrupted requests and protects against simultaneous workers.
Reports expire after 30 days and are stored in a browser-linked workspace:
the browser holds a random access token, and the database stores its hash.
Clearing browser storage loses access. This is not account synchronization.

To enable deep audits in an **isolated preview** first:

1. Provision or use an authorized MySQL-compatible database with transactions.
   Set its connection string as a sensitive server-side `DATABASE_URL`. Use
   separate preview and production databases; do not share user data.
2. Review the checked-in migration `drizzle/0001_audit_jobs.sql`. Apply pending
   migrations with `pnpm db:migrate` against the correct database. Do not run
   automatic migrations on every function invocation.
3. Redeploy and verify a deep scan, browser refresh/resume, cancel, deletion,
   report retrieval and rate limiting against the actual database.

For unattended processing and daily/weekly scheduling:

- Configure a randomly generated, sensitive `AUDIT_WORKER_SECRET` (at least
  32 characters). Keep it out of client code, links, and logs.
- Configure a trusted external scheduler to call `GET /api/audit-worker` with
  `Authorization: Bearer <AUDIT_WORKER_SECRET>` regularly (e.g. every minute
  if your plan supports it). No cron is auto-provisioned by this code. Vercel
  Cron plan frequency and authentication constraints must be checked first.
  A tick queues due work, removes expired jobs/rate counters, and advances at
  most one bounded audit step. Running jobs can take several ticks to finish.
  Only schedule websites you are authorized to audit repeatedly.
- Database-backed rate limiting applies to quick and new deep audits, with
  workspace and client caps for new deep scans and schedules. Without a
  database, only the existing per-instance quick audit guard applies.
- Monitor structured runtime `audit_step`, `audit_step_failed`, and
  `audit_worker_failed` events. Configure operational alerts and quotas
  separately. No paid database, scheduler, or monitoring add-on is created
  automatically. Live database and worker smoke tests are required before
  production rollout.
