import { describe, expect, it, vi } from "vitest";
import { collectImageEvidence, findImageEvidence } from "./auditEvidence";
import { AUDIT_EVIDENCE_IMAGE_MAX_BYTES, safeAuditObservations } from "../shared/audit";

const base = "https://example.com/catalog?secret=private";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGN8m2PLQApgIkn1qIZRDUNKAwANPwG2GObL1QAAAABJRU5ErkJggg==", "base64");
describe("evidence extraction and limits", () => {
  it("ignores comments, scripts and nonempty alt; distinguishes empty and missing real alt", () => {
    const candidates = findImageEvidence('<!-- <img src="/fake.png"> --><script>const x="<img src=/fake.png>"</script><img src="/ok.png" alt="good"><img data-alt="wrong" src="/real.png"><img src="/decorative.png" alt="">', base);
    expect(candidates.map(item => item.srcUrl)).toEqual(["https://example.com/real.png", "https://example.com/decorative.png"]);
    expect(candidates[0].text).toContain("alt attribute absent");
    expect(candidates[1].text).toContain("confirm whether decorative");
    expect(candidates[0].sourceUrl).toBe("https://example.com/catalog");
  });
  it("prefers a declared small responsive variant of the same asset, never inventing a resize URL", () => {
    const [sample] = findImageEvidence('<img alt="" src="/photo.png?v=12&amp;width=3840" srcset="/different.png?width=64 64w, /photo.png?v=12&amp;width=1024 1024w, /photo.png?v=12&amp;width=240 240w, /photo.png?v=12&amp;width=352 352w">', base);
    expect(sample.srcUrl).toBe("https://example.com/photo.png?v=12&width=240");
    expect(sample.text).not.toContain("width=");
    const [signed] = findImageEvidence('<img src="/photo.png?token=secret" srcset="/photo.png?width=240 240w">', base);
    expect(signed.srcUrl).toBeUndefined();
  });
  it("never fetches credentialed, tracking, signed or SVG URLs", () => {
    for (const url of ["/image.png?token=secret", "https://user:password@example.com/image.png", "/image.svg", "javascript:alert(1)"]) {
      const [item] = findImageEvidence('<img src="' + url + '">', base);
      expect(item.srcUrl).toBeUndefined();
      expect(item.text).not.toMatch(/secret|password/);
    }
  });
  it("limits samples to three and embedded images to two; validates payload", async () => {
    const candidates = Array.from({length: 6}, (_, i) => findImageEvidence('<img src="/' + i + '.png">', base)[0]);
    const fetcher = vi.fn().mockResolvedValue({status: 200, headers: new Headers({"content-type": "image/png"}), body: png, truncated: false});
    const samples = await collectImageEvidence(candidates, fetcher, Date.now() + 1000);
    expect(samples).toHaveLength(3);
    expect(samples.filter(item => item.imageDataUrl)).toHaveLength(2);
    expect(fetcher).toHaveBeenCalledTimes(3);
    fetcher.mockResolvedValue({status: 200, headers: new Headers({"content-type": "image/png"}), body: Buffer.alloc(AUDIT_EVIDENCE_IMAGE_MAX_BYTES + 1), truncated: false});
    expect((await collectImageEvidence(candidates, fetcher, Date.now() + 1000)).every(item => !item.imageDataUrl)).toBe(true);
    expect((await collectImageEvidence(candidates, fetcher, Date.now() - 1)).every(item => !item.imageDataUrl)).toBe(true);
  });
  it("sanitizes storage-supplied evidence and rejects remote or SVG image URLs", () => {
    const sample = {kind: "html", sourceUrl: base, text: 'https://example.com/abc?token=secret#frag'};
    for (const imageDataUrl of ["https://tracking.example/pixel", "data:image/svg+xml;base64,AAAA", "data:image/png;base64," + "A".repeat(AUDIT_EVIDENCE_IMAGE_MAX_BYTES * 2)]) {
      const [result] = safeAuditObservations([{...sample, imageDataUrl}]);
      expect(result.imageDataUrl).toBeUndefined();
      expect(result.sourceUrl).toBe("https://example.com/catalog");
      expect(result.text).toBe("https://example.com/abc");
    }
    expect(safeAuditObservations(undefined)).toEqual([]);
  });
});
