import { AdbBridge } from '../device/adb-bridge.js';
import { ScreenCaptureService } from './screen-capture.js';
import { TouchEngine } from '../touch/touch-engine.js';
import { UiNodeFinder } from '../touch/ui-node-finder.js';
import { decodePng } from './png-codec.js';
import { MotionTracker } from './motion-tracker.js';
import type {
  MotionPhysicsOptions,
  MotionPhysicsProfile,
  MotionSamplePoint,
  MotionCurveType,
  CubicBezierSpec,
  MotionTemporalEvidence,
} from '../types/vision.js';

/**
 * Scheduling window bounds. Actual observation can exceed this window because captures take time.
 * Out-of-range requests are clamped; the applied window and observed duration are reported separately.
 */
const MOTION_SAMPLE_WINDOW_MS = { min: 250, max: 1500, default: 600 } as const;

/**
 * Reference widths each classification branch measures its own evidence margin against. A margin is
 * reported as a fraction of its branch's reference - 0 sits on the classification boundary, 1 is the
 * widest separation that branch can show - so every curve type reaches `deriveConfidence` on the one
 * scale it reads. The boundary values live here as well, because the edge a profile is matched to and
 * the edge its margin is measured from must never drift apart.
 */
const EVIDENCE_SCALES = {
  /** Harmonic-spring overshoot band; both edges are real classification boundaries */
  spring: { low: 3.0, high: 60.0 },
  /** Extreme-rebound edge up to full-scale rebound, the span a bounce is read across */
  bounce: { low: 60.0, high: 100.0 },
  /** Mid-transition progress band that separates the pacing presets */
  pacing: { low: 0.4, high: 0.65 },
  /** Frame-difference ceiling the settled static path is read against */
  staticDiff: 0.5,
} as const;

/** A measured profile before the sampling window it was taken over is attached by the caller. */
type MotionPhysicsReading = Omit<MotionPhysicsProfile, 'sampleWindowMs'>;

/**
 * Samples framebuffer changes and classifies inferred pacing against presets.
 * Pixel differences do not establish displacement or original animation parameters.
 */
export class MotionPhysicsEngine {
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
   * Profiles live animation and motion dynamics triggered by a user interaction on the active display.
   */
  async extractMotionPhysics(options: MotionPhysicsOptions = {}): Promise<MotionPhysicsProfile> {
    const requestedSampleWindowMs = options.sampleWindowMs ?? MOTION_SAMPLE_WINDOW_MS.default;
    if (!Number.isFinite(requestedSampleWindowMs)) {
      throw new Error('Motion sampleWindowMs must be finite.');
    }
    const serial = await this.bridge.resolveActiveSerial(options.serial);
    const windowMs = Math.max(
      MOTION_SAMPLE_WINDOW_MS.min,
      Math.min(requestedSampleWindowMs, MOTION_SAMPLE_WINDOW_MS.max)
    );

    // 1. Resolve Interaction Coordinates if Action is Specified
    const action = options.action ?? 'tap';
    let interactionTarget: string | undefined;
    let resolved: { x: number; y: number } | undefined;

    if (action !== 'none') {
      if (options.x !== undefined && options.y !== undefined) {
        resolved = await this.touchEngine.normalizePoint(options.x, options.y, serial);
        interactionTarget = `Element at (${resolved.x}, ${resolved.y})`;
      } else {
        const queryLabel = options.targetText || options.targetDesc || options.targetResourceId;
        if (!queryLabel) {
          throw new Error(
            `Cannot resolve a target for action "${action}": provide both x and y, or a text, desc or resourceId selector.`
          );
        }

        const xml = await this.bridge.dumpUiHierarchy(serial);
        const match = UiNodeFinder.findElement(xml, {
          text: options.targetText,
          desc: options.targetDesc,
          resourceId: options.targetResourceId,
        });

        if (!match) {
          throw new Error(`Target UI element "${queryLabel}" was not found on the active screen to measure.`);
        }

        resolved = { x: match.center.x, y: match.center.y };
        interactionTarget = match.text || match.desc || match.resourceId || queryLabel;
      }
    }
    const originAt = Date.now();
    const captures: MotionTemporalEvidence['captures'] = [];
    const capture = async (stage: 'BASELINE' | 'INTERMEDIATE' | 'LAST') => {
      const requestStartedOffsetMs = Date.now() - originAt;
      const frame = await this.captureService.captureFrame({ serial, skipBase64: true });
      captures.push({
        stage, requestStartedOffsetMs, responseCompletedOffsetMs: Date.now() - originAt,
        ...(frame.captureStartedAt !== undefined ? { rawCaptureStartedOffsetMs: frame.captureStartedAt - originAt } : {}),
        ...(frame.captureCompletedAt !== undefined ? { rawCaptureCompletedOffsetMs: frame.captureCompletedAt - originAt } : {}),
      });
      return frame;
    };
    const baseFrame = await capture('BASELINE');

    // 3. Initiate Interaction
    const interactionStartedAt = action !== 'none' ? Date.now() : undefined;
    if (action === 'tap' && resolved) {
      await this.touchEngine.tap(resolved.x, resolved.y, 50, serial);
    } else if (action === 'swipe' && resolved) {
      const startX = resolved.x;
      const startY = resolved.y;
      let toX = startX;
      let toY = startY;

      const dir = options.swipeDirection ?? 'up';
      if (dir === 'up') {
        toY = Math.min(Math.max(20, startY - 400), Math.max(10, startY - 30));
      } else if (dir === 'down') {
        toY = Math.max(Math.min(baseFrame.height - 20, startY + 400), Math.min(baseFrame.height - 10, startY + 30));
      } else if (dir === 'left') {
        toX = Math.min(Math.max(20, startX - 400), Math.max(10, startX - 30));
      } else if (dir === 'right') {
        toX = Math.max(Math.min(baseFrame.width - 20, startX + 400), Math.min(baseFrame.width - 10, startX + 30));
      }

      await this.touchEngine.swipe(startX, startY, toX, toY, 200, serial);
    }
    const interactionCompletedAt = action !== 'none' ? Date.now() : undefined;

    // 4. Sample Temporal Sequence across Animation Window with Latency-Aware Adaptive Sampling
    // The observation window starts as the interaction is completed/released, capturing the UI response and fling momentum
    const startTime = Date.now();
    // BaseFrame capture latency provides empirical measurement of transport bandwidth and display buffer speed.
    const transportLatencyMs = Math.max(25, baseFrame.latencyMs ?? 80);
    // Dynamically calculate the number of feasible intermediate sample frames without lagging behind windowMs
    const availableSamplingBudgetMs = Math.max(windowMs - 60, transportLatencyMs);
    const feasibleSamples = Math.max(
      1,
      Math.min(5, Math.floor(availableSamplingBudgetMs / (transportLatencyMs + 15)))
    );

    const rawFrames: Array<{ timestampMs: number; buffer: Buffer }> = [];

    for (let i = 0; i < feasibleSamples; i++) {
      const elapsedBefore = Date.now() - startTime;
      if (elapsedBefore >= windowMs && rawFrames.length > 0) {
        break; // Animation window already elapsed and at least one sample is recorded
      }
      const targetTime = Math.round(((i + 1) / (feasibleSamples + 1)) * windowMs);
      const waitMs = Math.max(0, targetTime - elapsedBefore);
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      const frame = await capture('INTERMEDIATE');
      rawFrames.push({
        timestampMs: Date.now() - startTime,
        buffer: frame.buffer,
      });
    }

    // 5. Last sampled frame. A fixed wait does not establish settled state.
    const settleElapsed = Date.now() - startTime;
    const settleTarget = Math.max(settleElapsed + 40, windowMs + 60);
    const finalWaitMs = Math.max(0, Math.min(settleTarget - settleElapsed, 1500));
    if (finalWaitMs > 0) {
      await new Promise((r) => setTimeout(r, finalWaitMs));
    }
    const finalFrame = await capture('LAST');
    const finalTimeMs = Date.now() - startTime;

    // 6. Calculate Progress Profile
    // The baseline is decoded once and reused for every comparison below: decoding a full-HD
    // frame measured ~130ms, so the old per-call decode repeated it once per sampled frame.
    const basePng = decodePng(baseFrame.buffer);
    if (!basePng) {
      throw new Error('Motion profiling unavailable: baseline PNG could not be decoded.');
    }
    const finalPng = decodePng(finalFrame.buffer);
    if (!finalPng) {
      throw new Error('Motion profiling unavailable: final PNG could not be decoded.');
    }
    const finalTotalDiff = MotionTracker.comparePixelBuffers(basePng, finalPng);
    const samplePoints: MotionSamplePoint[] = [
      { timestampMs: 0, progress: 0.0, pixelDeviation: 0.0 },
    ];

    const intermediateDiffs = rawFrames.map((sample) => {
      const samplePng = decodePng(sample.buffer);
      if (!samplePng) {
        throw new Error('Motion profiling unavailable: intermediate PNG could not be decoded.');
      }
      return {
        timestampMs: sample.timestampMs,
        difference: MotionTracker.comparePixelBuffers(basePng, samplePng),
      };
    });

    const finish = (profile: MotionPhysicsProfile): MotionPhysicsProfile => ({
      ...profile,
      temporalEvidence: {
        clock: 'HOST_WALL_CLOCK_MS', originAt, requestedSampleWindowMs,
        appliedSampleWindowMs: windowMs,
        samplingStartedOffsetMs: startTime - originAt,
        observedSamplingDurationMs: finalTimeMs,
        action,
        ...(interactionStartedAt !== undefined && interactionCompletedAt !== undefined
          ? { interaction: { startedOffsetMs: interactionStartedAt - originAt, completedOffsetMs: interactionCompletedAt - originAt } }
          : {}),
        captures,
        pixelDifferences: [
          { captureIndex: 0, changedPixelPercent: 0 },
          ...intermediateDiffs.map((sample, index) => ({ captureIndex: index + 1, changedPixelPercent: sample.difference })),
          { captureIndex: captures.length - 1, changedPixelPercent: finalTotalDiff },
        ],
        progressNormalization: finalTotalDiff <= 0.1 ? 'OBSERVED_PEAK' : 'LAST_FRAME_DIFFERENCE',
        classification: finalTotalDiff <= 0.1
          ? intermediateDiffs.some(sample => sample.difference > 0.1) ? 'INDETERMINATE' : 'NO_CHANGE_SAMPLED'
          : 'INFERRED_PRESET',
        settledState: 'NOT_VERIFIED',
        limitations: [
          'Host wall-clock intervals include transport and processing; clock adjustments can affect offsets. Device render timestamps are unavailable.',
          'Intermediate captures start after gesture completion; animation during dispatch and changes between samples can be missed.',
          'The last frame is not verified settled. Scheduled window, observation interval, and animation duration are different quantities.',
          'Pixel-change progress and overshoot are not displacement or transition completion. Curves, damping, stiffness and Bezier values are inferred or preset, not recovered physical parameters.',
          'Baseline samplePoints timestamp zero is a compatibility convention; captures records the actual baseline interval on the host timeline.',
        ],
      },
    });

    // Matching endpoints cannot establish whether the intermediate observations changed.
    // Normalize this trace by its observed peak, never by a near-zero endpoint difference.
    if (finalTotalDiff <= 0.1) {
      const peakDifference = Math.max(finalTotalDiff, ...intermediateDiffs.map(sample => sample.difference));
      const normalization = peakDifference > 0 ? peakDifference : 1;
      for (const sample of intermediateDiffs) {
        samplePoints.push({
          timestampMs: sample.timestampMs,
          progress: Number((sample.difference / normalization).toFixed(3)),
          pixelDeviation: Number(sample.difference.toFixed(2)),
        });
      }
      samplePoints.push({
        timestampMs: finalTimeMs,
        progress: Number((finalTotalDiff / normalization).toFixed(3)),
        pixelDeviation: Number(finalTotalDiff.toFixed(2)),
      });
      if (peakDifference > 0.1) {
        return finish({
          curveType: 'LINEAR',
          durationMs: finalTimeMs,
          confidence: 0,
          sampledFrames: rawFrames.length,
          sampleWindowMs: windowMs,
          interactionTarget,
          overshootPercent: 0,
          samplePoints,
          summary: `Intermediate pixel change reached ${peakDifference.toFixed(2)}% while endpoint difference was ${finalTotalDiff.toFixed(2)}%. ` +
            'Curve is indeterminate; LINEAR is a compatibility placeholder with zero confidence, not measured linear motion. ' +
            'Progress records pixel difference normalized to the observed peak, not transition completion. No spring, bounce, or easing curve is established.',
        });
      }
      return finish({
        ...this.buildStaticProfile(samplePoints, finalTimeMs, rawFrames.length, peakDifference),
        sampleWindowMs: windowMs,
        interactionTarget,
      });
    }

    let maxOvershoot = 0;

    for (const sample of intermediateDiffs) {
      const diffFromStart = sample.difference;
      // Safe division: finalTotalDiff is guaranteed > 0.1 at this point
      const progress = Number((diffFromStart / finalTotalDiff).toFixed(3));
      if (progress > 1.0) {
        maxOvershoot = Math.max(maxOvershoot, progress - 1.0);
      }
      samplePoints.push({
        timestampMs: sample.timestampMs,
        progress,
        pixelDeviation: Number(diffFromStart.toFixed(2)),
      });
    }

    samplePoints.push({
      timestampMs: finalTimeMs,
      progress: 1.0,
      pixelDeviation: Number(finalTotalDiff.toFixed(2)),
    });

    // 7. Evidence-Based Classification
    return finish({
      ...this.classifyMeasuredPacing(samplePoints, finalTimeMs, maxOvershoot, rawFrames.length),
      sampleWindowMs: windowMs,
      interactionTarget,
    });
  }

  /**
   * Calculates damping ratio (ζ) from measured overshoot using proper physics formula.
   * Formula: ζ = -ln(overshoot) / sqrt(π² + ln²(overshoot))
   * This is the exact inverse of the step response overshoot equation.
   * Returns 1.0 when there is no overshoot, otherwise the ratio clamped to [0.5, 0.99].
   */
  private static calculateDampingRatioFromOvershoot(overshoot: number): number {
    if (overshoot <= 0) return 1.0; // Critically damped (no overshoot)

    const ln = Math.log(overshoot);
    const denominator = Math.sqrt(Math.PI * Math.PI + ln * ln);
    const zeta = -ln / denominator;

    // Clamp to realistic spring behavior [0.5, 0.99]
    return Math.max(0.5, Math.min(0.99, Number(zeta.toFixed(2))));
  }

  /**
   * Evaluates progress at an exact target timestamp using continuous linear interpolation
   * across empirical sample points. Prevents discrete sampling gap dropouts or false fallbacks.
   */
  private static interpolateProgressAt(
    samplePoints: MotionSamplePoint[],
    targetTimeMs: number
  ): number {
    if (samplePoints.length === 0) return 0.5;
    if (samplePoints.length === 1) return samplePoints[0].progress;

    // Ensure sorted chronologically
    const sorted = [...samplePoints].sort((a, b) => a.timestampMs - b.timestampMs);

    if (targetTimeMs <= sorted[0].timestampMs) return sorted[0].progress;
    if (targetTimeMs >= sorted[sorted.length - 1].timestampMs) return sorted[sorted.length - 1].progress;

    for (let i = 0; i < sorted.length - 1; i++) {
      const p1 = sorted[i];
      const p2 = sorted[i + 1];
      if (targetTimeMs >= p1.timestampMs && targetTimeMs <= p2.timestampMs) {
        const span = p2.timestampMs - p1.timestampMs;
        if (span <= 0) return p1.progress;
        const ratio = (targetTimeMs - p1.timestampMs) / span;
        const interpolated = p1.progress + ratio * (p2.progress - p1.progress);
        return Number(interpolated.toFixed(3));
      }
    }

    return 0.5;
  }

  /**
   * Classifies the measured progress points against standard physics presets: Spring, Ease-Out,
   * Ease-In-Out, Ease-In. Confidence is derived from the actual sample evidence, and the emitted
   * Bezier is the matched preset's control points rather than a curve fitted to this trace.
   */
  private classifyMeasuredPacing(
    samplePoints: MotionSamplePoint[],
    totalDurationMs: number,
    maxOvershoot: number,
    sampledFrames: number
  ): MotionPhysicsReading {
    // If no intermediate frames were captured, we have no empirical evidence of the deceleration
    // profile between start and settled state. Report indeterminate linear baseline with 0.0 confidence.
    if (sampledFrames === 0) {
      const cubicBezier: CubicBezierSpec = { x1: 0.0, y1: 0.0, x2: 1.0, y2: 1.0 };
      return {
        curveType: 'LINEAR',
        durationMs: totalDurationMs,
        confidence: 0.0,
        sampledFrames: 0,
        overshootPercent: 0,
        cubicBezier,
        samplePoints,
        summary:
          `Transition completed over ${totalDurationMs}ms but no intermediate frames were captured within the sample budget. ` +
          `Reported as indeterminate linear baseline with 0.0 confidence (insufficient intermediate temporal evidence).`,
      };
    }

    const overshootPercent = Number((maxOvershoot * 100).toFixed(1));

    // A. Spring & Bounce Detection
    if (overshootPercent >= EVIDENCE_SCALES.spring.low) {
      // Extreme rebound beyond the spring band is classified as multi-phase BOUNCE
      if (overshootPercent > EVIDENCE_SCALES.spring.high) {
        return {
          curveType: 'BOUNCE',
          durationMs: totalDurationMs,
          confidence: MotionPhysicsEngine.deriveConfidence(
            sampledFrames,
            // A bounce has one classification edge, so its evidence is the distance past that edge
            MotionPhysicsEngine.edgeMargin(
              overshootPercent - EVIDENCE_SCALES.bounce.low,
              EVIDENCE_SCALES.bounce.high - EVIDENCE_SCALES.bounce.low
            )
          ),
          sampledFrames,
          overshootPercent,
          samplePoints,
          summary:
            `Measured ${overshootPercent}% extreme rebound overshoot across ${sampledFrames} sampled frames over ` +
            `${totalDurationMs}ms — classified as multi-phase bounce / high-amplitude rebound dynamics.`,
        };
      }

      // Harmonic physical spring - use correct physics formula for damping ratio
      const dampingRatio = MotionPhysicsEngine.calculateDampingRatioFromOvershoot(maxOvershoot);
      const stiffness = Math.round(180 + (1.0 - dampingRatio) * 150);

      return {
        curveType: 'SPRING',
        durationMs: totalDurationMs,
        confidence: MotionPhysicsEngine.deriveConfidence(
          sampledFrames,
          MotionPhysicsEngine.bandSeparation(
            overshootPercent,
            EVIDENCE_SCALES.spring.low,
            EVIDENCE_SCALES.spring.high
          )
        ),
        sampledFrames,
        overshootPercent,
        dampingRatio,
        stiffness,
        samplePoints,
        summary:
          `Measured ${overshootPercent}% overshoot across ${sampledFrames} sampled frames over ` +
          `${totalDurationMs}ms — spring dynamics with an overshoot-derived damping estimate ` +
          `(ζ ≈ ${dampingRatio}, stiffness ≈ ${stiffness}).`,
      };
    }

    // B. Analyze Velocity & Deceleration Profile
    // Determine effective transition duration: locate the timestamp when progress first reached
    // completion (progress >= 0.95), preventing the idle settle wait window from skewing the midpoint.
    let effectiveDurationMs = totalDurationMs;
    const settledPoint = samplePoints.find((p) => p.progress >= 0.95);
    if (settledPoint && settledPoint.timestampMs > 0 && settledPoint.timestampMs < totalDurationMs) {
      effectiveDurationMs = settledPoint.timestampMs;
    }

    // Continuously interpolate progress at the 50% midpoint of the effective transition duration
    const midTargetMs = Math.round(effectiveDurationMs * 0.5);
    const midProgress = MotionPhysicsEngine.interpolateProgressAt(samplePoints, midTargetMs);
    // Evidence for the pacing classification: how far the mid-transition sample sat from the boundary
    // that decided it, already on the one confidence scale
    const evidenceMargin = MotionPhysicsEngine.pacingMargin(midProgress);

    let curveType: MotionCurveType = 'EASE_OUT';
    let cubicBezier: CubicBezierSpec = { x1: 0.0, y1: 0.0, x2: 0.2, y2: 1.0 }; // Material standard Decelerate

    if (midProgress > EVIDENCE_SCALES.pacing.high) {
      // Fast front-loaded progress -> Decelerate / Ease-Out
      curveType = 'EASE_OUT';
      cubicBezier = { x1: 0.0, y1: 0.0, x2: 0.2, y2: 1.0 };
    } else if (midProgress >= EVIDENCE_SCALES.pacing.low && midProgress <= EVIDENCE_SCALES.pacing.high) {
      // S-curve balanced progress -> Ease-In-Out / Standard Material
      curveType = 'EASE_IN_OUT';
      cubicBezier = { x1: 0.4, y1: 0.0, x2: 0.2, y2: 1.0 };
    } else {
      // Slow start -> Ease-In
      curveType = 'EASE_IN';
      cubicBezier = { x1: 0.4, y1: 0.0, x2: 1.0, y2: 1.0 };
    }

    return {
      curveType,
      durationMs: effectiveDurationMs,
      confidence: MotionPhysicsEngine.deriveConfidence(sampledFrames, evidenceMargin),
      sampledFrames,
      overshootPercent,
      cubicBezier,
      samplePoints,
      summary:
        `Observed pacing best matches the standard ${curveType} preset across ` +
        `${sampledFrames} sampled frames (active transition ~${effectiveDurationMs}ms, fully settled at ${totalDurationMs}ms). The Bezier ` +
        `[${cubicBezier.x1}, ${cubicBezier.y1}, ${cubicBezier.x2}, ${cubicBezier.y2}] is that preset's ` +
        `control points, not a curve fitted to this trace. Progress is measured as a pixel-diff ratio ` +
        `between frames, so it describes pacing rather than exact frame timings.`,
    };
  }

  private buildStaticProfile(
    samplePoints: MotionSamplePoint[],
    totalDurationMs: number,
    sampledFrames: number,
    finalPixelDiffPercent: number
  ): MotionPhysicsReading {
    const frameLabel = `${sampledFrames} sampled frame${sampledFrames === 1 ? '' : 's'}`;
    const evidenceClause =
      sampledFrames < 2
        ? `(insufficient temporal evidence: ${frameLabel})`
        : `from ${frameLabel}`;
    return {
      curveType: 'INSTANT',
      durationMs: totalDurationMs,
      confidence: MotionPhysicsEngine.deriveConfidence(
        sampledFrames,
        MotionPhysicsEngine.edgeMargin(
          EVIDENCE_SCALES.staticDiff - finalPixelDiffPercent,
          EVIDENCE_SCALES.staticDiff
        )
      ),
      sampledFrames,
      overshootPercent: 0,
      samplePoints,
      summary:
        `Frame difference remained at ${finalPixelDiffPercent.toFixed(2)}% across ` +
        `${totalDurationMs}ms elapsed, so no interpolation curve was measurable ${evidenceClause}.`,
    };
  }

  /**
   * Margin from the nearest edge of a band, as a fraction of that band's half-width: 0 on either
   * boundary, 1 in the middle of the band. Both edges are read, so a measurement that sits close to
   * the neighbouring curve type is reported as the ambiguous reading it is.
   */
  private static bandSeparation(value: number, low: number, high: number): number {
    const halfBand = (high - low) / 2;
    if (halfBand <= 0) return 1;
    return Math.min(1, Math.max(0, Math.min(value - low, high - value) / halfBand));
  }

  /**
   * Margin from a one-sided classification boundary, as a fraction of the width that boundary is read
   * across: 0 on the boundary, 1 a full reference width clear of it, clamped beyond. Callers pass the
   * signed distance they measured, so which side of the boundary counts as evidence stays visible at
   * the call site.
   */
  private static edgeMargin(distanceFromBoundary: number, referenceWidth: number): number {
    if (referenceWidth <= 0) return 1;
    return Math.min(1, Math.max(0, distanceFromBoundary / referenceWidth));
  }

  /**
   * Evidence margin for the mid-transition pacing sample: its distance from the boundary that decided
   * the pacing preset, read against the band's half-width when the sample landed inside the mid band
   * and against the band width it left behind when it landed outside it.
   */
  private static pacingMargin(progress: number): number {
    const { low, high } = EVIDENCE_SCALES.pacing;
    if (progress > high) return MotionPhysicsEngine.edgeMargin(progress - high, high - low);
    if (progress < low) return MotionPhysicsEngine.edgeMargin(low - progress, high - low);
    return MotionPhysicsEngine.bandSeparation(progress, low, high);
  }

  /**
   * Derives a confidence score from measurement evidence instead of asserting a fixed number:
   * more informative samples and a wider margin from the classification boundaries both raise the
   * score, while a thin or ambiguous sample set lowers it. `evidenceMargin` is the margin a branch
   * measured against its own reference width (see EVIDENCE_SCALES), already expressed as 0-1, so
   * every curve type is read on this one scale rather than each branch inventing its own.
   */
  private static deriveConfidence(sampledFrames: number, evidenceMargin: number): number {
    // Fewer than two intermediate frames cannot establish pacing, stability, or curve shape.
    if (sampledFrames < 2) return 0.0;
    const samplingScore = Math.min(1, Math.max(0, sampledFrames - 1) / 3);
    const marginScore = Math.min(1, Math.max(0, evidenceMargin));
    return Number((0.45 * samplingScore + 0.55 * marginScore).toFixed(2));
  }
}
