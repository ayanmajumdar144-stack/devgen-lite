import { PNG } from 'pngjs';

/** A PNG frame, either already parsed or still in its raw buffer form. */
export type PngSource = PNG | Buffer;

/** Structural check for a parsed PNGjs image, so a caller's own PNG instance needs no re-decode. */
function isParsedPng(obj: unknown): obj is PNG {
  return typeof obj === 'object' && obj !== null && 'width' in obj && 'height' in obj && 'data' in obj;
}

/**
 * Single authoritative safe decode for a PNG frame: an already-parsed PNG passes through
 * untouched, a raw buffer is decoded, and anything unusable reports `undefined` instead of
 * throwing, so every caller keeps its own missing-frame meaning (no measurable change,
 * not blank, fallback palette) without carrying its own copy of this guard.
 */
export function decodePng(source?: PngSource | null): PNG | undefined {
  if (!source) return undefined;
  if (isParsedPng(source)) return source;
  if (!Buffer.isBuffer(source) || source.length < 24) return undefined;
  try {
    return PNG.sync.read(source);
  } catch {
    return undefined;
  }
}
