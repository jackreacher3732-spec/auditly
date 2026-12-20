import type { AuditReport } from "./audit";

export type AuditJobStatus = "queued" | "crawling" | "finalizing" | "completed" | "failed" | "cancelled";
export type AuditCadence = "daily" | "weekly";
export interface AuditJobSummary {
  id: string;
  inputUrl: string;
  status: AuditJobStatus;
  scanned: number;
  discovered: number;
  limit: number;
  message: string | null;
  createdAt: number;
  updatedAt: number;
  busy: boolean;
}
export interface AuditScheduleSummary {
  id: string;
  inputUrl: string;
  cadence: AuditCadence;
  nextRunAt: number;
}
export type AuditReportHeader = Omit<AuditReport, "pages" | "checks"> & { pageCount: number; checkCount: number };
