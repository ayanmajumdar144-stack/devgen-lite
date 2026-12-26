/** A completed hierarchy observation scoped to one device and capture completion time. */
export interface HierarchySnapshot {
  serial: string;
  xml: string;
  timestamp: number;
  /**
   * True when password/editable/focused input attributes (and, for TouchEngine verification snapshots,
   * exact matches of the injected payload in `text`/`content-desc`) have been replaced with redaction
   * markers. Unrelated non-input UI text is preserved.
   */
  redacted?: boolean;
}

export interface DeviceResolution {
  width: number;
  height: number;
  refreshRate?: number;
  isRefreshRateFallback?: boolean;
}

export interface RefreshRateInfo {
  rate: number;
  isFallback: boolean;
}

export interface DeviceInfo {
  serial: string;
  state: 'device' | 'offline' | 'unauthorized' | 'unknown';
  model?: string;
  product?: string;
  device?: string;
  transportId?: string;
  androidVersion?: string;
  resolution?: DeviceResolution;
  refreshRate?: number;
  isRefreshRateFallback?: boolean;
}

export interface AdbBridgeOptions {
  adbPath?: string;
  defaultTimeoutMs?: number;
}

export interface KeyboardDismissResult {
  status: 'already_hidden' | 'dismissed' | 'still_open' | 'unknown';
  backKeyDispatched: boolean;
}

/** Live soft-keyboard (IME) state, as measured on the device rather than assumed. */
export interface KeyboardState {
  isKeyboardOpen: boolean;
  /** Visible IME height in pixels; 0 when the keyboard is closed or its height was not reported */
  keyboardHeight: number;
  /** Derived IME boundary; null when display height or open-keyboard height is unavailable. Equals known display height when closed. */
  occludedY: number | null;
  imePackage?: string;
  /**
   * Package owning the focused window, read from the same `dumpsys window` probe as the IME height: the
   * cheapest possible reading of which app the device is showing, for zero extra round trips.
   */
  focusedPackage?: string;
  /**
   * Activity owning that focused window, read from the same probe. It names the *page* rather than just the
   * app, so two screens of one app are told apart from a single reading.
   */
  focusedActivity?: string;
}

/**
 * One screen read as a single fact: the dumped node tree together with the app the device reported in
 * front of it. The two readings arrive over separate ADB round trips and the screen can change between
 * them, so they are cross-checked before any caller treats them as one screen. `consistent` is that
 * check's measured result, never an assumption about what the device is probably showing.
 */
export type SettleEvidence =
  | 'BASELINE_MATCHED_IMMEDIATELY'
  | 'CONSECUTIVE_DUMPS_AGREED'
  | 'SINGLE_CHANGE_AFTER_400MS'
  | 'BUDGET_EXHAUSTED';

export interface ScreenContext {
  /** Host completion time of the returned hierarchy read, preserved across cache reuse; not a device render timestamp. */
  hierarchyCapturedAt?: number;
  /** The dumped UI hierarchy exactly as the device returned it. */
  xml: string;
  /** Package named by most of the tree's own nodes: the app that was drawn when the tree was captured. */
  treePackage: string;
  /** Foreground package the window manager reported, empty when the device reported none. */
  foregroundPackage: string;
  /** Activity owning that foreground window, empty when the device reported none. */
  foregroundActivity: string;
  /** Both readings name the same app, confirming identity consistency between tree and foreground window. */
  consistent: boolean;
  /** Measured only for a settled read: consecutive dumps agreed. Undefined when settling was not requested. */
  settled?: boolean;
  /**
   * Measured only for a settled read: how long the screen was watched before two dumps agreed, in ms. It is
   * the device's own settling time plus the dump that proved the screen had stopped, never a guessed delay.
   */
  settleLatencyMs?: number;
  /**
   * Measured only for a settled read: whether the tree ever differed from the tree the watch started from.
   * A caller that hands in the hierarchy a contact was aimed with therefore learns whether that contact
   * changed the screen at all.
   */
  transitionOccurred?: boolean;
  /**
   * Which observation ended the settle watch: a fresh dump matching the baseline on the first check
   * proves the tree did not change, two consecutive agreeing dumps prove a change stopped, the fast
   * path records a single changed dump after 400ms (a change was seen once, stability is not proven),
   * and an exhausted budget means the screen was still moving. Undefined when settling was not requested.
   */
  settleEvidence?: SettleEvidence;
  /**
   * How the caller obtained this context for the current call: a live device read, or a settled read that
   * was reused inside the freshness window instead of dumping the hierarchy again. Set by the acquiring
   * caller, never read from the device, so a reused tree is never presented as a fresh observation.
   */
  readProvenance?: 'LIVE_READ' | 'REUSED_SETTLED_READ';
}

