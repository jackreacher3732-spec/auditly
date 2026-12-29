import { useState } from "react";
import { safeAuditBrandImage, type AuditBrandImage } from "@shared/audit";

export function domainInitials(url: string): string {
  try {
    const hostname = new URL(url).hostname.replace(/^www\./i, "");
    const name = hostname.split(".")[0];
    const words = name.split(/[^a-z0-9]+/i).filter(Boolean);
    return (words.length > 1 ? words.slice(0, 2).map(word => word[0]).join("") : words[0]?.slice(0, 2) || "WEB").toUpperCase();
  } catch { return "WEB"; }
}

export default function WebsiteBrandMark({ brandImage, websiteUrl }: { brandImage?: AuditBrandImage | null; websiteUrl: string }) {
  const brand = safeAuditBrandImage(brandImage);
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const image = brand && brand.dataUrl !== failedSource ? brand : null;
  const label = image ? (image.kind === "logo" ? "Website logo" : "Website icon") : "Domain initials";
  return (
    <div className="website-brand-mark" data-brand-kind={image?.kind ?? "initials"} title={label}>
      <div className="website-brand-art">
        {image ? <><img src={image.dataUrl} loading="eager" decoding="sync" alt={label} onError={() => setFailedSource(image.dataUrl)} /><span className="website-brand-initials print-image-fallback" aria-label={domainInitials(websiteUrl) + " — domain initials"}>{domainInitials(websiteUrl)}</span></> :
          <span className="website-brand-initials" role="img" aria-label={domainInitials(websiteUrl) + " — domain initials"}>{domainInitials(websiteUrl)}</span>}
      </div>
      <span className="website-brand-caption">{label}</span>{image && <span className="website-brand-caption print-image-fallback">Domain initials</span>}
    </div>
  );
}
