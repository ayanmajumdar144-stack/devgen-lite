import type { Point } from '../types/gesture.js';
import type { DeviceResolution } from '../types/device.js';

// ===== Touch Physics Constants =====
/** Maximum fingertip jitter in pixels (±2px simulates natural human touch imprecision) */
const MAX_JITTER_PX = 2;

/** Baseline swipe duration in milliseconds before distance scaling */
const SWIPE_BASELINE_DURATION_MS = 180;

/** Distance-to-time conversion factor (milliseconds per pixel traveled) */
const SWIPE_DURATION_PER_PIXEL_MS = 0.4;

/** Minimum swipe duration in milliseconds (prevents unrealistically fast gestures) */
const MIN_SWIPE_DURATION_MS = 150;

/** Maximum swipe duration in milliseconds (prevents unnaturally slow gestures) */
const MAX_SWIPE_DURATION_MS = 1200;

/** Baseline flick duration in milliseconds on a 60Hz display (~5 display frames) */
const FLICK_BASELINE_DURATION_MS = 85;

/** Minimum flick duration in milliseconds */
const MIN_FLICK_DURATION_MS = 40;

/** Maximum flick duration in milliseconds */
const MAX_FLICK_DURATION_MS = 120;

/** Refresh rate cadence tuning factor bounds (prevents extreme adjustments) */
const MIN_REFRESH_RATE_FACTOR = 0.8;
const MAX_REFRESH_RATE_FACTOR = 1.2;

/** Baseline reference refresh rate in Hz */
const BASELINE_REFRESH_RATE_HZ = 60;

/** Minimum pinch inner radius in pixels */
const MIN_PINCH_INNER_RADIUS_PX = 30;

/** Default pinch inner radius in pixels */
const DEFAULT_PINCH_INNER_RADIUS_PX = 60;

/** Minimum pinch travel distance in pixels */
const MIN_PINCH_TRAVEL_DISTANCE_PX = 50;

/** Default pinch travel distance in pixels */
const DEFAULT_PINCH_TRAVEL_DISTANCE_PX = 280;

/** Minimum pinch gesture duration in milliseconds */
const MIN_PINCH_DURATION_MS = 100;

/** Maximum pinch gesture duration in milliseconds */
const MAX_PINCH_DURATION_MS = 2000;

/** Default pinch gesture duration in milliseconds */
const DEFAULT_PINCH_DURATION_MS = 350;

/**
 * Adds subtle natural human jitter (±1 to ±2 pixels) to simulate genuine fingertip touch.
 * When screen bounds are provided, the jittered point is clamped within the visible screen.
 */
export function applyHumanJitter(
  point: Point,
  maxJitterPx: number = MAX_JITTER_PX,
  bounds?: DeviceResolution
): Point {
  // Validate input coordinates
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error(`Invalid point coordinates: (${point.x}, ${point.y}). Coordinates must be finite numbers.`);
  }

  const dx = Math.round((Math.random() - 0.5) * 2 * maxJitterPx);
  const dy = Math.round((Math.random() - 0.5) * 2 * maxJitterPx);
  const jittered = { x: point.x + dx, y: point.y + dy };
  
  if (bounds) {
    return {
      x: Math.max(0, Math.min(bounds.width - 1, jittered.x)),
      y: Math.max(0, Math.min(bounds.height - 1, jittered.y)),
    };
  }
  return { x: Math.max(0, jittered.x), y: Math.max(0, jittered.y) };
}

/**
 * Calculates Euclidean distance between two points.
 * Identical points are a real measurement and return 0; a missing or non-finite coordinate
 * is an unreadable measurement and throws, because a silent 0 there would fabricate a
 * zero-length swipe that looks successfully delivered while the caller's coordinates were broken.
 */
export function calculateDistance(p1?: Point, p2?: Point): number {
  if (!p1 || !p2 || !Number.isFinite(p1.x) || !Number.isFinite(p1.y) || 
      !Number.isFinite(p2.x) || !Number.isFinite(p2.y)) {
    throw new Error(
      `calculateDistance requires two finite points, received (${p1?.x}, ${p1?.y}) and (${p2?.x}, ${p2?.y}).`
    );
  }

  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  const dist = Math.sqrt(dx * dx + dy * dy);
  if (!Number.isFinite(dist)) {
    throw new Error(
      `calculateDistance overflowed for points (${p1.x}, ${p1.y}) and (${p2.x}, ${p2.y}).`
    );
  }
  return dist;
}

/**
 * Computes a natural human swipe duration based on travel distance.
 * Baseline: 180ms + distance * 0.4ms/px, clamped between 150ms and 1200ms.
 * Optionally calibrates cadence against display refresh rate (e.g. 60Hz, 90Hz, 120Hz, 144Hz).
 */
export function calculateNaturalSwipeDuration(
  distancePx: number,
  customDurationMs?: number,
  refreshRateHz?: number
): number {
  if (customDurationMs !== undefined && Number.isFinite(customDurationMs) && customDurationMs > 0) {
    return Math.max(50, Math.min(customDurationMs, 5000));
  }

  const safeDist = Number.isFinite(distancePx) && distancePx >= 0 ? distancePx : 0;
  // Baseline formula
  let estimated = Math.round(SWIPE_BASELINE_DURATION_MS + safeDist * SWIPE_DURATION_PER_PIXEL_MS);

  if (refreshRateHz !== undefined && Number.isFinite(refreshRateHz) && refreshRateHz > 0) {
    // Subtle cadence tuning for high/low refresh rate displays
    const rateFactor = Math.max(
      MIN_REFRESH_RATE_FACTOR,
      Math.min(MAX_REFRESH_RATE_FACTOR, BASELINE_REFRESH_RATE_HZ / refreshRateHz)
    );
    estimated = Math.round(estimated * rateFactor);
  }

  return Math.max(MIN_SWIPE_DURATION_MS, Math.min(estimated, MAX_SWIPE_DURATION_MS));
}

/**
 * Calibrates flick duration based on display refresh rate (Hz).
 * Baseline is 85ms on a 60Hz display (approx. 5 display frames).
 * On high-refresh displays (90Hz, 120Hz, 144Hz), touch event sampling occurs at higher
 * frequencies; a proportionally tighter release window maintains consistent terminal
 * fling velocity in Android's VelocityTracker without excessive friction decay.
 * Output is clamped between 40ms and 120ms.
 */
export function calculateCalibratedFlickDuration(refreshRateHz?: number): number {
  if (refreshRateHz === undefined || !Number.isFinite(refreshRateHz) || refreshRateHz <= 0) {
    return FLICK_BASELINE_DURATION_MS;
  }
  const safeRate = Math.max(30, Math.min(refreshRateHz, 240));
  const calibrated = Math.round(FLICK_BASELINE_DURATION_MS * (BASELINE_REFRESH_RATE_HZ / safeRate));
  return Math.max(MIN_FLICK_DURATION_MS, Math.min(calibrated, MAX_FLICK_DURATION_MS));
}

/**
 * Calculates the destination point for a cardinal flick gesture.
 * Preserves strict directional motion even when gesture initiates within screen border margins.
 */
export function calculateFlickDestination(
  start: Point,
  direction: 'up' | 'down' | 'left' | 'right',
  distancePx: number,
  screenWidth: number,
  screenHeight: number
): Point {
  const safeDist = Number.isFinite(distancePx) && distancePx > 0 ? distancePx : 100;
  let toX = start.x;
  let toY = start.y;

  switch (direction) {
    case 'up': {
      const minBoundary = start.y > 20 ? 20 : 0;
      toY = Math.min(start.y, Math.max(minBoundary, start.y - safeDist));
      break;
    }
    case 'down': {
      const maxBoundary = start.y < screenHeight - 20 ? screenHeight - 20 : screenHeight - 1;
      toY = Math.max(start.y, Math.min(maxBoundary, start.y + safeDist));
      break;
    }
    case 'left': {
      const minBoundary = start.x > 20 ? 20 : 0;
      toX = Math.min(start.x, Math.max(minBoundary, start.x - safeDist));
      break;
    }
    case 'right': {
      const maxBoundary = start.x < screenWidth - 20 ? screenWidth - 20 : screenWidth - 1;
      toX = Math.max(start.x, Math.min(maxBoundary, start.x + safeDist));
      break;
    }
  }

  return { x: toX, y: toY };
}

/**
 * Calculates a point along a Cubic Bezier curve at interpolation parameter t (0.0 to 1.0).
 * B(t) = (1-t)³P₀ + 3(1-t)²tP₁ + 3(1-t)t²P₂ + t³P₃
 */
function computeCubicBezierPoint(
  p0: Point,
  p1: Point,
  p2: Point,
  p3: Point,
  t: number
): Point {
  const clampedT = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0));
  const oneMinusT = 1 - clampedT;
  const oneMinusT2 = oneMinusT * oneMinusT;
  const oneMinusT3 = oneMinusT2 * oneMinusT;
  const t2 = clampedT * clampedT;
  const t3 = t2 * clampedT;

  const x =
    oneMinusT3 * p0.x +
    3 * oneMinusT2 * clampedT * p1.x +
    3 * oneMinusT * t2 * p2.x +
    t3 * p3.x;

  const y =
    oneMinusT3 * p0.y +
    3 * oneMinusT2 * clampedT * p1.y +
    3 * oneMinusT * t2 * p2.y +
    t3 * p3.y;

  return {
    x: Math.round(Number.isFinite(x) ? x : p0.x),
    y: Math.round(Number.isFinite(y) ? y : p0.y),
  };
}

interface CurvedTrajectoryOptions {
  controlPoint1?: Point;
  controlPoint2?: Point;
  arcFactor?: number;
  steps?: number;
  easing?: 'ease-out' | 'ease-in-out' | 'linear';
}

/**
 * Generates an ergonomic, non-linear Cubic Bezier trajectory between two points.
 * If control points are omitted, automatically computes a natural human thumb arc
 * perpendicular to the travel direction with realistic acceleration/deceleration.
 */
export function generateCurvedTrajectory(
  start: Point,
  end: Point,
  options: CurvedTrajectoryOptions = {},
  bounds?: DeviceResolution
): Point[] {
  const steps = Math.max(2, Math.min(20, options.steps ?? 5));
  const arcFactor = Math.max(-0.6, Math.min(0.6, options.arcFactor ?? 0.15));

  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const dist = Math.sqrt(dx * dx + dy * dy);

  // Compute ergonomic perpendicular normal vector for thumb arc
  let cp1 = options.controlPoint1;
  let cp2 = options.controlPoint2;

  if (!cp1 || !cp2) {
    if (dist < 1) {
      if (!bounds) return [start, end];
      const clampPt = (p: Point): Point => ({
        x: Math.max(0, Math.min(bounds.width - 1, p.x)),
        y: Math.max(0, Math.min(bounds.height - 1, p.y)),
      });
      return [clampPt(start), clampPt(end)];
    }
    const normX = -dy / dist;
    const normY = dx / dist;
    const deflection = dist * arcFactor;

    cp1 = cp1 ?? {
      x: Math.round(start.x + dx * 0.33 + normX * deflection),
      y: Math.round(start.y + dy * 0.33 + normY * deflection),
    };

    cp2 = cp2 ?? {
      x: Math.round(start.x + dx * 0.67 + normX * deflection),
      y: Math.round(start.y + dy * 0.67 + normY * deflection),
    };
  }

  const waypoints: Point[] = [];
  const easing = options.easing ?? 'ease-out';

  for (let i = 0; i <= steps; i++) {
    const s = i / steps;
    let t = s;
    if (easing === 'ease-out') {
      t = 1 - Math.pow(1 - s, 2.5); // Natural decelerating drag
    } else if (easing === 'ease-in-out') {
      t = s < 0.5 ? 2 * s * s : 1 - Math.pow(-2 * s + 2, 2) / 2;
    }

    const pt = computeCubicBezierPoint(start, cp1, cp2, end, t);

    // Clamp inside device screen bounds if provided
    const clampedPt = bounds
      ? {
          x: Math.max(0, Math.min(bounds.width - 1, pt.x)),
          y: Math.max(0, Math.min(bounds.height - 1, pt.y)),
        }
      : pt;

    waypoints.push(clampedPt);
  }

  return waypoints;
}

interface PinchCoordinateResult {
  finger1: { from: Point; to: Point };
  finger2: { from: Point; to: Point };
  center: Point;
  durationMs: number;
}

/**
 * Calculates dual-finger touch coordinates for a natural pinch-in (Zoom Out) or pinch-out (Zoom In) gesture.
 * Supports configurable focal center, travel span, and diagonal angle orientation with boundary clamping.
 */
export function calculatePinchCoordinates(
  center: Point,
  direction: 'in' | 'out',
  options: {
    distance?: number;
    angleDegrees?: number;
    durationMs?: number;
    innerRadius?: number;
  } = {},
  bounds?: DeviceResolution
): PinchCoordinateResult {
  // Validate center point
  if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) {
    throw new Error(`Invalid pinch center: (${center.x}, ${center.y}). Coordinates must be finite numbers.`);
  }

  const angle = (options.angleDegrees ?? 45) * (Math.PI / 180);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  const innerRadius = Math.max(MIN_PINCH_INNER_RADIUS_PX, options.innerRadius ?? DEFAULT_PINCH_INNER_RADIUS_PX);
  const travelDist = Math.max(MIN_PINCH_TRAVEL_DISTANCE_PX, options.distance ?? DEFAULT_PINCH_TRAVEL_DISTANCE_PX);
  const outerRadius = innerRadius + travelDist;

  const rStart = direction === 'out' ? innerRadius : outerRadius;
  const rEnd = direction === 'out' ? outerRadius : innerRadius;

  const f1Start = {
    x: Math.round(center.x - rStart * cos),
    y: Math.round(center.y - rStart * sin),
  };
  const f1End = {
    x: Math.round(center.x - rEnd * cos),
    y: Math.round(center.y - rEnd * sin),
  };

  const f2Start = {
    x: Math.round(center.x + rStart * cos),
    y: Math.round(center.y + rStart * sin),
  };
  const f2End = {
    x: Math.round(center.x + rEnd * cos),
    y: Math.round(center.y + rEnd * sin),
  };

  const clampPoint = (p: Point): Point => {
    if (!bounds) {
      return {
        x: Math.max(0, p.x),
        y: Math.max(0, p.y),
      };
    }
    return {
      x: Math.max(0, Math.min(bounds.width - 1, p.x)),
      y: Math.max(0, Math.min(bounds.height - 1, p.y)),
    };
  };

  const durationMs =
    typeof options.durationMs === 'number' && Number.isFinite(options.durationMs) && options.durationMs > 0
      ? Math.max(MIN_PINCH_DURATION_MS, Math.min(options.durationMs, MAX_PINCH_DURATION_MS))
      : DEFAULT_PINCH_DURATION_MS;

  return {
    finger1: { from: clampPoint(f1Start), to: clampPoint(f1End) },
    finger2: { from: clampPoint(f2Start), to: clampPoint(f2End) },
    center,
    durationMs,
  };
}


