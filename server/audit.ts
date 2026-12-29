import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib";
import { AUDIT_BUDGET_MS, deadlineSignal, remainingMs, withSignal } from "./auditBudget";
import { TRPCError } from "@trpc/server";
import { runPageSpeedDiagnostics } from "./pagespeed";
import { collectBrandImage, findBrandCandidates, collectSocialPreview, findSocialPreviewCandidates, rasterMime, type BrandCandidate, type SocialPreviewCandidate } from "./auditBrand";
import { collectImageEvidence, findImageEvidence, observation, type ImageEvidenceCandidate } from "./auditEvidence";
import { AUDIT_BRAND_MAX_BYTES, AUDIT_EVIDENCE_IMAGE_MAX_BYTES, evidenceUrl } from "../shared/audit";
import type {
  AuditBrandImage,
  AuditSocialPreview,
  AuditObservation,
  AuditCategory,
  AuditCheck,
  AuditPage,
  AuditReport,
  AuditSeverity,
  AuditStatus,
} from "../shared/audit";

const MAX_RESPONSE_BYTES = 1_200_000;
const MAX_CRAWL_PAGES = 25;
const MAX_LINK_CHECKS = 80;
const MAX_DISCOVERED_LINKS = 2_000;
const CRAWL_BATCH_SIZE = 6;
const MAX_SITEMAP_DOCUMENTS = 8;
const MAX_SITEMAP_URLS = 10_000;
const USER_AGENT = "AuditlySiteAudit/1.0 (public SEO diagnostics)";
const AUDIT_REPORT_VERSION = 6;
const categories: AuditCategory[] = [
  "On-page SEO",
  "Technical SEO",
  "Performance & mobile",
  "Security & domain",
];

type FetchResult = {
  status: number;
  headers: Headers;
  body: string;
  finalUrl: string;
  redirects: string[];
  elapsedMs: number;
  bytes: number;
  truncated: boolean;
};

type PageLinkProfile = { internal: number; externalFollow: number; externalNofollow: number };

type PageResult = {
  page: AuditPage;
  brandCandidates?: BrandCandidate[];
  socialPreviewCandidates?: SocialPreviewCandidate[];
  imageEvidence?: ImageEvidenceCandidate[];
  linkProfile: PageLinkProfile;
  checks: AuditCheck[];
  anchors: string[];
  finalUrl: string;
  truncated: boolean;
};

type StructuredDataResult = { types: string[]; errors: string[]; missing: string[] };

function schemaTypes(value: unknown, depth = 0): string[] {
  if (!value || typeof value !== "object" || depth > 20) return [];
  const record = value as Record<string, unknown>;
  const raw = record["@type"];
  const own = Array.isArray(raw) ? raw.filter(item => typeof item === "string") as string[] : typeof raw === "string" ? [raw] : [];
  const graph = Array.isArray(record["@graph"]) ? record["@graph"].slice(0, 100).flatMap(item => schemaTypes(item, depth + 1)) : [];
  return [...own, ...graph];
}

// Scan opening and closing tags once, rather than backtracking across the
// rest of a malformed document for each unterminated opening tag.
function elementBlocks(html: string, tagName: string): Array<{ opening: string; inner: string }> {
  const tags = new RegExp(`<\\/?${tagName}\\b[^<>]*>`, "gi");
  const blocks: Array<{ opening: string; inner: string }> = [];
  let opening: { text: string; end: number } | null = null;
  for (const match of html.matchAll(tags)) {
    if (match[0].startsWith("</")) {
      if (opening) blocks.push({ opening: opening.text, inner: html.slice(opening.end, match.index) });
      opening = null;
    } else {
      opening = { text: match[0], end: match.index + match[0].length };
    }
    if (blocks.length >= 1000) break;
  }
  return blocks;
}

function validateStructuredData(html: string): StructuredDataResult {
  const scripts = elementBlocks(html, "script")
    .filter(block => attribute(block.opening, "type")?.toLowerCase() === "application/ld+json")
    .slice(0, 50).map(block => block.inner.trim());
  const types: string[] = [];
  const errors: string[] = [];
  const missing: string[] = [];
  const required: Record<string, string[]> = {
    Article: ["headline"], NewsArticle: ["headline"], BlogPosting: ["headline"],
    Product: ["name"], LocalBusiness: ["name"], Organization: ["name"],
    WebSite: ["name", "url"], BreadcrumbList: ["itemListElement"], FAQPage: ["mainEntity"],
  };
  for (const [index, source] of scripts.entries()) {
    if (!source) { errors.push(`JSON-LD block ${index + 1} is empty.`); continue; }
    try {
      const parsed = JSON.parse(source) as unknown;
      const foundTypes = schemaTypes(parsed);
      if (!foundTypes.length) errors.push(`JSON-LD block ${index + 1} has no @type.`);
      types.push(...foundTypes);
      const objects = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of objects) {
        if (!item || typeof item !== "object") continue;
        const record = item as Record<string, unknown>;
        const itemTypes = Array.isArray(record["@type"]) ? record["@type"] as unknown[] : [record["@type"]];
        for (const itemType of itemTypes.filter(value => typeof value === "string") as string[]) {
          for (const field of required[itemType] ?? []) {
            if (record[field] === undefined || record[field] === null || record[field] === "" || (Array.isArray(record[field]) && record[field].length === 0)) missing.push(`${itemType}.${field}`);
          }
        }
      }
    } catch (error) {
      errors.push(`JSON-LD block ${index + 1} is invalid JSON${error instanceof Error ? `: ${error.message}` : "."}`);
    }
  }
  return { types: [...new Set(types)], errors, missing: [...new Set(missing)] };
}

const failInput = (message: string): never => {
  throw new TRPCError({ code: "BAD_REQUEST", message });
};

export function normalizeInputUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return failInput("Enter a website URL (up to 2,048 characters).");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return failInput("Only public HTTP and HTTPS websites can be audited.");
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return failInput("That URL does not look valid. Try a domain such as example.com.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return failInput("Only public HTTP and HTTPS websites can be audited.");
  }
  if (parsed.username || parsed.password) return failInput("URLs containing a username or password are not supported.");
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    return failInput("For safety, audits are limited to standard HTTP and HTTPS ports.");
  }
  parsed.hash = "";
  return parsed;
}

function ipv4IsPublic(address: string): boolean {
  const values = address.split(".").map(Number);
  if (values.length !== 4 || values.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  const [a, b, c] = values;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0 && c === 0) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 192 && b === 88 && c === 99) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a === 255) return false;
  return true;
}

function ipv6Words(address: string): number[] | null {
  let normalized = address.toLowerCase().split("%")[0];
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    const ipv4 = normalized.slice(lastColon + 1);
    if (!ipv4IsPublic(ipv4)) return null;
    const octets = ipv4.split(".").map(Number);
    normalized = `${normalized.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const [leftText, rightText = ""] = normalized.split("::");
  const left = leftText ? leftText.split(":") : [];
  const right = rightText ? rightText.split(":") : [];
  if (normalized.includes("::")) {
    const fill = 8 - left.length - right.length;
    if (fill < 1) return null;
    return [...left, ...Array(fill).fill("0"), ...right].map(part => Number.parseInt(part || "0", 16));
  }
  if (left.length !== 8) return null;
  return left.map(part => Number.parseInt(part, 16));
}

export function isPublicIp(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return ipv4IsPublic(address);
  if (version !== 6) return false;
  const words = ipv6Words(address);
  if (!words || words.length !== 8 || words.some(word => !Number.isFinite(word))) return false;
  if (words.slice(0, 5).every(word => word === 0) && words[5] === 0xffff) {
    const embedded = `${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}`;
    return ipv4IsPublic(embedded);
  }
  // Only globally routable unicast addresses in 2000::/3 are accepted.
  if ((words[0] & 0xe000) !== 0x2000) return false;
  // Exclude special-purpose, documentation and transition ranges.
  if (words[0] === 0x2001 && (words[1] < 0x0200 || words[1] === 0x0db8)) return false;
  if (words[0] === 0x2002 || (words[0] & 0xfff0) === 0x3ff0) return false;
  return true;
}

export async function resolvePublicAddress(url: URL, signal: AbortSignal): Promise<{ address: string; family: number }> {
  signal.throwIfAborted();
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("The destination is not HTTP or HTTPS.");
  }
  if (url.username || url.password || (url.port && url.port !== "80" && url.port !== "443")) {
    throw new Error("The destination URL is not permitted.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    throw new Error("Private or local hostnames cannot be audited.");
  }
  if (isIP(hostname)) {
    if (!isPublicIp(hostname)) throw new Error("Private or reserved IP addresses cannot be audited.");
    return { address: hostname, family: isIP(hostname) };
  }
  let records: Array<{ address: string; family: number }>;
  try {
    records = await withSignal(lookup(hostname, { all: true, verbatim: true }), signal);
  } catch {
    throw new Error("The domain could not be resolved. Check the URL and try again.");
  }
  if (!records.length || records.some(record => !isPublicIp(record.address))) {
    throw new Error("The domain resolves to a private or reserved IP address and cannot be audited.");
  }
  signal.throwIfAborted();
  return records.find(record => record.family === 4) ?? records[0];
}

// Use the exact validated DNS address for the socket, rather than resolving twice.
// The original hostname remains in the Host header and TLS certificate/SNI check.
type PublicRequestOptions = { maxBytes?: number; rasterOnly?: boolean; maxRedirects?: number };
type PublicResponse = { status: number; headers: Headers; body: Buffer; bytes: number; truncated: boolean };

async function requestPublic(
  url: URL,
  method: "GET" | "HEAD",
  signal: AbortSignal,
  options: PublicRequestOptions = {},
): Promise<PublicResponse> {
  const { address, family } = await resolvePublicAddress(url, signal);
  return new Promise((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = request(url, {
      method,
      signal,
      agent: false,
      family,
      lookup: (_hostname, options, callback) => {
        if (options.all) callback(null, [{ address, family }]);
        else callback(null, address, family);
      },
      headers: {
        "user-agent": USER_AGENT,
        accept: options.rasterOnly ? "image/png,image/jpeg,image/webp,image/x-icon,image/vnd.microsoft.icon" : "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5",
        "accept-encoding": "identity",
      },
    }, res => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) value.forEach(item => headers.append(name, item));
        else if (value !== undefined) headers.set(name, value);
      }
      const status = res.statusCode ?? 0;
      const finish = (chunks: Buffer[], bytes: number, truncated: boolean) => {
        resolve({ status, headers, body: Buffer.concat(chunks, bytes), bytes, truncated });
      };
      res.on("error", reject);
      if (method === "HEAD" || ([301, 302, 303, 307, 308].includes(status) && headers.has("location"))) {
        finish([], 0, false);
        res.destroy();
        return;
      }
      const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
      const encoding = headers.get("content-encoding")?.toLowerCase();
      if (options.rasterOnly) {
        // Reject unsupported or encoded images before consuming their body.
        // Image retrieval shares this same DNS-pinned, bounded request path.
        const length = Number(headers.get("content-length"));
        if (status !== 200 || !rasterMime(headers.get("content-type")) || (encoding && encoding !== "identity") || length > maxBytes) {
          finish([], 0, true);
          res.destroy();
          return;
        }
      }
      // Some HTML servers compress despite requesting identity. Limit decoded bytes too.
      const decoder = encoding === "gzip" ? createGunzip() : encoding === "deflate" ? createInflate() : encoding === "br" ? createBrotliDecompress() : null;
      if (encoding && encoding !== "identity" && !decoder) {
        reject(new Error("Unsupported response encoding."));
        res.destroy();
        return;
      }
      const body = decoder ? res.pipe(decoder) : res;
      const chunks: Buffer[] = [];
      let bytes = 0;
      body.on("error", error => { reject(error); res.destroy(); });
      body.on("data", (chunk: Buffer) => {
        const remaining = maxBytes - bytes;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          bytes += remaining;
          finish(chunks, bytes, true);
          body.destroy();
          res.destroy();
        } else {
          chunks.push(chunk);
          bytes += chunk.length;
        }
      });
      body.on("end", () => finish(chunks, bytes, false));
      // A deadline must also terminate decoding if the response stalls.
      const abort = () => {
        reject(signal.reason);
        body.destroy();
        res.destroy();
      };
      signal.addEventListener("abort", abort, { once: true });
      body.on("close", () => signal.removeEventListener("abort", abort));
      if (signal.aborted) abort();
    });
    req.on("error", reject);
    req.end();
  });
}

async function fetchPublicResponse(urlText: string, deadline: number, method: "GET" | "HEAD", options: PublicRequestOptions = {}): Promise<PublicResponse & { finalUrl: string; redirects: string[]; elapsedMs: number }> {
  let current: URL;
  try { current = new URL(urlText); } catch { throw new Error("An invalid link was found during the crawl."); }
  const redirects: string[] = [];
  const startedAt = Date.now();
  // One deadline covers DNS, connection, all redirects, AND the complete body.
  const signal = deadlineSignal(deadline);
  const maxRedirects = options.maxRedirects ?? 5;
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    signal.throwIfAborted();
    if (current.href.length > 2048) throw new Error("Destination URL is too long.");
    const response = await requestPublic(current, method, signal, options);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (location) {
        if (hop >= maxRedirects) throw new Error("This website has too many redirects to audit safely.");
        current = new URL(location, current);
        redirects.push(current.href);
        continue;
      }
    }
    return {
      ...response, finalUrl: current.href, redirects, elapsedMs: Date.now() - startedAt,
    };
  }
  throw new Error("This website has too many redirects to audit safely.");
}

export async function fetchPublic(urlText: string, deadline: number, method: "GET" | "HEAD" = "GET"): Promise<FetchResult> {
  const response = await fetchPublicResponse(urlText, deadline, method);
  return { ...response, body: response.body.toString("utf8") };
}

async function fetchBrandRaster(url: string, deadline: number): Promise<PublicResponse> {
  return fetchPublicResponse(url, deadline, "GET", { rasterOnly: true, maxBytes: AUDIT_BRAND_MAX_BYTES, maxRedirects: 2 });
}

async function fetchSocialRaster(url: string, deadline: number): Promise<PublicResponse> {
  // No redirect or remote/browser-side fetch, two bounded attempts maximum.
  return fetchPublicResponse(url, deadline, "GET", { rasterOnly: true, maxBytes: AUDIT_BRAND_MAX_BYTES, maxRedirects: 0 });
}

function decodeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

function textOnly(html: string): string {
  // Keep processing linear even for repeated, unclosed raw-text elements.
  let cursor = 0;
  let ignored: string | null = null;
  const parts: string[] = [];
  for (const match of html.matchAll(/<(\/?)(script|style|noscript|svg)\b[^<>]*>/gi)) {
    const name = match[2].toLowerCase();
    if (!ignored && !match[1]) {
      parts.push(html.slice(cursor, match.index));
      ignored = name;
    } else if (ignored === name && match[1]) {
      ignored = null;
      cursor = match.index + match[0].length;
      parts.push(" ");
    }
  }
  if (!ignored) parts.push(html.slice(cursor));
  return decodeEntities(parts.join("").replace(/<[^<>]+>/g, " ").replace(/\s+/g, " ").trim());
}

function attribute(tag: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const found = tag.match(new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return found ? decodeEntities(found[1] ?? found[2] ?? found[3] ?? "").trim() : undefined;
}

function tagTexts(html: string, tagName: string): string[] {
  return elementBlocks(html, tagName).map(block => textOnly(block.inner));
}

function getMetaContent(html: string, key: string, attributeName: "name" | "property" = "name"): string | undefined {
  const tags = html.match(/<meta\b[^<>]*>/gi) ?? [];
  for (const tag of tags) {
    if (attribute(tag, attributeName)?.toLowerCase() === key.toLowerCase()) return attribute(tag, "content");
  }
  return undefined;
}

function getCanonicalLinks(html: string): string[] {
  const tags = html.match(/<link\b[^<>]*>/gi) ?? [];
  return tags.flatMap(tag => {
    const rel = (attribute(tag, "rel") ?? "").toLowerCase().split(/\s+/);
    return rel.includes("canonical") ? [attribute(tag, "href") ?? ""] : [];
  });
}

function getAnchors(html: string, baseUrl: string): string[] {
  const tags = html.match(/<a\b[^<>]*>/gi) ?? [];
  const found: string[] = [];
  for (const tag of tags) {
    const href = attribute(tag, "href");
    if (!href || /^(?:#|mailto:|tel:|javascript:|data:)/i.test(href)) continue;
    try {
      const target = new URL(href, baseUrl);
      if ((target.protocol !== "http:" && target.protocol !== "https:") || target.username || target.password || target.href.length > 2048) continue;
      target.hash = "";
      found.push(target.href);
    } catch { /* ignore malformed links */ }
  }
  return [...new Set(found)].slice(0, MAX_DISCOVERED_LINKS);
}


function getLinkProfile(html: string, baseUrl: string): PageLinkProfile {
  const profile: PageLinkProfile = { internal: 0, externalFollow: 0, externalNofollow: 0 };
  const base = new URL(baseUrl);
  for (const tag of html.match(/<a\b[^<>]*>/gi) ?? []) {
    const href = attribute(tag, "href");
    if (!href || /^(?:#|mailto:|tel:|javascript:|data:)/i.test(href)) continue;
    try {
      const target = new URL(href, base);
      if ((target.protocol !== "http:" && target.protocol !== "https:") || target.username || target.password || target.href.length > 2048) continue;
      if (target.origin === base.origin) profile.internal += 1;
      else if ((attribute(tag, "rel") ?? "").toLowerCase().split(/\s+/).includes("nofollow")) profile.externalNofollow += 1;
      else profile.externalFollow += 1;
    } catch { /* ignore malformed links */ }
  }
  return profile;
}

function check(
  id: string,
  title: string,
  category: AuditCategory,
  status: AuditStatus,
  severity: AuditSeverity,
  details: string,
  recommendation: string,
  url: string,
  evidence?: string,
): AuditCheck {
  return { id, title, category, status, severity, details: details.slice(0, 600), recommendation, affectedPages: 1, exampleUrl: url, ...(evidence ? { evidence: evidence.slice(0, 400) } : {}) };
}

function gradeFor(score: number): string {
  if (score >= 90) return "Excellent health";
  if (score >= 80) return "Good foundation";
  if (score >= 65) return "Room to improve";
  return "Needs attention";
}

function scoreChecks(items: AuditCheck[]): number {
  const scored = items.filter(item => item.status !== "info");
  if (!scored.length) return 100;
  const weight: Record<AuditSeverity, number> = { critical: 5, high: 4, medium: 3, low: 2 };
  const penalty: Record<AuditStatus, number> = { pass: 0, info: 0, warning: 0.38, fail: 1 };
  const max = scored.reduce((sum, item) => sum + weight[item.severity], 0);
  const lost = scored.reduce((sum, item) => sum + weight[item.severity] * penalty[item.status], 0);
  return Math.max(0, Math.round(((max - lost) / max) * 100));
}

async function analyzePage(url: string, deadline: number, captureBrand = false): Promise<PageResult> {
  const fetched = await fetchPublic(url, deadline);
  const html = fetched.body;
  const final = fetched.finalUrl;
  const contentType = fetched.headers.get("content-type") ?? "";
  const isLikelyHtml = /text\/html|application\/xhtml\+xml/i.test(contentType) || /<html\b|<head\b/i.test(html);
  const fetchUsable = fetched.status >= 200 && fetched.status < 300 && isLikelyHtml && html.trim().length > 120;
  if (!fetchUsable) {
    const reason = fetched.status >= 400
      ? `The URL returned HTTP ${fetched.status}; its response was not analyzed as page SEO.`
      : !isLikelyHtml
        ? `The response was not recognized as HTML${contentType ? ` (${contentType})` : ""}; its SEO metadata was not analyzed.`
        : "The HTML response was too short to analyze reliably.";
    const unavailableCheck = check("page-fetch", "Page fetch / HTML availability", "Technical SEO", "info", "low", reason, "Retry the audit after the site allows the crawler to receive the normal page HTML.", final, `${fetched.status} · ${contentType || "unknown content type"}`);
    const unavailablePage: AuditPage = {
      url: final,
      title: "Unverified response",
      metaDescription: "",
      statusCode: fetched.status,
      score: 100,
      issues: 0,
      loadMs: fetched.elapsedMs,
      htmlBytes: fetched.bytes,
      checks: [unavailableCheck],
      crawlDepth: 0,
      inboundInternalLinks: 0,
      orphan: false,
    };
    return { page: unavailablePage, checks: [unavailableCheck], anchors: [], linkProfile: { internal: 0, externalFollow: 0, externalNofollow: 0 }, finalUrl: final, truncated: fetched.truncated };
  }
  const title = (tagTexts(html, "title")[0] ?? "").slice(0, 300);
  const description = (getMetaContent(html, "description") ?? "").slice(0, 500);
  const h1s = tagTexts(html, "h1");
  const h2s = tagTexts(html, "h2");
  const wordCount = textOnly(html).split(/\s+/).filter(Boolean).length;
  const images = html.match(/<img\b[^<>]*>/gi) ?? [];
  const missingAlt = images.filter(tag => attribute(tag, "alt") === undefined || attribute(tag, "alt") === "").length;
  const canonicalLinks = getCanonicalLinks(html);
  const canonical = canonicalLinks[0] ?? "";
  const viewport = getMetaContent(html, "viewport");
  const structuredData = validateStructuredData(html);
  const robotsMeta = `${getMetaContent(html, "robots") ?? ""} ${getMetaContent(html, "googlebot") ?? ""}`.toLowerCase();
  const xRobots = (fetched.headers.get("x-robots-tag") ?? "").toLowerCase();
  const noindex = /\bnoindex\b/.test(`${robotsMeta} ${xRobots}`);
  const pageChecks: AuditCheck[] = [];

  const htmlOpening = html.match(/<html\b[^>]*>/i)?.[0] ?? "";
  const documentLanguage = attribute(htmlOpening, "lang")?.toLowerCase() ?? "";
  const languageValid = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(documentLanguage);
  pageChecks.push(check("document-language", "Document language", "Technical SEO", languageValid ? "pass" : "warning", "low",
    languageValid ? "The HTML document declares the language as " + documentLanguage + "." : "The HTML document is missing a valid lang attribute.",
    "Add the correct BCP 47 language tag to the root html element, for example lang=\"en\".", final,
    documentLanguage || "No html lang attribute"));

  const hasMetaCharset = /<meta\b[^>]*\bcharset\s*=\s*["']?[a-z0-9._-]+/i.test(html);
  const hasHeaderCharset = /\bcharset\s*=/i.test(fetched.headers.get("content-type") ?? "");
  const charsetDeclared = hasMetaCharset || hasHeaderCharset;
  pageChecks.push(check("character-encoding", "Character encoding", "Technical SEO", charsetDeclared ? "pass" : "warning", "low",
    charsetDeclared ? "A character encoding is declared in the HTML or HTTP response." : "No character encoding declaration was found in the HTML or HTTP response.",
    "Declare UTF-8 with a meta charset tag near the start of the document or send a charset in the Content-Type header.", final,
    hasMetaCharset ? "HTML meta charset" : hasHeaderCharset ? "HTTP Content-Type charset" : undefined));

  const unlabeledAnchors = elementBlocks(html, "a").filter(block => {
    const hasNamedAttribute = Boolean(attribute(block.opening, "aria-label") || attribute(block.opening, "aria-labelledby") || attribute(block.opening, "title"));
    const hasText = Boolean(textOnly(block.inner));
    const hasImageAlt = /<img\b[^<>]*\balt\s*=\s*["'][^"']+["']/i.test(block.inner);
    const hasSvgName = /<svg\b[^<>]*\baria-label\s*=|<title\b[^<>]*>[^<]+<\/title>/i.test(block.inner);
    return !hasNamedAttribute && !hasText && !hasImageAlt && !hasSvgName;
  });
  pageChecks.push(check("link-accessible-name", "Links with no accessible name", "Technical SEO", unlabeledAnchors.length ? "warning" : "pass", "low",
    unlabeledAnchors.length
      ? unlabeledAnchors.length + " link" + (unlabeledAnchors.length === 1 ? " has" : "s have") + " no visible text, accessible label, or image alt text."
      : "Every analyzed link has visible text or an accessible label.",
    "Give each link descriptive visible text or an accessible name so visitors and assistive technology can identify its destination.", final,
    unlabeledAnchors.slice(0, 5).map(block => attribute(block.opening, "href") ?? "(no href)").join(" · ") || undefined));

  const titleStatus: AuditStatus = !title ? "fail" : title.length < 30 || title.length > 60 ? "warning" : "pass";
  pageChecks.push(check("page-title", "Title tag", "On-page SEO", titleStatus, "high",
    !title ? "No title tag was found." : `The title contains ${title.length} characters.`,
    "Add one descriptive title that reflects the page topic; aim for roughly 30–60 characters.", final,
    title ? title.slice(0, 120) : undefined));

  const descriptionStatus: AuditStatus = !description ? "fail" : description.length < 50 || description.length > 160 ? "warning" : "pass";
  pageChecks.push(check("meta-description", "Meta description", "On-page SEO", descriptionStatus, "medium",
    !description ? "No meta description was found." : `The description contains ${description.length} characters.`,
    "Write a unique, useful summary for search results; aim for roughly 50–160 characters.", final,
    description ? description.slice(0, 160) : undefined));

  const h1Status: AuditStatus = h1s.length === 0 ? "fail" : h1s.length > 1 ? "warning" : "pass";
  pageChecks.push(check("h1-heading", "Primary H1 heading", "On-page SEO", h1Status, "high",
    h1s.length === 0 ? "No H1 heading was found." : h1s.length === 1 ? `One H1 found: “${h1s[0].slice(0, 100)}”.` : `${h1s.length} H1 headings were found.`,
    "Use one clear, descriptive H1 to express the page's main topic.", final));

  const h2Missing = h2s.length === 0;
  const longH2 = h2s.filter(item => item.length > 80).length;
  pageChecks.push(check("heading-structure", "Subheading structure", "On-page SEO", h2Missing || longH2 ? "warning" : "pass", "low",
    h2Missing ? "No H2 subheadings were found." : `${h2s.length} H2 subheading${h2s.length === 1 ? "" : "s"} found${longH2 ? `; ${longH2} are longer than 80 characters` : ""}.`,
    "Break long content into descriptive sections with concise H2 headings.", final));

  const contentStatus: AuditStatus = wordCount < 100 ? "warning" : "pass";
  pageChecks.push(check("body-content", "Readable page content", "On-page SEO", contentStatus, "medium",
    `${wordCount.toLocaleString()} visible words were detected in the HTML response.`,
    "Make sure the page provides useful, original content that answers the visitor's intent.", final));

  const altStatus: AuditStatus = missingAlt > 0 ? "warning" : "pass";
  pageChecks.push(check("image-alt", "Image alternative text", "On-page SEO", altStatus, "medium",
    images.length === 0 ? "No images were found in the page HTML." : `${missingAlt} of ${images.length} images have missing or empty alt text.`,
    "Add concise alt text to informative images; use an empty alt attribute only for decorative images.", final));

  const schemaStatus: AuditStatus = structuredData.errors.length ? "fail" : structuredData.missing.length ? "warning" : structuredData.types.length ? "pass" : "info";
  pageChecks.push(check("structured-data", "Structured data / schema", "On-page SEO", schemaStatus, structuredData.errors.length ? "high" : "medium",
    structuredData.errors.length
      ? structuredData.errors.join(" ")
      : structuredData.types.length
        ? `${structuredData.types.length} schema type${structuredData.types.length === 1 ? "" : "s"} detected: ${structuredData.types.slice(0, 8).join(", ")}${structuredData.missing.length ? `. Required properties missing: ${structuredData.missing.join(", ")}.` : "."}`
        : "No JSON-LD structured data block was found in the page HTML.",
    structuredData.errors.length
      ? "Fix the JSON-LD syntax and validate it again with the relevant Schema.org or Google rich-result requirements."
      : structuredData.missing.length
        ? `Add the required properties: ${structuredData.missing.join(", ")}.`
        : structuredData.types.length ? "Keep the detected schema valid and aligned with the visible page content." : "Add relevant JSON-LD only when the page represents an eligible entity or content type.", final,
    structuredData.types.length ? structuredData.types.join(" · ") : undefined));

  let canonicalUrl = "";
  try {
    const parsedCanonical = canonical ? new URL(canonical, final) : null;
    if (parsedCanonical?.protocol === "http:" || parsedCanonical?.protocol === "https:") canonicalUrl = parsedCanonical.href;
  } catch { /* report an unusable canonical as a finding */ }
  const canonicalPageUrl = new URL(final);
  const canonicalFindings: string[] = [];
  let canonicalStatus: AuditStatus = "pass";
  let canonicalRecommendation = "Keep one canonical URL that resolves directly to the preferred indexable page.";
  let canonicalEvidence = canonicalUrl || canonical || "";
  const addCanonicalFinding = (status: AuditStatus, finding: string, recommendation: string) => {
    canonicalFindings.push(finding);
    if (status === "fail" || (status === "warning" && canonicalStatus === "pass")) {
      canonicalStatus = status;
      canonicalRecommendation = recommendation;
    }
  };
  if (canonicalLinks.length === 0) {
    addCanonicalFinding("warning", "No canonical link was found in the server HTML response received by the crawler.", "Add one absolute rel=canonical URL to the server-rendered HTML; metadata added only after client-side JavaScript may not be reliably discovered.");
  }
  if (canonicalLinks.length > 1) {
    const values = canonicalLinks.map(value => value || "(empty href)").slice(0, 3).join(" · ");
    addCanonicalFinding("fail", `Found ${canonicalLinks.length} canonical link tags${values ? `: ${values}` : ""}. Multiple tags can send conflicting canonical signals.`, "Leave exactly one canonical link tag on this page and point it to the intended preferred URL.");
  }
  if (canonicalLinks.length > 0 && !canonicalUrl) {
    addCanonicalFinding("fail", `The canonical href is empty, malformed, or uses an unsupported URL scheme${canonical ? `: ${canonical}` : ""}.`, "Use a valid HTTP or HTTPS canonical URL and remove empty or malformed canonical tags.");
  }
  if (canonicalUrl) {
    const parsedCanonical = new URL(canonicalUrl);
    const isSelfCanonical = parsedCanonical.href === canonicalPageUrl.href;
    const isCrossDomain = parsedCanonical.origin !== canonicalPageUrl.origin;
    if (isCrossDomain) {
      addCanonicalFinding("warning", `The canonical points to a different domain (${parsedCanonical.host}). Cross-domain canonicals are valid for genuine duplicate content, but should be intentional.`, "Confirm the other domain is the intended canonical destination and that it hosts the preferred, indexable version of this content.");
    } else if (!isSelfCanonical) {
      addCanonicalFinding("warning", `The canonical points to a different URL: ${canonicalUrl}. Confirm that this page is intentionally consolidated into that destination.`, "If this page is the preferred version, use a self-referencing canonical; otherwise confirm the destination is the intended duplicate and is indexable.");
    }
    if (canonicalPageUrl.protocol === "https:" && parsedCanonical.protocol === "http:") {
      addCanonicalFinding("warning", "The HTTPS page points its canonical at an unencrypted HTTP URL.", "Update the canonical to the preferred HTTPS URL.");
    }
    if (parsedCanonical.hash) {
      addCanonicalFinding("warning", "The canonical URL contains a fragment identifier, which does not identify a distinct crawlable page.", "Remove the fragment and use the clean preferred page URL as the canonical.");
    }
    if (isSelfCanonical) {
      canonicalEvidence = `${canonicalUrl} · current page HTTP ${fetched.status}`;
    } else {
      try {
        const target = await fetchPublic(canonicalUrl, deadline);
        canonicalEvidence = `${canonicalUrl} → HTTP ${target.status}${target.finalUrl !== canonicalUrl ? ` → ${target.finalUrl}` : ""}`;
        if (target.status === 404 || target.status === 410) {
          addCanonicalFinding("fail", `The canonical target returns HTTP ${target.status}.`, "Point the canonical tag to a live, indexable page or restore the intended destination.");
        } else if (target.status >= 400) {
          addCanonicalFinding("warning", `The canonical target could not be confirmed as a healthy page (HTTP ${target.status}).`, "Check that the canonical destination is publicly accessible and returns a successful page response.");
        }
        if (target.redirects.length > 0) {
          addCanonicalFinding("warning", `The canonical target redirects ${target.redirects.length} time${target.redirects.length === 1 ? "" : "s"} before reaching ${target.finalUrl}.`, "Update the canonical href to the final destination so it does not pass through a redirect.");
          canonicalEvidence = `${canonicalEvidence} · ${target.redirects.length} redirect${target.redirects.length === 1 ? "" : "s"}`;
        }
        const targetRobots = `${getMetaContent(target.body, "robots") ?? ""} ${getMetaContent(target.body, "googlebot") ?? ""} ${target.headers.get("x-robots-tag") ?? ""}`.toLowerCase();
        if (/\bnoindex\b/.test(targetRobots)) {
          addCanonicalFinding("fail", "The canonical destination has a noindex directive, which conflicts with using it as the preferred indexable URL.", "Remove noindex from the intended canonical destination, or choose a different indexable canonical URL.");
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : "the target could not be fetched";
        addCanonicalFinding("warning", `The canonical destination could not be verified: ${reason}`, "Confirm the destination is a public HTTP or HTTPS page and that it resolves directly without access restrictions.");
      }
    }
  }
  const canonicalDetails = canonicalFindings.length
    ? canonicalFindings.join(" ")
    : `One canonical link points to this page itself${canonicalUrl ? ` (${canonicalUrl})` : ""}.`;
  pageChecks.push(check("canonical", "Canonical URL setup", "Technical SEO", canonicalStatus, "high",
    canonicalDetails, canonicalRecommendation, final, canonicalEvidence || undefined));

  pageChecks.push(check("indexability", "Indexability directives", "Technical SEO", noindex ? "fail" : "pass", "critical",
    noindex ? "A noindex directive was detected in page metadata or response headers." : "No noindex directive was detected in the page metadata or response headers.",
    noindex ? "Remove noindex only if this page should appear in search results; otherwise keep the directive intentionally." : "Confirm that robots and page-level directives match your intended indexing policy.", final));

  const statusOk = fetched.status >= 200 && fetched.status < 400;
  pageChecks.push(check("http-status", "Page response status", "Technical SEO", statusOk ? "pass" : "fail", "high",
    `The page returned HTTP ${fetched.status}.`,
    "Resolve server errors, access restrictions, or broken routes for pages intended to be crawled.", final,
    `HTTP ${fetched.status}`));

  const redirectStatus: AuditStatus = fetched.redirects.length > 3 ? "warning" : "pass";
  pageChecks.push(check("redirect-chain", "Redirect path", "Technical SEO", redirectStatus, "low",
    fetched.redirects.length ? `${fetched.redirects.length} redirect${fetched.redirects.length === 1 ? "" : "s"} were followed.` : "No redirects were required.",
    "Keep redirects direct and avoid unnecessary redirect hops.", final));

  const responseUrl = new URL(final);
  const isHttps = responseUrl.protocol === "https:";
  pageChecks.push(check("https", "HTTPS connection", "Security & domain", isHttps ? "pass" : "fail", "critical",
    isHttps ? "The audited page was served over HTTPS with a valid TLS connection." : "The page ended on an unencrypted HTTP URL.",
    "Serve the site over HTTPS and redirect HTTP visitors to the secure version.", final));

  const mixedResources = [...html.matchAll(/<(?:img|script|iframe|audio|video|source|link)\b[^<>]*>/gi)]
    .map(match => match[0])
    .filter(tag => {
      const urlValue = attribute(tag, tag.toLowerCase().startsWith("<link") ? "href" : "src");
      if (!urlValue || !/^http:\/\//i.test(urlValue)) return false;
      if (tag.toLowerCase().startsWith("<link")) {
        const rel = (attribute(tag, "rel") ?? "").toLowerCase();
        return /stylesheet|preload|icon|manifest/.test(rel);
      }
      return true;
    });
  const mixedStatus: AuditStatus = isHttps && mixedResources.length ? "fail" : "pass";
  pageChecks.push(check("mixed-content", "Mixed-content resources", "Security & domain", mixedStatus, "high",
    mixedStatus === "fail" ? `${mixedResources.length} HTTP-loaded resource${mixedResources.length === 1 ? "" : "s"} found on an HTTPS page.` : "No mixed-content resources were detected in the scanned HTML.",
    "Update embedded scripts, images, stylesheets, and other page resources to HTTPS.", final));

  const durationStatus: AuditStatus = fetched.elapsedMs > 2_000 ? "fail" : fetched.elapsedMs > 800 ? "warning" : "pass";
  pageChecks.push(check("server-response", "Server response time", "Performance & mobile", durationStatus, "high",
    `The HTML response took ${fetched.elapsedMs.toLocaleString()} ms in this scan. This is a server-side response signal, not a field Core Web Vital.`,
    "Reduce server response time with efficient rendering, caching, and a nearby CDN where appropriate.", final,
    `${fetched.elapsedMs} ms`));

  const sizeStatus: AuditStatus = fetched.bytes > 500_000 ? "warning" : "pass";
  pageChecks.push(check("html-size", "HTML response size", "Performance & mobile", sizeStatus, "low",
    `${(fetched.bytes / 1024).toFixed(1)} KB of HTML${fetched.truncated ? " (capped at 1.2 MB for this scan)" : ""} was read.`,
    "Keep the initial HTML lean and defer non-essential content when page markup is unusually large.", final,
    `${fetched.bytes} bytes`));

  pageChecks.push(check("mobile-viewport", "Mobile viewport", "Performance & mobile", viewport ? "pass" : "warning", "medium",
    viewport ? `Viewport declaration found: ${viewport.slice(0, 100)}.` : "No viewport meta tag was found.",
    "Add a responsive viewport declaration so the layout can adapt to mobile screen widths.", final));

  const hsts = Boolean(fetched.headers.get("strict-transport-security"));
  pageChecks.push(check("hsts", "HSTS security header", "Security & domain", hsts ? "pass" : "warning", "low",
    hsts ? "A Strict-Transport-Security header was returned." : "No Strict-Transport-Security header was observed.",
    "Consider an HSTS policy after confirming every required hostname supports HTTPS.", final));

  const anchors = getAnchors(html, final);
  const linkProfile = getLinkProfile(html, final);
  const page: AuditPage = {
    url: final,
    title: title || "Untitled page",
    metaDescription: description,
    statusCode: fetched.status,
    score: scoreChecks(pageChecks),
    issues: pageChecks.filter(item => item.status === "fail" || item.status === "warning").length,
    loadMs: fetched.elapsedMs,
    htmlBytes: fetched.bytes,
    checks: pageChecks,
    crawlDepth: 0,
    inboundInternalLinks: 0,
    orphan: false,
  };
  let brandCandidates: BrandCandidate[] | undefined;
  let socialPreviewCandidates: SocialPreviewCandidate[] | undefined;
  if (captureBrand) {
    try { brandCandidates = findBrandCandidates(html, final); } catch { /* optional homepage metadata */ }
    try { socialPreviewCandidates = findSocialPreviewCandidates(html, final); } catch { /* optional declared preview */ }
  }
  // Evidence only for checks that actually identified a problem. Preserve scores.
  const observe = (id: string, kind: AuditObservation["kind"], text: string) => {
    const item = pageChecks.find(check => check.id === id);
    const sample = observation(kind, final, text);
    if (item && sample && (item.status === "fail" || item.status === "warning")) item.observations = [sample];
  };
  observe("page-title", "html", title ? "<title>" + title + "</title>" : "No non-empty <title> detected in the fetched HTML.");
  observe("meta-description", "html", description ? '<meta name="description" content="' + description + '">' : "No non-empty meta description detected in the fetched HTML.");
  observe("h1-heading", "html", h1s.length ? h1s.slice(0, 3).map(value => "<h1>" + value + "</h1>").join(" · ") : "No <h1> detected in the fetched HTML.");
  observe("canonical", "html", canonicalLinks.length ? canonicalLinks.slice(0, 3).map(value => '<link rel="canonical" href="' + ((value && evidenceUrl(value, final)) || "[empty or unsupported URL]") + '">').join(" · ") : "No rel=canonical link detected in the fetched HTML.");
  observe("indexability", /\bnoindex\b/.test(xRobots) ? "http" : "html", /\bnoindex\b/.test(xRobots) ? "X-Robots-Tag: noindex (observed response directive)" : "noindex detected in robots/googlebot HTML metadata");
  observe("mobile-viewport", "html", "No viewport meta declaration detected in the fetched HTML.");
  observe("hsts", "http", "Strict-Transport-Security header absent from observed response.");
  observe("server-response", "http", "Observed HTTP " + fetched.status + " · response " + fetched.elapsedMs + " ms");
  const imageEvidence = missingAlt ? findImageEvidence(html, final) : [];
  return { page, checks: pageChecks, anchors, linkProfile, brandCandidates, socialPreviewCandidates, imageEvidence, finalUrl: final, truncated: fetched.truncated };
}

function uniqueInternalUrls(values: string[], base: string): string[] {
  const baseUrl = new URL(base);
  return [...new Set(values)].filter(value => {
    try {
      const parsed = new URL(value);
      if (parsed.origin !== baseUrl.origin || parsed.username || parsed.password || parsed.href.length > 2048) return false;
      if (/\.(?:pdf|jpg|jpeg|png|gif|webp|svg|css|js|zip|mp4|mp3|woff2?)(?:$|\?)/i.test(parsed.pathname)) return false;
      return true;
    } catch { return false; }
  });
}

async function readRobots(baseUrl: string, deadline: number): Promise<{ result: FetchResult | null; error?: string }> {
  try { return { result: await fetchPublic(new URL("/robots.txt", baseUrl).href, deadline) }; }
  catch (error) { return { result: null, error: error instanceof Error ? error.message : "robots.txt could not be fetched." }; }
}

async function readSitemap(baseUrl: string, robotsText: string, deadline: number): Promise<{ result: FetchResult | null; url: string; locs: string[]; documents: number; complete: boolean }> {
  const base = new URL(baseUrl);
  const declared = [...robotsText.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map(match => match[1]);
  const targets = [new URL("/sitemap.xml", base).href, ...declared.flatMap(value => {
    try {
      const candidate = new URL(value, base);
      return candidate.origin === base.origin ? [candidate.href] : [];
    } catch { return []; }
  })];
  const queue = [...new Set(targets)];
  const visited = new Set<string>();
  const locs: string[] = [];
  let firstResult: FetchResult | null = null;
  let firstUrl = queue[0] ?? new URL("/sitemap.xml", base).href;
  let failed = false;
  while (queue.length && visited.size < MAX_SITEMAP_DOCUMENTS && locs.length < MAX_SITEMAP_URLS && remainingMs(deadline) > 0) {
    const target = queue.shift()!;
    if (visited.has(target)) continue;
    visited.add(target);
    try {
      const result = await fetchPublic(target, deadline);
      if (!firstResult || (!/<(?:urlset|sitemapindex)\b/i.test(firstResult.body) && /<(?:urlset|sitemapindex)\b/i.test(result.body))) { firstResult = result; firstUrl = target; }
      if (!/<(?:urlset|sitemapindex)\b/i.test(result.body)) continue;
      const found = [...result.body.matchAll(/<loc\b[^<>]*>([^<]*)<\/loc>/gi)]
        .map(match => decodeEntities(match[1] ?? "").trim()).filter(Boolean);
      for (const value of found) {
        try {
          const parsed = new URL(value, target);
          if (parsed.origin !== base.origin) continue;
          if (/<sitemapindex\b/i.test(result.body) && /\.xml(?:$|\?)/i.test(parsed.pathname)) {
            if (!visited.has(parsed.href)) queue.push(parsed.href);
          } else if (locs.length < MAX_SITEMAP_URLS) {
            locs.push(parsed.href);
          }
        } catch { /* ignore malformed sitemap locations */ }
      }
    } catch { failed = true; /* continue discovering from HTML links */ }
  }
  return { result: firstResult, url: firstUrl, locs: [...new Set(locs)], documents: visited.size, complete: !failed && queue.length === 0 && locs.length < MAX_SITEMAP_URLS };
}

function robotsMatcher(robotsText: string): (url: string) => boolean {
  // Preserve the existing wildcard-group policy; parse once per audit rather
  // than repeatedly reparsing robots.txt for every discovered link.
  const rules = robotsText.split(/\r?\n/);
  let applies = false;
  const disallowed: string[] = [];
  const allowed: string[] = [];
  for (const rawLine of rules) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === "user-agent") applies = value === "*";
    else if (key === "disallow" && applies && value) disallowed.push(value);
    else if (key === "allow" && applies && value) allowed.push(value);
  }
  return url => {
    const path = new URL(url).pathname;
    const longest = (items: string[]) => items.reduce((length, rule) => path.startsWith(rule) ? Math.max(length, rule.length) : length, 0);
    return longest(disallowed) > longest(allowed);
  };
}

async function checkLink(url: string, deadline: number): Promise<{ url: string; status: number | null }> {
  try {
    let fetched = await fetchPublic(url, deadline, "HEAD");
    if (fetched.status === 405 || fetched.status === 501) fetched = await fetchPublic(url, deadline, "GET");
    return { url, status: fetched.status };
  } catch { return { url, status: null }; }
}

function aggregateChecks(groups: AuditCheck[][]): AuditCheck[] {
  const rank: Record<AuditStatus, number> = { info: -1, pass: 0, warning: 1, fail: 2 };
  const map = new Map<string, AuditCheck[]>();
  for (const group of groups) {
    for (const item of group) map.set(item.id, [...(map.get(item.id) ?? []), item]);
  }
  return [...map.entries()].map(([id, items]) => {
    const worst = [...items].sort((a, b) => rank[b.status] - rank[a.status])[0];
    const affected = [...new Set(items.filter(item => item.status === "fail" || item.status === "warning").map(item => item.exampleUrl))];
    const status = worst.status;
    const details = status === "pass" || status === "info"
      ? worst.details
      : `${items.filter(item => item.status === "fail" || item.status === "warning").length} of ${items.length} scanned page${items.length === 1 ? "" : "s"} need attention. ${worst.details}`;
    return { ...worst, id, details, affectedPages: affected.length || items.length, exampleUrl: worst.exampleUrl, affectedUrls: affected.length ? affected : [worst.exampleUrl] };
  }).sort((a, b) => {
    const severity: Record<AuditSeverity, number> = { critical: 0, high: 1, medium: 2, low: 3 };
    const status: Record<AuditStatus, number> = { fail: 0, warning: 1, info: 2, pass: 3 };
    return severity[a.severity] - severity[b.severity] || status[a.status] - status[b.status] || a.title.localeCompare(b.title);
  });
}

function categoryScore(items: AuditCheck[]): number {
  const weight: Record<AuditSeverity, number> = { critical: 5, high: 4, medium: 3, low: 2 };
  const penalty: Record<AuditStatus, number> = { pass: 0, info: 0, warning: 0.38, fail: 1 };
  const scored = items.filter(item => item.status !== "info");
  if (!scored.length) return 100;
  const total = scored.reduce((sum, item) => sum + weight[item.severity], 0);
  const lost = scored.reduce((sum, item) => sum + weight[item.severity] * penalty[item.status], 0);
  return Math.max(0, Math.round(((total - lost) / total) * 100));
}

export const QUICK_CRAWL_LIMIT = MAX_CRAWL_PAGES;
export const DEEP_CRAWL_LIMIT = 100;

export interface AuditCrawlState {
  inputUrl: string;
  root: PageResult;
  robots: { result: (Pick<FetchResult, "status" | "body" | "truncated"> & { contentType?: string; finalUrl?: string }) | null; error?: string };
  sitemap: { result: (Pick<FetchResult, "status" | "body"> & { contentType?: string; finalUrl?: string }) | null; url: string; locs: string[]; documents: number; complete: boolean };
  discovered: string[];
  discoveryCapped: boolean;
  depthByUrl: Record<string, number>;
  queue: string[];
  extraPages: PageResult[];
  blockedByRobots: number;
  pagesSkipped: number;
  crawlLimit: number;
}

async function loadRoot(input: URL, deadline: number): Promise<PageResult> {
  let root: PageResult;
  try { root = await analyzePage(input.href, deadline, true); }
  catch (error) {
    throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error && /private|reserved|not permitted|not HTTP|not be resolved/i.test(error.message) ? error.message : "The website could not be reached or did not respond in time. Check the URL and try again." });
  }

  if (root.page.title === "Unverified response") {
    throw new TRPCError({ code: "BAD_REQUEST", message: "The website did not return usable public HTML. Check the URL or try again later." });
  }
  return root;
}

async function prepareCrawl(input: URL, root: PageResult, robotsDeadline: number, sitemapDeadline: number, crawlLimit: number): Promise<AuditCrawlState> {
  const baseUrl = root.finalUrl;
  const fetchedRobots = await readRobots(baseUrl, robotsDeadline);
  const robotsText = fetchedRobots.result?.body ?? "";
  const fetchedSitemap = await readSitemap(baseUrl, robotsText, sitemapDeadline);
  const robots = { result: fetchedRobots.result ? {
    status: fetchedRobots.result.status, body: fetchedRobots.result.body,
    truncated: fetchedRobots.result.truncated,
    contentType: fetchedRobots.result.headers.get("content-type")?.slice(0, 120),
    finalUrl: evidenceUrl(fetchedRobots.result.finalUrl),
  } : null, error: fetchedRobots.error };
  const sitemap = { ...fetchedSitemap, locs: uniqueInternalUrls(fetchedSitemap.locs, baseUrl),
    result: fetchedSitemap.result ? {
      status: fetchedSitemap.result.status,
      contentType: fetchedSitemap.result.headers.get("content-type")?.slice(0, 120),
      finalUrl: evidenceUrl(fetchedSitemap.result.finalUrl),
      body: /<(?:urlset|sitemapindex)\b/i.test(fetchedSitemap.result.body) ? "<urlset>" : "",
    } : null,
  };
  const discovered = [root.finalUrl];
  let discoveryCapped = false;
  const depthByUrl: Record<string, number> = {};
  const queue: string[] = [];
  for (const url of uniqueInternalUrls([...root.anchors, ...sitemap.locs], baseUrl)) {
    if (url !== root.finalUrl && depthByUrl[url] === undefined) {
      if (queue.length >= MAX_DISCOVERED_LINKS) { discoveryCapped = true; break; }
      depthByUrl[url] = 1; queue.push(url);
    }
  }
  const extraPages: PageResult[] = [];
  let blockedByRobots = 0;
  let pagesSkipped = 0;
  if (crawlLimit > MAX_CRAWL_PAGES && root.anchors.length > 300) {
    root.anchors = root.anchors.slice(0, 300);
    discoveryCapped = true;
  }
  return { inputUrl: input.href, root, robots, sitemap, discovered, discoveryCapped, depthByUrl,
    queue, extraPages, blockedByRobots, pagesSkipped, crawlLimit };
}

export async function initializeDeepCrawl(rawUrl: string): Promise<AuditCrawlState> {
  const started = Date.now();
  const input = normalizeInputUrl(rawUrl);
  const root = await loadRoot(input, started + 9_000);
  return prepareCrawl(input, root, started + 17_000, started + 30_000, DEEP_CRAWL_LIMIT);
}

export function crawlFinished(state: AuditCrawlState): boolean {
  return !state.queue.length || state.discovered.length >= state.crawlLimit;
}

export async function advanceAuditCrawl(state: AuditCrawlState, crawlDeadline: number, maxBatches = Infinity): Promise<void> {
  const { root, queue, extraPages } = state;
  const baseUrl = root.finalUrl;
  const isRobotsBlocked = robotsMatcher(state.robots.result?.body ?? "");
  const discovered = new Set(state.discovered);
  const depthByUrl = new Map(Object.entries(state.depthByUrl));
  let { discoveryCapped, blockedByRobots, pagesSkipped } = state;
  let batches = 0;
  while (queue.length && discovered.size < state.crawlLimit && remainingMs(crawlDeadline) > 0 && batches < maxBatches) {
    batches += 1;
    const batch: string[] = [];
    while (queue.length && batch.length < CRAWL_BATCH_SIZE && discovered.size < state.crawlLimit) {
      const url = queue.shift()!;
      if (discovered.has(url)) continue;
      discovered.add(url);
      if (isRobotsBlocked(url)) { blockedByRobots += 1; continue; }
      batch.push(url);
    }
    if (!batch.length) continue;
    const crawled = await Promise.allSettled(batch.map(url => analyzePage(url, crawlDeadline)));
    for (const [index, result] of crawled.entries()) {
      if (result.status !== "fulfilled" || result.value.page.title === "Unverified response") { pagesSkipped += 1; continue; }
      if (new URL(result.value.finalUrl).origin !== new URL(baseUrl).origin) { pagesSkipped += 1; continue; }
      if (state.crawlLimit > MAX_CRAWL_PAGES && result.value.anchors.length > 300) {
        result.value.anchors = result.value.anchors.slice(0, 300);
        discoveryCapped = true;
      }
      if (extraPages.some(page => page.finalUrl === result.value.finalUrl) || result.value.finalUrl === root.finalUrl) continue;
      result.value.page.crawlDepth = depthByUrl.get(batch[index]) ?? 1;
      extraPages.push(result.value);
      for (const link of uniqueInternalUrls(result.value.anchors, baseUrl)) {
        if (!discovered.has(link) && !depthByUrl.has(link)) {
          if (depthByUrl.size >= MAX_DISCOVERED_LINKS) { discoveryCapped = true; break; }
          depthByUrl.set(link, result.value.page.crawlDepth + 1); queue.push(link);
        }
      }
    }
  }
  Object.assign(state, { discovered: [...discovered], depthByUrl: Object.fromEntries(depthByUrl),
    discoveryCapped, blockedByRobots, pagesSkipped });
}

async function assembleAuditReport(state: AuditCrawlState, linkDeadline: number,
  devicePerformancePromise: ReturnType<typeof runPageSpeedDiagnostics>, httpsProbePromise: Promise<FetchResult | null>,
  brandPromise: Promise<AuditBrandImage | null>, socialPreviewPromise: Promise<AuditSocialPreview | null>): Promise<AuditReport> {
  const { root, robots, sitemap, queue, extraPages, discovered, blockedByRobots } = state;
  const input = new URL(state.inputUrl);
  const baseUrl = root.finalUrl;
  const robotsText = robots.result?.body ?? "";
  const isRobotsBlocked = robotsMatcher(robotsText);
  const pagesSkipped = state.pagesSkipped + queue.length;
  const crawlComplete = !state.discoveryCapped && !root.truncated && root.anchors.length < MAX_DISCOVERED_LINKS && extraPages.every(page => !page.truncated && page.anchors.length < MAX_DISCOVERED_LINKS) && queue.length === 0 && pagesSkipped === 0 && sitemap.complete && !robots.error && !robots.result?.truncated && discovered.length < state.crawlLimit;
  root.page.crawlDepth = 0;
  const allResults = [root, ...extraPages];
  // A deep crawl resumed from a pre-v6 checkpoint may have no link counts.
  // Do not report a misleading partial total for those saved scans.
  const linkProfile = allResults.every(result => result.linkProfile) ? allResults.reduce<PageLinkProfile>((total, result) => ({ internal: total.internal + result.linkProfile.internal, externalFollow: total.externalFollow + result.linkProfile.externalFollow, externalNofollow: total.externalNofollow + result.linkProfile.externalNofollow }), { internal: 0, externalFollow: 0, externalNofollow: 0 }) : null;
  const imageEvidencePromise = collectImageEvidence(
    allResults.flatMap(result => result.imageEvidence ?? []),
    (url, deadline) => fetchPublicResponse(url, deadline, "GET", { rasterOnly: true, maxBytes: AUDIT_EVIDENCE_IMAGE_MAX_BYTES, maxRedirects: 0 }),
    linkDeadline
  ).catch(() => []);
  const pageUrlSet = new Set(allResults.map(result => result.page.url));
  const inboundCounts = new Map<string, number>(allResults.map(result => [result.page.url, 0]));
  for (const result of allResults) {
    for (const link of uniqueInternalUrls(result.anchors, baseUrl)) {
      if (inboundCounts.has(link)) inboundCounts.set(link, (inboundCounts.get(link) ?? 0) + 1);
    }
  }
  const titleGroups = new Map<string, PageResult[]>();
  const metaGroups = new Map<string, PageResult[]>();
  for (const result of allResults) {
    const normalizedTitle = result.page.title.trim().toLowerCase();
    const normalizedMeta = result.page.metaDescription.trim().toLowerCase();
    const successfullyFetchedHtml = result.page.statusCode >= 200 && result.page.statusCode < 400 && result.page.title !== "Unverified response";
    if (successfullyFetchedHtml && normalizedTitle && normalizedTitle !== "untitled page") titleGroups.set(normalizedTitle, [...(titleGroups.get(normalizedTitle) ?? []), result]);
    if (successfullyFetchedHtml && normalizedMeta) metaGroups.set(normalizedMeta, [...(metaGroups.get(normalizedMeta) ?? []), result]);
  }
  const duplicateTitleGroups = [...titleGroups.values()].filter(group => group.length > 1);
  const duplicateMetaGroups = [...metaGroups.values()].filter(group => group.length > 1);
  let orphanPages = 0;
  for (const result of allResults) {
    const page = result.page;
    const inbound = inboundCounts.get(page.url) ?? 0;
    page.inboundInternalLinks = inbound;
    page.orphan = page.url !== root.page.url && inbound === 0;
    if (page.orphan) orphanPages += 1;
    const titleGroup = titleGroups.get(page.title.trim().toLowerCase()) ?? [];
    const metaGroup = metaGroups.get(page.metaDescription.trim().toLowerCase()) ?? [];
    if (titleGroup.length > 1) result.checks.push(check("duplicate-title", "Duplicate title tag", "On-page SEO", "warning", "high", `This title is shared by ${titleGroup.length} crawled pages: ${titleGroup.map(item => item.page.url).join(" · ")}.`, "Write a unique title that distinguishes this page's search intent and content.", page.url, page.title));
    if (metaGroup.length > 1) result.checks.push(check("duplicate-meta-description", "Duplicate meta description", "On-page SEO", "warning", "medium", `This meta description is shared by ${metaGroup.length} crawled pages: ${metaGroup.map(item => item.page.url).join(" · ")}.`, "Write a unique description for this page instead of repeating the same search snippet.", page.url, page.metaDescription));
    if (page.orphan) result.checks.push(check("orphan-page", "Potential orphan page", "Technical SEO", crawlComplete ? "warning" : "info", "high", "This page was discovered from a sitemap or crawl candidate, but no crawled HTML page links to it.", "Add a relevant internal link from an indexable page so users and search engines can discover it naturally.", page.url));
    page.checks = result.checks;
    page.issues = page.checks.filter(item => item.status === "fail" || item.status === "warning").length;
    page.score = scoreChecks(page.checks);
  }
  const pages = allResults.map(result => result.page);
  const allInternalLinks = uniqueInternalUrls(allResults.flatMap(result => result.anchors), baseUrl).filter(url => url !== root.finalUrl);
  const sitemapSet = new Set(uniqueInternalUrls(sitemap.locs, baseUrl));
  const sitemapOnlyUrls = [...sitemapSet].filter(url => !pageUrlSet.has(url));
  const crawledNotInSitemap = pages.filter(page => !sitemapSet.has(page.url)).length;
  const maxDepth = Math.max(...pages.map(page => page.crawlDepth), 0);
  // Reuse GET statuses from analyzed pages; only probe the remaining public links.
  const knownStatuses = new Map(pages.map(page => [page.url, page.statusCode]));
  const linkResults: Array<{ url: string; status: number | null }> = [];
  const pendingLinks: string[] = [];
  for (const url of allInternalLinks) {
    if (isRobotsBlocked(url)) continue;
    const status = knownStatuses.get(url);
    if (status !== undefined) linkResults.push({ url, status });
    else if (pendingLinks.length < MAX_LINK_CHECKS) pendingLinks.push(url);
  }
  for (let i = 0; i < pendingLinks.length && remainingMs(linkDeadline) > 0; i += CRAWL_BATCH_SIZE) {
    linkResults.push(...await Promise.all(pendingLinks.slice(i, i + CRAWL_BATCH_SIZE).map(url => checkLink(url, linkDeadline))));
  }
  const broken = linkResults.filter(item => item.status === 404 || item.status === 410);
  const serverErrors = linkResults.filter(item => item.status !== null && item.status >= 500);
  const unverifiable = linkResults.filter(item => item.status === null || item.status === 403 || item.status === 429);
  const devicePerformance = await devicePerformancePromise;
  const deviceRuns = [devicePerformance.mobile, devicePerformance.desktop];
  const devicesWithFieldData = deviceRuns.filter(device => device.status === "available" && device.fieldSource !== "none");
  const coreWebVitalsStatus: AuditReport["metrics"]["coreWebVitals"]["status"] = devicesWithFieldData.length === 2
    ? "available"
    : devicesWithFieldData.length === 1 ? "partial"
      : deviceRuns.every(device => device.status === "not-configured") ? "not-configured"
        : deviceRuns.every(device => device.status === "available") ? "no-field-data" : "unavailable";
  const coreWebVitalsNote = devicesWithFieldData.length === 2
    ? `CrUX 28-day field data is available for mobile (${devicePerformance.mobile.fieldSource}) and desktop (${devicePerformance.desktop.fieldSource}).`
    : devicesWithFieldData.length === 1
      ? `CrUX 28-day field data is available for ${devicesWithFieldData[0].strategy} at ${devicesWithFieldData[0].fieldSource} level; the other device profile has no field data.`
      : deviceRuns.every(device => device.status === "available")
        ? "Lighthouse lab results are available, but Google returned no CrUX field data for this URL or its origin."
        : deviceRuns.every(device => device.status === "not-configured")
          ? "Configure the Google PageSpeed Insights API key to request CrUX field data."
          : "Google PageSpeed did not return CrUX field data for both device profiles.";

  const globalChecks: AuditCheck[] = [];
  for (const device of deviceRuns) {
    const title = device.strategy === "mobile" ? "Mobile Lighthouse performance" : "Desktop Lighthouse performance";
    const status: AuditStatus = device.status !== "available" || device.score === null
      ? "info"
      : device.score >= 90 ? "pass" : device.score >= 50 ? "warning" : "fail";
    const details = device.status === "available" && device.score !== null
      ? `Google Lighthouse ${device.strategy} lab test scored ${device.score}/100. This is a simulated device test, not a real-user field score.`
      : device.message ?? "Google PageSpeed did not return a result for this device profile.";
    const recommendation = status === "pass"
      ? `Keep checking ${device.strategy} performance after major page changes.`
      : status === "info"
        ? "Check the PageSpeed API configuration or try this device profile again later."
        : `Review the ${device.strategy} lab metrics and the top opportunities in the device report, then retest.`;
    const evidence = device.score === null ? undefined : `${device.score}/100${device.labMetrics.length ? ` · ${device.labMetrics.slice(0, 3).map(metric => `${metric.label}: ${metric.value}`).join(" · ")}` : ""}`;
    globalChecks.push(check(`pagespeed-${device.strategy}`, title, "Performance & mobile", status, status === "info" ? "low" : "high", details, recommendation, baseUrl, evidence));
  }
  const fieldEvidence = deviceRuns
    .filter(device => device.fieldSource !== "none")
    .map(device => `${device.strategy}: ${device.fieldSource}${device.fieldCategory ? ` (${device.fieldCategory})` : ""}`)
    .join(" · ");
  globalChecks.push(check("core-web-vitals", "Core Web Vitals field data", "Performance & mobile", "info", "low",
    coreWebVitalsNote,
    "Use the mobile/desktop field-data panel to review the 75th-percentile LCP, INP, and CLS experience; URL-level or origin-level coverage is labelled separately.", baseUrl,
    fieldEvidence || undefined));
  const robotsNotFound = robots.result?.status === 404 || robots.result?.status === 410;
  const robotsStatus: AuditStatus = robots.result && robots.result.status >= 200 && robots.result.status < 400
    ? "pass"
    : robotsNotFound ? "info" : "warning";
  const disallowsAll = /^\s*user-agent:\s*\*\s*(?:\r?\n)(?:(?!\s*user-agent:)[^\n]*\n)*\s*disallow:\s*\/\s*(?:#.*)?$/im.test(robotsText);
  globalChecks.push(check("robots-txt", "robots.txt availability", "Technical SEO", disallowsAll ? "fail" : robotsStatus, disallowsAll ? "high" : "medium",
    disallowsAll
      ? "robots.txt appears to disallow all crawlers."
      : robotsStatus === "pass"
        ? `robots.txt returned HTTP ${robots.result?.status}.`
        : robotsNotFound
          ? `robots.txt returned HTTP ${robots.result?.status}; no file is published, so this file is not restricting crawlers.`
          : "robots.txt could not be fetched successfully from the site's root.",
    disallowsAll
      ? "Review the rule that blocks all crawlers and allow access to public pages intended for search."
      : robotsNotFound
        ? "A robots.txt file is optional; publish one only if you need explicit crawl rules."
        : "Make robots.txt publicly reachable and return a successful response.", baseUrl));
    if (robotsStatus === "pass" && robotsText.trim()) {
    const robotsIssues = robotsText
      .split(/\r?\n/)
      .map((line) => line.split("#")[0].trim())
      .filter(Boolean)
      .filter((line) => {
        if (!line.includes(":")) return true;

        const [directive, ...value] = line.split(":");
        const name = directive.trim().toLowerCase();
        const content = value.join(":").trim();

        if (name === "user-agent") return !content;
       if (["allow", "disallow", "sitemap", "crawl-delay", "host"].includes(name)) return false;

return true;
      });

    globalChecks.push(check(
      "robots-syntax",
      "robots.txt basic syntax",
      "Technical SEO",
      robotsIssues.length ? "warning" : "pass",
      "low",
      robotsIssues.length
        ? `Found ${robotsIssues.length} line(s) that may have invalid syntax.`
        : "No obvious robots.txt syntax errors were found.",
      "Review robots.txt lines that are missing a colon or have an empty User-agent value.",
      baseUrl
    ));
  }

  const sitemapValid = Boolean(sitemap.result && sitemap.result.status >= 200 && sitemap.result.status < 400 && /<(?:urlset|sitemapindex)\b/i.test(sitemap.result.body));
  globalChecks.push(check("sitemap", "XML sitemap", "Technical SEO", sitemapValid ? "pass" : "warning", "medium",
    sitemapValid ? `An XML sitemap was found with ${sitemap.locs.length} listed URL${sitemap.locs.length === 1 ? "" : "s"}.` : "No readable XML sitemap was found at the declared or standard sitemap URL.",
    "Publish an XML sitemap containing canonical, indexable pages and reference it from robots.txt.", baseUrl,
    sitemapValid ? sitemap.url : undefined));

  const sitemapCrawledPages = pages.filter(page => sitemapSet.has(page.url));
  const sitemapHttpIssues = sitemapCrawledPages.filter(page => page.statusCode >= 400);
  const sitemapHttpStatus: AuditStatus = sitemapHttpIssues.length
    ? sitemapHttpIssues.some(page => page.statusCode === 404 || page.statusCode === 410) ? "fail" : "warning"
    : sitemapCrawledPages.length ? "pass" : "info";
  globalChecks.push(check("sitemap-url-http-status", "Sitemap URLs with HTTP errors", "Technical SEO", sitemapHttpStatus, sitemapHttpIssues.length ? "high" : "low",
    sitemapHttpIssues.length
      ? `${sitemapHttpIssues.length} crawled URL${sitemapHttpIssues.length === 1 ? " listed" : "s listed"} in the sitemap returned an HTTP error.`
      : sitemapCrawledPages.length ? "No HTTP error was found on the sitemap URLs this scan successfully checked." : "No sitemap URL was successfully crawled for an HTTP status check.",
    "Fix server errors on important sitemap pages, and remove permanently missing URLs from the sitemap.",
    sitemapHttpIssues[0]?.url ?? sitemapCrawledPages[0]?.url ?? baseUrl,
    sitemapHttpIssues.slice(0, 5).map(page => `HTTP ${page.statusCode} ${page.url}`).join(" · ") || undefined));

  const sitemapNoindexPages = sitemapCrawledPages.filter(page => page.checks.some(item => item.id === "indexability" && item.status === "fail"));
  globalChecks.push(check("sitemap-noindex", "Noindex pages listed in sitemap", "Technical SEO", sitemapNoindexPages.length ? "warning" : sitemapCrawledPages.length ? "pass" : "info", sitemapNoindexPages.length ? "high" : "low",
    sitemapNoindexPages.length
      ? `${sitemapNoindexPages.length} crawled sitemap URL${sitemapNoindexPages.length === 1 ? " has" : "s have"} a noindex directive.`
      : sitemapCrawledPages.length ? "No noindex directive was found on sitemap URLs this scan successfully checked." : "No sitemap URL was successfully crawled for an indexability check.",
    "Remove noindex URLs from the sitemap, or remove the noindex directive if the page should appear in search results.",
    sitemapNoindexPages[0]?.url ?? sitemapCrawledPages[0]?.url ?? baseUrl,
    sitemapNoindexPages.slice(0, 5).map(page => page.url).join(" · ") || undefined));

  const sitemapBlockedByRobots = sitemapOnlyUrls.filter(isRobotsBlocked);
  const robotsSitemapStatus: AuditStatus = sitemapBlockedByRobots.length ? "warning" : sitemapSet.size && crawlComplete ? "pass" : "info";
  globalChecks.push(check("robots-blocked-sitemap-urls", "Sitemap URLs blocked by robots.txt", "Technical SEO", robotsSitemapStatus, sitemapBlockedByRobots.length ? "high" : "low",
    sitemapBlockedByRobots.length
      ? `${sitemapBlockedByRobots.length} sitemap URL${sitemapBlockedByRobots.length === 1 ? " is" : "s are"} blocked by robots.txt rules.`
      : !sitemapSet.size ? "No sitemap URLs were available to compare with robots.txt rules."
        : crawlComplete ? "No sitemap URL was blocked by robots.txt."
          : "No blocked sitemap URL was identified, but this crawl was partial so some sitemap paths may not have been checked.",
    "If these pages should be indexed, adjust robots.txt to allow crawling; if the block is intentional, remove those URLs from the sitemap.",
    sitemapBlockedByRobots[0] ?? sitemapCrawledPages[0]?.url ?? baseUrl,
    sitemapBlockedByRobots.slice(0, 5).join(" · ") || undefined));

  globalChecks.push(check("orphan-pages", "Orphan pages", "Technical SEO", orphanPages ? (crawlComplete ? "warning" : "info") : crawlComplete ? "pass" : "info", orphanPages ? "high" : "low",
    orphanPages ? `${orphanPages} crawled page${orphanPages === 1 ? " has" : "s have"} no inbound internal HTML links.` : "Every crawled page has at least one inbound internal HTML link or is the homepage.",
    orphanPages ? "Add contextual internal links to orphan pages from relevant indexable pages." : "Keep a clear internal linking path to every important page.", baseUrl,
    orphanPages ? pages.filter(page => page.orphan).slice(0, 8).map(page => page.url).join(" · ") : undefined));
  globalChecks.push(check("crawl-depth", "Crawl depth", "Technical SEO", maxDepth > 4 ? "warning" : "info", "low",
    `The deepest crawled page was ${maxDepth} click${maxDepth === 1 ? "" : "s"} from the starting URL.`,
    "Keep important pages within a shallow, intentional internal linking structure; add links from hub pages when depth grows.", baseUrl, `Maximum depth: ${maxDepth}`));
  const sitemapGapCount = sitemapOnlyUrls.length + crawledNotInSitemap;
  globalChecks.push(check("sitemap-crawl-comparison", "Sitemap vs actual crawl", "Technical SEO", sitemapGapCount ? (crawlComplete ? "warning" : "info") : crawlComplete ? "pass" : "info", "medium",
    sitemapGapCount
      ? `${sitemapOnlyUrls.length} sitemap URL${sitemapOnlyUrls.length === 1 ? " was" : "s were"} not crawled successfully and ${crawledNotInSitemap} crawled page${crawledNotInSitemap === 1 ? " is" : "s are"} not listed in the sitemap.`
      : "Every sitemap URL was crawled successfully and every crawled page is represented in the sitemap.",
    "Remove dead or redirected URLs from the sitemap, add important canonical pages that are missing, and investigate any crawl failures.", baseUrl,
    sitemapGapCount ? [...sitemapOnlyUrls.slice(0, 4), ...pages.filter(page => !sitemapSet.has(page.url)).slice(0, 4).map(page => page.url)].join(" · ") : undefined));

  const brokenStatus: AuditStatus = broken.length > 0 ? (broken.length >= 3 ? "fail" : "warning") : serverErrors.length > 0 ? "warning" : unverifiable.length || linkResults.length < allInternalLinks.length ? "info" : "pass";
  const brokenEvidence = broken.slice(0, 4).map(item => `${item.status} ${evidenceUrl(item.url) || "[URL omitted]"}`).join(" · ");
  globalChecks.push(check("broken-internal-links", "Broken internal links", "Technical SEO", brokenStatus, broken.length >= 3 ? "high" : "medium",
    broken.length ? `${broken.length} of ${linkResults.length} checked internal links returned 404 or 410.${brokenEvidence ? ` ${brokenEvidence}` : ""}` : serverErrors.length ? `${serverErrors.length} discovered internal link${serverErrors.length === 1 ? "" : "s"} returned a server error.` : `No 404/410 responses were found in ${linkResults.length} checked internal links. ${allInternalLinks.length - linkResults.length} discovered links were not checked.${unverifiable.length ? ` ${unverifiable.length} link${unverifiable.length === 1 ? " was" : "s were"} not verifiable.` : ""}`,
    "Update, redirect, or remove links that lead to missing pages; verify links that blocked automated checks.", baseUrl));

  const normalizedInputWasHttp = input.protocol === "http:";
  let httpsAvailable = new URL(root.finalUrl).protocol === "https:";
  if (!httpsAvailable && normalizedInputWasHttp) {
    const probeResult = await httpsProbePromise;
    httpsAvailable = Boolean(probeResult && probeResult.status >= 200 && probeResult.status < 400);
  }
  const redirectsToHttps = new URL(root.finalUrl).protocol === "https:";
  globalChecks.push(check("https-redirect", "HTTP to HTTPS redirect", "Security & domain", normalizedInputWasHttp
    ? redirectsToHttps ? "pass" : httpsAvailable ? "warning" : "fail"
    : "pass", "medium",
    normalizedInputWasHttp
      ? redirectsToHttps ? "The HTTP request ended on HTTPS." : httpsAvailable ? "HTTPS responds, but the tested HTTP URL did not redirect to it." : "An HTTPS version could not be confirmed for the tested HTTP URL."
      : "The audit was started with an HTTPS URL.",
    "Redirect all HTTP requests to the matching HTTPS page and keep canonical URLs secure.", root.finalUrl));

  const groups = [root.checks, ...extraPages.map(page => page.checks), globalChecks];
  const checks = aggregateChecks(groups);
  const addObservations = (id: string, samples: (AuditObservation | null)[]) => {
    const finding = checks.find(item => item.id === id);
    const valid = samples.filter((sample): sample is AuditObservation => !!sample).slice(0, 3);
    if (finding && valid.length && (finding.status === "warning" || finding.status === "fail")) finding.observations = valid;
  };
  addObservations("image-alt", await imageEvidencePromise);
  addObservations("broken-internal-links", [...broken, ...serverErrors].slice(0, 3).map(item => observation("http", item.url, "Observed HTTP " + item.status)));
  addObservations("robots-txt", [observation("http", robots.result?.finalUrl ?? new URL("/robots.txt", baseUrl).href,
    (robots.result ? "Observed HTTP " + robots.result.status + " · " + (robots.result.contentType ?? "unknown content type") : "No successful HTTP response observed") + (disallowsAll ? " · observed User-agent: * / Disallow: /" : ""))]);
  addObservations("sitemap", [observation("http", sitemap.result?.finalUrl ?? sitemap.url,
    sitemap.result ? "Observed HTTP " + sitemap.result.status + " · " + (sitemap.result.contentType ?? "unknown content type") + " · no readable XML sitemap detected" : "No successful sitemap response observed")]);
  const categoriesSummary = categories.map(category => {
    const selected = checks.filter(item => item.category === category);
    return {
      category,
      score: categoryScore(selected),
      checks: selected.filter(item => item.status !== "info").length,
      issues: selected.filter(item => item.status === "warning" || item.status === "fail").length,
    };
  });
  const score = Math.round(categoriesSummary.reduce((sum, item) => sum + item.score, 0) / categoriesSummary.length);
  const brokenLinksCount = broken.length;
  const report: AuditReport = {
    version: AUDIT_REPORT_VERSION,
    inputUrl: input.href,
    finalUrl: root.finalUrl,
    brandImage: await brandPromise,
    socialPreview: await socialPreviewPromise,
    scannedAt: new Date().toISOString(),
    score,
    grade: gradeFor(score),
    categories: categoriesSummary,
    checks,
    pages,
    summary: {
      pagesScanned: pages.length,
      totalChecks: checks.filter(item => item.status !== "info").length,
      passed: checks.filter(item => item.status === "pass").length,
      warnings: checks.filter(item => item.status === "warning").length,
      failed: checks.filter(item => item.status === "fail").length,
      critical: checks.filter(item => item.status === "fail" && item.severity === "critical").length,
    },
    crawl: {
      internalLinksFound: allInternalLinks.length,
      linksChecked: linkResults.length,
      brokenLinks: brokenLinksCount,
      sitemapUrls: sitemap.locs.length,
      pagesDiscovered: discovered.length + queue.length,
      pagesSkipped,
      crawlLimit: state.crawlLimit,
      complete: crawlComplete,
      blockedByRobots,
      maxDepth,
      orphanPages,
      duplicateTitleGroups: duplicateTitleGroups.length,
      duplicateMetaGroups: duplicateMetaGroups.length,
      sitemapOnlyUrls: sitemapOnlyUrls.length,
      crawledNotInSitemap,
      linkProfile,
    },
    metrics: {
      responseMs: root.page.loadMs,
      htmlBytes: root.page.htmlBytes,
      devicePerformance,
      coreWebVitals: {
        status: coreWebVitalsStatus,
        note: coreWebVitalsNote,
      },
    },
  };
  return report;
}

export async function finishDeepCrawl(state: AuditCrawlState): Promise<AuditReport> {
  const started = Date.now();
  const baseUrl = state.root.finalUrl;
  const devicePerformancePromise = runPageSpeedDiagnostics(baseUrl, started + AUDIT_BUDGET_MS);
  const httpsProbePromise = new URL(baseUrl).protocol === "http:"
    ? fetchPublic(baseUrl.replace(/^http:/, "https:"), started + 12_000, "HEAD").catch(() => null)
    : Promise.resolve(null);
  const brandPromise = collectBrandImage(state.root.brandCandidates, fetchBrandRaster).catch(() => null);
  const socialPreviewPromise = collectSocialPreview(state.root.socialPreviewCandidates, fetchSocialRaster, state.root.brandCandidates).catch(() => null);
  return assembleAuditReport(state, started + 15_000, devicePerformancePromise, httpsProbePromise, brandPromise, socialPreviewPromise);
}

export async function runWebsiteAudit(rawUrl: string): Promise<AuditReport> {
  const input = normalizeInputUrl(rawUrl);
  const started = Date.now();
  const root = await loadRoot(input, started + 9_000);
  const baseUrl = root.finalUrl;
  const devicePerformancePromise = runPageSpeedDiagnostics(baseUrl, started + AUDIT_BUDGET_MS);
  const httpsProbePromise = new URL(baseUrl).protocol === "http:"
    ? fetchPublic(baseUrl.replace(/^http:/, "https:"), started + 20_000, "HEAD").catch(() => null)
    : Promise.resolve(null);
  const brandPromise = collectBrandImage(root.brandCandidates, fetchBrandRaster).catch(() => null);
  const socialPreviewPromise = collectSocialPreview(root.socialPreviewCandidates, fetchSocialRaster, root.brandCandidates).catch(() => null);
  const state = await prepareCrawl(input, root, started + 15_000, started + 19_000, MAX_CRAWL_PAGES);
  await advanceAuditCrawl(state, started + 29_000);
  return assembleAuditReport(state, started + 37_000, devicePerformancePromise, httpsProbePromise, brandPromise, socialPreviewPromise);
}
