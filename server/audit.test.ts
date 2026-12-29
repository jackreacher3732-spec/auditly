import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchPublic, isPublicIp, resolvePublicAddress, runWebsiteAudit, initializeDeepCrawl, advanceAuditCrawl, crawlFinished, finishDeepCrawl } from "./audit";
import { deadlineSignal, withSignal } from "./auditBudget";

const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:http", () => ({ request: mocks.request }));
vi.mock("node:https", () => ({ request: mocks.request }));

const html = (links = "") =>
  `<!doctype html><html><head><title>Example SEO page for audit</title><meta name="description" content="A public sample website used to regression test a bounded audit and verify accurate coverage."><meta name="viewport" content="width=device-width"></head><body><h1>Example page</h1><p>Website content</p>${links}</body></html>`;

function serve(fn: (url: URL) => { status?: number; body?: string; location?: string; stall?: boolean }) {
  mocks.request.mockImplementation((url, options, cb) => {
    const req = new EventEmitter() as EventEmitter & { end: () => void };
    req.end = () => {
      const result = fn(url);
      const res = Object.assign(new PassThrough(), {
        statusCode: result.status ?? 200,
        headers: { "content-type": "text/html", ...(result.location ? { location: result.location } : {}) },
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
