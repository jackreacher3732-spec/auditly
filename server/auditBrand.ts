import { AUDIT_BRAND_MAX_BYTES, type AuditBrandImage, type AuditSocialPreview } from "../shared/audit";

export type BrandCandidate = { url: string; kind: AuditBrandImage["kind"] };

const MAX_LOGOS = 2;
const MAX_ICONS = 2;
const BRAND_BUDGET_MS = 3_200;
const ATTEMPT_BUDGET_MS = 900;

function attribute(tag: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
  // Require an actual attribute name, not e.g. data-src or data-alt.
  const match = tag.match(new RegExp("(?:^|\\s)" + escaped + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i"));
  return match ? (match[1] ?? match[2] ?? match[3] ?? "")
    .replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").trim() : undefined;
}

function candidateUrl(raw: unknown, baseUrl: string): string | null {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) return null;
  try {
    const url = new URL(raw.trim(), baseUrl);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || (url.port && !["80", "443"].includes(url.port))) return null;
    url.hash = "";
    return url.href.length <= 2048 ? url.href : null;
  } catch { return null; }
}

function schemaLogoUrls(html: string): unknown[] {
  const urls: unknown[] = [];
  let opened: { tag: string; end: number } | null = null;
  let scripts = 0;
  function readLogo(value: unknown) {
    if (typeof value === "string") urls.push(value);
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      const image = value as Record<string, unknown>;
      urls.push(image.contentUrl, image.url);
    } else if (Array.isArray(value)) {
      for (const item of value.slice(0, 2)) {
        if (typeof item === "string") urls.push(item);
        else if (item && typeof item === "object" && !Array.isArray(item)) {
          const image = item as Record<string, unknown>;
          urls.push(image.contentUrl, image.url);
        }
      }
    }
  }
  let nodes = 0;
  function visit(value: unknown, depth = 0) {
    if (++nodes > 160 || depth > 8 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 30)) visit(item, depth + 1);
      return;
    }
    const record = value as Record<string, unknown>;
    const types = (Array.isArray(record["@type"]) ? record["@type"] : [record["@type"]])
      .filter((type): type is string => typeof type === "string").slice(0, 10)
      .map(type => type.split(/[/#]/).pop() ?? "");
    if (types.some(type => /Organization$/.test(type) || /^(?:LocalBusiness|Corporation|NGO|OnlineStore|Store|Restaurant|ProfessionalService|WebSite|Brand)$/.test(type))) {
      readLogo(record.logo);
    }
    for (const key of ["@graph", "publisher", "organization", "provider"]) visit(record[key], depth + 1);
  }
  // Linear scan of script tags, bounded JSON-LD work; malformed data is ignored.
  for (const match of html.matchAll(/<\/?script\b[^<>]*>/gi)) {
    if (match[0].startsWith("</")) {
      if (opened && attribute(opened.tag, "type")?.toLowerCase() === "application/ld+json" && ++scripts <= 30) {
        const source = html.slice(opened.end, match.index).trim();
        if (source.length <= 64_000) {
          try { visit(JSON.parse(source)); } catch { /* invalid structured data */ }
        }
      }
      opened = null;
      if (scripts >= 30 || nodes >= 160) break;
    } else opened = { tag: match[0], end: (match.index ?? 0) + match[0].length };
  }
  return urls;
}

/** Only explicit logo signals qualify. Social share/hero images are not logos. */
export function findBrandCandidates(html: string, pageUrl: string): BrandCandidate[] {
  const logos: BrandCandidate[] = [];
  const favicons: BrandCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: unknown, kind: BrandCandidate["kind"]) => {
    const list = kind === "logo" ? logos : favicons;
    if (list.length >= (kind === "logo" ? MAX_LOGOS : MAX_ICONS)) return;
    const url = candidateUrl(raw, pageUrl);
    if (!url || seen.has(url)) return;
    // SVG is intentionally never included in a report. An icon is preferable
    // to an arbitrary share image if the real logo is only available as SVG.
    if (/\.svgz?(?:$|\?)/i.test(url)) return;
    seen.add(url);
    list.push({ url, kind });
  };
  for (const url of schemaLogoUrls(html)) add(url, "logo");
  // Remove raw text / comments so a string that merely looks like a tag is ignored.
  const markup = html.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/<(script|style|noscript)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "");
  let tags = 0;
  for (const match of markup.matchAll(/<(?:img|meta)\b[^<>]*>/gi)) {
    if (++tags > 250 || logos.length >= MAX_LOGOS) break;
    const tag = match[0];
    const fields = ["alt", "class", "id"].map(name => attribute(tag, name) ?? "").join(" ");
    const itemprop = attribute(tag, "itemprop")?.split(/\s+/).includes("logo");
    const logoHint = /(?:^|[\s_-])logo(?:$|[\s_-])/i.test(fields) || /(?:site|brand|header|nav)logo/i.test(fields);
    const unrelated = /(?:partner|sponsor|payment|client|social|badge|footer|visa|mastercard)/i.test(fields);
    if (itemprop || (logoHint && !unrelated && /^<img\b/i.test(tag))) {
      add(attribute(tag, "src") ?? attribute(tag, "data-src") ?? attribute(tag, "content"), "logo");
    }
  }
  const iconTags: string[] = [];
  for (const match of markup.matchAll(/<link\b[^<>]*>/gi)) {
    const tag = match[0];
    const rel = (attribute(tag, "rel") ?? "").toLowerCase().split(/\s+/);
    if ((rel.includes("icon") || rel.includes("apple-touch-icon") || rel.includes("apple-touch-icon-precomposed")) && !/image\/svg\+xml/i.test(attribute(tag, "type") ?? "")) iconTags.push(tag);
    if (iconTags.length >= 20) break;
  }
  // Give higher-resolution touch icons priority among the icon-only fallbacks.
  iconTags.sort((a, b) => Number(/apple-touch-icon/i.test(attribute(b, "rel") ?? "")) - Number(/apple-touch-icon/i.test(attribute(a, "rel") ?? "")));
  for (const tag of iconTags) add(attribute(tag, "href"), "favicon");
  // A standard fallback covers sites that omit a link tag.
  const fallback = candidateUrl("/favicon.ico", pageUrl);
  if (fallback && !seen.has(fallback)) favicons.push({ url: fallback, kind: "favicon" });
  return [...logos, ...favicons];
}

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_IMAGE_DIMENSION = 1_024;
const MAX_IMAGE_PIXELS = 1_048_576;
function dimensions(w: number, h: number): boolean {
  return Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 &&
    w <= MAX_IMAGE_DIMENSION && h <= MAX_IMAGE_DIMENSION && w * h <= MAX_IMAGE_PIXELS;
}
function pngValid(b: Buffer): boolean {
  return b.length >= 45 && b.subarray(0, 8).equals(PNG) && b.readUInt32BE(8) === 13 &&
    b.toString("ascii", 12, 16) === "IHDR" && dimensions(b.readUInt32BE(16), b.readUInt32BE(20)) &&
    b.readUInt32BE(b.length - 12) === 0 && b.toString("ascii", b.length - 8, b.length - 4) === "IEND";
}
function jpegValid(b: Buffer): boolean {
  if (b.length < 12 || b[0] !== 0xff || b[1] !== 0xd8 || b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return false;
  let i = 2;
  while (i + 4 < b.length) {
    if (b[i++] !== 0xff) return false;
    while (i < b.length && b[i] === 0xff) i++;
    const marker = b[i++];
    if (marker === 0xda || marker === 0xd9 || marker === 0) return false;
    if (marker >= 0xd0 && marker <= 0xd7 || marker === 1) continue;
    if (i + 2 > b.length) return false;
    const length = b.readUInt16BE(i);
    if (length < 2 || i + length > b.length) return false;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return length >= 8 && dimensions(b.readUInt16BE(i + 5), b.readUInt16BE(i + 3));
    }
    i += length;
  }
  return false;
}
function webpValid(b: Buffer): boolean {
  if (b.length < 26 || b.toString("ascii", 0, 4) !== "RIFF" || b.readUInt32LE(4) + 8 !== b.length || b.toString("ascii", 8, 12) !== "WEBP") return false;
  const type = b.toString("ascii", 12, 16);
  const size = b.readUInt32LE(16);
  if (size + 20 > b.length) return false;
  if (type === "VP8X" && size >= 10 && b.length >= 30) {
    // Skip animated WebP; the output should be a stable, printable brand.
    if (b[20] & 0x02) return false;
    return dimensions(b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1);
  }
  if (type === "VP8 " && size >= 10 && b.length >= 30 && b[23] === 0x9d && b[24] === 1 && b[25] === 0x2a) return dimensions(b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
  if (type === "VP8L" && size >= 5 && b[20] === 0x2f) {
    const packed = b.readUInt32LE(21);
    return dimensions((packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1);
  }
  return false;
}
function icoValid(b: Buffer): boolean {
  if (b.length < 22 || b.readUInt16LE(0) !== 0 || b.readUInt16LE(2) !== 1) return false;
  const count = b.readUInt16LE(4);
  if (!count || count > 16 || 6 + count * 16 > b.length) return false;
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16;
    const w = b[entry] || 256, h = b[entry + 1] || 256;
    const length = b.readUInt32LE(entry + 8), offset = b.readUInt32LE(entry + 12);
    if (offset < 6 + count * 16 || length < 40 || offset + length > b.length) return false;
    const image = b.subarray(offset, offset + length);
    if (image.subarray(0, 8).equals(PNG)) {
      if (!pngValid(image) || image.readUInt32BE(16) !== w || image.readUInt32BE(20) !== h) return false;
    } else {
      const header = image.readUInt32LE(0);
      const bpp = image.readUInt16LE(14);
      if (![40, 108, 124].includes(header) || header > image.length || image.readInt32LE(4) !== w || image.readInt32LE(8) !== h * 2 ||
        image.readUInt16LE(12) !== 1 || ![1, 4, 8, 16, 24, 32].includes(bpp) || image.readUInt32LE(16) !== 0) return false;
      const rows = Math.ceil(w * bpp / 32) * 4 * h;
      if (header + rows > image.length) return false;
    }
  }
  return true;
}

/** MIME and binary signature/dimensions must agree; never embed SVG, HTML,
 * remote URLs or unknown binary data in a browser/PDF. */
export function rasterMime(contentType: string | null): string | null {
  const mime = contentType?.split(";")[0].trim().toLowerCase();
  if (mime === "image/vnd.microsoft.icon") return "image/x-icon";
  return mime && ["image/png", "image/jpeg", "image/webp", "image/x-icon"].includes(mime) ? mime : null;
}

export function validatedRaster(body: Buffer, contentType: string | null): string | null {
  if (body.length > AUDIT_BRAND_MAX_BYTES) return null;
  const mime = rasterMime(contentType);
  const valid = mime === "image/png" ? pngValid(body) : mime === "image/jpeg" ? jpegValid(body) :
    mime === "image/webp" ? webpValid(body) : mime === "image/x-icon" ? icoValid(body) : false;
  return valid && mime ? mime : null;
}

type RasterResponse = { status: number; headers: Headers; body: Buffer; truncated: boolean };
type RasterFetcher = (url: string, deadline: number) => Promise<RasterResponse>;

export async function collectBrandImage(candidates: BrandCandidate[] | undefined, fetcher: RasterFetcher): Promise<AuditBrandImage | null> {
  const deadline = Date.now() + BRAND_BUDGET_MS;
  for (const candidate of (candidates ?? []).slice(0, MAX_LOGOS + MAX_ICONS + 1)) {
    if (Date.now() >= deadline) break;
    try {
      const response = await fetcher(candidate.url, Math.min(deadline, Date.now() + ATTEMPT_BUDGET_MS));
      if (response.status !== 200 || response.truncated) continue;
      const mime = validatedRaster(response.body, response.headers.get("content-type"));
      if (mime) return { kind: candidate.kind, dataUrl: "data:" + mime + ";base64," + response.body.toString("base64") };
    } catch { /* Optional branding never blocks an audit. */ }
  }
  return null;
}

export type SocialPreviewCandidate = { url: string; kind: AuditSocialPreview["kind"] };

/** Only explicit public social metadata from the actual document head. */
export function findSocialPreviewCandidates(html: string, pageUrl: string): SocialPreviewCandidate[] {
  const head = html.match(/<head\b[^<>]*>([\s\S]*?)<\/head\s*>/i)?.[1] ?? "";
  const markup = head.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/<(script|style|noscript|template)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "");
  const candidates: { priority: number; item: SocialPreviewCandidate }[] = [];
  let examined = 0;
  for (const match of markup.matchAll(/<meta\b[^<>]*>/gi)) {
    if (++examined > 200) break;
    const tag = match[0];
    const name = (attribute(tag, "property") ?? attribute(tag, "name") ?? "").toLowerCase();
    const priority = name === "og:image:secure_url" ? 0 : name === "og:image" || name === "og:image:url" ? 1 :
      name === "twitter:image" || name === "twitter:image:src" ? 2 : -1;
    if (priority === -1) continue;
    const url = candidateUrl(attribute(tag, "content"), pageUrl);
    if (!url) continue;
    const parsed = new URL(url);
    // Never request signed, arbitrary tracking, or authentication query values.
    if ((priority === 0 && parsed.protocol !== "https:") || /\.svgz?$/i.test(parsed.pathname) ||
        ![...parsed.searchParams].every(([key, val]) => /^(v|width|height|w|h|quality|q)$/.test(key) && /^\d{1,12}$/.test(val))) continue;
    candidates.push({ priority, item: { url, kind: priority === 2 ? "twitter-card" : "open-graph" } });
  }
  const ordered = candidates.sort((a, b) => a.priority - b.priority).map(item => item.item);
  return ordered.filter((item, i) => ordered.findIndex(other => other.url === item.url) === i).slice(0, 2);
}

function assetFamily(raw: string): string {
  try {
    const url = new URL(raw);
    // Common CDN duplicate-upload UUID suffix; never used to request another
    // URL. Only a display hint so the same declared artwork is not printed twice.
    return url.origin + url.pathname.replace(/_[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?=\.[a-z0-9]+$)/i, "");
  } catch { return ""; }
}

export async function collectSocialPreview(candidates: SocialPreviewCandidate[] | undefined, fetcher: RasterFetcher, brandCandidates?: BrandCandidate[]): Promise<AuditSocialPreview | null> {
  const deadline = Date.now() + 2_000;
  for (const candidate of (candidates ?? []).slice(0, 2)) {
    if (Date.now() >= deadline) break;
    try {
      const response = await fetcher(candidate.url, Math.min(deadline, Date.now() + 1_200));
      if (response.status !== 200 || response.truncated) continue;
      const mime = validatedRaster(response.body, response.headers.get("content-type"));
      if (mime && mime !== "image/x-icon") {
        const family = assetFamily(candidate.url);
        const sameLogoAsset = !!family && (brandCandidates ?? []).some(brand => brand.kind === "logo" && assetFamily(brand.url) === family);
        return { kind: candidate.kind, dataUrl: "data:" + mime + ";base64," + response.body.toString("base64"), ...(sameLogoAsset ? { sameLogoAsset: true } : {}) };
      }
    } catch { /* Optional preview must not delay or fail the actual audit. */ }
  }
  return null;
}
