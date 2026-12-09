/*
 * Crops of the crawl's full-page screenshots, with the Cloudflare Images binding.
 */

export const MAX_CROP = 2000; // px: the top of a giant record is enough to see what it is

/** A JPEG of the box of a screenshot's bytes, scaled down to `width`. */
export async function cropped(images, bytes, b, { width = 1000, quality = 75 } = {}) {
  const trim = { left: Math.max(0, b.x), top: Math.max(0, b.y), width: b.w, height: Math.min(b.h, MAX_CROP) };
  const out = await images.input(new Blob([bytes]).stream()).transform({ trim, width, fit: 'scale-down' }).output({ format: 'image/jpeg', quality });
  return out.response().arrayBuffer();
}
