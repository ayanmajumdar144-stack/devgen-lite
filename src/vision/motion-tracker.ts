import { PNG } from 'pngjs';
import { AdbBridge } from '../device/adb-bridge.js';
import { ScreenCaptureService } from './screen-capture.js';
import { decodePng, type PngSource } from './png-codec.js';
import { TouchEngine } from '../touch/touch-engine.js';
import { UiNodeFinder } from '../touch/ui-node-finder.js';
import type {
  TouchFeedbackResult,
  CroppedFrame,
  MotionReelOptions,
  MotionReelResult,
  MotionKeyframe,
  UnlabeledIcon,
  VisualIconInspectionResult,
  LayoutShiftResult,
  LayoutShiftItem,
} from '../types/vision.js';

export class MotionTracker {
  private bridge: AdbBridge;
  private captureService: ScreenCaptureService;
  private touchEngine: TouchEngine;

  constructor(
    bridge?: AdbBridge,
    captureService?: ScreenCaptureService,
    touchEngine?: TouchEngine
  ) {
    this.bridge = bridge || new AdbBridge();
    this.captureService = captureService || new ScreenCaptureService(this.bridge);
    this.touchEngine = touchEngine || new TouchEngine(this.bridge);
  }

  /**
   * Compares two frames pixel-by-pixel and calculates percentage of changed pixels.
   * Tolerates minor sensor/compression noise by requiring noticeable color deviation.
   * A parsed PNG may be passed instead of a buffer, so a caller comparing one frame against
   * many decodes that frame once instead of paying for it on every call.
   */
  static comparePixelBuffers(frameA: PngSource, frameB: PngSource): number {
    const pngA = decodePng(frameA);
    const pngB = decodePng(frameB);
    if (!pngA || !pngB) {
      throw new Error('Pixel comparison unavailable: PNG could not be decoded.');
    }

    const minW = Math.min(pngA.width, pngB.width);
    const minH = Math.min(pngA.height, pngB.height);
    const areaA = pngA.width * pngA.height;
    const areaB = pngB.width * pngB.height;
    if (areaA === 0 || areaB === 0) return 0;

    let changedPixels = 0;

    // Fast-path: Identical display dimensions (covers >99.9% of all device frame comparisons)
    // Traverses flat contiguous buffer linearly, completely eliminating 2.6 million coordinate multiplications
    if (pngA.width === pngB.width && pngA.height === pngB.height) {
      const len = areaA * 4;
      const dataA = pngA.data;
      const dataB = pngB.data;
      for (let i = 0; i < len; i += 4) {
        const aA = dataA[i + 3];
        const aB = dataB[i + 3];

        // Fully transparent pixels in both frames are visually identical (ignore dirty RGB bytes)
        if (aA === 0 && aB === 0) {
          continue;
        }

        const da = Math.abs(aA - aB);
        if (da > 16) {
          changedPixels++;
          continue;
        }

        const dr = Math.abs(dataA[i] - dataB[i]);
        const dg = Math.abs(dataA[i + 1] - dataB[i + 1]);
        const db = Math.abs(dataA[i + 2] - dataB[i + 2]);
        if (dr + dg + db > 24) {
          changedPixels++;
        }
      }
      return (changedPixels / areaA) * 100;
    }

    // Fallback: Differing dimensions (handles cropped vs full or orientation shifts)
    // The total pixel universe comparing frames of differing sizes is their union area: Area(A) + Area(B) - Overlap(A ∩ B).
    // Pixels present in one frame but outside the overlapping boundary are unshared differences by definition.
    const overlapArea = minW * minH;
    const unionPixels = areaA + areaB - overlapArea;
    if (unionPixels === 0) return 0;

    const unsharedPixels = unionPixels - overlapArea;
    changedPixels = unsharedPixels;

    for (let y = 0; y < minH; y++) {
      const rowOffsetA = y * pngA.width * 4;
      const rowOffsetB = y * pngB.width * 4;
      for (let x = 0; x < minW; x++) {
        const idxA = rowOffsetA + x * 4;
        const idxB = rowOffsetB + x * 4;

        const aA = pngA.data[idxA + 3];
        const aB = pngB.data[idxB + 3];

        if (aA === 0 && aB === 0) {
          continue;
        }

        const da = Math.abs(aA - aB);
        if (da > 16) {
          changedPixels++;
          continue;
        }

        const dr = Math.abs(pngA.data[idxA] - pngB.data[idxB]);
        const dg = Math.abs(pngA.data[idxA + 1] - pngB.data[idxB + 1]);
        const db = Math.abs(pngA.data[idxA + 2] - pngB.data[idxB + 2]);

        // Manhattan distance threshold: filters compression noise (subtle color shifting)
        if (dr + dg + db > 24) {
          changedPixels++;
        }
      }
    }

    return (changedPixels / unionPixels) * 100;
  }

  /**
   * Downscales a PNG buffer by an integer factor, which the shared resampler clamps to 1-20, using
   * single-pixel nearest-neighbour point sampling with no box averaging; a factor it cannot use
   * (non-finite or <= 1) leaves the image at full size rather than guessing one.
   * Delegates to ScreenCaptureService.downscaleBuffer for single source of truth (DRY).
   */
  static downscalePng(buf: Buffer, factor: number = 2): { buffer: Buffer; width: number; height: number } {
    return ScreenCaptureService.downscaleBuffer(buf, { factor });
  }

  /**
   * Performs an interactive tap and immediately checks for visual ripple/pressed state feedback.
   * Compares micro-regions around touch coordinates before and immediately after contact.
   */
  async tapWithFeedback(options: {
    x: number;
    y: number;
    radius?: number;
    durationMs?: number;
    serial?: string;
  }): Promise<TouchFeedbackResult> {
    const start = Date.now();
    const serial = await this.bridge.resolveActiveSerial(options.serial);
    const target = await this.touchEngine.normalizePoint(options.x, options.y, serial);
    const radius = Math.max(10, Math.min(options.radius ?? 90, 500)); // Safe bounds: 20x20 to 1000x1000 bounding box

    const cropBox = {
      x: Math.max(0, target.x - radius),
      y: Math.max(0, target.y - radius),
      width: radius * 2,
      height: radius * 2,
    };

    // 1. Fast Pre-Tap Crop: Reuse fresh cached full frame (<400ms) or fall back safely to live capture
    let preFrame: CroppedFrame | undefined;
    const cachedPre = this.captureService.getLastCapturedFrame(serial, 400);
    if (cachedPre) {
      try {
        preFrame = ScreenCaptureService.cropRegionFromSource(cachedPre.parsedPng || cachedPre.buffer, {
          ...cropBox,
          screenWidth: cachedPre.width,
          screenHeight: cachedPre.height,
        });
      } catch {
        // Fall back to live regional capture if cached frame bounds or format mismatch
      }
    }
    if (!preFrame) {
      preFrame = await this.captureService.captureRegion({ ...cropBox, serial });
    }

    // 2. Perform natural tap (default contact ~75ms)
    await this.touchEngine.tap(target.x, target.y, options.durationMs ?? 75, serial);

    // 3. Short micro-delay to catch active ripple / pressed tint (~25ms)
    await new Promise((r) => setTimeout(r, 25));

    // 4. Capture post-tap micro-crop
    const postFrame = await this.captureService.captureRegion({ ...cropBox, serial });

    // 5. Compute pixel difference score using parsed PNG objects if available (zero-copy fast path)
    const diffPercent = MotionTracker.comparePixelBuffers(
      preFrame.png ?? preFrame.buffer,
      postFrame.png ?? postFrame.buffer
    );
    const feedbackDetected = diffPercent > 1.0; // Over 1% pixel deviation indicates ripple/feedback

    return {
      feedbackDetected,
      diffPercent: Number(diffPercent.toFixed(2)),
      coordinate: { x: target.x, y: target.y },
      preBase64: preFrame.base64,
      postBase64: postFrame.base64,
      latencyMs: Date.now() - start,
    };
  }

  /**
   * Captures a 3-frame motion keyframe reel ('start', 'mid', 'settled') across a transition.
   * Downscales frames to minimize token consumption while capturing visual motion timeline.
   *
   * `durationMs` (clamped to 100..5000, default 450) is the intended pause target between
   * frames: the loop pauses `durationMs / 2` only when a capture costs less than that pause,
   * so the pause is a floor-guard, not a schedule. Where a capture costs more - a
   * full-resolution frame over a wireless link costs seconds - the pause stays at zero and
   * the achieved spacing is the capture cost, which `offsetMs` and `totalDurationMs` report
   * as measured. The stage names are the three frame positions of this burst, not measured
   * points on the transition.
   */
  async captureMotionReel(options: MotionReelOptions = {}): Promise<MotionReelResult> {
    const start = Date.now();
    const serial = await this.bridge.resolveActiveSerial(options.serial);
    const durationMs =
      options.durationMs !== undefined && Number.isFinite(options.durationMs)
        ? Math.max(100, Math.min(options.durationMs, 5000))
        : 450;
    const downscaleFactor =
      options.downscaleFactor !== undefined && Number.isFinite(options.downscaleFactor)
        ? Math.max(1, Math.min(options.downscaleFactor, 8))
        : 2;
    const intervalMs = Math.round(durationMs / 2);

    const stages: Array<'start' | 'mid' | 'settled'> = ['start', 'mid', 'settled'];
    const keyframes: MotionKeyframe[] = [];
    let totalLatency = 0;

    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i];
      const captureStart = Date.now();

      const rawFrame = await this.captureService.captureFrame({ serial, skipBase64: true });
      totalLatency += rawFrame.latencyMs;

      const scaled = MotionTracker.downscalePng(rawFrame.buffer, downscaleFactor);

      keyframes.push({
        stage,
        offsetMs: Date.now() - start,
        base64: scaled.buffer.toString('base64'),
        width: scaled.width,
        height: scaled.height,
      });

      // Pause between frames to catch mid-transition and final settled state
      if (i < stages.length - 1) {
        const elapsed = Date.now() - captureStart;
        const waitMs = Math.max(0, intervalMs - elapsed);
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }
    }

    return {
      totalDurationMs: Date.now() - start,
      keyframes,
      avgLatencyMs: Math.round(totalLatency / stages.length),
    };
  }

  /**
   * Discovers all clickable nodes lacking text/accessibility descriptions,
   * extracts micro-crops of each icon glyph, and returns them for multimodal AI recognition.
   */
  async inspectVisualIcons(options: {
    serial?: string;
    maxIcons?: number;
    visualRegions?: Array<{ left: number; top: number; right: number; bottom: number }>;
  } = {}): Promise<VisualIconInspectionResult> {
    const start = Date.now();
    const serial = await this.bridge.resolveActiveSerial(options.serial);
    const maxIcons = options.maxIcons ?? 8;

    // 1. Locate targets: if explicit visualRegions are provided (Optical Fallback for Canvas/Flutter),
    // use them directly; otherwise dump UI hierarchy and locate unlabeled clickable nodes
    let targetNodes: Array<{
      bounds: { left: number; top: number; right: number; bottom: number };
      center: { x: number; y: number };
      className: string;
      resourceId?: string;
    }> = [];

    if (options.visualRegions && options.visualRegions.length > 0) {
      targetNodes = options.visualRegions.slice(0, maxIcons).map((r) => ({
        bounds: r,
        center: {
          x: Math.round((r.left + r.right) / 2),
          y: Math.round((r.top + r.bottom) / 2),
        },
        className: 'android.view.View.OpticalRegion',
      }));
    } else {
      const xml = await this.bridge.dumpUiHierarchy(serial);
      targetNodes = UiNodeFinder.getUnlabeledClickableNodes(xml, maxIcons);
    }

    if (targetNodes.length === 0) {
      return {
        totalFound: 0,
        icons: [],
        latencyMs: Date.now() - start,
      };
    }

    // 2. Capture a single raw frame in-memory
    const fullFrame = await this.captureService.captureFrame({ serial, skipBase64: true });
    const srcPng = decodePng(fullFrame.buffer);
    if (!srcPng) {
      throw new Error('Icon inspection unavailable: captured PNG could not be decoded.');
    }
    const icons: UnlabeledIcon[] = [];

    // 3. Extract individual micro-crops for each icon within the visible display viewport
    for (let i = 0; i < targetNodes.length; i++) {
      const node = targetNodes[i];
      // Skip completely off-screen or zero-sized nodes
      if (
        node.bounds.right <= 0 ||
        node.bounds.bottom <= 0 ||
        node.bounds.left >= srcPng.width ||
        node.bounds.top >= srcPng.height ||
        node.bounds.right <= node.bounds.left ||
        node.bounds.bottom <= node.bounds.top
      ) {
        continue;
      }

      const pad = 6; // Add small padding around the icon boundary
      const startX = Math.max(0, node.bounds.left - pad);
      const startY = Math.max(0, node.bounds.top - pad);
      const endX = Math.min(srcPng.width, Math.max(startX + 1, node.bounds.right + pad));
      const endY = Math.min(srcPng.height, Math.max(startY + 1, node.bounds.bottom + pad));
      const cropW = endX - startX;
      const cropH = endY - startY;

      if (cropW <= 0 || cropH <= 0) {
        continue;
      }

      const croppedPng = new PNG({ width: cropW, height: cropH });
      PNG.bitblt(srcPng, croppedPng, startX, startY, cropW, cropH, 0, 0);
      const croppedBuffer = PNG.sync.write(croppedPng);

      icons.push({
        index: icons.length + 1,
        center: node.center,
        bounds: node.bounds,
        className: node.className,
        resourceId: node.resourceId,
        base64: croppedBuffer.toString('base64'),
        width: cropW,
        height: cropH,
      });
    }

    return {
      totalFound: icons.length,
      icons,
      latencyMs: Date.now() - start,
    };
  }

  /**
   * Estimates directional displacement between two frames using 1D row and column luminance
   * cross-correlation profiles. Highly robust and fast (<3ms) translational shift estimation for
   * non-semantic canvases (Flutter / SurfaceView / Unity).
   */
  static estimateOpticalShift(
    pngA: PNG,
    pngB: PNG,
    thresholdPx: number = 15
  ): LayoutShiftItem | null {
    if (pngA.width !== pngB.width || pngA.height !== pngB.height) {
      return null;
    }

    const w = pngA.width;
    const h = pngA.height;
    if (w < 10 || h < 10) return null;
    if (!pngA.data || !pngB.data || pngA.data.length < w * h * 4 || pngB.data.length < w * h * 4) {
      return null;
    }

    // 1. Compute 1D row luminance profiles (sample every 4th pixel horizontally for maximum speed)
    const rowA = new Float32Array(h);
    const rowB = new Float32Array(h);
    const stepX = Math.max(1, Math.floor(w / 360));

    for (let y = 0; y < h; y++) {
      let sumA = 0;
      let sumB = 0;
      let count = 0;
      const rowOffset = y * w * 4;
      for (let x = 0; x < w; x += stepX) {
        const idx = rowOffset + x * 4;
        sumA += pngA.data[idx] * 0.299 + pngA.data[idx + 1] * 0.587 + pngA.data[idx + 2] * 0.114;
        sumB += pngB.data[idx] * 0.299 + pngB.data[idx + 1] * 0.587 + pngB.data[idx + 2] * 0.114;
        count++;
      }
      rowA[y] = count > 0 ? sumA / count : 0;
      rowB[y] = count > 0 ? sumB / count : 0;
    }

    // 2. Evaluate vertical translation displacement dy in [-120, 120]
    const maxSearchY = Math.min(120, Math.floor(h / 4));
    const evalStartY = maxSearchY;
    const evalEndY = h - maxSearchY;

    let baseRowDiff = 0;
    let baseCompCount = 0;
    for (let y = evalStartY; y < evalEndY; y++) {
      baseRowDiff += Math.abs(rowA[y] - rowB[y]);
      baseCompCount++;
    }
    baseRowDiff = baseCompCount > 0 ? baseRowDiff / baseCompCount : 0;

    let bestDy = 0;
    let minRowDiff = baseRowDiff;

    if (baseRowDiff > 0.5) {
      for (let dy = -maxSearchY; dy <= maxSearchY; dy++) {
        if (dy === 0) continue;
        let diff = 0;
        for (let y = evalStartY; y < evalEndY; y++) {
          diff += Math.abs(rowA[y] - rowB[y + dy]);
        }
        const avgDiff = baseCompCount > 0 ? diff / baseCompCount : Infinity;
        if (avgDiff < minRowDiff) {
          minRowDiff = avgDiff;
          bestDy = dy;
        }
      }
    }

    // 3. Compute 1D column luminance profiles (sample every 4th pixel vertically)
    const colA = new Float32Array(w);
    const colB = new Float32Array(w);
    const stepY = Math.max(1, Math.floor(h / 360));

    for (let x = 0; x < w; x++) {
      let sumA = 0;
      let sumB = 0;
      let count = 0;
      for (let y = 0; y < h; y += stepY) {
        const idx = (y * w + x) * 4;
        sumA += pngA.data[idx] * 0.299 + pngA.data[idx + 1] * 0.587 + pngA.data[idx + 2] * 0.114;
        sumB += pngB.data[idx] * 0.299 + pngB.data[idx + 1] * 0.587 + pngB.data[idx + 2] * 0.114;
        count++;
      }
      colA[x] = count > 0 ? sumA / count : 0;
      colB[x] = count > 0 ? sumB / count : 0;
    }

    // 4. Evaluate horizontal translation displacement dx in [-120, 120]
    const maxSearchX = Math.min(120, Math.floor(w / 4));
    const evalStartX = maxSearchX;
    const evalEndX = w - maxSearchX;

    let baseColDiff = 0;
    let baseColCompCount = 0;
    for (let x = evalStartX; x < evalEndX; x++) {
      baseColDiff += Math.abs(colA[x] - colB[x]);
      baseColCompCount++;
    }
    baseColDiff = baseColCompCount > 0 ? baseColDiff / baseColCompCount : 0;

    let bestDx = 0;
    let minColDiff = baseColDiff;

    if (baseColDiff > 0.5) {
      for (let dx = -maxSearchX; dx <= maxSearchX; dx++) {
        if (dx === 0) continue;
        let diff = 0;
        for (let x = evalStartX; x < evalEndX; x++) {
          diff += Math.abs(colA[x] - colB[x + dx]);
        }
        const avgDiff = baseColCompCount > 0 ? diff / baseColCompCount : Infinity;
        if (avgDiff < minColDiff) {
          minColDiff = avgDiff;
          bestDx = dx;
        }
      }
    }

    // Significant translation occurs if best match improves over zero-shift baseline by at least 15%
    const isRowShiftSignificant =
      Math.abs(bestDy) >= thresholdPx && minRowDiff < baseRowDiff * 0.85;
    const isColShiftSignificant =
      Math.abs(bestDx) >= thresholdPx && minColDiff < baseColDiff * 0.85;

    if (!isRowShiftSignificant && !isColShiftSignificant) {
      return null;
    }

    const effDx = isColShiftSignificant ? bestDx : 0;
    const effDy = isRowShiftSignificant ? bestDy : 0;
    const shiftDist = Math.round(Math.hypot(effDx, effDy));

    let direction: 'down' | 'up' | 'left' | 'right' = 'down';
    if (Math.abs(effDy) >= Math.abs(effDx)) {
      direction = effDy > 0 ? 'down' : 'up';
    } else {
      direction = effDx > 0 ? 'right' : 'left';
    }

    const centerX = Math.round(w / 2);
    const centerY = Math.round(h / 2);

    return {
      label: 'Canvas / SurfaceView Content',
      from: { x: centerX, y: centerY },
      to: {
        x: centerX + effDx,
        y: centerY + effDy,
      },
      shiftPx: shiftDist,
      direction,
    };
  }

  /**
   * Samples active display hierarchy across a temporal window to detect unexpected layout jumps
   * (Cumulative Layout Shift) that cause accidental / phantom taps.
   * Automatically falls back to high-speed optical framebuffer diffing when running against
   * non-semantic Flutter Canvas, SurfaceView, or games with 0 accessibility nodes.
   */
  async detectLayoutShift(options: {
    sampleWindowMs?: number;
    thresholdPx?: number;
    serial?: string;
    forceOptical?: boolean;
  } = {}): Promise<LayoutShiftResult> {
    const serial = await this.bridge.resolveActiveSerial(options.serial);
    const windowMs =
      options.sampleWindowMs !== undefined && Number.isFinite(options.sampleWindowMs)
        ? Math.max(50, Math.min(options.sampleWindowMs, 5000))
        : 500;
    const thresholdPx =
      options.thresholdPx !== undefined && Number.isFinite(options.thresholdPx)
        ? Math.max(1, Math.min(options.thresholdPx, 500))
        : 15;

    const beforeXml = await this.bridge.dumpUiHierarchy(serial);
    const beforeNodes = UiNodeFinder.parseNodes(beforeXml);
    const hasSemanticNodes = beforeNodes.some(
      (n) => n.text || n.desc || n.clickable || n.resourceId
    );

    // 1. Semantic Hierarchy Mode: Fast-path (<50ms) with zero image tokens when UI node tree is populated
    if (hasSemanticNodes && !options.forceOptical) {
      await new Promise((r) => setTimeout(r, windowMs));
      const afterXml = await this.bridge.dumpUiHierarchy(serial, { forceFresh: true });
      const shift = UiNodeFinder.detectLayoutShift(beforeXml, afterXml, thresholdPx);
      return {
        ...shift,
        sampleWindowMs: windowMs,
        detectionMode: 'SEMANTIC_HIERARCHY',
      };
    }

    // 2. Optical Canvas Fallback Mode: For Flutter Canvas, SurfaceView, or games with 0 semantic nodes
    // Use cached pre-tap frame if fresh, otherwise capture initial baseline
    const cachedBefore = this.captureService.getLastCapturedFrame(serial);
    const beforeFrame =
      cachedBefore ?? (await this.captureService.captureFrame({ serial, skipBase64: true }));

    await new Promise((r) => setTimeout(r, windowMs));
    const afterFrame = await this.captureService.captureFrame({ serial, skipBase64: true });

    const beforePng = decodePng(beforeFrame.buffer);
    const afterPng = decodePng(afterFrame.buffer);
    if (!beforePng || !afterPng) {
      const stage = !beforePng ? 'before' : 'after';
      throw new Error(`Optical layout-shift measurement unavailable: ${stage} PNG could not be decoded.`);
    }
    if (beforePng.width !== afterPng.width || beforePng.height !== afterPng.height) {
      throw new Error(
        `Optical layout-shift measurement unavailable: frame dimensions differ (${beforePng.width}x${beforePng.height} vs ${afterPng.width}x${afterPng.height}).`
      );
    }
    const pixelDiffPercent = MotionTracker.comparePixelBuffers(beforePng, afterPng);

    const opticalShifts: LayoutShiftItem[] = [];
    let hasLayoutShift = false;
    let maxShiftPx = 0;
    let risk: 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE' = 'NONE';

    if (pixelDiffPercent > 1.0) {
      const estimatedShift = MotionTracker.estimateOpticalShift(beforePng, afterPng, thresholdPx);
      if (estimatedShift) {
        hasLayoutShift = true;
        maxShiftPx = estimatedShift.shiftPx;
        risk = maxShiftPx >= 60 ? 'HIGH' : maxShiftPx >= 25 ? 'MEDIUM' : 'LOW';
        opticalShifts.push(estimatedShift);
      }
    }

    return {
      hasLayoutShift,
      maxShiftPx,
      shiftedCount: opticalShifts.length,
      risk,
      shifts: opticalShifts,
      sampleWindowMs: windowMs,
      detectionMode: 'OPTICAL_CANVAS',
      pixelDiffPercent: Number(pixelDiffPercent.toFixed(2)),
    };
  }

}


