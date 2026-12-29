import { useState } from "react";
import { Globe2, Search, Smartphone, Monitor } from "lucide-react";
import { evidenceText, evidenceUrl, safeAuditSocialPreview, safeAuditBrandImage, safeReportRasterData, type AuditReport, type DevicePerformance } from "@shared/audit";
import WebsiteBrandMark from "./WebsiteBrandMark";

export function CoverArtwork({ report, separateLogo = false }: { report: AuditReport; separateLogo?: boolean }) {
  const preview = safeAuditSocialPreview(report.socialPreview);
  const [failed, setFailed] = useState<string | null>(null);
  if ((!preview || failed === preview.dataUrl) && separateLogo) return null;
  if (!preview || failed === preview.dataUrl) return <WebsiteBrandMark brandImage={report.brandImage} websiteUrl={report.finalUrl} />;
  const source = preview.kind === "open-graph" ? "Open Graph" : "Twitter card";
  // One cover artwork for the same asset; separate genuine brand mark for distinct images.
  return <figure className="report-cover-artwork">
    <img src={preview.dataUrl} alt="Website-declared social preview artwork" loading="eager" decoding="sync" onError={() => setFailed(preview.dataUrl)} />
    <div className="print-image-fallback">{separateLogo ? <small>Social preview unavailable</small> : <WebsiteBrandMark brandImage={report.brandImage} websiteUrl={report.finalUrl} />}</div>
    <figcaption>Declared social preview · {source}</figcaption>
  </figure>;
}

export function hasDistinctCoverLogo(report: AuditReport): boolean {
  const brand = safeAuditBrandImage(report.brandImage);
  const preview = safeAuditSocialPreview(report.socialPreview);
  return !!brand && !!preview && brand.dataUrl !== preview.dataUrl && !(brand.kind === "logo" && preview.sameLogoAsset);
}

function snippet(value: string, max: number) {
  // Render metadata as plain text, normalize a few commonly escaped punctuation
  // entities without HTML parsing or markup insertion.
  const plain = evidenceText(value.replace(/&ndash;/gi, "–").replace(/&mdash;/gi, "—").replace(/&hellip;/gi, "…").replace(/&rsquo;/gi, "’").replace(/&lsquo;/gi, "‘").replace(/&ldquo;/gi, "“").replace(/&rdquo;/gi, "”"));
  return plain.length > max ? plain.slice(0, max - 1).trimEnd() + "…" : plain;
}

export function SearchResultPreview({ report }: { report: AuditReport }) {
  const page = report.pages.find(item => item.url === report.finalUrl);
  const preview = safeAuditSocialPreview(report.socialPreview);
  const [failed, setFailed] = useState<string | null>(null);
  const titleObserved = page && page.title !== "Unverified response" && !page.checks.some(check => check.id === "page-title" && check.status === "fail") && page.title !== "Untitled page";
  const title = titleObserved ? snippet(page.title, 90) : "";
  const description = page?.metaDescription ? snippet(page.metaDescription, 180) : "";
  const source = evidenceUrl(report.finalUrl);
  const showImage = preview && failed !== preview.dataUrl;
  return <section className="search-preview-section" aria-labelledby="search-preview-title">
    <div className="section-row-heading"><div><span className="section-kicker">ON-PAGE SEO · SEARCH APPEARANCE</span><h2 id="search-preview-title">Search result preview</h2></div><span className="muted-small">Indicative only</span></div>
    <div className="search-preview-layout">
      <div className="search-preview-card">
        <div className="snippet-label"><Search size={14} aria-hidden="true" /><span>From scanned page metadata</span></div>
        <div className="snippet-source"><Globe2 size={15} aria-hidden="true" /><span>{source || "Page URL unavailable"}</span></div>
        <div className={title ? "snippet-title" : "snippet-missing"}>{title || "No usable page title captured"}</div>
        <p className={description ? "snippet-description" : "snippet-missing"}>{description || "No meta description captured in the scanned HTML."}</p>
        <small>Illustrative preview, not a live search result. Search engines may rewrite titles and descriptions.</small>
      </div>
      {showImage && <figure className="screen-social-preview print-hide">
        <img src={preview.dataUrl} alt="Website-declared social preview artwork" onError={() => setFailed(preview.dataUrl)} loading="eager" decoding="sync" />
        <figcaption>Site-declared {preview.kind === "open-graph" ? "Open Graph" : "Twitter card"} preview art · not a screenshot</figcaption>
      </figure>}
    </div>
  </section>;
}

export function DeviceScoreVisual({ device }: { device: DevicePerformance }) {
  const Icon = device.strategy === "mobile" ? Smartphone : Monitor;
  const valid = device.status === "available" && typeof device.score === "number" && Number.isFinite(device.score) && device.score >= 0 && device.score <= 100;
  const score = valid ? device.score! : null;
  const radius = 27, circumference = 2 * Math.PI * radius;
  const tone = score === null ? "#aeb9b2" : score >= 90 ? "#21866b" : score >= 50 ? "#c58123" : "#d35f4c";
  const label = score === null ? (device.status === "not-configured" ? "Setup needed" : "Unavailable") : score >= 90 ? "Good" : score >= 50 ? "Needs improvement" : "Poor";
  return <div className="device-score-visual">
    <div className="device-score-ring" role="img" aria-label={score === null ? label : "Lighthouse score " + score + " out of 100 · " + label}>
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="32" cy="32" r={radius} fill="none" stroke="#e4e9e6" strokeWidth="5" />
        {score !== null && <circle cx="32" cy="32" r={radius} fill="none" stroke={tone} strokeWidth="5" strokeLinecap="round" strokeDasharray={circumference * score / 100 + " " + circumference} transform="rotate(-90 32 32)" />}
      </svg>
      <span style={{ color: tone }}>{score === null ? <Icon size={20} /> : <>{score}<small>/100</small></>}</span>
    </div>
    <small style={{ color: tone }}>{label}</small>
  </div>;
}

export function DeviceCapture({ device }: { device: DevicePerformance }) {
  const source = safeReportRasterData(device.finalScreenshot);
  const [failed, setFailed] = useState<string | null>(null);
  if (device.status !== "available" || !source || failed === source) return null;
  return <figure className="device-capture">
    <img src={source} alt={device.strategy + " Lighthouse final simulated page capture"} loading="eager" decoding="sync" onError={() => setFailed(source)} />
    <span className="print-image-fallback device-muted">Capture unavailable in this export; lab measurements retained.</span>
    <figcaption>Actual Lighthouse final capture · simulated {device.strategy} run</figcaption>
  </figure>;
}
