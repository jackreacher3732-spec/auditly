import { toast } from "sonner";
import type { AuditReport } from "@shared/audit";

let current: AuditReport | null = null;
let token: string | null = null;
export function workspaceToken(): string {
  if (token) return token;
  try {
    const saved = localStorage.getItem("auditly:workspace");
    if (saved && /^[a-f0-9]{64}$/.test(saved)) return token = saved;
  } catch { /* private browsing can disable storage */ }
  token = Array.from(crypto.getRandomValues(new Uint8Array(32)), n => n.toString(16).padStart(2, "0")).join("");
  try { localStorage.setItem("auditly:workspace", token); }
  catch { token = null; throw new Error("Enable browser storage to use a persistent audit workspace."); }
  return token;
}

export function currentReport() {
  if (current) return current;
  try { return JSON.parse(sessionStorage.getItem("auditly:last-report") || "null") as AuditReport | null; }
  catch { return null; }
}
export function selectReport(report: AuditReport) {
  current = report;
  try { sessionStorage.setItem("auditly:last-report", JSON.stringify(report)); }
  catch { /* large reports still work within this session */ }
}

export interface LocalReport {
  id: string;
  url: string;
  scannedAt: string;
  score: number;
  pages: number;
  report: AuditReport;
}
function openHistory(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("auditly-history", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("reports", { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("Report history is unavailable."));
  });
}
async function storeRequest<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openHistory();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("reports", mode);
      const request = action(tx.objectStore("reports"));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
export async function listLocalReports() {
  const rows = await storeRequest("readonly", store => store.getAll()) as LocalReport[];
  return rows.sort((a, b) => b.scannedAt.localeCompare(a.scannedAt));
}
export async function deleteLocalReport(id: string) {
  await storeRequest("readwrite", store => store.delete(id));
}
export async function saveQuickReport(report: AuditReport) {
  selectReport(report);
  try {
    const id = crypto.randomUUID();
    await storeRequest("readwrite", store => store.put({ id, url: report.inputUrl, scannedAt: report.scannedAt, score: report.score, pages: report.pages.length, report } satisfies LocalReport));
    const rows = await listLocalReports();
    await Promise.all(rows.slice(20).map(row => deleteLocalReport(row.id)));
  } catch { toast.warning("Report available now, but browser history could not be saved."); }
}
