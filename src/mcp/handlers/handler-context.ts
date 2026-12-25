import type { AdbBridge } from '../../device/adb-bridge.js';
import type { ScreenCaptureService } from '../../vision/screen-capture.js';
import type { TouchEngine } from '../../touch/touch-engine.js';
import type { TelemetryService } from '../../device/telemetry-service.js';
import type { LaunchSpeedometer } from '../../benchmark/launch-speedometer.js';
import type { MotionTracker } from '../../vision/motion-tracker.js';
import type { MotionPhysicsEngine } from '../../vision/motion-physics-engine.js';
import type { ScreenContext, HierarchySnapshot, SettleEvidence } from '../../types/device.js';
import type { AnomalyAlert } from '../../types/observation.js';
import { formatWindowTelemetry } from '../../device/adb-bridge.js';
import { UiNodeFinder } from '../../touch/ui-node-finder.js';

export interface ContactObservation {
  postContext?: ScreenContext;
  settleNote: string;
  postReadProblem: string;
  driftAlert: string;
  anomaly: AnomalyAlert | null;
}

export function describePostObservation(outcome: ContactObservation, targetPackage?: string): string {
  if (!outcome.postContext) return 'UNAVAILABLE';
  if (outcome.postReadProblem || !outcome.postContext.consistent || outcome.postContext.settled === false ||
      targetPackage && outcome.postContext.foregroundPackage !== targetPackage) return 'UNCONFIRMED';
  return 'READ (hierarchy only; not intended outcome verification)';
}

export function formatActionEvidence(success: boolean, postObservation: string): string {
  return `\nAction Dispatch: ${success ? 'DISPATCHED' : 'NOT_CONFIRMED'} | Post-action Observation: ${postObservation} | Intended User Outcome: NOT_VERIFIED\n`;
}

/**
 * Discloses a baseline tree that was reused instead of dumped again. A live read needs no note, so a
 * reused tree can never be mistaken for a fresh observation of the screen a contact was aimed with.
 */
export function describeBaselineProvenance(context?: ScreenContext): string {
  if (!context || context.readProvenance !== 'REUSED_SETTLED_READ') return '';
  return '\n• Baseline Evidence: REUSED_SETTLED_READ — a settled hierarchy read from this session was reused instead of a fresh device dump, and element resolution used that tree.';
}

export type ToolResult = {
  structuredContent?: Record<string, unknown>;
  content: Array<{
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
  }>;
  isError?: boolean;
};

export interface ServerContext {
  bridge: AdbBridge;
  captureService: ScreenCaptureService;
  touchEngine: TouchEngine;
  telemetryService: TelemetryService;
  launchSpeedometer: LaunchSpeedometer;
  motionTracker: MotionTracker;
  motionPhysicsEngine: MotionPhysicsEngine;
  lastScreenVisualHash: Map<string, { hash: string; timestamp: number }>;
  settledFreshnessMap: Map<string, { context: ScreenContext; timestamp: number }>;
  resolveTargetPackage(explicitPackage: unknown): string | undefined;
  recordSettledFreshness(serial: string, context: ScreenContext): void;
  invalidateSettledFreshness(serial: string): void;
  getSettledFreshness(serial: string, targetPackage?: string): ScreenContext | undefined;
  readInteractionSource(serial: string, targetPackage?: string, requireSettled?: boolean): Promise<ScreenContext | undefined>;
  observeContactOutcome(
    serial: string,
    options?: {
      baselineXml?: string;
      initialSnapshot?: HierarchySnapshot;
      targetPackage?: string;
      settleTimeoutMs?: number;
    }
  ): Promise<ContactObservation>;
  checkInteractionHealth(
    serial: string,
    targetPackage?: string,
    knownFocused?: { packageName: string; activityName: string }
  ): Promise<string>;
}

export function parseNumeric(val: unknown, paramName: string): number {
  if (typeof val === 'boolean' || Array.isArray(val)) {
    throw new Error(`Parameter '${paramName}' must be a valid finite number.`);
  }
  const isEmptyString = typeof val === 'string' && val.trim() === '';
  const num = isEmptyString ? NaN : Number(val);
  if (val === undefined || val === null || !Number.isFinite(num)) {
    throw new Error(`Parameter '${paramName}' must be a valid finite number.`);
  }
  return num;
}

export function describeContactSettle(context: ScreenContext): string {
  if (context.settleLatencyMs === undefined) return '';
  const activeWindow = context.consistent && context.foregroundActivity
    ? `\n• 📍 Active Window: ${context.foregroundPackage}/${context.foregroundActivity}`
    : '';

  if (context.settled === false) {
    return `\n• ⚡ State Mutation: ⏳ Screen still settling (${context.settleLatencyMs}ms elapsed${describesSettleEvidence(context)}).${activeWindow}`;
  }
  if (context.transitionOccurred === true) {
    return `\n• ⚡ State Mutation: ✅ Layout Mutated (Settled in ${context.settleLatencyMs}ms${describesSettleEvidence(context)})${activeWindow}`;
  }
  return `\n• ⚡ State Mutation: ℹ️ No Layout Change Detected (Settled in ${context.settleLatencyMs}ms${describesSettleEvidence(context)})${activeWindow}`;
}

/**
 * Names the observation that ended the settle watch, so a fast-path verdict is never read as proof of
 * stability. Absent evidence keeps the note unchanged for callers that never requested settling.
 * A lookup table rather than a switch: handler-file case labels are reserved for tool dispatch names.
 */
const SETTLE_EVIDENCE_NOTES: Record<SettleEvidence, string> = {
  SINGLE_CHANGE_AFTER_400MS: ', single change after 400ms, stability not proven',
  CONSECUTIVE_DUMPS_AGREED: ', two dumps agreed',
  BASELINE_MATCHED_IMMEDIATELY: ', baseline matched on first observation',
  BUDGET_EXHAUSTED: ', budget exhausted',
};

function describesSettleEvidence(context: ScreenContext): string {
  return context.settleEvidence ? SETTLE_EVIDENCE_NOTES[context.settleEvidence] : '';
}

/**
 * Payload fields every settling contact reports, so a consumer reads the settle verdict and the
 * observation behind it as fields instead of parsing the prose note.
 */
export function settlePayloadFields(evidence: { settleNote: string; settleEvidence?: SettleEvidence }) {
  return {
    settleNote: evidence.settleNote || undefined,
    settleEvidence: evidence.settleEvidence,
  };
}

export function formatDriftAlert(
  focused: { packageName: string; activityName?: string },
  targetPackage?: string
): string {
  const telemetry = formatWindowTelemetry(focused, targetPackage);
  return telemetry.isDrift && telemetry.driftNotice ? `\n\n${telemetry.driftNotice}` : '';
}

export function formatRadarAlert(anomaly: AnomalyAlert): string {
  return `\n\n[DEVICE OBSERVATION: ${anomaly.type}] ${anomaly.summary}\n` +
    `Details: ${anomaly.details}\n` +
    'Correlation boundary: the OS crash buffer outlives app restarts, so this is the newest incident naming the package; its own log timestamp, not the latest contact, states when it occurred. Correlation with the contact just dispatched: NOT_MEASURED.';
}

/** Formats touch action result payload as a clean human and agent-readable card. */
export function formatTouchEvidence(payload: Record<string, unknown>): string {
  const parts: string[] = [];

  if (typeof payload.summary === 'string' && payload.summary.trim()) {
    parts.push(payload.summary.trim());
  } else {
    const action = String(payload.action ?? 'touch');
    const success = payload.success !== false ? '✅' : '❌';
    const targetStr = payload.targetLabel ? ` "${payload.targetLabel}"` : '';
    const coordStr = payload.target && typeof payload.target === 'object'
      ? ` @ (${(payload.target as { x?: number; y?: number }).x ?? '?'}, ${(payload.target as { x?: number; y?: number }).y ?? '?'})`
      : '';
    const duration = payload.durationMs !== undefined ? ` [${payload.durationMs}ms]` : '';
    parts.push(`👆 **Tactile Action:** ${success} \`${action}\`${targetStr}${coordStr}${duration}`);
  }

  if (typeof payload.details === 'string' && payload.details.trim()) {
    parts.push(`• Details: ${payload.details.trim()}`);
  }

  if (typeof payload.actionEvidence === 'string' && payload.actionEvidence.trim()) {
    parts.push(payload.actionEvidence.trim());
  }

  if (typeof payload.baselineNote === 'string' && payload.baselineNote.trim()) {
    parts.push(payload.baselineNote.trim());
  }
  if (typeof payload.settleNote === 'string' && payload.settleNote.trim()) {
    parts.push(payload.settleNote.trim());
  }

  if (typeof payload.driftAlert === 'string' && payload.driftAlert.trim()) {
    parts.push(payload.driftAlert.trim());
  }
  if (typeof payload.healthAlert === 'string' && payload.healthAlert.trim()) {
    parts.push(payload.healthAlert.trim());
  }
  if (typeof payload.anomalyWarning === 'string' && payload.anomalyWarning.trim()) {
    parts.push(payload.anomalyWarning.trim());
  }

  if (typeof payload.nextElementsSummary === 'string' && payload.nextElementsSummary.trim()) {
    parts.push(payload.nextElementsSummary.trim());
  }

  return parts.join('\n\n');
}

/** Wraps structured payload as the text content and structuredContent an MCP tool result returns. */
export function jsonCard(payload: Record<string, unknown>): ToolResult {
  return {
    structuredContent: payload,
    content: [{ type: 'text', text: formatTouchEvidence(payload) }],
  };
}

interface ContactEvidenceOptions {
  /** Hierarchy XML the contact was aimed with, used as the change baseline. */
  baselineXml?: string;
  /** Snapshot taken before typing, when a dismissed keyboard makes a fresh read the honest baseline. */
  initialSnapshot?: HierarchySnapshot;
  /** False skips the post-contact settle watch entirely. */
  settle: boolean;
  /** Optional custom time budget in ms to wait for settling. */
  settleTimeoutMs?: number;
  /** Whether a skipped settle still reports the drift/health check. */
  healthCheckWhenSkipped: boolean;
  /** Whether the caller reports the post-contact read verdict in its own output. */
  reportPostObservation: boolean;
  /** When true, a radar incident is announced only for a contact the engine accepted. */
  announceAnomalyOnlyOnContactSuccess: boolean;
  /** Result of the contact dispatch; read only when the anomaly gate above is enabled. */
  contactSucceeded?: boolean;
  /** Masks editable/focused input text values before emitting `nextElementsSummary`. */
  redactInputValues?: boolean;
}

interface ContactEvidence {
  postObservation: string;
  settleNote: string;
  settleEvidence?: SettleEvidence;
  driftAlert: string;
  anomalyWarning: string;
  nextStateSummary?: string;
}

/**
 * Collects the post-contact evidence bundle every contact tool reports. A failed observation degrades
 * to a drift/health check, so a delivered contact is never rewritten into a tool failure.
 *
 * The caller states the three policies that genuinely differ between tools: whether a skipped settle
 * still reports a health check, whether the post-contact read verdict belongs in its output, and
 * whether a radar incident may be announced for a contact the engine did not accept. Announcing an
 * incident is separate from correlation: it states that the newest OS incident names this package,
 * never that the contact caused it.
 */
export async function collectContactEvidence(
  ctx: ServerContext,
  serial: string,
  targetPackage: string | undefined,
  options: ContactEvidenceOptions
): Promise<ContactEvidence> {
  const readHealth = () => ctx.checkInteractionHealth(serial, targetPackage);

  if (!options.settle) {
    return {
      postObservation: options.reportPostObservation ? 'NOT_REQUESTED' : '',
      settleNote: '',
      driftAlert: options.healthCheckWhenSkipped ? await readHealth() : '',
      anomalyWarning: '',
      nextStateSummary: '',
    };
  }

  try {
    const outcome = await ctx.observeContactOutcome(serial, {
      baselineXml: options.baselineXml,
      initialSnapshot: options.initialSnapshot,
      targetPackage,
      settleTimeoutMs: options.settleTimeoutMs,
    });
    const mayAnnounce = !options.announceAnomalyOnlyOnContactSuccess || options.contactSucceeded === true;

    let nextStateSummary = '';
    if (outcome.postContext?.xml && outcome.postContext.consistent && outcome.postContext.settled !== false) {
      const activePkg = outcome.postContext.foregroundPackage || targetPackage;
      const summaryXml = options.redactInputValues
        ? UiNodeFinder.redactInputFieldText(outcome.postContext.xml, '')
        : outcome.postContext.xml;
      const compact = UiNodeFinder.getCompactInspection(summaryXml, activePkg);
      const topClickables = compact.clickables.slice(0, 20).map((c, i) => {
        const id = c.resourceIdSuffix ? ` #${c.resourceIdSuffix}` : '';
        return `  ${i + 1}. "${c.label}" (${c.center.x}, ${c.center.y})${id}`;
      });
      const topInputs = compact.inputs.slice(0, 6).map((inp) => {
        const id = inp.resourceIdSuffix ? ` #${inp.resourceIdSuffix}` : '';
        return `  - [Input] "${inp.label}" (${inp.center.x}, ${inp.center.y})${id}`;
      });
      const items = [...topClickables, ...topInputs];
      if (items.length > 0) {
        nextStateSummary = `\n\n📱 Next Screen Elements (${compact.totalClickables} clickables, ${compact.totalInputs} inputs):\n` + items.join('\n');
      }
    }

    return {
      postObservation: options.reportPostObservation ? describePostObservation(outcome, targetPackage) : '',
      settleNote: outcome.settleNote,
      settleEvidence: outcome.postContext?.settleEvidence,
      driftAlert: outcome.driftAlert,
      anomalyWarning: mayAnnounce && outcome.anomaly ? formatRadarAlert(outcome.anomaly) : '',
      nextStateSummary,
    };
  } catch {
    return {
      postObservation: options.reportPostObservation ? 'UNAVAILABLE' : '',
      settleNote: '',
      driftAlert: await readHealth(),
      anomalyWarning: '',
      nextStateSummary: '',
    };
  }
}
