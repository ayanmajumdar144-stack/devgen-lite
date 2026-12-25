import { AdbBridge } from '../device/adb-bridge.js';
import type { CapturedFrame, CaptureOptions, RegionCaptureOptions, CroppedFrame, DownscaleOptions } from '../types/vision.js';
import { PNG } from 'pngjs';
import { decodePng, type PngSource } from './png-codec.js';

/** Crop parameters shared by every regional capture path. */
type CropExtent = { x: number; y: number; width: number; height: number };

/** Whole-pixel crop extents derived from validated crop parameters. */
type RoundedCropExtent = { roundedX: number; roundedY: number; roundedWidth: number; roundedHeight: number };

/** Rejects crop parameters that are not usable finite numbers. */
function assertFiniteCropParams(options: CropExtent): void {
  if (
    !Number.isFinite(options.x) ||
    !Number.isFinite(options.y) ||
    !Number.isFinite(options.width) ||
    !Number.isFinite(options.height)
  ) {
    throw new Error(
      `Crop parameters must be valid finite numbers (received x: ${options.x}, y: ${options.y}, width: ${options.width}, height: ${options.height}).`
    );
  }
}

/**
 * Rejects extents that round below one pixel and returns the whole-pixel values every crop path then
 * works with, so the geometry that was validated and the geometry that is used cannot disagree.
 */
function resolveRoundedCropExtents(options: CropExtent): RoundedCropExtent {
  const roundedWidth = Math.round(options.width);
  const roundedHeight = Math.round(options.height);
  if (roundedWidth < 1 || roundedHeight < 1) {
    throw new Error(
      `Crop dimensions must round to at least 1 pixel (received width: ${options.width}, height: ${options.height}).`
    );
  }
  return {
    roundedX: Math.round(options.x),
    roundedY: Math.round(options.y),
    roundedWidth,
    roundedHeight,
  };
}

export class ScreenCaptureService {
  private bridge: AdbBridge;
  private lastCapturedFrame?: {
    buffer: Buffer;
    parsedPng?: PNG;
    width: number;
    height: number;
    timestamp: number;
    serial: string;
  };

  constructor(bridge?: AdbBridge) {
    this.bridge = bridge || new AdbBridge();
  }

  /**
   * Locates the IHDR chunk in a PNG buffer by scanning for the 'IHDR' marker.
   * PNG spec guarantees IHDR is the first chunk after the 8-byte signature.
   * Scans up to 100 bytes to handle potential PNG variants.
   * Returns the offset of the 'I' byte in 'IHDR', or -1 if not found.
   */
  static findIHDRChunk(buffer: Buffer): number {
    if (buffer.length < 24) return -1;
    // PNG signature is always 8 bytes: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
    // After signature, scan for IHDR marker (0x49, 0x48, 0x44, 0x52) with room for width/height (12 bytes)
    const scanLimit = Math.min(buffer.length - 12, 100);
    for (let i = 8; i <= scanLimit; i++) {
      if (
        buffer[i] === 0x49 && // 'I'
        buffer[i + 1] === 0x48 && // 'H'
        buffer[i + 2] === 0x44 && // 'D'
        buffer[i + 3] === 0x52 // 'R'
      ) {
        return i; // Return offset of 'I' in 'IHDR'
      }
    }
    return -1;
  }

  /**
   * Captures a high-fidelity screen frame from the target Android device.
   * Parses dimensions directly from PNG header and formats it for multimodal AI in-memory.
   */
  async captureFrame(options: CaptureOptions = {}): Promise<CapturedFrame> {
    let serial: string;
    try {
      serial = await this.bridge.resolveActiveSerial(options.serial);
    } catch (err: unknown) {
      this.bridge.invalidateActiveSerial();
      throw err;
    }

    let captureResult: { buffer: Buffer; latencyMs: number };
    let captureStartedAt = Date.now();
    try {
      captureResult = await this.bridge.captureRawFrame(serial);
    } catch {
      // Invalidate the shared serial cache and retry once if the device became stale
      this.bridge.invalidateActiveSerial();
      serial = await this.bridge.resolveActiveSerial(options.serial);
      captureStartedAt = Date.now();
      captureResult = await this.bridge.captureRawFrame(serial);
    }
    const captureCompletedAt = Date.now();

    const { buffer, latencyMs } = captureResult;

    // Validate full 8-byte PNG signature: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
    if (
      buffer.length < 24 ||
      buffer[0] !== 0x89 ||
      buffer[1] !== 0x50 ||
      buffer[2] !== 0x4e ||
      buffer[3] !== 0x47 ||
      buffer[4] !== 0x0d ||
      buffer[5] !== 0x0a ||
      buffer[6] !== 0x1a ||
      buffer[7] !== 0x0a
    ) {
      throw new Error('Captured stream does not contain a valid PNG image signature.');
    }

    // Locate IHDR chunk dynamically (scan up to 100 bytes, PNG spec guarantees it's first meaningful chunk)
    const ihdrOffset = ScreenCaptureService.findIHDRChunk(buffer);
    if (ihdrOffset < 0) {
      throw new Error('Captured stream does not contain a valid IHDR chunk.');
    }

    // Extract width and height from IHDR chunk data (immediately after 'IHDR' marker)
    // IHDR structure: 4-byte length + 4-byte 'IHDR' + 4-byte width + 4-byte height + ...
    const width = buffer.readUInt32BE(ihdrOffset + 4);
    const height = buffer.readUInt32BE(ihdrOffset + 8);
    if (width === 0 || height === 0) {
      throw new Error(`Captured stream contains invalid zero display dimensions (${width}x${height}).`);
    }
    const sourcePng = decodePng(buffer);
    if (!sourcePng) {
      throw new Error('Captured PNG could not be decoded; image evidence is unavailable.');
    }
    const orientation = width >= height ? 'landscape' : 'portrait';

    let finalBuffer = buffer;
    let finalWidth = width;
    let finalHeight = height;
    let appliedScale: number | undefined;
    let parsedPng: PNG | undefined = sourcePng;

    if (
      (options.scale !== undefined && options.scale < 1.0) ||
      (options.maxDimension !== undefined && Math.max(width, height) > options.maxDimension)
    ) {
      const downscaled = ScreenCaptureService.downscaleBuffer(
        sourcePng,
        {
          scale: options.scale,
          maxDimension: options.maxDimension,
        },
        buffer
      );
      finalBuffer = downscaled.buffer;
      finalWidth = downscaled.width;
      finalHeight = downscaled.height;
      appliedScale = downscaled.scale;
      parsedPng = downscaled.png;
    }

    const base64 = options.skipBase64 === true ? '' : finalBuffer.toString('base64');
    const isBlank = options.checkBlank === true ? ScreenCaptureService.isBufferBlank(parsedPng || finalBuffer) : undefined;
    const aspectRatio = Number((finalWidth / finalHeight).toFixed(2));

    const result: CapturedFrame = {
      buffer: finalBuffer,
      base64,
      width: finalWidth,
      height: finalHeight,
      scale: appliedScale ?? 1.0,
      ...(appliedScale !== undefined && appliedScale < 1.0
        ? { originalWidth: width, originalHeight: height }
        : {}),
      orientation,
      aspectRatio,
      byteLength: finalBuffer.length,
      latencyMs,
      timestamp: Date.now(),
      captureStartedAt,
      captureCompletedAt,
      ...(isBlank !== undefined ? { isBlank } : {}),
    };

    // Cache the full unscaled raw frame so subsequent micro-cropping and optical shift comparisons
    // always execute against 1:1 physical display coordinates and matching frame dimensions.
    this.lastCapturedFrame = {
      buffer,
      parsedPng: sourcePng,
      width,
      height,
      timestamp: result.timestamp,
      serial,
    };

    return result;
  }

  /**
   * Retrieves the most recent captured frame if still fresh within the specified TTL.
   * Useful for immediate pre-tap micro-cropping without incurring an extra network round-trip.
   */
  getLastCapturedFrame(
    serial: string,
    maxAgeMs = 400
  ): { buffer: Buffer; parsedPng?: PNG; width: number; height: number; timestamp: number } | undefined {
    if (
      this.lastCapturedFrame &&
      this.lastCapturedFrame.serial === serial &&
      Date.now() - this.lastCapturedFrame.timestamp < maxAgeMs
    ) {
      return this.lastCapturedFrame;
    }
    return undefined;
  }

  /**
   * Fast in-memory regional cropping from an already decoded/parsed PNG object or buffer.
   * Completely avoids redundant ADB screencap round-trips and repeated PNG decoding.
   */
  static cropRegionFromSource(
    source: PngSource,
    options: { x: number; y: number; width: number; height: number; screenWidth?: number; screenHeight?: number }
  ): CroppedFrame {
    const srcPng = decodePng(source);
    if (!srcPng) {
      throw new Error('Failed to decode source frame for regional cropping.');
    }

    assertFiniteCropParams(options);

    const srcWidth = Math.min(options.screenWidth ?? srcPng.width, srcPng.width);
    const srcHeight = Math.min(options.screenHeight ?? srcPng.height, srcPng.height);

    const { roundedX, roundedY, roundedWidth, roundedHeight } = resolveRoundedCropExtents(options);

    const endX = roundedX + roundedWidth;
    const endY = roundedY + roundedHeight;

    if (roundedX >= srcWidth || roundedY >= srcHeight || endX <= 0 || endY <= 0) {
      throw new Error(
        `Crop region [${roundedX}, ${roundedY}, ${endX}, ${endY}] is completely outside active screen bounds (${srcWidth}x${srcHeight}).`
      );
    }

    const startX = Math.max(0, roundedX);
    const startY = Math.max(0, roundedY);
    const visibleEndX = Math.min(srcWidth, endX);
    const visibleEndY = Math.min(srcHeight, endY);
    const cropW = Math.max(1, visibleEndX - startX);
    const cropH = Math.max(1, visibleEndY - startY);

    const cropStart = Date.now();
    let croppedBuffer: Buffer;
    const croppedPng = new PNG({ width: cropW, height: cropH });
    try {
      PNG.bitblt(srcPng, croppedPng, startX, startY, cropW, cropH, 0, 0);
      croppedBuffer = PNG.sync.write(croppedPng);
    } catch (err: unknown) {
      throw new Error(`Failed to encode cropped PNG region: ${(err as Error).message}`);
    }
    const cropLatencyMs = Date.now() - cropStart;
    const aspectRatio = Number((cropW / cropH).toFixed(2));

    return {
      buffer: croppedBuffer,
      base64: croppedBuffer.toString('base64'),
      width: cropW,
      height: cropH,
      screenWidth: srcWidth,
      screenHeight: srcHeight,
      aspectRatio,
      region: { x: startX, y: startY, width: cropW, height: cropH },
      byteLength: croppedBuffer.length,
      latencyMs: cropLatencyMs,
      timestamp: Date.now(),
      png: croppedPng,
    };
  }

  /**
   * Captures a cropped micro-region (ROI) from the target Android device screen.
   * Drastically saves multimodal token quota (~95% token savings) by isolating
   * only the specific component, button, or changed area of interest.
   */
  async captureRegion(options: RegionCaptureOptions): Promise<CroppedFrame> {
    assertFiniteCropParams(options);
    if (options.width <= 0 || options.height <= 0) {
      throw new Error(
        `Crop dimensions must be positive (received width: ${options.width}, height: ${options.height}).`
      );
    }
    if (options.x < 0 || options.y < 0) {
      throw new Error(
        `Crop coordinates cannot be negative (received x: ${options.x}, y: ${options.y}).`
      );
    }

    resolveRoundedCropExtents(options);

    if (options.sourceFrame) {
      return ScreenCaptureService.cropRegionFromSource(options.sourceFrame, options);
    }

    const fullFrame = await this.captureFrame({ serial: options.serial, skipBase64: true });
    const cropped = ScreenCaptureService.cropRegionFromSource(
      this.lastCapturedFrame?.parsedPng ?? fullFrame.buffer,
      {
        ...options,
        screenWidth: fullFrame.width,
        screenHeight: fullFrame.height,
      }
    );
    cropped.latencyMs += fullFrame.latencyMs;
    return cropped;
  }

  /**
   * Fast empirical check determining if a PNG buffer or parsed PNG contains purely blank/black pixels
   * (e.g. Android FLAG_SECURE window, locked/off display, or unrendered surface).
   * Samples a uniform 2D grid (step size = sqrt of the legacy flat stride) so every row and column
   * region is touched: a flat linear stride aliased onto a single column whenever it shared a
   * factor with the row width, letting a lit frame with a black first column read as blank.
   */
  static isBufferBlank(bufferOrPng: PngSource, sampleStep: number = 100): boolean {
    const png = decodePng(bufferOrPng);
    if (!png || png.width === 0 || png.height === 0 || !png.data || png.data.length === 0) {
      throw new Error('Blank detection unavailable: PNG could not be decoded or contains no pixel data.');
    }

    const totalPixels = png.width * png.height;
    const flatStride = Math.max(1, Math.min(sampleStep, Math.floor(totalPixels / 100)));
    // 2D grid stride whose sample count (totalPixels / stride^2) matches the legacy
    // totalPixels / flatStride budget, so the scan cost stays equivalent.
    const step = Math.max(1, Math.floor(Math.sqrt(flatStride)));

    for (let y = 0; y < png.height; y += step) {
      for (let x = 0; x < png.width; x += step) {
        const idx = (y * png.width + x) * 4;
        const r = png.data[idx];
        const g = png.data[idx + 1];
        const b = png.data[idx + 2];
        const a = png.data[idx + 3];
        // If any pixel has non-zero color and is visible, it's not a blank black frame
        if (a > 0 && (r > 5 || g > 5 || b > 5)) {
          return false;
        }
      }
    }
    return true;
  }

  /**
   * Resamples a PNG buffer by point sampling (single-pixel nearest-neighbour): each output pixel copies
   * the one source pixel at round(x / scale), round(y / scale), clamped to the image edge, with all four
   * channels taken unchanged. No box averaging happens over the source block, so fine detail inside the
   * block is dropped rather than blended. The same scale applies to both axes, so the aspect ratio
   * survives up to the rounding of each output dimension, and a scale resolving to >= 0.999 returns the
   * input buffer untouched. The factor it reports is the exact scale it sampled with, never rounded, so
   * inverting a reported pixel through round(x / scale) lands on the source pixel that was copied.
   * Centralized single source of truth for both full-frame token downscaling and motion keyframe bursts.
   */
  static downscaleBuffer(
    source: PngSource,
    options: DownscaleOptions = {},
    sourceBuffer?: Buffer
  ): { buffer: Buffer; width: number; height: number; scale: number; png?: PNG } {
    const src = decodePng(source);
    if (!src) {
      throw new Error('Invalid PNG buffer provided for downscaling.');
    }
    let scale = 1.0;

    if (Number.isFinite(options.factor) && (options.factor as number) > 1) {
      scale = 1.0 / Math.max(1, Math.min(Math.round(options.factor as number), 20));
    } else if (Number.isFinite(options.scale) && (options.scale as number) > 0 && (options.scale as number) <= 1.0) {
      scale = Math.max(0.05, Math.min(1.0, options.scale as number));
    } else if (Number.isFinite(options.maxDimension) && (options.maxDimension as number) > 0) {
      const maxDim = Math.max(src.width, src.height);
      if (maxDim > (options.maxDimension as number)) {
        scale = Math.max(0.05, Math.min(1.0, (options.maxDimension as number) / maxDim));
      }
    }

    if (scale >= 0.999) {
      const fallbackBuffer = sourceBuffer ?? (Buffer.isBuffer(source) ? source : PNG.sync.write(src));
      return { buffer: fallbackBuffer, width: src.width, height: src.height, scale: 1.0, png: src };
    }

    const outW = Math.max(1, Math.round(src.width * scale));
    const outH = Math.max(1, Math.round(src.height * scale));
    const out = new PNG({ width: outW, height: outH });

    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        const srcX = Math.min(Math.round(x / scale), src.width - 1);
        const srcY = Math.min(Math.round(y / scale), src.height - 1);
        const srcIdx = (srcY * src.width + srcX) * 4;
        const outIdx = (y * outW + x) * 4;

        out.data[outIdx] = src.data[srcIdx];
        out.data[outIdx + 1] = src.data[srcIdx + 1];
        out.data[outIdx + 2] = src.data[srcIdx + 2];
        out.data[outIdx + 3] = src.data[srcIdx + 3];
      }
    }

    const scaledBuffer = PNG.sync.write(out);
    return { buffer: scaledBuffer, width: outW, height: outH, scale, png: out };
  }
}

