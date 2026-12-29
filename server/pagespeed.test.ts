import { afterEach, describe, expect, it, vi } from "vitest";
import { runPageSpeedDiagnostics } from "./pagespeed";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
describe("PageSpeed deadline", () => {
  it("returns explicit unavailable results for both timed-out strategies", async () => {
    vi.stubEnv("PAGESPEED_API_KEY", "test-only");
    const fetchMock = vi.fn((_url, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetchMock);
    const results = await runPageSpeedDiagnostics("https://example.com/slow", Date.now() + 70);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(results.mobile).toMatchObject({ status: "unavailable", score: null });
    expect(results.desktop).toMatchObject({ status: "unavailable", score: null });
    expect(results.mobile.message).toMatch(/too long/);
  });
  it("does not request Google if the key is absent", async () => {
    vi.stubEnv("PAGESPEED_API_KEY", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect((await runPageSpeedDiagnostics("https://example.com", Date.now() + 1000)).mobile.status).toBe("not-configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("optional Lighthouse final capture", () => {
  it("uses only bounded, validated raster bytes from the existing device response", async () => {
    vi.stubEnv("PAGESPEED_API_KEY", "test-only");
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGN8m2PLQApgIkn1qIZRDUNKAwANPwG2GObL1QAAAABJRU5ErkJggg==";
    const mock = vi.fn(async (url: URL) => ({ok:true,json:async()=>({lighthouseResult:{categories:{performance:{score:.75}},audits:{"final-screenshot":{details:{data:url.searchParams.get("strategy")==="MOBILE"?png:"https://tracking.example/screenshot.jpg"}}}}})}));
    vi.stubGlobal("fetch",mock);
    const result = await runPageSpeedDiagnostics("https://example.com/visual", Date.now()+1000);
    expect(mock).toHaveBeenCalledTimes(2);
    expect(result.mobile.finalScreenshot).toBe(png);
    expect(result.mobile.score).toBe(75);
    expect(result.desktop.finalScreenshot).toBeUndefined();
  });
});
