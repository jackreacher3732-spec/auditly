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
not counted as successful SEO measurements. Full large-site crawling would
need a durable job queue and persistent report storage.

The audit only connects to validated public HTTP(S) addresses, pins DNS
answers to connections, revalidates redirects and limits concurrent audits
per warm instance. For internet-scale traffic, also configure distributed
rate limiting and PageSpeed quotas, and add alerts/longer runtime-log retention.
