import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, lt, lte, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { RequestHandler } from "express";
import { auditJobs, auditRateLimits, auditSchedules } from "../drizzle/schema";
import type { AuditReport } from "../shared/audit";
import type { AuditCadence, AuditJobSummary, AuditReportHeader } from "../shared/jobs";
import { getDb, hasDatabaseConfig } from "./db";
import { advanceAuditCrawl, crawlFinished, DEEP_CRAWL_LIMIT, finishDeepCrawl, initializeDeepCrawl, normalizeInputUrl, type AuditCrawlState } from "./audit";

const DAY = 86_400_000;
const LEASE_MS = 70_000;
const JOB_TTL = 30 * DAY;
const ACTIVE = ["queued", "crawling", "finalizing"] as const;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
type Row = typeof auditJobs.$inferSelect;

export function jobCapabilities() {
  const databaseReady = hasDatabaseConfig();
  return { deepAudit: databaseReady, scheduled: Boolean(databaseReady && (process.env.AUDIT_WORKER_SECRET?.length ?? 0) >= 32),
    deepLimit: DEEP_CRAWL_LIMIT };
}
export function ownerHash(token: string) {
  // Tokens are generated with 256 bits of entropy by the browser.
  if (!/^[0-9a-f]{64}$/.test(token)) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid workspace token." });
  return createHash("sha256").update(token).digest("hex");
}
async function database() {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Deep audits require the project database to be configured." });
  return db;
}
function summary(row: Row): AuditJobSummary {
  return { id: row.id, inputUrl: row.inputUrl, status: row.status, scanned: row.scanned,
    discovered: row.discovered, limit: DEEP_CRAWL_LIMIT, message: row.message,
    createdAt: row.createdAt, updatedAt: row.updatedAt, busy: row.leaseUntil > Date.now() };
}
function newJob(owner: string, rawUrl: string): typeof auditJobs.$inferInsert {
  const now = Date.now();
  return { id: randomUUID(), ownerHash: owner, inputUrl: normalizeInputUrl(rawUrl).href,
    status: "queued", createdAt: now, updatedAt: now, expiresAt: now + JOB_TTL };
}

async function rateLimit(scope: string, max: number, windowMs: number) {
  const db = await database();
  const now = Date.now();
  const expiresAt = (Math.floor(now / windowMs) + 1) * windowMs;
  const key = createHash("sha256").update(scope + ":" + expiresAt).digest("hex");
  await db.insert(auditRateLimits).values({ key, count: 1, expiresAt }).onDuplicateKeyUpdate({
    set: { count: sql`${auditRateLimits.count} + 1` },
  });
  const [row] = await db.select({ count: auditRateLimits.count }).from(auditRateLimits).where(eq(auditRateLimits.key, key));
  if (!row || row.count > max) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Audit limit reached. Please try again later." });
}

export async function limitQuickAudit(client: string) {
  if (!jobCapabilities().deepAudit) return; // existing per-instance guard remains the fallback without DB
  await rateLimit("quick:" + client, 20, 3_600_000);
}
export function clientRateKey(address: string) {
  // Avoid storing raw client IPs. Prefer a server-held secret for hashing.
  return createHmac("sha256", process.env.AUDIT_WORKER_SECRET || "auditly-rate-v1").update(address).digest("hex");
}
export async function startJob(token: string, rawUrl: string, client: string) {
  const owner = ownerHash(token);
  const row = newJob(owner, rawUrl);
  await rateLimit("deep-owner:" + owner, 5, 3_600_000);
  await rateLimit("deep-client:" + client, 10, 3_600_000);
  const db = await database();
  await db.insert(auditJobs).values(row);
  return getJob(token, row.id);
}
async function getRow(owner: string, id: string): Promise<Row> {
  const db = await database();
  const [row] = await db.select().from(auditJobs).where(and(eq(auditJobs.id, id), eq(auditJobs.ownerHash, owner), gt(auditJobs.expiresAt, Date.now()))).limit(1);
  if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Audit not found or expired." });
  return row;
}
export async function getJob(token: string, id: string) { return summary(await getRow(ownerHash(token), id)); }

export async function getHistory(token: string) {
  const db = await database();
  // Do not return the large report/snapshot blobs in history.
  const rows = await db.select({ id: auditJobs.id, inputUrl: auditJobs.inputUrl, status: auditJobs.status,
    scanned: auditJobs.scanned, discovered: auditJobs.discovered, message: auditJobs.message,
    createdAt: auditJobs.createdAt, updatedAt: auditJobs.updatedAt, leaseUntil: auditJobs.leaseUntil,
  }).from(auditJobs).where(and(eq(auditJobs.ownerHash, ownerHash(token)), gt(auditJobs.expiresAt, Date.now())))
    .orderBy(desc(auditJobs.createdAt)).limit(50);
  return rows.map(row => ({ id: row.id, inputUrl: row.inputUrl, status: row.status, scanned: row.scanned,
    discovered: row.discovered, message: row.message, limit: DEEP_CRAWL_LIMIT,
    createdAt: row.createdAt, updatedAt: row.updatedAt, busy: row.leaseUntil > Date.now() }));
}

export async function cancelJob(token: string, id: string) {
  const row = await getRow(ownerHash(token), id);
  const db = await database();
  await db.update(auditJobs).set({ status: "cancelled", snapshot: null, leaseUntil: 0, revision: sql`${auditJobs.revision} + 1`, updatedAt: Date.now() })
    .where(and(eq(auditJobs.id, row.id), eq(auditJobs.ownerHash, row.ownerHash), inArray(auditJobs.status, [...ACTIVE])));
  return getJob(token, id);
}

export async function deleteJob(token: string, id: string) {
  const row = await getRow(ownerHash(token), id);
  const db = await database();
  await db.delete(auditJobs).where(and(eq(auditJobs.id, row.id), eq(auditJobs.ownerHash, row.ownerHash)));
  return { deleted: true };
}

// One claim/step is a bounded request. The revision fences off stale workers,
// and a dead Vercel invocation releases its lease automatically after 70 seconds.
async function advanceRow(row: Row) {
  if (!ACTIVE.some(status => status === row.status) || row.leaseUntil > Date.now()) return;
  const db = await database();
  const now = Date.now();
  const revision = row.revision + 1;
  const [claim] = await db.update(auditJobs).set({ leaseUntil: now + LEASE_MS, revision, updatedAt: now })
    .where(and(eq(auditJobs.id, row.id), eq(auditJobs.revision, row.revision), eq(auditJobs.status, row.status), lte(auditJobs.leaseUntil, now), gt(auditJobs.expiresAt, now)));
  if (!claim.affectedRows) return;
  const persist = async (data: Partial<typeof auditJobs.$inferInsert>) => {
    await db.update(auditJobs).set({ ...data, leaseUntil: 0, updatedAt: Date.now() })
      .where(and(eq(auditJobs.id, row.id), eq(auditJobs.revision, revision)));
  };
  try {
    if (row.status === "queued") {
      const state = await initializeDeepCrawl(row.inputUrl);
      const snapshot = JSON.stringify(state);
      if (Buffer.byteLength(snapshot) > MAX_SNAPSHOT_BYTES) throw new Error("Initial crawl state exceeded storage limit");
      await persist({ status: crawlFinished(state) ? "finalizing" : "crawling", snapshot, scanned: 1, discovered: state.discovered.length + state.queue.length });
    } else {
      if (!row.snapshot) throw new Error("Missing audit checkpoint");
      const state = JSON.parse(row.snapshot) as AuditCrawlState;
      if (row.status === "crawling") {
        await advanceAuditCrawl(state, Date.now() + 16_000, 2);
        let snapshot = JSON.stringify(state);
        // Preserve a bounded checkpoint and truthful partial result.
        if (Buffer.byteLength(snapshot) > MAX_SNAPSHOT_BYTES) {
          state.discoveryCapped = true;
          // The previous checkpoint is guaranteed to fit; finish that partial crawl.
          const previous = JSON.parse(row.snapshot) as AuditCrawlState;
          previous.discoveryCapped = true;
          snapshot = JSON.stringify(previous);
          await persist({ status: "finalizing", snapshot });
          return;
        }
        await persist({ status: crawlFinished(state) ? "finalizing" : "crawling", snapshot,
          scanned: 1 + state.extraPages.length, discovered: state.discovered.length + state.queue.length });
      } else {
        const report = await finishDeepCrawl(state);
        const serialized = JSON.stringify(report);
        if (Buffer.byteLength(serialized) > MAX_SNAPSHOT_BYTES) throw new Error("Report exceeds storage limit");
        await persist({ status: "completed", report: serialized, snapshot: null, scanned: report.pages.length, discovered: report.crawl.pagesDiscovered });
      }
    }
    console.info(JSON.stringify({ event: "audit_step", jobId: row.id, phase: row.status, elapsedMs: Date.now() - now }));
  } catch (error) {
    // No URL, request headers, secrets, or provider payload in monitoring logs.
    console.error(JSON.stringify({ event: "audit_step_failed", jobId: row.id, phase: row.status, elapsedMs: Date.now() - now, kind: error instanceof Error ? error.name : "unknown" }));
    await persist({ status: "failed", snapshot: null, message: error instanceof TRPCError ? error.message : "Audit could not finish. Retry the website checkup." });
  }
}
export async function advanceJob(token: string, id: string) {
  const row = await getRow(ownerHash(token), id);
  await advanceRow(row);
  return getJob(token, id);
}

async function readReport(token: string, id: string): Promise<AuditReport> {
  const row = await getRow(ownerHash(token), id);
  if (row.status !== "completed" || !row.report) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Report is not ready." });
  return JSON.parse(row.report) as AuditReport;
}
export async function reportHeader(token: string, id: string): Promise<AuditReportHeader> {
  const { pages, checks, ...rest } = await readReport(token, id);
  return { ...rest, pageCount: pages.length, checkCount: checks.length };
}
export async function reportPart(token: string, id: string, kind: "pages" | "checks", offset: number) {
  const report = await readReport(token, id);
  return kind === "pages" ? { pages: report.pages.slice(offset, offset + 3), checks: [] }
    : { pages: [], checks: report.checks.slice(offset, offset + 3) };
}

const interval = (cadence: AuditCadence) => cadence === "daily" ? DAY : 7 * DAY;
export async function createSchedule(token: string, rawUrl: string, cadence: AuditCadence, client: string) {
  if (!jobCapabilities().scheduled) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Configure the audit worker before enabling schedules." });
  const owner = ownerHash(token);
  const url = normalizeInputUrl(rawUrl).href;
  // Require a completed deep audit of this URL before creating recurring traffic.
  const db = await database();
  const [completed] = await db.select({ id: auditJobs.id }).from(auditJobs)
    .where(and(eq(auditJobs.ownerHash, owner), eq(auditJobs.inputUrl, url), eq(auditJobs.status, "completed"), gt(auditJobs.expiresAt, Date.now()))).limit(1);
  if (!completed) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Complete a deep audit of this website before scheduling." });
  await rateLimit("schedule-owner:" + owner, 3, DAY);
  await rateLimit("schedule-client:" + client, 5, DAY);
  const existing = await getSchedules(token);
  if (existing.length >= 3) throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "At most three schedules per workspace." });
  if (existing.some(item => item.inputUrl === url)) throw new TRPCError({ code: "CONFLICT", message: "This website already has a schedule." });
  const now = Date.now();
  const next = { id: randomUUID(), ownerHash: owner, inputUrl: url, cadence, nextRunAt: now + interval(cadence), createdAt: now };
  await db.insert(auditSchedules).values(next);
  return { id: next.id, inputUrl: url, cadence, nextRunAt: next.nextRunAt };
}
export async function getSchedules(token: string) {
  const db = await database();
  return db.select({ id: auditSchedules.id, inputUrl: auditSchedules.inputUrl, cadence: auditSchedules.cadence, nextRunAt: auditSchedules.nextRunAt })
    .from(auditSchedules).where(eq(auditSchedules.ownerHash, ownerHash(token))).orderBy(asc(auditSchedules.nextRunAt)).limit(20);
}
export async function deleteSchedule(token: string, id: string) {
  const db = await database();
  await db.delete(auditSchedules).where(and(eq(auditSchedules.id, id), eq(auditSchedules.ownerHash, ownerHash(token))));
  return { deleted: true };
}

// A trusted external scheduler (or compatible Vercel Cron) may call this
// repeatedly. Each tick advances at most one job phase; never loops to timeout.
export async function workerTick() {
  const db = await database();
  const now = Date.now();
  await db.delete(auditRateLimits).where(lt(auditRateLimits.expiresAt, now));
  await db.delete(auditJobs).where(and(lt(auditJobs.expiresAt, now), lte(auditJobs.leaseUntil, now)));
  const due = await db.select().from(auditSchedules).where(lte(auditSchedules.nextRunAt, now)).orderBy(asc(auditSchedules.nextRunAt)).limit(3);
  for (const schedule of due) {
    await db.transaction(async tx => {
      // Claim the due date atomically; do not queue duplicate or catch-up runs.
      const [claim] = await tx.update(auditSchedules).set({ nextRunAt: now + interval(schedule.cadence) })
        .where(and(eq(auditSchedules.id, schedule.id), eq(auditSchedules.nextRunAt, schedule.nextRunAt)));
      if (!claim.affectedRows) return;
      const [pending] = await tx.select({ id: auditJobs.id }).from(auditJobs).where(and(eq(auditJobs.ownerHash, schedule.ownerHash), eq(auditJobs.inputUrl, schedule.inputUrl), inArray(auditJobs.status, [...ACTIVE]), gt(auditJobs.expiresAt, now))).limit(1);
      if (!pending) await tx.insert(auditJobs).values(newJob(schedule.ownerHash, schedule.inputUrl));
    });
  }
  const [next] = await db.select().from(auditJobs).where(and(inArray(auditJobs.status, [...ACTIVE]), lte(auditJobs.leaseUntil, now), gt(auditJobs.expiresAt, now)))
    .orderBy(asc(auditJobs.updatedAt)).limit(1);
  if (next) await advanceRow(next);
  return { ok: true, advanced: Boolean(next) };
}
export function workerAuthorized(header: string | undefined, secret = process.env.AUDIT_WORKER_SECRET): boolean {
  if (!secret || secret.length < 32 || !header?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice(7));
  const expected = Buffer.from(secret);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
export const auditWorkerHandler: RequestHandler = async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!workerAuthorized(req.headers.authorization)) { res.status(401).json({ error: "Unauthorized" }); return; }
  try { res.json(await workerTick()); }
  catch { console.error(JSON.stringify({ event: "audit_worker_failed" })); res.status(503).json({ error: "Worker unavailable" }); }
};
