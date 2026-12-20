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
