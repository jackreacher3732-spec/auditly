import { bigint, index, int, longtext, mysqlEnum, mysqlTable, text, timestamp, varchar } from "drizzle-orm/mysql-core";

/**
 * Core user table backing auth flow.
 * Extend this file with additional tables as your product grows.
 * Columns use camelCase to match both database fields and generated types.
 */
export const users = mysqlTable("users", {
  /**
   * Surrogate primary key. Auto-incremented numeric value managed by the database.
   * Use this for relations between tables.
   */
  id: int("id").autoincrement().primaryKey(),
  /** Manus OAuth identifier (openId) returned from the OAuth callback. Unique per user. */
  openId: varchar("openId", { length: 64 }).notNull().unique(),
  name: text("name"),
  email: varchar("email", { length: 320 }),
  loginMethod: varchar("loginMethod", { length: 64 }),
  role: mysqlEnum("role", ["user", "admin"]).default("user").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().onUpdateNow().notNull(),
  lastSignedIn: timestamp("lastSignedIn").defaultNow().notNull(),
});

export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

// TODO: Add your tables here
// Anonymous browser workspaces use hashed capabilities, never public job IDs as auth.
export const auditJobs = mysqlTable("audit_jobs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  ownerHash: varchar("owner_hash", { length: 64 }).notNull(),
  inputUrl: varchar("input_url", { length: 2048 }).notNull(),
  status: mysqlEnum("status", ["queued", "crawling", "finalizing", "completed", "failed", "cancelled"]).notNull().default("queued"),
  snapshot: longtext("snapshot"),
  report: longtext("report"),
  scanned: int("scanned").notNull().default(0),
  discovered: int("discovered").notNull().default(0),
  message: varchar("message", { length: 500 }),
  revision: int("revision").notNull().default(0),
  leaseUntil: bigint("lease_until", { mode: "number" }).notNull().default(0),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
}, t => [index("audit_jobs_owner").on(t.ownerHash, t.createdAt), index("audit_jobs_work").on(t.status, t.leaseUntil, t.updatedAt), index("audit_jobs_expiry").on(t.expiresAt)]);

export const auditSchedules = mysqlTable("audit_schedules", {
  id: varchar("id", { length: 36 }).primaryKey(),
  ownerHash: varchar("owner_hash", { length: 64 }).notNull(),
  inputUrl: varchar("input_url", { length: 2048 }).notNull(),
  cadence: mysqlEnum("cadence", ["daily", "weekly"]).notNull(),
  nextRunAt: bigint("next_run_at", { mode: "number" }).notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
}, t => [index("audit_schedules_owner").on(t.ownerHash), index("audit_schedules_due").on(t.nextRunAt)]);

export const auditRateLimits = mysqlTable("audit_rate_limits", {
  key: varchar("key", { length: 64 }).primaryKey(),
  count: int("count").notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
}, t => [index("audit_rate_expiry").on(t.expiresAt)]);
