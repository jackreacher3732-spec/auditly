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

describe("declared social preview capture", () => {
  it("prefers secure OG over other declared sources, ignores fake and unsafe metadata", async () => {
    const { findSocialPreviewCandidates, collectSocialPreview } = await import("./auditBrand");
    const html = '<head><script>const x="<meta property=og:image content=/fake.png>"</script><meta property="og:image" content="http://example.com/og.png"><meta property="og:image:secure_url" content="https://example.com/secure.png?v=123"><meta name="twitter:image" content="/tw.png?secret=token"><meta property="og:image" content="/vector.svg"></head><body><meta property="og:image" content="/body.png"></body>';
    const candidates = findSocialPreviewCandidates(html, origin);
    expect(candidates).toEqual([{kind:"open-graph",url:"https://example.com/secure.png?v=123"},{kind:"open-graph",url:"http://example.com/og.png"}]);
    const fetcher = vi.fn().mockResolvedValue({status:200,headers:new Headers({"content-type":"image/png"}),body:fixturePng,truncated:false});
    expect(await collectSocialPreview(candidates, fetcher)).toEqual({kind:"open-graph",dataUrl:"data:image/png;base64,"+fixturePng.toString("base64")});
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("marks the same declared logo artwork family to avoid duplicate cover images", async () => {
    const { collectSocialPreview } = await import("./auditBrand");
    const fetcher = vi.fn().mockResolvedValue({status:200,headers:new Headers({"content-type":"image/png"}),body:fixturePng,truncated:false});
    const logo = [{kind:"logo" as const,url:"https://example.com/logo.png?v=123&width=500"}];
    const same = await collectSocialPreview([{kind:"open-graph",url:"https://example.com/logo_5f904d5a-042e-423d-84cf-cf7a9dc39097.png?v=456"}],fetcher,logo);
    expect(same?.sameLogoAsset).toBe(true);
    const distinct = await collectSocialPreview([{kind:"open-graph",url:"https://example.com/hero.png"}],fetcher,logo);
    expect(distinct?.sameLogoAsset).toBeUndefined();
  });
  it("rejects unknown, remote, SVG, excessive and malformed saved preview data",async () => {
    const { safeAuditSocialPreview, safeReportRasterData } = await import("../shared/audit");
    expect(safeAuditSocialPreview({kind:"twitter-card",dataUrl:"https://example.com/photo.png"})).toBeNull();
    expect(safeAuditSocialPreview({kind:"open-graph",dataUrl:"data:image/svg+xml;base64,AAAA"})).toBeNull();
    expect(safeReportRasterData("data:image/png;base64,"+"A".repeat(AUDIT_BRAND_MAX_BYTES*2))).toBeNull();
    expect(safeReportRasterData("data:image/png;base64,ABC")).toBeNull();
  });
});
