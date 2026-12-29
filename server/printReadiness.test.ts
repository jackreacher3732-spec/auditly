import { describe, expect, it, vi } from "vitest";
import { prepareReportPrint } from "../client/src/lib/prepareReportPrint";

function mockImage(decode: () => Promise<void>, complete = true, naturalWidth = 200) {
  return { decode, complete, naturalWidth, dataset: {} } as unknown as HTMLImageElement;
}
describe("print readiness gate", () => {
  it("waits for actual decode, restores a previously unavailable image and flags only failures", async () => {
    const ready = mockImage(async () => {});
    ready.dataset.printUnavailable = "true";
    const failed = mockImage(async () => { throw new Error("decode error"); }, false, 0);
    const empty = mockImage(async () => {}, true, 0);
    expect(await prepareReportPrint([ready, failed, empty], 100)).toBe(2);
    expect(ready.dataset.printUnavailable).toBeUndefined();
    expect(failed.dataset.printUnavailable).toBe("true");
    expect(empty.dataset.printUnavailable).toBe("true");
  });
  it("bounds a stalled decode without suppressing other successfully decoded images", async () => {
    const stalled = mockImage(() => new Promise(() => {}));
    const ready = mockImage(vi.fn().mockResolvedValue(undefined));
    expect(await prepareReportPrint([stalled, ready], 15)).toBe(1);
    expect(stalled.dataset.printUnavailable).toBe("true");
    expect(ready.dataset.printUnavailable).toBeUndefined();
  });
});
