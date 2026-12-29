import { AUDIT_EVIDENCE_IMAGE_MAX_BYTES, AUDIT_EVIDENCE_MAX_SAMPLES, evidenceText, evidenceUrl, type AuditObservation } from "../shared/audit";
import { validatedRaster } from "./auditBrand";

export type ImageEvidenceCandidate = { sourceUrl: string; srcUrl?: string; text: string };
type RasterFetcher = (url: string, deadline: number) => Promise<{ status: number; headers: Headers; body: Buffer; truncated: boolean }>;

export function observation(kind: AuditObservation["kind"], source: string, text: string): AuditObservation | null {
  const sourceUrl = evidenceUrl(source);
  const clean = evidenceText(text);
  return sourceUrl && clean ? { kind, sourceUrl, text: clean } : null;
}

// Tokenize actual attributes instead of matching data-alt or text inside quoted attributes.
function attributes(tag: string) {
  const values = new Map<string, string>();
  for (const match of tag.slice(4, -1).matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = match[1].toLowerCase();
    if (!values.has(name)) values.set(name, (match[2] ?? match[3] ?? match[4] ?? "").replace(/&amp;/gi, "&"));
  }
  return values;
}

function fetchableImageUrl(raw: string, base: string): URL | undefined {
  if (!raw || raw.length > 2048 || !evidenceUrl(raw, base)) return;
  try {
    const url = new URL(raw, base);
    if ((url.port && !["80", "443"].includes(url.port)) || url.username || url.password ||
        ![...url.searchParams].every(([key, val]) => /^(v|width|height|w|h|quality|q)$/.test(key) && /^\d{1,12}$/.test(val)) ||
        /\.svgz?$/i.test(url.pathname)) return;
    url.hash = "";
    return url;
  } catch { return; }
}

function declaredSmallVariant(value: string, source: URL, page: string): URL | undefined {
  // Only select an actual declared responsive URL of the same asset. Never
  // synthesize resize parameters or fetch a different path/origin.
  const candidates = value.split(",").slice(0, 20).flatMap(entry => {
    const match = entry.trim().match(/^(\S+)\s+(\d{1,4})w$/);
    if (!match) return [];
    const width = Number(match[2]);
    const url = fetchableImageUrl(match[1], page);
    return url && width >= 64 && width <= 512 && url.origin === source.origin && url.pathname === source.pathname
      ? [{ url, width }] : [];
  });
  return candidates.sort((a, b) => a.width - b.width)[0]?.url;
}

export function findImageEvidence(html: string, page: string): ImageEvidenceCandidate[] {
  const results: ImageEvidenceCandidate[] = [];
  let examined = 0;
  // Exclude markup inside comments/raw text; scan source rather than rendered DOM.
  const markup = html.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/<(script|style|noscript|template|textarea|title)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "");
  for (const match of markup.matchAll(/<img\b[^<>]*>/gi)) {
    if (++examined > 250) break;
    const fields = attributes(match[0]);
    const alt = fields.get("alt");
    if (alt !== undefined && alt.trim() !== "") continue;
    const raw = fields.get("src");
    const display = raw ? evidenceUrl(raw, page) : "";
    const src = raw ? fetchableImageUrl(raw, page) : undefined;
    // Numeric allowlisted image query parameters are only used in the bounded
    // server fetch; query strings never enter the visible report evidence.
    const variant = src && fields.get("srcset") ? declaredSmallVariant(fields.get("srcset")!, src, page) : undefined;
    const srcUrl = (variant ?? src)?.href;
    const sourceUrl = evidenceUrl(page);
    if (!sourceUrl) continue;
    const text = `<img${display ? ' src="' + display + '"' : ""}${alt === undefined ? "" : ' alt=""'}> · ${alt === undefined ? "alt attribute absent" : "empty alt attribute; confirm whether decorative"}${display ? " (URL query omitted)" : " (source not shown)"}`;
    // Prefer distinct examples; avoid image bytes in crawl checkpoints.
    if (!results.some(item => item.text === evidenceText(text))) {
      results.push({ sourceUrl, srcUrl, text: evidenceText(text) });
      results.sort((a, b) => Number(!!b.srcUrl) - Number(!!a.srcUrl));
      if (results.length > 2) results.pop();
    }
    if (results.length === 2 && results.every(item => item.srcUrl)) break;
  }
  return results;
}

export async function collectImageEvidence(candidates: ImageEvidenceCandidate[], fetcher: RasterFetcher, deadline: number): Promise<AuditObservation[]> {
  const end = Math.min(deadline, Date.now() + 1_800);
  const chosen = candidates.filter((item, i, all) => all.findIndex(other => other.text === item.text) === i)
    .sort((a, b) => Number(!!b.srcUrl) - Number(!!a.srcUrl))
    .slice(0, AUDIT_EVIDENCE_MAX_SAMPLES);
  // At most 3 requests (no redirects), each 48 KiB, and at most 2 embedded images.
  // Run the bounded attempts concurrently under one deadline, so one slow CDN
  // response does not consume every other candidate's chance to complete.
  const result = await Promise.all(chosen.map(async candidate => {
    const sample = observation("html", candidate.sourceUrl, candidate.text);
    if (!sample) return null;
    if (candidate.srcUrl && Date.now() < end) {
      try {
        const response = await fetcher(candidate.srcUrl, end);
        if (response.status === 200 && !response.truncated && response.body.length <= AUDIT_EVIDENCE_IMAGE_MAX_BYTES) {
          const mime = validatedRaster(response.body, response.headers.get("content-type"));
          if (mime && mime !== "image/x-icon") sample.imageDataUrl = "data:" + mime + ";base64," + response.body.toString("base64");
        }
      } catch { /* Optional image unavailable; preserve actual source observation. */ }
    }
    return sample;
  }));
  let images = 0;
  return result.filter((sample): sample is AuditObservation => !!sample).map(sample => {
    if (sample.imageDataUrl && ++images > 2) delete sample.imageDataUrl;
    return sample;
  });
}
