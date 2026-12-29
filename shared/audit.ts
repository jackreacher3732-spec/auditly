export const AUDIT_CATEGORIES = [
  "On-page SEO",
  "Technical SEO",
  "Performance & mobile",
  "Security & domain",
] as const;

export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];
export type AuditStatus = "pass" | "warning" | "fail" | "info";
export type AuditSeverity = "critical" | "high" | "medium" | "low";
export type PerformanceQuality = "good" | "needs-improvement" | "poor" | "unknown";

export interface AuditCheck {
  id: string;
  title: string;
  category: AuditCategory;
  status: AuditStatus;
  severity: AuditSeverity;
  details: string;
  recommendation: string;
  evidence?: string;
  affectedPages: number;
  exampleUrl: string;
  affectedUrls?: string[];
  observations?: AuditObservation[];
}

export const AUDIT_EVIDENCE_IMAGE_MAX_BYTES = 48 * 1024;
export const AUDIT_EVIDENCE_MAX_SAMPLES = 3;

export interface AuditObservation {
  kind: "html" | "http";
  sourceUrl: string;
  text: string;
  imageDataUrl?: string;
}

/** Display only public URL components, never credentials, query or fragments. */
export function evidenceUrl(value: string, base?: string): string {
  try {
    const url = new URL(value, base);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    return (url.origin + url.pathname).slice(0, 240);
  } catch { return ""; }
}

export function evidenceText(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/https?:\/\/[^\s<>"']+/gi, url => evidenceUrl(url) || "[URL omitted]")
    .replace(/\?[^\s<>"']+/g, "?[query omitted]")
    .replace(/\s+/g, " ").trim().slice(0, 360);
}

/** Saved reports may be modified. Only allow small self-contained raster sources. */
export function safeAuditObservations(value: unknown): AuditObservation[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, AUDIT_EVIDENCE_MAX_SAMPLES).flatMap(item => {
    if (!item || !["html", "http"].includes(item.kind) || typeof item.text !== "string" || typeof item.sourceUrl !== "string") return [];
    const sourceUrl = evidenceUrl(item.sourceUrl);
    const text = evidenceText(item.text);
    if (!sourceUrl || !text) return [];
    const url = typeof item.imageDataUrl === "string" && item.imageDataUrl.length <= Math.ceil(AUDIT_EVIDENCE_IMAGE_MAX_BYTES / 3) * 4 + 40
      && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(item.imageDataUrl)
      && item.imageDataUrl.split(",")[1].length % 4 === 0 ? item.imageDataUrl : undefined;
    return [{ kind: item.kind as AuditObservation["kind"], sourceUrl, text, ...(url ? { imageDataUrl: url } : {}) }];
  });
}

export interface AuditPage {
  url: string;
  title: string;
  metaDescription: string;
  statusCode: number;
  score: number;
  issues: number;
  loadMs: number;
  htmlBytes: number;
  checks: AuditCheck[];
  crawlDepth: number;
  inboundInternalLinks: number;
  orphan: boolean;
}

export interface AuditCategorySummary {
  category: AuditCategory;
  score: number;
  checks: number;
  issues: number;
}

export interface PerformanceMetric {
  label: string;
  value: string;
  quality: PerformanceQuality;
}

export interface DevicePerformance {
  strategy: "mobile" | "desktop";
  status: "available" | "not-configured" | "unavailable";
  score: number | null;
  finalScreenshot?: string;
  labMetrics: PerformanceMetric[];
  fieldMetrics: PerformanceMetric[];
  fieldSource: "url" | "origin" | "none";
  fieldCategory: string | null;
  opportunities: string[];
  analyzedUrl: string;
  message: string | null;
}

/** A bounded, self-contained raster captured from public website metadata. */
export const AUDIT_BRAND_MAX_BYTES = 96 * 1024;
export interface AuditBrandImage {
  kind: "logo" | "favicon";
  dataUrl: string;
}

// Saved reports are untrusted input too. The viewer must never load remote
// brand URLs, HTML or SVG from a legacy/storage-modified report.
export function safeAuditBrandImage(value: unknown): AuditBrandImage | null {
  if (!value || typeof value !== "object") return null;
  const item = value as { kind?: unknown; dataUrl?: unknown };
  if (item.kind !== "logo" && item.kind !== "favicon") return null;
  if (typeof item.dataUrl !== "string" || item.dataUrl.length > Math.ceil(AUDIT_BRAND_MAX_BYTES / 3) * 4 + 40) return null;
  const match = item.dataUrl.match(/^data:image\/(?:png|jpeg|webp|x-icon);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match || match[1].length % 4 !== 0 || match[1].length > Math.ceil(AUDIT_BRAND_MAX_BYTES / 3) * 4) return null;
  return { kind: item.kind, dataUrl: item.dataUrl };
}

/** Shared bounded raster URI guard for provider/artwork fields. */
export function safeReportRasterData(value: unknown): string | null {
  if (typeof value !== "string" || value.length > Math.ceil(AUDIT_BRAND_MAX_BYTES / 3) * 4 + 40) return null;
  const match = value.match(/^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match || match[1].length % 4 !== 0 || match[1].length > Math.ceil(AUDIT_BRAND_MAX_BYTES / 3) * 4) return null;
  return value;
}

/** Site-declared social-card artwork, not a captured browser screenshot. */
export interface AuditSocialPreview {
  kind: "open-graph" | "twitter-card";
  dataUrl: string;
  sameLogoAsset?: boolean;
}

export function safeAuditSocialPreview(value: unknown): AuditSocialPreview | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Partial<AuditSocialPreview>;
  if (item.kind !== "open-graph" && item.kind !== "twitter-card") return null;
  const dataUrl = safeReportRasterData(item.dataUrl);
  return dataUrl ? { kind: item.kind, dataUrl, ...(item.sameLogoAsset === true ? { sameLogoAsset: true } : {}) } : null;
}

export interface AuditReport {
  version: number;
  inputUrl: string;
  finalUrl: string;
  brandImage?: AuditBrandImage | null;
  socialPreview?: AuditSocialPreview | null;
  scannedAt: string;
  score: number;
  grade: string;
  categories: AuditCategorySummary[];
  checks: AuditCheck[];
  pages: AuditPage[];
  summary: {
    pagesScanned: number;
    totalChecks: number;
    passed: number;
    warnings: number;
    failed: number;
    critical: number;
  };
  crawl: {
    internalLinksFound: number;
    linksChecked: number;
    brokenLinks: number;
    sitemapUrls: number;
    pagesDiscovered: number;
    pagesSkipped: number;
    crawlLimit: number;
    complete: boolean;
    blockedByRobots: number;
    maxDepth: number;
    orphanPages: number;
    duplicateTitleGroups: number;
    duplicateMetaGroups: number;
    sitemapOnlyUrls: number;
    crawledNotInSitemap: number;
    linkProfile: { internal: number; externalFollow: number; externalNofollow: number } | null;
  };
  metrics: {
    responseMs: number;
    htmlBytes: number;
    devicePerformance: {
      mobile: DevicePerformance;
      desktop: DevicePerformance;
    };
    coreWebVitals: {
      status: "available" | "partial" | "no-field-data" | "not-configured" | "unavailable";
      note: string;
    };
  };
}
