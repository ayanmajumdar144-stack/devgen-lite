import type { HierarchySnapshot } from './device.js';

type TouchAction = 'tap' | 'press' | 'swipe' | 'flick' | 'type' | 'curved_swipe' | 'pinch';

export interface Point {
  x: number;
  y: number;
}

export interface GestureResult {
  success: boolean;
  action: TouchAction;
  durationMs: number;
  target?: Point | { from: Point; to: Point } | { length: number; method: 'typed' | 'clipboard' } | { finger1: PinchFingerPoints; finger2: PinchFingerPoints };
  details: string;
}

export interface TextInputResult extends GestureResult {
  verificationSnapshot?: HierarchySnapshot;
}

export interface TouchEngineOptions {
  serial?: string;
  defaultSwipeDurationMs?: number;
  defaultLongPressDurationMs?: number;
}

export interface TextInputOptions {
  /** Whether to dismiss the soft keyboard automatically after typing and verification (default: true in MCP tools) */
  dismissKeyboard?: boolean;
  /** Target device serial */
  serial?: string;
  /** Expected target package name to restrict closed-loop input field verification */
  packageName?: string;
  /** Whether to verify delivery by taking an accessibility hierarchy snapshot (default: true). Set false for instant fast-path typing. */
  verifyDelivery?: boolean;
}

export interface FlickOptions {
  startX?: number;
  startY?: number;
  distanceFactor?: number;
  /** Optional override for display refresh rate in Hz (e.g. 60, 90, 120, 144) to calibrate fling duration */
  refreshRateHz?: number;
}

export interface CurvedSwipeOptions {
  /** Optional first cubic control point */
  controlPoint1?: Point;
  /** Optional second cubic control point */
  controlPoint2?: Point;
  /** Ergonomic arc curvature deflection factor (-0.5 to 0.5, default: 0.15 for natural thumb arc) */
  arcFactor?: number;
  /** Number of intermediate waypoint steps along the curve (default: 5) */
  steps?: number;
  /** Custom duration in ms (default: derived from distance) */
  durationMs?: number;
  /** Target device serial */
  serial?: string;
}

interface PinchFingerPoints {
  from: Point;
  to: Point;
}

export interface PinchOptions {
  /** Center X coordinate of pinch focal point (normalized 0.0-1.0 or absolute pixels, default: screen center) */
  centerX?: number;
  /** Center Y coordinate of pinch focal point (normalized 0.0-1.0 or absolute pixels, default: screen center) */
  centerY?: number;
  /** Distance in pixels each finger travels (default: ~25% of smaller screen dimension) */
  distance?: number;
  /** Angle of the pinch axis in degrees (default: 45 degrees for natural ergonomic thumb-index diagonal) */
  angleDegrees?: number;
  /** Duration of the pinch gesture in ms (default: 350ms) */
  durationMs?: number;
  /** Target device serial */
  serial?: string;
}

export interface UiNodeQuery {
  text?: string;
  desc?: string;
  resourceId?: string;
  className?: string;
  packageName?: string;
  targetTag?: string;
}

export interface UiNodeMatch {
  bounds: { left: number; top: number; right: number; bottom: number };
  center: Point;
  /** Package that owns the window this node was dumped from (uiautomator's `package` attribute) */
  package: string;
  text: string;
  desc: string;
  resourceId: string;
  className: string;
  clickable: boolean;
  scrollable?: boolean;
  /** True when the node currently owns input focus */
  focused?: boolean;
  enabled?: boolean;
  selected?: boolean;
  checked?: boolean;
  password?: boolean;
}
