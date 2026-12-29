import { describe, expect, it, vi } from "vitest";
import { AUDIT_BRAND_MAX_BYTES, safeAuditBrandImage } from "../shared/audit";
import { collectBrandImage, findBrandCandidates, validatedRaster } from "./auditBrand";

export const fixturePng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGN8m2PLQApgIkn1qIZRDUNKAwANPwG2GObL1QAAAABJRU5ErkJggg==", "base64");
const fixtureWebp = Buffer.from("UklGRjoAAABXRUJQVlA4IC4AAADQAQCdASoQABAAAUAmJaACdLoB+AADsAD+21H/87BsS7Xjn/9lY+lY+lY/coAA", "base64");
const fixtureIco = Buffer.from("AAABAAEAEBAAAAAAIABSAAAAFgAAAIlQTkcNChoKAAAADUlIRFIAAAAQAAAAEAgCAAAAkJFoNgAAABlJREFUeJxjfJtjy0AKYCJJ9aiGUQ1DSgMADT8Bthjmy9UAAAAASUVORK5CYII=", "base64");
const origin = "https://example.com/";

describe("optional audited website branding", () => {
  it("prefers explicit organization logo and logo image over declared favicon, never og:image", () => {
    const html = '<meta property="og:image" content="/hero.jpg"><link rel="icon" href="/icon.png">' +
      '<script type="application/ld+json">{"@graph":[{"@type":"Organization","logo":{"@type":"ImageObject","contentUrl":"https://cdn.example.com/brand.png"}}]}</script>' +
      '<img class="header-logo" src="/logo.png" alt="Example logo"><img alt="Partner logo" src="/partner.png">';
    expect(findBrandCandidates(html, origin)).toEqual([
      { url: "https://cdn.example.com/brand.png", kind: "logo" },
      { url: "https://example.com/logo.png", kind: "logo" },
      { url: "https://example.com/icon.png", kind: "favicon" },
      { url: "https://example.com/favicon.ico", kind: "favicon" },
    ]);
  });

  it("ignores SVG, embedded markup in scripts, unsafe URL schemes, credentials and nonstandard ports", () => {
    const html = '<script>const demo="<img class=logo src=/fake.png>"</script>' +
      '<link rel="icon" href="/logo.svg"><img class="logo" src="javascript:alert(1)">' +
      '<img class="logo" src="https://user:pass@example.com/secret.png"><img class="logo" src="http://example.com:8080/file.png">' +
      '<img class="payment-logo" src="/merchant.png"><img data-class="logo" src="/fake2.png">' +
      '<link rel="apple-touch-icon" href="/touch.png">';
    expect(findBrandCandidates(html, origin)).toEqual([
      { url: "https://example.com/touch.png", kind: "favicon" },
      { url: "https://example.com/favicon.ico", kind: "favicon" },
    ]);
  });

  it("validates raster type and signature plus dimensions, rejecting SVG, mislabeled HTML and oversized payloads", () => {
    expect(validatedRaster(fixturePng, "image/png")).toBe("image/png");
    expect(validatedRaster(fixtureWebp, "image/webp")).toBe("image/webp");
    expect(validatedRaster(fixtureIco, "image/vnd.microsoft.icon")).toBe("image/x-icon");
    expect(validatedRaster(fixturePng, "image/svg+xml")).toBeNull();
    expect(validatedRaster(Buffer.from("<html>no logo</html>"), "image/png")).toBeNull();
    expect(validatedRaster(fixturePng, "image/jpeg")).toBeNull();
    expect(validatedRaster(fixturePng, "application/octet-stream")).toBeNull();
    expect(validatedRaster(Buffer.alloc(AUDIT_BRAND_MAX_BYTES + 1), "image/png")).toBeNull();
    const bomb = Buffer.from(fixturePng);
    bomb.writeUInt32BE(50_000, 16);
    expect(validatedRaster(bomb, "image/png")).toBeNull();
    const brokenIco = Buffer.from(fixtureIco);
    brokenIco.writeUInt32LE(999999, 18);
    expect(validatedRaster(brokenIco, "image/x-icon")).toBeNull();
  });

  it("uses a self-contained fallback favicon when logo retrieval fails", async () => {
    const fetcher = vi.fn()
      .mockRejectedValueOnce(new Error("deadline"))
      .mockResolvedValueOnce({ status: 200, body: fixturePng, headers: new Headers({ "content-type": "image/png" }), truncated: false });
    const image = await collectBrandImage([
      { kind: "logo", url: origin + "logo.png" },
      { kind: "favicon", url: origin + "icon.png" },
    ], fetcher);
    expect(image).toEqual({ kind: "favicon", dataUrl: "data:image/png;base64," + fixturePng.toString("base64") });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(safeAuditBrandImage(image)).toEqual(image);
  });

  it("never accepts externally loaded or SVG/HTML images from saved report data", () => {
    expect(safeAuditBrandImage({ kind: "logo", dataUrl: "https://example.com/tracking.png" })).toBeNull();
    expect(safeAuditBrandImage({ kind: "favicon", dataUrl: "data:image/svg+xml;base64,AAAA" })).toBeNull();
    expect(safeAuditBrandImage({ kind: "favicon", dataUrl: "data:text/html;base64,AAAA" })).toBeNull();
    expect(safeAuditBrandImage({ kind: "favicon", dataUrl: "data:image/png;base64,AAAA" + "A".repeat(AUDIT_BRAND_MAX_BYTES * 2) })).toBeNull();
    expect(safeAuditBrandImage(undefined)).toBeNull();
  });
});
