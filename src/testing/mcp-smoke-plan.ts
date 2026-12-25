/** Bounded smoke requests for read-only observation mode. */
export interface SmokeRequest {
  name: string;
  arguments: Record<string, unknown>;
}

export const OBSERVATION_SMOKE_REQUESTS: readonly SmokeRequest[] = [
  { name: 'devgen_lite_inspect_screen', arguments: {} },
  { name: 'devgen_lite_capture_screen', arguments: {} },
  { name: 'devgen_lite_capture_motion_reel', arguments: { durationMs: 300, downscaleFactor: 2 } },
  { name: 'devgen_lite_wait_for_change', arguments: { maxWaitMs: 800 } },
  { name: 'devgen_lite_get_app_telemetry', arguments: {} },
];

/** Explicit interaction opt-in is required; coordinates describe contacts, not semantic outcomes. */
export const INTERACTION_SMOKE_REQUESTS: readonly SmokeRequest[] = [
  { name: 'devgen_lite_dispatch_gesture', arguments: { action: 'dismiss_keyboard' } },
  { name: 'devgen_lite_dispatch_gesture', arguments: { action: 'tap', x: 0.5, y: 0.5, durationMs: 65 } },
  { name: 'devgen_lite_dispatch_gesture', arguments: { action: 'swipe', x: 0.5, y: 0.7, x2: 0.5, y2: 0.4, durationMs: 300 } },
  { name: 'devgen_lite_dispatch_gesture', arguments: { action: 'press_and_hold', x: 0.5, y: 0.5, durationMs: 600 } },
];