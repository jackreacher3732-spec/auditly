import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPublic, isPublicIp, resolvePublicAddress, runWebsiteAudit, initializeDeepCrawl, advanceAuditCrawl, crawlFinished, finishDeepCrawl } from "./audit";
import { deadlineSignal, withSignal } from "./auditBudget";
import { AUDIT_BRAND_MAX_BYTES } from "../shared/audit";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:http", () => ({ request: mocks.request }));
vi.mock("node:https", () => ({ request: mocks.request }));

const html = (links = "") =>
  `<!doctype html><html><head><title>Example SEO page for audit</title><meta name="description" content="A public sample website used to regression test a bounded audit and verify accurate coverage."><meta name="viewport" content="width=device-width"></head><body><h1>Example page</h1><p>Website content</p>${links}</body></html>`;

function serve(fn: (url: URL) => { status?: number; body?: string | Buffer; location?: string; stall?: boolean; headers?: Record<string, string> }) {
  mocks.request.mockImplementation((url, options, cb) => {
    const req = new EventEmitter() as EventEmitter & { end: () => void };
    req.end = () => {
      const result = fn(url);
      const res = Object.assign(new PassThrough(), {
        statusCode: result.status ?? 200,
        headers: { "content-type": "text/html", ...(result.location ? { location: result.location } : {}), ...(result.headers ?? {}) },
      });
      cb(res);
      if (!result.stall) res.end(result.body ?? html());
      else res.write("partial response");
      // Ensure a mock streaming response follows the same abort lifecycle.
      options.signal.addEventListener("abort", () => res.destroy(), { once: true });
    };
    return req;
  });
}

beforeEach(() => {
  mocks.lookup.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  mocks.request.mockReset();
  vi.stubEnv("PAGESPEED_API_KEY", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("safe, time-bounded audit networking", () => {
  it.each(["127.0.0.1", "10.1.2.3", "169.254.169.254", "100.64.0.1", "::1", "::ffff:127.0.0.1", "fc00::1", "2001:db8::1", "2002::1"])("rejects special address %s", address => {
    expect(isPublicIp(address)).toBe(false);
  });
  it("allows public addresses and rejects mixed public/private DNS answers", async () => {
    expect(isPublicIp("93.184.216.34")).toBe(true);
    expect(isPublicIp("2606:4700:4700::1111")).toBe(true);
    mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.1", family: 4 }]);
    await expect(resolvePublicAddress(new URL("https://example.com"), deadlineSignal(Date.now() + 1000))).rejects.toThrow(/private|reserved/i);
  });
  it("uses the validated address for the actual connection and rejects unsafe redirects", async () => {
    serve(() => ({ status: 302, location: "http://127.0.0.1/" }));
    await expect(fetchPublic("https://example.com", Date.now() + 1000)).rejects.toThrow(/private|reserved/i);
    expect(mocks.request).toHaveBeenCalledTimes(1);
    const options = mocks.request.mock.calls[0][1];
    const callback = vi.fn();
    options.lookup("example.com", { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, [{ address: "93.184.216.34", family: 4 }]);
  });
  it("terminates a response whose body stalls after headers", async () => {
    serve(() => ({ stall: true }));
    await expect(fetchPublic("https://example.com", Date.now() + 60)).rejects.toBeDefined();
  });
  it("bounds a DNS lookup that never completes", async () => {
    mocks.lookup.mockReturnValue(new Promise(() => {}));
    await expect(resolvePublicAddress(new URL("https://example.com"), deadlineSignal(Date.now() + 50))).rejects.toThrow();
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("rejects an already expired deadline immediately", async () => {
    await expect(withSignal(new Promise(() => {}), deadlineSignal(Date.now() - 1))).rejects.toThrow(/budget/);
  });
  it("never returns a successful SEO score for an inaccessible homepage", async () => {
    serve(() => ({ status: 503 }));
    await expect(runWebsiteAudit("https://example.com")).rejects.toThrow(/usable public HTML/);
  });
  it("caps page discovery and reports partial coverage instead of a full crawl", async () => {
    const links = Array.from({ length: 40 }, (_, i) => `<a href="/page-${i}">Page ${i}</a>`).join("");
    serve(url => url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml"
      ? { status: 404, body: "" }
      : { body: html(url.pathname === "/" ? links : "") });
    const report = await runWebsiteAudit("https://example.com");
    expect(report.summary.pagesScanned).toBe(25);
    expect(report.crawl.complete).toBe(false);
    expect(report.crawl.pagesSkipped).toBe(16);
    expect(report.crawl.linksChecked).toBe(40);
  });
  it("summarizes internal, followed external and nofollow links from crawled HTML", async () => {
    const links = '<a href="/about">Internal</a><a href="https://outside.example/follow">Follow</a><a href="https://outside.example/nofollow" rel="ugc nofollow">No follow</a><a href="mailto:hello@example.com">Email</a>';
    serve(url => url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml"
      ? { status: 404, body: "" }
      : { body: html(url.pathname === "/" ? links : "") });
    const report = await runWebsiteAudit("https://example.com");
    expect(report.crawl.linkProfile).toEqual({ internal: 1, externalFollow: 1, externalNofollow: 1 });
  });
});


describe("safe homepage brand retrieval", () => {
  const logo = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGN8m2PLQApgIkn1qIZRDUNKAwANPwG2GObL1QAAAABJRU5ErkJggg==", "base64");
  const logoHtml = '<img class="site-logo" alt="Example logo" src="/logo.png"><link rel="icon" href="/icon.png">';
  const imageHeaders = { "content-type": "image/png" };
  it("captures a genuine logo only from the root HTML and embeds its validated bytes", async () => {
    serve(url => url.pathname === "/logo.png" ? { body: logo, headers: imageHeaders } :
      url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml" ? { status: 404, body: "" } :
      { body: html(logoHtml + '<a href="/about">About</a>') });
    const report = await runWebsiteAudit("https://example.com");
    expect(report.brandImage).toEqual({ kind: "logo", dataUrl: "data:image/png;base64," + logo.toString("base64") });
    expect(report.summary.pagesScanned).toBe(2);
    const requests = mocks.request.mock.calls.map(call => call[0] as URL);
    expect(requests.filter(url => url.pathname === "/logo.png")).toHaveLength(1);
    expect(requests.some(url => url.pathname === "/icon.png")).toBe(false);
  });
  it("revalidates logo redirects and never connects to private targets, then uses a raster favicon", async () => {
    serve(url => url.pathname === "/logo.png" ? { status: 302, location: "http://127.0.0.1/secret.png" } :
      url.pathname === "/icon.png" ? { body: logo, headers: imageHeaders } :
      url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml" ? { status: 404, body: "" } :
      { body: html(logoHtml) });
    const report = await runWebsiteAudit("https://example.com");
    expect(report.brandImage?.kind).toBe("favicon");
    expect(mocks.request.mock.calls.some(call => (call[0] as URL).hostname === "127.0.0.1")).toBe(false);
  });
  it("rejects over-limit, SVG and deceptive image responses without affecting scan results", async () => {
    serve(url => url.pathname === "/logo.png" ? { body: Buffer.alloc(AUDIT_BRAND_MAX_BYTES + 1), headers: imageHeaders } :
      url.pathname === "/icon.png" ? { body: "<svg xmlns='http://www.w3.org/2000/svg'/>", headers: { "content-type": "image/svg+xml" } } :
      url.pathname === "/favicon.ico" ? { body: "<html>not an image</html>", headers: { "content-type": "image/x-icon" } } :
      url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml" ? { status: 404, body: "" } :
      { body: html(logoHtml) });
    const report = await runWebsiteAudit("https://example.com");
    expect(report.brandImage).toBeNull();
    expect(report.summary.pagesScanned).toBe(1);
    expect(report.score).toBeGreaterThan(0);
  });
  it("does not prevent an audit when a logo response stalls", async () => {
    serve(url => url.pathname === "/logo.png" ? { stall: true, headers: imageHeaders } :
      url.pathname === "/icon.png" ? { body: logo, headers: imageHeaders } :
      url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml" ? { status: 404, body: "" } :
      { body: html(logoHtml) });
    const report = await runWebsiteAudit("https://example.com");
    expect(report.brandImage?.kind).toBe("favicon");
    expect(report.summary.pagesScanned).toBe(1);
  });
  it("supports serialized deep-audit checkpoints and older checkpoints without brand metadata", async () => {
    serve(url => url.pathname === "/logo.png" ? { body: logo, headers: imageHeaders } :
      url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml" ? { status: 404, body: "" } :
      { body: html(logoHtml) });
    const state = await initializeDeepCrawl("https://example.com");
    const snapshot = JSON.parse(JSON.stringify(state));
    expect((await finishDeepCrawl(snapshot)).brandImage?.kind).toBe("logo");
    delete snapshot.root.brandCandidates;
    expect((await finishDeepCrawl(snapshot)).brandImage).toBeNull();
  });
});

describe("resumable deep audit", () => {
  it("serializes checkpoints, resumes without duplicate pages and exceeds the quick crawl limit", async () => {
    const links = Array.from({ length: 110 }, (_, i) => `<a href="/deep-${i}">Page ${i}</a>`).join("");
    serve(url => url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml"
      ? { status: 404, body: "" }
      : { body: html(url.pathname === "/" ? links : "") });
    let state = await initializeDeepCrawl("https://example.com");
    expect(state.extraPages.length).toBe(0);
    await advanceAuditCrawl(state, Date.now() + 5_000, 1);
    expect(state.extraPages.length).toBeGreaterThan(0);
    expect(crawlFinished(state)).toBe(false);
    let steps = 0;
    while (!crawlFinished(state) && steps++ < 50) {
      state = JSON.parse(JSON.stringify(state));
      await advanceAuditCrawl(state, Date.now() + 5_000, 2);
    }
    expect(crawlFinished(state)).toBe(true);
    const result = await finishDeepCrawl(state);
    expect(result.pages.length).toBe(100);
    expect(new Set(result.pages.map(page => page.url)).size).toBe(100);
    expect(result.crawl.crawlLimit).toBe(100);
    expect(result.crawl.complete).toBe(false);
    expect(result.crawl.pagesSkipped).toBe(11);
  });
  it("marks link profile unavailable for a pre-v6 deep crawl checkpoint", async () => {
    serve(url => url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml"
      ? { status: 404, body: "" }
      : { body: html(url.pathname === "/" ? '<a href="/about">About</a>' : "") });
    const state = await initializeDeepCrawl("https://example.com");
    const legacy = JSON.parse(JSON.stringify(state));
    delete legacy.root.linkProfile;
    await advanceAuditCrawl(legacy, Date.now() + 5_000, 1);
    const report = await finishDeepCrawl(legacy);
    expect(report.crawl.linkProfile).toBeNull();
    expect(report.pages.length).toBe(2);
  });
  it("finishes a small deep crawl without pretending a full 100 pages were scanned", async () => {
    serve(url => url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml"
      ? { status: 404, body: "" }
      : { body: html(url.pathname === "/" ? '<a href="/about">About</a>' : "") });
    const state = await initializeDeepCrawl("https://example.com");
    await advanceAuditCrawl(state, Date.now() + 5_000, 1);
    expect(crawlFinished(state)).toBe(true);
    const report = await finishDeepCrawl(JSON.parse(JSON.stringify(state)));
    expect(report.pages.length).toBe(2);
    expect(report.crawl.complete).toBe(true);
  });
});

describe("scan-backed finding evidence", () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGN8m2PLQApgIkn1qIZRDUNKAwANPwG2GObL1QAAAABJRU5ErkJggg==", "base64");
  it("attaches only observed issue samples, embeds bounded public imagery, and records HTTP results", async () => {
    serve(url => {
      if (url.pathname === "/missing.png") return { body: png, headers: { "content-type": "image/png" } };
      if (url.pathname === "/broken") return { status: 404, body: "" };
      if (url.pathname === "/robots.txt") return { status: 503, body: "", headers: { "content-type": "text/plain" } };
      if (url.pathname === "/sitemap.xml") return { status: 200, body: html() };
      return { body: html('<img src="/missing.png?v=123"><img src="/safe.png" alt="Description"><a href="/broken?token=secret">Broken link</a>') };
    });
    const report = await runWebsiteAudit("https://example.com");
    const get = (id: string) => report.checks.find(check => check.id === id);
    expect(get("image-alt")?.observations).toEqual([{ kind: "html", sourceUrl: "https://example.com/", text: '<img src="https://example.com/missing.png"> · alt attribute absent (URL query omitted)', imageDataUrl: "data:image/png;base64," + png.toString("base64") }]);
    expect(get("broken-internal-links")?.details).not.toContain("secret");
    expect(get("broken-internal-links")?.observations).toEqual([{kind: "http", text: "Observed HTTP 404", sourceUrl: "https://example.com/broken"}]);
    expect(get("robots-txt")?.observations?.[0].text).toContain("HTTP 503");
    expect(get("sitemap")?.observations?.[0].text).toContain("no readable XML sitemap");
    expect(get("canonical")?.observations?.[0].text).toContain("No rel=canonical");
    expect(get("meta-description")?.observations).toBeUndefined();
    expect(mocks.request.mock.calls.some(call => (call[0] as URL).pathname === "/safe.png")).toBe(false);
    expect(JSON.stringify(report.checks.flatMap(check => check.observations ?? []))).not.toContain("secret");
  });
  it("keeps source evidence when image retrieval redirects or has private DNS", async () => {
    mocks.lookup.mockImplementation(async (hostname: string) => [{ address: hostname === "private.example" ? "10.0.0.1" : "93.184.216.34", family: 4 }]);
    serve(url => url.pathname === "/redirect.png" ? { status: 302, location: "https://example.com/follow.png" } :
      url.pathname === "/robots.txt" || url.pathname === "/sitemap.xml" ? { status: 404, body: "" } :
      { body: html('<img src="/redirect.png"><img src="https://private.example/photo.png" alt="">') });
    const report = await runWebsiteAudit("https://example.com");
    const samples = report.checks.find(check => check.id === "image-alt")?.observations;
    expect(samples).toHaveLength(2);
    expect(samples?.every(sample => !sample.imageDataUrl)).toBe(true);
    expect(mocks.request.mock.calls.some(call => ["private.example"].includes((call[0] as URL).hostname) || (call[0] as URL).pathname === "/follow.png")).toBe(false);
  });
});

describe("site-declared social preview in actual audit output", () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGN8m2PLQApgIkn1qIZRDUNKAwANPwG2GObL1QAAAABJRU5ErkJggg==", "base64");
  it("captures a genuine public OG image safely, independent of existing audit scores", async () => {
    serve(url => url.pathname === "/preview.png" ? {body: png,headers:{"content-type":"image/png"}} :
      ["/robots.txt","/sitemap.xml"].includes(url.pathname) ? {status:404,body:""} :
      {body: html().replace("</head>",'<meta property="og:image:secure_url" content="https://example.com/preview.png?v=123"></head>')});
    const report = await runWebsiteAudit("https://example.com");
    expect(report.socialPreview).toEqual({kind:"open-graph",dataUrl:"data:image/png;base64,"+png.toString("base64")});
    expect(mocks.request.mock.calls.filter(call=>(call[0] as URL).pathname==="/preview.png")).toHaveLength(1);
    expect(report.summary.pagesScanned).toBe(1);
    // Compare against the same HTML with the optional image unavailable.
    serve(url => url.pathname === "/preview.png" ? {status:302,location:"http://127.0.0.1/secret"} :
      ["/robots.txt","/sitemap.xml"].includes(url.pathname) ? {status:404,body:""} :
      {body: html().replace("</head>",'<meta property="og:image:secure_url" content="https://example.com/preview.png?v=123"></head>')});
    const unavailable = await runWebsiteAudit("https://example.com");
    expect(unavailable.socialPreview).toBeNull();
    expect(unavailable.score).toBe(report.score);
    expect(mocks.request.mock.calls.some(call=>(call[0] as URL).hostname==="127.0.0.1")).toBe(false);
  });
});
