import { AdbBridge, SHELL_V2_UNAVAILABLE_MESSAGE, createAbortError, dominantPackageOf, isAbortError } from '../device/adb-bridge.js';
import type { DeviceResolution, RefreshRateInfo } from '../types/device.js';
import type {
  Point,
  GestureResult,
  TouchEngineOptions,
  FlickOptions,
  UiNodeQuery,
  UiNodeMatch,
  CurvedSwipeOptions,
  PinchOptions,
  TextInputOptions,
  TextInputResult,
  ClipboardClearStatus,
  ClipboardCleanupDetail,
  PasteVerificationStatus,
} from '../types/gesture.js';
import {
  applyHumanJitter,
  calculateDistance,
  calculateNaturalSwipeDuration,
  calculateFlickDestination,
  generateCurvedTrajectory,
  calculatePinchCoordinates,
  calculateCalibratedFlickDuration,
} from './gesture-math.js';
import {
  prepareAdbTextInput,
  escapeLineForAdb,
} from './input-sanitizer.js';
import {
  ClipboardHelper,
  ClipboardHelperError,
  type CleanRoomDexArtifact,
} from './clipboard-helper.js';
import { PinchHelper } from './pinch-helper.js';
import { UiNodeFinder } from './ui-node-finder.js';

const VERIFY_EMPTY_RETRY_DELAY_MS = 250;
const VERIFY_TOTAL_CAP_MS = 1500;

export type TextInputErrorCode =
  | 'INPUT_VERIFICATION_FAILED'
  | 'PASTE_FAILED'
  | 'AMBIGUOUS_SET'
  | 'CLIPBOARD_HELPER_FAILED';

/**
 * Typed, content-free error thrown by TouchEngine.inputText() after any applicable
 * nonce-guarded cleanup, preserving paste-verification and cleanup diagnostics.
 */
export class TextInputError extends Error {
  readonly code: TextInputErrorCode;
  readonly pasteVerification?: PasteVerificationStatus;
  readonly clipboardCleanup?: ClipboardClearStatus;
  readonly clipboardCleanupDetail?: ClipboardCleanupDetail;

  constructor(
    code: TextInputErrorCode,
    message: string,
    diagnostics?: {
      pasteVerification?: PasteVerificationStatus;
      clipboardCleanup?: ClipboardClearStatus;
      clipboardCleanupDetail?: ClipboardCleanupDetail;
    }
  ) {
    super(message);
    this.name = 'TextInputError';
    this.code = code;
    this.pasteVerification = diagnostics?.pasteVerification;
    this.clipboardCleanup = diagnostics?.clipboardCleanup;
    this.clipboardCleanupDetail = diagnostics?.clipboardCleanupDetail;
  }
}

/**
 * Types a multiline payload one line at a time, pressing ENTER between lines so the device receives
 * the line breaks the caller asked for. Each line is escaped for the ADB shell.
 */
async function typeLinesWithEnter(bridge: AdbBridge, serial: string, lines: string[]): Promise<void> {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 0) {
      const escaped = escapeLineForAdb(line);
      await bridge.executeShell(serial, `input text '${escaped}'`, undefined, true);
    }
    // Press ENTER (keyevent 66) between multiline items
    if (i < lines.length - 1) {
      await bridge.executeShell(serial, 'input keyevent 66');
    }
  }
}

// ===== Touch Engine Configuration Constants =====
/** Device resolution cache time-to-live in milliseconds */
const RESOLUTION_CACHE_TTL_MS = 5000;

/** Android keycode for moving cursor to end of text field */
const KEYCODE_MOVE_END = 123;

/** Android keycode for backspace/delete key */
const KEYCODE_DEL = 67;

/** Fallback keystroke count when focused field length cannot be inspected (legacy safety sweep) */
const CLEAR_FALLBACK_KEYSTROKES = 30;

/** Maximum delete keyevents per single shell command (prevents command line overflow) */
const MAX_DELETE_KEYS_PER_COMMAND = 200;

/** Default long press duration in milliseconds */
const DEFAULT_LONG_PRESS_DURATION_MS = 600;

/** Minimum long press duration in milliseconds (Android's ViewConfiguration.getLongPressTimeout is typically 350-500ms) */
const MIN_LONG_PRESS_DURATION_MS = 350;

/** Maximum long press duration in milliseconds */
const MAX_LONG_PRESS_DURATION_MS = 5000;

export class TouchEngine {
  private bridge: AdbBridge;
  private defaultSerial?: string;
  private cachedResolution?: DeviceResolution;
  private cachedResolutionSerial?: string;
  private resolutionCachedAt: number = 0;
  private defaultSwipeDurationMs?: number;
  private defaultLongPressDurationMs: number;

  constructor(bridge?: AdbBridge, options: TouchEngineOptions = {}) {
    this.bridge = bridge || new AdbBridge();
    this.defaultSerial = options.serial;
    this.defaultSwipeDurationMs = options.defaultSwipeDurationMs;
    this.defaultLongPressDurationMs = options.defaultLongPressDurationMs || DEFAULT_LONG_PRESS_DURATION_MS;
  }

  /**
   * Resolves the active device serial through the bridge's shared cache,
   * falling back to the engine-level default serial.
   */
  private async ensureSerial(targetSerial?: string): Promise<string> {
    return this.bridge.resolveActiveSerial(targetSerial ?? this.defaultSerial);
  }

  /**
   * Dispatches a single native touch gesture (ACTION_DOWN -> optional move -> ACTION_UP)
   * inside one atomic ADB shell invocation, honouring the exact requested contact duration.
   *
   * Keeping DOWN and UP inside a single command is deliberate: splitting them across two shell
   * round-trips would stretch the real contact time to the ADB round-trip latency and could
   * strand the device in a pressed state if the trailing UP command were ever lost.
   */
  private async dispatchTouchGesture(
    serial: string,
    from: Point,
    to: Point,
    durationMs: number
  ): Promise<void> {
    this.bridge.invalidateHierarchyCache(serial);
    await this.bridge.executeShell(
      serial,
      `input swipe ${from.x} ${from.y} ${to.x} ${to.y} ${durationMs}`
    );
  }

  /**
   * Gets and caches the physical screen resolution with orientation TTL
   */
  async getResolution(forceRefresh: boolean = false, targetSerial?: string): Promise<DeviceResolution> {
    const serial = await this.ensureSerial(targetSerial);
    const now = Date.now();

    if (
      !forceRefresh &&
      this.cachedResolution &&
      this.cachedResolutionSerial === serial &&
      now - this.resolutionCachedAt < RESOLUTION_CACHE_TTL_MS
    ) {
      return this.cachedResolution;
    }

    const res = await this.bridge.getResolution(serial);
    if (!res) {
      throw new Error(`Unable to determine screen resolution for device ${serial}`);
    }
    this.cachedResolution = res;
    this.cachedResolutionSerial = serial;
    this.resolutionCachedAt = now;
    return res;
  }

  /**
   * Reads active display refresh rate info in Hz with fallback disclosure.
   */
  async getDisplayRefreshRateInfo(serial?: string): Promise<RefreshRateInfo> {
    const activeSerial = await this.ensureSerial(serial);
    try {
      return await this.bridge.getDisplayRefreshRateInfo(activeSerial);
    } catch {
      return { rate: 60, isFallback: true };
    }
  }

  /**
   * Reads active display refresh rate in Hz for target device (defaults to 60Hz if not reported)
   */
  async getDisplayRefreshRate(serial?: string): Promise<number> {
    const info = await this.getDisplayRefreshRateInfo(serial);
    return info.rate;
  }

  /**
   * Translates coordinates. Supports both normalized (0.0 to 1.0) and absolute pixel coordinates.
   * Handles mixed dimensions and floating-point imprecision safely without cross-screen jumps.
   */
  async normalizePoint(x: number, y: number, targetSerial?: string): Promise<Point> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error(`Coordinates must be valid finite numbers (received x: ${x}, y: ${y})`);
    }
    if (x < 0 || y < 0) {
      throw new Error(
        `Coordinates cannot be negative: received x=${x}, y=${y}. Use absolute pixels (>= 0) or normalized ratios in [0.0, 1.0].`
      );
    }

    let res = await this.getResolution(false, targetSerial);

    // If coordinate exceeds current cached resolution bounds, force-refresh immediately
    // in case orientation changed between portrait and landscape (e.g. tablet rotated).
    if ((x > 1.0 && x >= res.width) || (y > 1.0 && y >= res.height)) {
      res = await this.getResolution(true, targetSerial);
    }

    // Determine coordinate space:
    // If either coordinate is > 1.001, the pair operates in absolute pixel space:
    // integer edge coordinates (e.g. x=1, y=500 or x=500, y=1) remain absolute pixels.
    // However, strict fractional values (0 < val < 1.0) are always normalized ratios.
    const isAbsoluteContext = x > 1.001 || y > 1.001;

    const resolveCoord = (val: number, dimensionSize: number): number => {
      // 1. Strict fractional float in (0, 1) is always a normalized ratio
      if (val > 0.0 && val < 1.0) {
        return Math.round(val * dimensionSize);
      }
      // 2. In normalized context (both <= 1.001), 1.0 (with slight float margin) is 100% of dimension
      if (!isAbsoluteContext && val >= 0.0 && val <= 1.001) {
        return Math.round(Math.min(1.0, val) * dimensionSize);
      }
      // 3. In absolute context or >= 1.0, treat as absolute pixel
      return Math.round(val);
    };

    let absX = resolveCoord(x, res.width);
    let absY = resolveCoord(y, res.height);

    // Clamp coordinates safely within screen bounds
    absX = Math.max(0, Math.min(res.width - 1, absX));
    absY = Math.max(0, Math.min(res.height - 1, absY));

    return { x: absX, y: absY };
  }

  /**
   * Dispatches an intuitive, natural tap with human touch duration and sub-pixel jitter
   */
  async tap(
    x: number,
    y: number,
    durationMs: number = 65,
    serial?: string
  ): Promise<GestureResult> {
    const start = Date.now();
    const activeSerial = await this.ensureSerial(serial);
    const res = await this.getResolution(false, activeSerial);
    const rawTarget = await this.normalizePoint(x, y, activeSerial);
    const target = applyHumanJitter(rawTarget, 1, res);
    const touchTime = Math.max(30, Math.min(durationMs, 300));

    // Zero-distance touch gesture: ACTION_DOWN, dwell for touchTime, then ACTION_UP.
    // The pointer never moves (0px stays far inside Android's ~8px touch slop) and the dwell
    // stays below the ~500ms long-press timeout, so this registers as a genuine tap whose
    // contact duration is exactly the requested value across Compose, Flutter, and native views.
    await this.dispatchTouchGesture(activeSerial, target, target, touchTime);
    const totalMs = Date.now() - start;


    return {
      success: true,
      action: 'tap',
      durationMs: totalMs,
      target,
      details: `Natural tap at (${target.x}, ${target.y}) [${touchTime}ms contact, total ${totalMs}ms]`,
    };
  }

  /**
   * Dispatches a tactile long-press (press and hold) with natural fingertip micro-drift
   */
  async pressAndHold(
    x: number,
    y: number,
    durationMs?: number,
    serial?: string
  ): Promise<GestureResult> {
    const start = Date.now();
    const activeSerial = await this.ensureSerial(serial);
    const res = await this.getResolution(false, activeSerial);
    const rawTarget = await this.normalizePoint(x, y, activeSerial);
    const target = rawTarget;
    const requestedHold = durationMs || this.defaultLongPressDurationMs;
    const holdTime = Math.max(
      MIN_LONG_PRESS_DURATION_MS,
      Math.min(requestedHold, MAX_LONG_PRESS_DURATION_MS)
    );

    // Natural fingertip micro-drift (within Android 8px touch-slop boundary)
    const drift = applyHumanJitter(target, 1, res);

    await this.dispatchTouchGesture(activeSerial, target, drift, holdTime);
    const totalMs = Date.now() - start;

    const clampNote =
      requestedHold > MAX_LONG_PRESS_DURATION_MS
        ? ` [Clamped from ${requestedHold}ms to maximum ${MAX_LONG_PRESS_DURATION_MS}ms]`
        : requestedHold < MIN_LONG_PRESS_DURATION_MS
          ? ` [Clamped from ${requestedHold}ms to minimum ${MIN_LONG_PRESS_DURATION_MS}ms]`
          : '';

    return {
      success: true,
      action: 'press',
      durationMs: totalMs,
      target,
      details: `Long-pressed at (${target.x}, ${target.y}) for ${holdTime}ms (Total: ${totalMs}ms)${clampNote}`,
    };
  }

  /**
   * Dispatches a smooth swipe, drag, or scroll gesture with dynamic velocity-based duration
   */
  async swipe(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    durationMs?: number,
    serial?: string
  ): Promise<GestureResult> {
    const start = Date.now();
    const activeSerial = await this.ensureSerial(serial);
    const from = await this.normalizePoint(x1, y1, activeSerial);
    const to = await this.normalizePoint(x2, y2, activeSerial);

    const distancePx = calculateDistance(from, to);
    const refreshRate = await this.getDisplayRefreshRate(activeSerial);
    const swipeTime = calculateNaturalSwipeDuration(distancePx, durationMs || this.defaultSwipeDurationMs, refreshRate);

    await this.dispatchTouchGesture(activeSerial, from, to, swipeTime);
    const totalMs = Date.now() - start;
    const velocity = distancePx > 0 ? (distancePx / swipeTime).toFixed(2) : '0';

    return {
      success: true,
      action: 'swipe',
      durationMs: totalMs,
      target: { from, to },
      details: `Swiped from (${from.x}, ${from.y}) to (${to.x}, ${to.y}) [${Math.round(distancePx)}px, ${swipeTime}ms, ~${velocity} px/ms]`,
    };
  }

  /**
   * Dispatches a non-linear human curved swipe along a Cubic Bezier trajectory.
   * Simulates genuine thumb or finger arc gestures with natural acceleration/deceleration.
   */
  async swipeCurve(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    options: CurvedSwipeOptions = {},
    serial?: string
  ): Promise<GestureResult & { waypoints: Point[] }> {
    const start = Date.now();
    const activeSerial = await this.ensureSerial(serial ?? options.serial);
    const res = await this.getResolution(false, activeSerial);

    const from = await this.normalizePoint(x1, y1, activeSerial);
    const to = await this.normalizePoint(x2, y2, activeSerial);

    let cp1: Point | undefined;
    let cp2: Point | undefined;
    if (options.controlPoint1) {
      cp1 = await this.normalizePoint(options.controlPoint1.x, options.controlPoint1.y, activeSerial);
    }
    if (options.controlPoint2) {
      cp2 = await this.normalizePoint(options.controlPoint2.x, options.controlPoint2.y, activeSerial);
    }

    const waypoints = generateCurvedTrajectory(
      from,
      to,
      {
        controlPoint1: cp1,
        controlPoint2: cp2,
        arcFactor: options.arcFactor,
        steps: options.steps,
        easing: 'ease-out',
      },
      res
    );


    const distancePx = calculateDistance(from, to);
    const refreshRate = await this.getDisplayRefreshRate(activeSerial);
    const swipeTime = calculateNaturalSwipeDuration(distancePx, options.durationMs || this.defaultSwipeDurationMs, refreshRate);

    // Try native atomic motionevent dispatch first
    let dispatchedViaMotionEvent = false;
    if (waypoints.length >= 2) {
      try {
        const commands: string[] = [];
        const segmentCount = waypoints.length - 1;
        const segmentDurationMs = segmentCount > 0 ? swipeTime / segmentCount : 0;
        const sleepSec = parseFloat((segmentDurationMs / 1000).toFixed(3));

        commands.push(`input motionevent DOWN ${waypoints[0].x} ${waypoints[0].y}`);
        for (let i = 1; i < waypoints.length - 1; i++) {
          if (segmentDurationMs >= 10) {
            commands.push(`sleep ${sleepSec}`);
          }
          commands.push(`input motionevent MOVE ${waypoints[i].x} ${waypoints[i].y}`);
        }
        if (segmentDurationMs >= 10) {
          commands.push(`sleep ${sleepSec}`);
        }
        const last = waypoints[waypoints.length - 1];
        commands.push(`input motionevent UP ${last.x} ${last.y}`);

        this.bridge.invalidateHierarchyCache(activeSerial);
        const out = await this.bridge.executeShell(activeSerial, commands.join('; '));
        dispatchedViaMotionEvent = !out.includes('Error:') && !out.includes('Unknown command');
      } catch {
        // Fallback on older devices or configurations without motionevent support
        dispatchedViaMotionEvent = false;
      }
    }

    if (!dispatchedViaMotionEvent) {
      await this.dispatchTouchGesture(activeSerial, from, to, swipeTime);
    }

    const totalMs = Date.now() - start;
    const arcText = options.arcFactor !== undefined ? ` (arc: ${options.arcFactor})` : '';
    const details = `Curved Bezier swipe from (${from.x}, ${from.y}) to (${to.x}, ${to.y})${arcText} [${waypoints.length} waypoints, ${Math.round(distancePx)}px, ${totalMs}ms]`;

    return {
      success: true,
      action: 'curved_swipe',
      durationMs: totalMs,
      target: { from, to },
      waypoints,
      details,
    };
  }

  /**
   * Dispatches a quick, human-like flick gesture with high-speed inertial acceleration
   */
  async flick(
    direction: 'up' | 'down' | 'left' | 'right',
    options: FlickOptions = {},
    serial?: string
  ): Promise<GestureResult> {
    const activeSerial = await this.ensureSerial(serial);
    const res = await this.getResolution(false, activeSerial);
    const start = Date.now();

    // Determine start point (custom or screen center)
    const rawX = options.startX !== undefined ? options.startX : 0.5;
    const rawY = options.startY !== undefined ? options.startY : 0.5;
    const startPoint = await this.normalizePoint(rawX, rawY, activeSerial);

    const factor =
      options.distanceFactor !== undefined && options.distanceFactor > 0
        ? Math.min(options.distanceFactor, 0.8)
        : 0.35;

    const distancePx = Math.round(
      (direction === 'up' || direction === 'down' ? res.height : res.width) * factor
    );

    const dest = calculateFlickDestination(
      startPoint,
      direction,
      distancePx,
      res.width,
      res.height
    );


    // Display refresh-rate aware inertia calibration (calibrated against 60Hz/90Hz/120Hz/144Hz)
    let refreshRate: number;
    let rateSource: 'manual' | 'measured' | 'unmeasured fallback';

    if (options.refreshRateHz !== undefined && Number.isFinite(options.refreshRateHz) && options.refreshRateHz > 0) {
      refreshRate = options.refreshRateHz;
      rateSource = 'manual';
    } else {
      const rateInfo = await this.getDisplayRefreshRateInfo(activeSerial);
      refreshRate = rateInfo.rate;
      rateSource = rateInfo.isFallback ? 'unmeasured fallback' : 'measured';
    }
    const flickDurationMs = calculateCalibratedFlickDuration(refreshRate);

    await this.dispatchTouchGesture(activeSerial, startPoint, dest, flickDurationMs);
    const totalMs = Date.now() - start;

    return {
      success: true,
      action: 'flick',
      durationMs: totalMs,
      target: { from: startPoint, to: dest },
      details: `Flick ${direction} from (${startPoint.x}, ${startPoint.y}) to (${dest.x}, ${dest.y}) [${distancePx}px in ${flickDurationMs}ms @ ${refreshRate}Hz (${rateSource})]`,
    };
  }

  /**
   * Attempts a dual-pointer pinch, falling back to parallel swipe commands.
   * Reports the dispatch mode without certifying multitouch reception or zoom outcome.
   */
  async pinch(
    direction: 'in' | 'out',
    options: PinchOptions = {},
    serial?: string
  ): Promise<GestureResult & {
    finger1: { from: Point; to: Point };
    finger2: { from: Point; to: Point };
    dispatchMode: 'dual_pointer_helper' | 'parallel_swipe_fallback';
  }> {
    if (direction !== 'in' && direction !== 'out') {
      throw new Error(`Pinch direction must be either 'in' (Zoom Out) or 'out' (Zoom In), received: '${direction}'.`);
    }

    const start = Date.now();
    const activeSerial = await this.ensureSerial(serial ?? options.serial);
    const res = await this.getResolution(false, activeSerial);

    const rawCenterX = options.centerX !== undefined ? options.centerX : 0.5;
    const rawCenterY = options.centerY !== undefined ? options.centerY : 0.5;
    const center = await this.normalizePoint(rawCenterX, rawCenterY, activeSerial);

    const minDim = Math.min(res.width, res.height);
    const defaultDistance = Math.round(minDim * 0.25);
    let distance = defaultDistance;
    if (options.distance !== undefined && Number.isFinite(options.distance) && options.distance > 0) {
      distance = options.distance <= 1.0
        ? Math.round(minDim * options.distance)
        : Math.round(options.distance);
    }

    const coords = calculatePinchCoordinates(
      center,
      direction,
      {
        distance,
        angleDegrees: options.angleDegrees,
        durationMs: options.durationMs,
      },
      res
    );

    // Apply natural human touch jitter to both fingers
    const f1From = applyHumanJitter(coords.finger1.from, 1, res);
    const f1To = applyHumanJitter(coords.finger1.to, 1, res);
    const f2From = applyHumanJitter(coords.finger2.from, 1, res);
    const f2To = applyHumanJitter(coords.finger2.to, 1, res);


    // Dispatch dual-pointer multi-touch pinch (Pointer 0 for Finger 1, Pointer 1 for Finger 2)
    const duration = coords.durationMs;
    this.bridge.invalidateHierarchyCache(activeSerial);

    let dispatchedViaDualPointer = false;
    try {
      dispatchedViaDualPointer = await PinchHelper.pinch(
        this.bridge,
        activeSerial,
        f1From,
        f1To,
        f2From,
        f2To,
        duration
      );
    } catch {
      dispatchedViaDualPointer = false;
    }

    if (!dispatchedViaDualPointer) {
      // Fallback: parallel background sub-process swipe
      await this.bridge.executeShell(
        activeSerial,
        `input swipe ${f1From.x} ${f1From.y} ${f1To.x} ${f1To.y} ${duration} & ` +
        `input swipe ${f2From.x} ${f2From.y} ${f2To.x} ${f2To.y} ${duration} & wait`
      );
    }

    const totalMs = Date.now() - start;
    const label = direction === 'out' ? 'Pinch-out (Zoom In)' : 'Pinch-in (Zoom Out)';
    const modeTag = dispatchedViaDualPointer ? ' [Dual-Pointer MotionEvent]' : ' [Parallel Swipe Fallback]';
    const details = `${label} around (${center.x}, ${center.y}) [Finger 1: (${f1From.x},${f1From.y})➔(${f1To.x},${f1To.y}), Finger 2: (${f2From.x},${f2From.y})➔(${f2To.x},${f2To.y}), ${duration}ms, total: ${totalMs}ms]${modeTag}`;

    return {
      success: true,
      action: 'pinch',
      dispatchMode: dispatchedViaDualPointer ? 'dual_pointer_helper' : 'parallel_swipe_fallback',
      durationMs: totalMs,
      target: {
        finger1: { from: f1From, to: f1To },
        finger2: { from: f2From, to: f2To },
      },
      finger1: { from: f1From, to: f1To },
      finger2: { from: f2From, to: f2To },
      details,
    };
  }

  /**
   * Enters text into an active input field, safely escaping spaces, quotes, symbols, and multiline text.
   * Optionally dismisses the soft keyboard after verification to prevent occluding subsequent UI elements.
   */
  async inputText(
    text: string,
    optionsOrSerial?: TextInputOptions | string,
    legacySerial?: string
  ): Promise<TextInputResult> {
    const start = Date.now();
    const options: TextInputOptions =
      typeof optionsOrSerial === 'string'
        ? { serial: optionsOrSerial }
        : typeof optionsOrSerial === 'boolean'
          ? { dismissKeyboard: optionsOrSerial, serial: legacySerial }
          : optionsOrSerial ?? {};
    const targetSerial = options.serial ?? legacySerial;
    const dismissKeyboard = options.dismissKeyboard === true;

    const { lines, normalizedText, requiresClipboardPaste } = prepareAdbTextInput(text);
    const cleanRoomTargetActive = ClipboardHelper.isCleanRoomTargetActive();
    const cleanRoomRequested = options.useCleanRoomClipboard === true;
    const useCleanRoom =
      requiresClipboardPaste && cleanRoomTargetActive && options.useCleanRoomClipboard !== false;
    if (requiresClipboardPaste && cleanRoomRequested && !cleanRoomTargetActive) {
      throw new TextInputError(
        'CLIPBOARD_HELPER_FAILED',
        'Clean-room clipboard target is inactive; no paste was dispatched.'
      );
    }
    const cleanRoomSnapshot: CleanRoomDexArtifact | undefined =
      useCleanRoom && options.cleanRoomDex
        ? {
            base64: options.cleanRoomDex.base64,
            expectedSha256: options.cleanRoomDex.expectedSha256,
          }
        : undefined;

    if (useCleanRoom) {
      // Preflight validation runs strictly before ensureSerial() or any ADB/cache interaction.
      try {
        ClipboardHelper.validateCleanRoomArtifact(cleanRoomSnapshot);
      } catch (err) {
        if (err instanceof ClipboardHelperError) {
          throw new TextInputError(
            'CLIPBOARD_HELPER_FAILED',
            'Clean-room clipboard validation failed; no paste was dispatched.'
          );
        }
        throw err;
      }
    }

    const activeSerial = await this.ensureSerial(targetSerial);

    this.bridge.invalidateHierarchyCache(activeSerial);

    let injectedViaClipboard = false;
    let shouldClear = false;
    let activeNonce: string | undefined;
    let clipboardCleanup: ClipboardClearStatus | undefined;
    let clipboardCleanupDetail: ClipboardCleanupDetail | undefined;

    const runCleanRoomClear = async (): Promise<ClipboardCleanupDetail> => {
      if (!activeNonce) {
        return { status: 'FAILED', reason: 'UNRECOGNIZED_OUTPUT' };
      }
      try {
        return await ClipboardHelper.clearClipboardWithDetail(
          this.bridge,
          activeSerial,
          activeNonce,
          cleanRoomSnapshot
        );
      } catch {
        return { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
      }
    };

    if (requiresClipboardPaste) {
      // Inject Unicode / multilingual text via clipboard helper and paste using KEYCODE_PASTE (279).
      const nonce = useCleanRoom ? ClipboardHelper.generateNonce() : undefined;
      let setOk = false;
      try {
        setOk = nonce
          ? await ClipboardHelper.setClipboardWithStdin(
              this.bridge,
              normalizedText,
              activeSerial,
              nonce,
              cleanRoomSnapshot
            )
          : await ClipboardHelper.setClipboard(this.bridge, normalizedText, activeSerial);
      } catch (err) {
        if (err instanceof ClipboardHelperError) {
          if (nonce && err.code === 'UNSUPPORTED_API_LEVEL') {
            const detail: ClipboardCleanupDetail = {
              status: 'UNSUPPORTED',
              reason: 'UNSUPPORTED_API_LEVEL',
            };
            throw new TextInputError('CLIPBOARD_HELPER_FAILED', err.message, {
              clipboardCleanup: detail.status,
              clipboardCleanupDetail: detail,
            });
          }
          if (nonce && err.code === 'HELPER_EXECUTION_FAILED') {
            if (err.message === SHELL_V2_UNAVAILABLE_MESSAGE) {
              const detail: ClipboardCleanupDetail = {
                status: 'UNSUPPORTED',
                reason: 'SHELL_V2_UNAVAILABLE',
              };
              throw new TextInputError('CLIPBOARD_HELPER_FAILED', err.message, {
                clipboardCleanup: detail.status,
                clipboardCleanupDetail: detail,
              });
            }
            // Ambiguous SET: never paste; perform bounded check + best-effort clear (stays UNCONFIRMED).
            let recoveryDetail: ClipboardCleanupDetail;
            try {
              recoveryDetail = await ClipboardHelper.recoverAfterAmbiguousSet(
                this.bridge,
                activeSerial,
                nonce,
                cleanRoomSnapshot
              );
            } catch {
              recoveryDetail = { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
            }
            throw new TextInputError('AMBIGUOUS_SET', err.message, {
              clipboardCleanup: recoveryDetail.status,
              clipboardCleanupDetail: recoveryDetail,
            });
          }
          if (nonce) {
            throw new TextInputError(
              'CLIPBOARD_HELPER_FAILED',
              'Clean-room clipboard helper failed before paste; no paste was dispatched.'
            );
          }
          throw err;
        }
        if (nonce) {
          throw new TextInputError(
            'CLIPBOARD_HELPER_FAILED',
            'Clean-room clipboard helper failed before paste; no paste was dispatched.'
          );
        }
        throw new Error(
          `Failed to inject text via clipboard: clipboard helper execution failed (${normalizedText.length} chars).`
        );
      }

      if (setOk) {
        activeNonce = nonce;
        shouldClear = Boolean(nonce) && options.clearClipboardAfterPaste !== false;
        try {
          await this.bridge.executeShell(activeSerial, 'input keyevent 279');
          injectedViaClipboard = true;
        } catch (pasteErr) {
          if (shouldClear && activeNonce) {
            const failureDetail = await runCleanRoomClear();
            const baseMsg = pasteErr instanceof Error ? pasteErr.message : String(pasteErr);
            throw new TextInputError('PASTE_FAILED', `${baseMsg} [Clipboard cleanup: ${failureDetail.status}]`, {
              clipboardCleanup: failureDetail.status,
              clipboardCleanupDetail: failureDetail,
            });
          }
          throw pasteErr;
        }
      } else if (nonce) {
        // A missing success marker is ambiguous: never paste, and attempt nonce-guarded recovery.
        let recoveryDetail: ClipboardCleanupDetail;
        try {
          recoveryDetail = await ClipboardHelper.recoverAfterAmbiguousSet(
            this.bridge,
            activeSerial,
            nonce,
            cleanRoomSnapshot
          );
        } catch {
          recoveryDetail = { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
        }
        throw new TextInputError(
          'AMBIGUOUS_SET',
          'Clean-room clipboard write was not confirmed; paste was not dispatched.',
          {
            clipboardCleanup: recoveryDetail.status,
            clipboardCleanupDetail: recoveryDetail,
          }
        );
      } else {
        throw new Error(
          `Failed to inject text via clipboard: devgen-lite-clip helper could not set device clipboard (${normalizedText.length} chars).`
        );
      }
    } else {
      await typeLinesWithEnter(this.bridge, activeSerial, lines);
    }

    let pasteVerification: PasteVerificationStatus = 'UNVERIFIABLE';
    let verificationNote = ' [Input observation: UNVERIFIABLE — no focused input field was observed]';
    const trimmedExpected = normalizedText.trim();
    const nfcTrimmedExpected = normalizedText.normalize('NFC').trim();
    let verificationSnapshot: TextInputResult['verificationSnapshot'];
    let pendingVerificationError: TextInputError | undefined;

    const shouldVerify = options.verifyDelivery !== false;

    try {
      if (shouldVerify) {
        // Hybrid verification-first lifecycle: observe field contents BEFORE cleanup or keyboard dismissal.
        // Owner decision: allow exactly one 250ms retry on a transiently empty focused field within 1500ms total wall-clock deadline.
        const verifyStartedAt = Date.now();
        const verifyDeadlineAt = verifyStartedAt + VERIFY_TOTAL_CAP_MS;
        let retriedEmpty = false;
        const dumpWithDeadline = async (
          remainingMs: number
        ): Promise<{ timedOut: true } | { timedOut: false; xml: string }> => {
          if (remainingMs <= 0) return { timedOut: true };
          const controller = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let timedOut = false;
          const abortPromise = new Promise<{ timedOut: true }>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              controller.abort(createAbortError('Verification deadline exceeded'));
              resolve({ timedOut: true });
            }, remainingMs);
          });
          const dumpPromise = this.bridge.dumpUiHierarchy(activeSerial, {
            forceFresh: true,
            signal: controller.signal,
            deadlineAt: verifyDeadlineAt,
          });
          try {
            const result = await Promise.race([
              dumpPromise.then((xml) => ({ timedOut: false as const, xml })),
              abortPromise,
            ]);
            if (timedOut || controller.signal.aborted || Date.now() >= verifyDeadlineAt) {
              if (!controller.signal.aborted) {
                controller.abort(createAbortError('Verification deadline exceeded'));
              }
              return { timedOut: true };
            }
            return result;
          } catch (err) {
            if (timedOut || controller.signal.aborted || isAbortError(err) || Date.now() >= verifyDeadlineAt) {
              return { timedOut: true };
            }
            throw err;
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        };
        try {
          while (true) {
            const remainingBeforeRead = verifyDeadlineAt - Date.now();
            if (remainingBeforeRead <= 0) {
              pasteVerification = 'UNVERIFIABLE';
              verificationNote = ' [Input observation: UNVERIFIABLE — verification deadline exceeded; field contents and input delivery are unconfirmed]';
              break;
            }
            const dumpResult = await dumpWithDeadline(remainingBeforeRead);
            if (dumpResult.timedOut || Date.now() >= verifyDeadlineAt) {
              pasteVerification = 'UNVERIFIABLE';
              verificationNote = ' [Input observation: UNVERIFIABLE — verification deadline exceeded; field contents and input delivery are unconfirmed]';
              break;
            }
            const xml = dumpResult.xml;
            if (xml.includes('<hierarchy')) {
              verificationSnapshot = {
                serial: activeSerial,
                xml: UiNodeFinder.redactInputFieldText(xml, undefined, [normalizedText]),
                timestamp: Date.now(),
                redacted: true,
              };
            }
            const focusedField = UiNodeFinder.findFocusedInput(xml, options.packageName);
            if (!focusedField) {
              if (trimmedExpected.length > 0) {
                pasteVerification = 'UNVERIFIABLE';
                pendingVerificationError = new TextInputError(
                  'INPUT_VERIFICATION_FAILED',
                  'Input verification failed: No focused input field was detected.',
                  { pasteVerification }
                );
              } else {
                pasteVerification = 'UNVERIFIABLE';
              }
              break;
            }

            const actualText = focusedField.text || '';
            const nfcTrimmedActual = actualText.normalize('NFC').trim();

            if (focusedField.password) {
              // Android accessibility masks password fields (e.g. bullets or blank text)
              pasteVerification = 'UNVERIFIABLE';
              verificationNote = ' [Input observation: MASKED_UNVERIFIABLE — password field content cannot establish input delivery or an exact match]';
              break;
            }

            if (actualText === normalizedText) {
              pasteVerification = 'VERIFIED_EXACT';
              verificationNote = ' [Input observation: EXACT_MATCH — observed field text equals the requested text; this does not independently establish input delivery]';
              break;
            }

            if (trimmedExpected.length === 0) {
              pasteVerification = 'UNVERIFIABLE';
              verificationNote = ' [Input observation: UNVERIFIABLE — empty or whitespace-only payload has no exact field match]';
              break;
            }

            // Strict full-field normalization only — substring matches NEVER qualify as VERIFIED_NORMALIZED.
            if (
              nfcTrimmedActual === nfcTrimmedExpected ||
              nfcTrimmedActual.toLowerCase() === nfcTrimmedExpected.toLowerCase()
            ) {
              pasteVerification = 'VERIFIED_NORMALIZED';
              verificationNote = ' [Input observation: NORMALIZED_MATCH — full-field NFC/trimmed/case-folded equality only; exact fidelity and input delivery are unconfirmed]';
              break;
            }

            if (actualText.length === 0 && !retriedEmpty) {
              const remainingForRetry = verifyDeadlineAt - Date.now();
              if (remainingForRetry > VERIFY_EMPTY_RETRY_DELAY_MS) {
                retriedEmpty = true;
                await new Promise((r) => setTimeout(r, VERIFY_EMPTY_RETRY_DELAY_MS));
                continue;
              }
              pasteVerification = 'UNVERIFIABLE';
              verificationNote = ' [Input observation: UNVERIFIABLE — insufficient verification budget remaining for retry; field contents and input delivery are unconfirmed]';
              break;
            }

            pasteVerification = 'MISMATCHED';
            pendingVerificationError = new TextInputError(
              'INPUT_VERIFICATION_FAILED',
              actualText.length === 0
                ? 'Input verification failed: Focused field was empty.'
                : 'Input verification failed: Focused field content did not match.',
              { pasteVerification }
            );
            break;
          }
        } catch (err) {
          if (err instanceof TextInputError) {
            pendingVerificationError = err;
          } else {
            pasteVerification = 'UNVERIFIABLE';
            verificationNote = ' [Input observation: UNVERIFIABLE — hierarchy reading failed; field contents and input delivery are unconfirmed]';
          }
        }
      } else {
        pasteVerification = 'FAST_PATH_NOT_VERIFIED';
        verificationNote = ' [Input delivery: FAST_PATH_DISPATCHED — delivery verification dump bypassed for performance]';
        if (shouldClear && activeNonce) {
          const rawDelay = options.clipboardCleanupDelayMs ?? 350;
          const clampedDelay = Number.isFinite(rawDelay) ? Math.min(5000, Math.max(0, Math.round(rawDelay))) : 350;
          if (clampedDelay > 0) {
            await new Promise((r) => setTimeout(r, clampedDelay));
          }
        }
      }
    } finally {
      if (shouldClear && activeNonce) {
        clipboardCleanupDetail = await runCleanRoomClear();
        clipboardCleanup = clipboardCleanupDetail.status;
      }
    }

    if (pendingVerificationError) {
      throw new TextInputError(
        pendingVerificationError.code,
        clipboardCleanup
          ? `${pendingVerificationError.message} [Clipboard cleanup: ${clipboardCleanup}]`
          : pendingVerificationError.message,
        {
          pasteVerification: pendingVerificationError.pasteVerification ?? pasteVerification,
          ...(clipboardCleanup ? { clipboardCleanup } : {}),
          ...(clipboardCleanupDetail ? { clipboardCleanupDetail } : {}),
        }
      );
    }

    // Dismiss soft keyboard after verification if requested, clearing the viewport and ensuring no trailing side-effects
    if (dismissKeyboard && typeof this.bridge.dismissKeyboard === 'function') {
      verificationSnapshot = undefined;
      try {
        const dismissal = await this.bridge.dismissKeyboard(activeSerial);
        verificationNote += ` [Keyboard dismissal: ${dismissal.status}; Back key dispatch confirmed: ${dismissal.backKeyDispatched}]`;
      } catch {
        verificationNote += ' [Keyboard dismissal: unknown]';
      }
    }

    const durationMs = Date.now() - start;
    const charLabel = `${normalizedText.length} char${normalizedText.length === 1 ? '' : 's'}`;
    const cleanupNote = clipboardCleanup ? ` [Clipboard cleanup: ${clipboardCleanup}]` : '';
    const details = injectedViaClipboard
      ? `Injected Unicode text (${charLabel}) via clipboard paste in ${durationMs}ms (keyboard layout preserved)${cleanupNote}${verificationNote}`
      : `Typed ${charLabel} in ${durationMs}ms${verificationNote}`;

    return {
      success: true,
      action: 'type',
      pasteVerification,
      ...(verificationSnapshot ? { verificationSnapshot } : {}),
      ...(clipboardCleanup ? { clipboardCleanup } : {}),
      ...(clipboardCleanupDetail ? { clipboardCleanupDetail } : {}),
      durationMs,
      target: {
        length: normalizedText.length,
        method: injectedViaClipboard ? 'clipboard' : 'typed',
      },
      details,
    };
  }

  /**
   * Clears the focused text field by moving the caret to the end and deleting exactly as many
   * characters as the field currently holds, so long values are removed completely instead of
   * leaving a prefix behind that would silently corrupt the next typed value.
   *
   * Returns a human-readable summary of what was actually dispatched, including when a bounded
   * fallback sweep was used because no focused text field could be identified.
   */
  async clearFocusedInput(clearCount?: number, serial?: string, packageName?: string): Promise<string> {
    if (clearCount !== undefined && (typeof clearCount !== 'number' || !Number.isSafeInteger(clearCount) || clearCount < 0)) {
      throw new Error('clearCount must be a finite non-negative safe integer.');
    }
    if (clearCount === 0) return 'No backspaces dispatched — explicit clearCount is 0';
    const activeSerial = await this.ensureSerial(serial);
    const xml = clearCount === undefined
      ? await this.bridge.dumpUiHierarchy(activeSerial).catch(() => '')
      : undefined;
    // An unscoped lookup would measure whatever holds focus, including a foreign overlay window whose text has
    // nothing to do with this caller, so the tree's own dominant package becomes the scope when none is named.
    const scope = packageName ?? (xml ? dominantPackageOf(xml) || undefined : undefined);
    const focusedField = xml === undefined ? undefined : UiNodeFinder.findFocusedInput(xml, scope);
    const detectedChars = focusedField ? Array.from(focusedField.text).length : 0;
    const isPasswordMasked = focusedField?.password === true && detectedChars === 0;
    const fallbackUsed = clearCount === undefined && (!focusedField || isPasswordMasked);
    const deletions =
      clearCount ??
      (detectedChars > 0
        ? detectedChars
        : fallbackUsed
          ? CLEAR_FALLBACK_KEYSTROKES
          : 0);

    if (deletions <= 0) {
      return 'No backspaces dispatched — the focused input field was detected as empty';
    }

    for (let offset = 0; offset < deletions; offset += MAX_DELETE_KEYS_PER_COMMAND) {
      const chunk = Math.min(MAX_DELETE_KEYS_PER_COMMAND, deletions - offset);
      const deleteKeys = Array(chunk).fill(KEYCODE_DEL).join(' ');
      this.bridge.invalidateHierarchyCache(activeSerial);
      await this.bridge.executeShell(
        activeSerial,
        `input keyevent ${KEYCODE_MOVE_END} ${deleteKeys}`
      );
    }

    if (clearCount !== undefined) {
      return `Cleared focused input with ${deletions} backspaces (explicit clearCount)`;
    }
    if (fallbackUsed) {
      const reason = isPasswordMasked
        ? 'the focused password field masks character counts from accessibility'
        : 'no focused text field was detected';
      return (
        `Cleared focused input with ${deletions} fallback backspaces — ${reason}, so ` +
        `pass clearCount whenever the field holds more text`
      );
    }
    return `Cleared focused input with ${deletions} backspaces for ${detectedChars} detected characters`;
  }

  /**
   * Semantically locates an element by text, description, or resourceId in the UI hierarchy and taps it.
   * The hierarchy it was located in rides back with the result, so a caller can measure the screen's
   * response to the contact against the screen the contact was aimed with.
   */
  async tapElement(
    query: UiNodeQuery,
    durationMs: number = 65,
    serial?: string,
    preloadedXml?: string,
    targetLabel?: string
  ): Promise<GestureResult & { match?: UiNodeMatch; sourceTreeXml: string }> {
    if (!query.text && !query.desc && !query.resourceId && !query.className && !query.targetTag && !targetLabel) {
      throw new Error('Either "text", "desc", "resourceId", "className", "targetTag", or "targetLabel" must be specified to locate an element.');
    }
    const activeSerial = await this.ensureSerial(serial);
    const xml = preloadedXml ?? (await this.bridge.dumpUiHierarchy(activeSerial));
    const match = UiNodeFinder.resolveTapTarget(xml, query, targetLabel ?? query.text);

    if (!match) {
      const queryParts: string[] = [];
      if (targetLabel) queryParts.push(`label "${targetLabel}"`);
      if (query.text) queryParts.push(`text "${query.text}"`);
      if (query.desc) queryParts.push(`desc "${query.desc}"`);
      if (query.resourceId) queryParts.push(`resourceId "${query.resourceId}"`);
      if (query.className) queryParts.push(`className "${query.className}"`);
      if (query.targetTag) queryParts.push(`targetTag "${query.targetTag}"`);
      const qDesc = queryParts.join(' / ');
      const available = UiNodeFinder.getScreenSummary(xml, 6, query.packageName);
      const hint = UiNodeFinder.getDiagnosticHint(xml);

      throw new Error(`UI element matching ${qDesc} was not found on screen. Visible elements: [${available}]${hint}`);
    }

    const tapResult = await this.tap(match.center.x, match.center.y, durationMs, activeSerial);
    const label = match.text || match.desc || match.resourceId || match.className;
    return {
      ...tapResult,
      match,
      sourceTreeXml: xml,
      details: `Quick-tapped element [${label}] at (${match.center.x}, ${match.center.y}) [${tapResult.durationMs}ms]`,
    };
  }

}
