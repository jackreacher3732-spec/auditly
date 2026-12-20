import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, Clock3, LoaderCircle, RefreshCw } from "lucide-react";
import { Link, useLocation, useParams } from "wouter";
import Brand from "@/components/Brand";
import { trpc } from "@/lib/trpc";
import { deleteLocalReport, listLocalReports, selectReport, workspaceToken, type LocalReport } from "@/lib/auditHistory";
import type { AuditJobSummary, AuditScheduleSummary, AuditCadence } from "@shared/jobs";
import type { AuditReport } from "@shared/audit";

const active = (status: string) => ["queued", "crawling", "finalizing"].includes(status);
const date = (time: string | number) => new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const errorText = (error: unknown) => error instanceof Error ? error.message : "Request failed. Please retry.";
function Shell({ title, children }: { title: string; children: ReactNode }) {
  return <div className="report-page"><header className="report-header"><div className="report-header-inner"><Brand /><div className="report-header-actions"><Link href="/history" className="report-back">History</Link><Link href="/" className="report-back"><ArrowLeft size={15} /> New checkup</Link></div></div></header><main className="report-container workspace-container"><h1>{title}</h1>{children}</main></div>;
}

export function JobProgress() {
  const { id = "" } = useParams<{ id: string }>();
  const [, navigate] = useLocation();
  const client = trpc.useUtils().client;
  const [job, setJob] = useState<AuditJobSummary>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function next(readOnly = false) {
      try {
        const input = { id, token: workspaceToken() };
        const result = await (readOnly ? client.audit.status.mutate(input) : client.audit.advance.mutate(input));
        if (disposed) return;
        setJob(result);
        if (active(result.status) && !paused) timer = setTimeout(() => void next(), result.busy ? 1800 : 250);
      } catch (e) { if (!disposed) setError(errorText(e)); }
    }
    setError("");
    void next(true);
    return () => { disposed = true; clearTimeout(timer); };
  }, [client, id, generation, paused]);

  const cancel = async () => {
    setPaused(true);
    try { setJob(await client.audit.cancel.mutate({ id, token: workspaceToken() })); }
    catch (e) { setError(errorText(e)); }
  };
  const open = async () => {
    setLoading(true); setError("");
    try {
      const input = { id, token: workspaceToken() };
      const { pageCount, checkCount, ...header } = await client.audit.reportHeader.mutate(input);
      const pages: AuditReport["pages"] = [], checks: AuditReport["checks"] = [];
      for (let offset = 0; offset < pageCount; offset += 3) pages.push(...(await client.audit.reportPart.mutate({ ...input, kind: "pages", offset })).pages);
      for (let offset = 0; offset < checkCount; offset += 3) checks.push(...(await client.audit.reportPart.mutate({ ...input, kind: "checks", offset })).checks);
      selectReport({ ...header, pages, checks });
      navigate("/report");
    } catch (e) { setError(errorText(e)); }
    finally { setLoading(false); }
  };
  const phase = job?.status ?? "queued";
  return <Shell title="Deep audit">
    <section className="workspace-panel">
      <div className="workspace-row"><div><h2>{job?.inputUrl ?? "Loading audit…"}</h2><p className="workspace-note">{job ? date(job.createdAt) : "Retrieving saved progress"}</p></div><span className="workspace-status" data-status={phase}>{phase}</span></div>
      <label className="workspace-progress-label">{job?.scanned ?? 0} / {job?.limit ?? 100} page budget scanned</label>
      <progress value={phase === "completed" ? 100 : (job?.scanned ?? 0) / (job?.limit ?? 100) * 100} max={100} aria-label="Page budget progress" />
      <p className="workspace-note" role="status">{phase === "finalizing" ? "Assembling findings and requesting speed signals…" : phase === "completed" ? "Report ready. The crawl may have finished before using the full page budget." : job?.message || (active(phase) ? "Progress is saved between batches. Leave and return to resume; unattended work requires a configured worker." : "This audit has ended.")}</p>
      {error && <p className="audit-error" role="alert">{error}</p>}
      <div className="workspace-actions">{phase === "completed" ? <button className="primary-button" onClick={() => void open()} disabled={loading}>{loading && <LoaderCircle size={15} className="spin" />} {loading ? "Loading report…" : "Open report"}</button> : active(phase) && <><button className="outline-button" onClick={() => { setPaused(false); setGeneration(n => n + 1); }} disabled={!error && !paused}> <RefreshCw size={14} /> Resume / retry</button><button className="outline-button" onClick={() => void cancel()}>Cancel audit</button></>}<Link className="outline-button" href="/history">Back to history</Link></div>
    </section>
  </Shell>;
}

export function AuditHistory() {
  const client = trpc.useUtils().client;
  const caps = trpc.audit.capabilities.useQuery();
  const [, navigate] = useLocation();
  const [local, setLocal] = useState<LocalReport[]>([]);
  const [jobs, setJobs] = useState<AuditJobSummary[]>([]);
  const [schedules, setSchedules] = useState<AuditScheduleSummary[]>([]);
  const [error, setError] = useState("");
  const [localError, setLocalError] = useState("");
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState("");
  const [cadence, setCadence] = useState<AuditCadence>("weekly");
  const [authorized, setAuthorized] = useState(false);

  async function refresh() {
    setError("");
    try { setLocal(await listLocalReports()); setLocalError(""); }
    catch { setLocalError("Browser report history is unavailable."); }
    if (!caps.data?.deepAudit) return;
    try {
      const token = workspaceToken();
      setJobs(await client.audit.history.mutate({ token }));
      if (caps.data.scheduled) setSchedules(await client.audit.schedules.mutate({ token }));
    } catch (e) { setError(errorText(e)); }
  }
  useEffect(() => { void refresh(); }, [caps.data?.deepAudit, caps.data?.scheduled, client]);
  async function act(action: () => Promise<unknown>) {
    setBusy(true); setError("");
    try { await action(); await refresh(); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  const schedule = (e: FormEvent) => {
    e.preventDefault();
    if (!authorized) return;
    void act(async () => { await client.audit.createSchedule.mutate({ token: workspaceToken(), url, cadence, authorized: true }); setUrl(""); setAuthorized(false); });
  };
  return <Shell title="Audit history">
    <p className="workspace-note">Quick reports stay in this browser (up to 20). Deep reports stay in your browser-linked workspace for 30 days. Clearing site storage removes access to that workspace.</p>
    {error && <p className="audit-error" role="alert">{error}</p>}
    <section className="workspace-panel"><div className="workspace-row"><h2>Deep audits</h2><button className="outline-button" disabled={busy} onClick={() => void refresh()}><RefreshCw size={14} /> Refresh</button></div>
      {!caps.data?.deepAudit ? <p className="workspace-note">{caps.isLoading ? "Checking workspace availability…" : "Deep audits need a configured project database."}</p> : jobs.length === 0 ? <p className="workspace-note">No deep audits yet.</p> : jobs.map(job => <div className="workspace-item" key={job.id}><div><strong>{job.inputUrl}</strong><p>{date(job.createdAt)} · {job.scanned} pages · {job.status}</p></div><div className="workspace-actions"><Link href={"/jobs/" + job.id} className="outline-button">{job.status === "completed" ? "Open" : active(job.status) ? "Resume" : "Details"}</Link><button disabled={busy} className="outline-button" onClick={() => { if (window.confirm("Delete this saved audit?")) void act(() => client.audit.delete.mutate({ token: workspaceToken(), id: job.id })); }}>Delete</button></div></div>)}
    </section>
    <section className="workspace-panel"><h2>Quick reports</h2>{localError && <p className="workspace-note">{localError}</p>}{local.length === 0 && !localError ? <p className="workspace-note">No saved quick reports yet.</p> : local.map(item => <div className="workspace-item" key={item.id}><div><strong>{item.url}</strong><p>{date(item.scannedAt)} · {item.pages} pages · Score {item.score}/100</p></div><div className="workspace-actions"><button className="outline-button" onClick={() => { selectReport(item.report); navigate("/report"); }}>Open</button><button disabled={busy} className="outline-button" onClick={() => void act(() => deleteLocalReport(item.id))}>Delete</button></div></div>)}</section>
    <section className="workspace-panel"><h2><Clock3 size={19} /> Scheduled audits</h2>{!caps.data?.scheduled ? <p className="workspace-note">Enable a database and secure audit worker to schedule recurring scans.</p> : <><p className="workspace-note">Complete a deep audit first. Schedules need a running worker and may start after their due time.</p><form onSubmit={schedule} className="workspace-schedule"><input aria-label="Website URL to schedule" required value={url} onChange={e => setUrl(e.target.value)} placeholder="https://your-site.com" /><select aria-label="Frequency" value={cadence} onChange={e => setCadence(e.target.value as AuditCadence)}><option value="weekly">Weekly</option><option value="daily">Daily</option></select><label><input type="checkbox" checked={authorized} onChange={e => setAuthorized(e.target.checked)} /> I am authorized to scan this website on a recurring basis.</label><button className="primary-button" disabled={busy || !authorized}>Create schedule</button></form>{schedules.map(item => <div className="workspace-item" key={item.id}><div><strong>{item.inputUrl}</strong><p>{item.cadence} · Next due {date(item.nextRunAt)}</p></div><button className="outline-button" disabled={busy} onClick={() => void act(() => client.audit.deleteSchedule.mutate({ token: workspaceToken(), id: item.id }))}>Remove</button></div>)}</>}</section>
  </Shell>;
}
