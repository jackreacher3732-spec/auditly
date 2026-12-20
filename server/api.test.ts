import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { request, type Server } from "node:http";
import app from "../api/_server.ts";

let server: Server;
let base: string;
beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, "127.0.0.1", resolve);
    server.once("error", reject);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test server address");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

describe("Vercel Express API", () => {
  it("serves a health response and never exposes the PageSpeed key in the client config", async () => {
    vi.stubEnv("PAGESPEED_API_KEY", "test-secret-not-for-browser");
    const health = await fetch(`${base}/api/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
    const config = await fetch(`${base}/api/platform/config.js`);
    expect(config.headers.get("cache-control")).toBe("no-store");
    expect(await config.text()).not.toContain("test-secret-not-for-browser");
  });
  it("does not enable deep audits without a database and rejects unauthenticated workers", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("AUDIT_WORKER_SECRET", "test-only-worker-secret-at-least-32-characters");
    const caps = await fetch(`${base}/api/trpc/audit.capabilities`);
    expect(caps.status).toBe(200);
    expect((await caps.json()).result.data.json).toEqual({ deepAudit: false, scheduled: false, deepLimit: 100 });
    const response = await fetch(`${base}/api/audit-worker`);
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const start = await fetch(`${base}/api/trpc/audit.start`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: { token: "a".repeat(64), url: "https://example.com" } }),
    });
    expect(start.status).toBe(412);
  });
  it("returns a structured 400 for a private URL using the tRPC HTTP route", async () => {
    const response = await fetch(`${base}/api/trpc/audit.run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: { url: "http://127.0.0.1/" } }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/private|reserved/i);
  });
  it("rejects an oversized audit request before running the crawler", async () => {
    const body = JSON.stringify({ json: { url: "x".repeat(300_000) } });
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(`${base}/api/trpc/audit.run`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
      }, res => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      req.end(body);
    });
    expect(status).toBe(413);
  });
});
