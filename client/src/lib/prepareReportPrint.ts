/** Native print may snapshot hidden print-only images before decoding finishes.
 * Only the already-rendered, embedded image elements are considered. */
export const PRINT_IMAGE_WAIT_MS = 1800;

export async function prepareReportPrint(images: readonly HTMLImageElement[], waitMs = PRINT_IMAGE_WAIT_MS): Promise<number> {
  const ready = new Set<HTMLImageElement>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = images.map(async image => {
    // Explicitly invalidate an earlier print attempt's fallback.
    delete image.dataset.printUnavailable;
    try {
      if (typeof image.decode === "function") await image.decode();
      if (image.complete && image.naturalWidth > 0) ready.add(image);
    } catch { /* Keep the source observation rather than a broken image tile. */ }
  });
  await Promise.race([Promise.all(work), new Promise<void>(resolve => { timer = setTimeout(resolve, waitMs); })]);
  if (timer !== undefined) clearTimeout(timer);
  let missing = 0;
  for (const image of images) {
    if (!ready.has(image)) {
      image.dataset.printUnavailable = "true";
      missing++;
    }
  }
  return missing;
}
