import type { PNG } from 'pngjs';

export interface DownscaleOptions {
  /** Scaling factor between 0.05 and 1.0 (e.g. 0.5 for 50% scale) */
  scale?: number;
  /** Maximum width or height in pixels; preserves aspect ratio */
  maxDimension?: number;
  /** Integer divisor factor (e.g. 2 for half size); for backward compatibility */
  factor?: number;
}

export interface CapturedFrame {
  /** Raw binary PNG buffer */
  buffer: Buffer;
  /** Base64-encoded string representation (ready for multimodal AI) */
  base64: string;
  /** Width in pixels parsed from PNG IHDR chunk (or downscaled width) */
  width: number;
  /** Height in pixels parsed from PNG IHDR chunk (or downscaled height) */
  height: number;
  /** Original physical display width before downscaling; present only when the frame was resampled */
  originalWidth?: number;
  /** Original physical display height before downscaling; present only when the frame was resampled */
  originalHeight?: number;
  /**
   * Downscale factor the resampler actually sampled with, exact and never rounded (a 0.375 request
   * reads 0.375; a maxDimension bound reads the ratio it derived, e.g. 0.4444444444444444 for 1280
   * on a 2880 px edge). Always present: a frame that was not resampled reports 1.0, and only that
   * unsampled frame carries no originalWidth or originalHeight.
   */
  scale: number;
  /** Screen orientation determined from dimensions */
  orientation: 'portrait' | 'landscape';
  /** Aspect ratio of the frame (width / height, rounded to 2 decimal places) */
  aspectRatio: number;
  /** Total payload size in bytes */
  byteLength: number;
  /** Time taken to capture from device in milliseconds */
  latencyMs: number;
  /** Host time after frame processing; not a device render timestamp. */
  timestamp: number;
  /** Host start of the successful raw capture request; excludes any failed attempt. */
  captureStartedAt?: number;
  /** Host completion of the successful raw capture response, before PNG processing. */
  captureCompletedAt?: number;
  /** Whether the frame is detected as completely blank/black (e.g. FLAG_SECURE window or display off) */
  isBlank?: boolean;
}

export interface CaptureOptions {
  /** Optional target device serial */
  serial?: string;
  /** If true, checks whether the captured frame contains purely blank/black pixels */
  checkBlank?: boolean;
  /** Optional downscale ratio (between 0.05 and 1.0, e.g. 0.5 for 50% scale) */
  scale?: number;
  /** Optional maximum dimension in pixels (e.g. 1280); preserves aspect ratio */
  maxDimension?: number;
  /** If true, skips Base64 serialization on full frame to optimize memory/CPU when only binary buffer is needed (e.g. for ROI crop) */
  skipBase64?: boolean;
}

export interface RegionCaptureOptions {
  /** Optional target device serial */
  serial?: string;
  /** X coordinate of top-left corner */
  x: number;
  /** Y coordinate of top-left corner */
  y: number;
  /** Width of the target region in pixels */
  width: number;
  /** Height of the target region in pixels */
  height: number;
  /** Optional pre-captured frame (PNG or Buffer) to avoid redundant device screencap round-trips */
  sourceFrame?: PNG | Buffer;
}

export interface CroppedFrame {
  /** Raw binary PNG buffer of cropped area */
  buffer: Buffer;
  /** Base64-encoded string representation */
  base64: string;
  /** Width of cropped region in pixels */
  width: number;
  /** Height of cropped region in pixels */
  height: number;
  /** Aspect ratio of cropped region (width / height, rounded to 2 decimal places) */
  aspectRatio: number;
  /** Crop bounding box used */
  region: { x: number; y: number; width: number; height: number };
  /** Payload size in bytes */
  byteLength: number;
  /** Latency in milliseconds */
  latencyMs: number;
  /** Timestamp */
  timestamp: number;
  /** Total physical screen width before cropping */
  screenWidth?: number;
  /** Total physical screen height before cropping */
  screenHeight?: number;
  /** Parsed PNGjs object to allow zero-copy direct comparison without re-decoding */
  png?: PNG;
}

export interface TouchFeedbackResult {
  /** Whether visual feedback/ripple/state change was registered at touch site */
  feedbackDetected: boolean;
  /** Percentage of pixels changed in touch micro-region (0.0 to 100.0) */
  diffPercent: number;
  /** Absolute coordinates touched */
  coordinate: { x: number; y: number };
  /** Pre-tap micro-crop (Base64) */
  preBase64: string;
  /** Post-tap micro-crop capturing ripple / feedback (Base64) */
  postBase64: string;
  /** Latency in milliseconds */
  latencyMs: number;
}

export interface MotionKeyframe {
  /** Stage of the animation / transition ('start' | 'mid' | 'settled') */
  stage: 'start' | 'mid' | 'settled';
  /** Frame offset relative to start in ms */
  offsetMs: number;
  /** Downscaled Base64 image */
  base64: string;
  /** Frame dimensions */
  width: number;
  height: number;
}

export interface MotionReelResult {
  /** Total sequence duration in ms */
  totalDurationMs: number;
  /** Captured motion keyframes */
  keyframes: MotionKeyframe[];
  /** Average frame capture latency */
  avgLatencyMs: number;
}

export interface MotionReelOptions {
  /** Target device serial */
  serial?: string;
  /**
   * Intended pause target between the three frames (default 450ms, accepted 100..5000ms).
   * The engine pauses `durationMs / 2` between captures only when a capture costs less than
   * that pause, so a short window is reachable only on a fast transport: on a wireless link a
   * full-resolution capture costs seconds, the pause stays at zero, and the spacing is the
   * capture cost itself. `MotionReelResult.totalDurationMs` and each keyframe's `offsetMs`
   * report the spacing actually achieved, and those measured offsets are authoritative.
   */
  durationMs?: number;
  /** Downscale factor (default: 2, e.g. 2880x1800 -> 1440x900) */
  downscaleFactor?: number;
}

export interface UnlabeledIcon {
  /** Sequential index */
  index: number;
  /** Tap center point */
  center: { x: number; y: number };
  /** Exact element bounds */
  bounds: { left: number; top: number; right: number; bottom: number };
  /** Android widget class name (e.g. android.widget.ImageView) */
  className: string;
  /** Resource-id if present */
  resourceId?: string;
  /** Micro-crop PNG base64 */
  base64: string;
  /** Micro-crop dimensions */
  width: number;
  height: number;
}

export interface VisualIconInspectionResult {
  /** Total unlabeled clickable elements identified */
  totalFound: number;
  /** List of extracted icon crops */
  icons: UnlabeledIcon[];
  /** Latency in milliseconds */
  latencyMs: number;
}

export interface LayoutShiftItem {
  /** Label, text, or resource-id of the shifted element */
  label: string;
  /** Initial center coordinates */
  from: { x: number; y: number };
  /** Displaced center coordinates */
  to: { x: number; y: number };
  /** Absolute shift distance in pixels */
  shiftPx: number;
  /** Primary shift direction */
  direction: 'down' | 'up' | 'left' | 'right';
}

export interface LayoutShiftResult {
  /** Whether any significant layout shift / jumping was detected */
  hasLayoutShift: boolean;
  /** Maximum shift distance observed on any single element in px */
  maxShiftPx: number;
  /** Number of shifted interactive/visible elements */
  shiftedCount: number;
  /** Risk classification for accidental clicks */
  risk: 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE';
  /** List of shifted items */
  shifts: LayoutShiftItem[];
  /** Sampling duration in ms */
  sampleWindowMs: number;
  /** Detection modality used: structural XML hierarchy or optical framebuffer fallback */
  detectionMode?: 'SEMANTIC_HIERARCHY' | 'OPTICAL_CANVAS';
  /** Optical pixel deviation percentage if optical analysis was performed */
  pixelDiffPercent?: number;
}

export interface ScrollHorizonContainer {
  /** Sequential index */
  index: number;
  /** Android widget class name */
  className: string;
  /** Resource-id if present */
  resourceId?: string;
  /** Bounding box of the scrollable container */
  bounds: { left: number; top: number; right: number; bottom: number };
  /** Center point */
  center: { x: number; y: number };
  /** Primary scrolling axis */
  orientation: 'vertical' | 'horizontal';
  /** Approximate number of visible child items currently inside this container */
  childCount: number;
  /** Actionable touch suggestion to reveal unseen items */
  suggestedAction: string;
}

export interface ScrollHorizonResult {
  /** Whether any scrollable container is present on screen */
  hasScrollableContent: boolean;
  /** Number of detected scrollable containers */
  totalContainers: number;
  /** List of scrollable containers */
  containers: ScrollHorizonContainer[];
}

export type MotionCurveType =
  | 'SPRING'
  | 'EASE_OUT'
  | 'EASE_IN_OUT'
  | 'EASE_IN'
  | 'BOUNCE'
  | 'LINEAR'
  | 'INSTANT';

export interface MotionSamplePoint {
  timestampMs: number;
  progress: number;
  /** Percentage of changed pixels relative to the baseline frame, not displacement in pixels; absent when unavailable. */
  pixelDeviation?: number;
}

export interface CubicBezierSpec {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Host-side collection evidence; no device render timestamps or physical displacement are measured. */
export interface MotionTemporalEvidence {
  clock: 'HOST_WALL_CLOCK_MS';
  originAt: number;
  requestedSampleWindowMs: number;
  appliedSampleWindowMs: number;
  samplingStartedOffsetMs: number;
  observedSamplingDurationMs: number;
  action: 'tap' | 'swipe' | 'none';
  interaction?: { startedOffsetMs: number; completedOffsetMs: number };
  captures: Array<{
    stage: 'BASELINE' | 'INTERMEDIATE' | 'LAST';
    requestStartedOffsetMs: number;
    responseCompletedOffsetMs: number;
    rawCaptureStartedOffsetMs?: number;
    rawCaptureCompletedOffsetMs?: number;
  }>;
  pixelDifferences: Array<{ captureIndex: number; changedPixelPercent: number }>;
  progressNormalization: 'OBSERVED_PEAK' | 'LAST_FRAME_DIFFERENCE';
  classification: 'INFERRED_PRESET' | 'INDETERMINATE' | 'NO_CHANGE_SAMPLED';
  settledState: 'NOT_VERIFIED';
  limitations: string[];
}

export interface MotionPhysicsProfile {
  curveType: MotionCurveType;
  durationMs: number;
  /**
   * Confidence in the classification, 0-1, derived from measurement evidence rather than asserted:
   * the number of intermediate frames sampled, and how far the measurement sat from the boundary of
   * the curve type it matched, as a fraction of that type's own evidence reference. Every curve type
   * is read on this one scale, so a value approaching 1 means the pacing sat well clear of the
   * neighbouring classification, while a value near 0.45 means it was measured at that boundary.
   */
  confidence: number;
  /** Number of intermediate frames actually compared inside the sampling window */
  sampledFrames: number;
  /** Applied scheduling window after clamping; capture latency can extend the actual observation. */
  sampleWindowMs: number;
  /** Element that was actually interacted with, as reported by the live UI hierarchy (absent when no action was requested) */
  interactionTarget?: string;
  overshootPercent: number;
  dampingRatio?: number;
  stiffness?: number;
  cubicBezier?: CubicBezierSpec;
  samplePoints: MotionSamplePoint[];
  summary: string;
  /** Absent for legacy profiles; absence must not establish capture timing or settling. */
  temporalEvidence?: MotionTemporalEvidence;
}

export interface MotionPhysicsOptions {
  targetText?: string;
  targetDesc?: string;
  targetResourceId?: string;
  x?: number;
  y?: number;
  action?: 'tap' | 'swipe' | 'none';
  swipeDirection?: 'up' | 'down' | 'left' | 'right';
  /** Sampling window in ms; clamped to the engine's 250-1500ms bounds, and the window actually applied is reported in the profile */
  sampleWindowMs?: number;
  serial?: string;
}


