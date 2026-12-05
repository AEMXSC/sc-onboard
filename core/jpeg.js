/*
 * A JPEG's size from its frame header (SOF marker), without decoding it. Isomorphic.
 */

/** { width, height } of a JPEG's bytes, or null when they aren't a JPEG (or are cut short). */
export function jpegSize(bytes) {
  if (bytes[0] !== 0xFF || bytes[1] !== 0xD8) return null;
  for (let i = 2; i + 8 < bytes.length && bytes[i] === 0xFF;) {
    const marker = bytes[i + 1];
    // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xC0 && marker <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(marker)) {
      return { width: (bytes[i + 7] << 8) | bytes[i + 8], height: (bytes[i + 5] << 8) | bytes[i + 6] };
    }
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return null;
}
