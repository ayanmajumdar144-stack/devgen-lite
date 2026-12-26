import { readFileSync } from 'node:fs';
import { handleTouchTool } from './handlers/touch-handlers.js';
import { OPERATIONAL_GUIDANCE } from '../types/operational-contract.js';
import { handleVisionTool } from './handlers/vision-handlers.js';
import { INSPECTION_OUTPUT_SCHEMA } from './handlers/inspection-evidence.js';
import { handleMotionTool } from './handlers/motion-handlers.js';
import { handleTelemetryTool } from './handlers/telemetry-handlers.js';
import {
  type ServerContext,
  type ContactObservation,
  describeContactSettle,
  formatDriftAlert,
  formatRadarAlert,
} from './handlers/handler-context.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { AdbBridge, describeScreenRead, assertSafePackageName } from '../device/adb-bridge.js';
import { ScreenCaptureService } from '../vision/screen-capture.js';
import { TouchEngine } from '../touch/touch-engine.js';
import { TelemetryService } from '../device/telemetry-service.js';
import { LaunchSpeedometer } from '../benchmark/launch-speedometer.js';
import { MotionTracker } from '../vision/motion-tracker.js';
import { SubconsciousAnomalyRadar } from '../device/crash-radar.js';
import { MotionPhysicsEngine } from '../vision/motion-physics-engine.js';
import { FrictionLogger } from './friction-logger.js';
import type { ScreenContext, HierarchySnapshot } from '../types/device.js';

function readPackageVersion(): string {
  const manifestUrl = new URL('../../package.json', import.meta.url);
  const parsed = JSON.parse(readFileSync(manifestUrl, 'utf8')) as { version?: unknown };
  if (typeof parsed.version !== 'string' || parsed.version.trim().length === 0) {
    throw new Error(`Invalid package version in ${manifestUrl.pathname}`);
  }
  return parsed.version.trim();
}

export const MCP_SERVER_VERSION = readPackageVersion();

const INTRINSICALLY_LONG_RUNNING_TOOLS = new Set([
  'devgen_lite_wait_for_change',
  'devgen_lite_capture_motion_reel',
  'devgen_lite_extract_motion_physics',
]);

/** Registered tool names, pinned to the literal tools/list catalogue by the architecture gate. */
const REGISTERED_TOOL_NAMES = [
  'devgen_lite_capture_screen',
  'devgen_lite_dispatch_gesture',
  'devgen_lite_inspect_screen',
  'devgen_lite_wait_for_change',
  'devgen_lite_capture_motion_reel',
  'devgen_lite_extract_motion_physics',
  'devgen_lite_get_app_telemetry',
] as const;

/** Internal dispatch targets reached by delegation from a registered tool; never advertised to clients. */
const INTERNAL_DISPATCH_TARGETS = [
  'devgen_lite_tap',
  'devgen_lite_swipe',
  'devgen_lite_press_and_hold',
  'devgen_lite_pinch',
  'devgen_lite_input_text',
] as const;

const ADMITTED_TOOL_NAMES = new Set<string>([...REGISTERED_TOOL_NAMES, ...INTERNAL_DISPATCH_TARGETS]);

const TOOL_ALLOWED_PROPERTIES: Record<string, ReadonlySet<string>> = {
  devgen_lite_capture_screen: new Set([
    'targetPackage', 'x', 'y', 'width', 'height', 'crop', 'scale', 'maxDimension', 'serial', 'force',
  ]),
  devgen_lite_dispatch_gesture: new Set([
    'action', 'x', 'y', 'x1', 'y1', 'targetLabel', 'text', 'desc', 'resourceId', 'targetTag', 'tag', 'testTag', 'className',
    'durationMs', 'x2', 'y2', 'endX', 'endY', 'toX', 'toY', 'direction', 'velocity', 'curved', 'arcFactor', 'centerX', 'centerY',
    'distance', 'angleDegrees', 'startX', 'startY', 'distanceFactor', 'refreshRateHz', 'keyCode', 'autoFocus', 'dismissKeyboard',
    'submit', 'pressEnter', 'clearFirst', 'clearCount', 'verifyDelivery', 'settle', 'settleTimeoutMs', 'inspectFeedback', 'radius',
    'targetPackage', 'serial',
  ]),
  devgen_lite_inspect_screen: new Set([
    'includeIcons', 'allTexts', 'verbose', 'trackLayoutShift', 'sampleWindowMs', 'targetPackage', 'fresh', 'forceFresh', 'serial',
  ]),
  devgen_lite_wait_for_change: new Set([
    'maxWaitMs', 'timeoutMs', 'serial',
  ]),
  devgen_lite_capture_motion_reel: new Set([
    'durationMs', 'downscaleFactor', 'serial',
  ]),
  devgen_lite_extract_motion_physics: new Set([
    'targetText', 'targetDesc', 'targetResourceId', 'x', 'y', 'action', 'swipeDirection', 'sampleWindowMs', 'serial',
  ]),
  devgen_lite_get_app_telemetry: new Set([
    'targetPackage', 'packageName', 'package', 'measureLaunchSpeed', 'iterations', 'serial',
  ]),
};

/**
 * Resolves a requested name to an admitted name. Pre-rename `devgen_` names are accepted only when
 * their `devgen_lite_` form is admitted; every other unadmitted name resolves to undefined so the
 * caller rejects it instead of silently dispatching an undeclared surface.
 */
function resolveAdmittedToolName(requested: string): string | undefined {
  if (ADMITTED_TOOL_NAMES.has(requested)) return requested;
  if (!requested.startsWith('devgen_')) return undefined;
  const candidate = `devgen_lite_${requested.slice('devgen_'.length)}`;
  return ADMITTED_TOOL_NAMES.has(candidate) ? candidate : undefined;
}

/**
 * Reads the package a tool call named, accepting either `targetPackage` or the legacy `packageName`
 * alias, and reporting nothing when neither was a string.
 */
function resolveDiagnosticTargetPackage(args?: Record<string, unknown>): string | undefined {
  if (typeof args?.targetPackage === 'string') return args.targetPackage;
  if (typeof args?.packageName === 'string') return args.packageName;
  return undefined;
}

function computeSlowToolThreshold(name: string, args?: Record<string, unknown>): number {
  if (INTRINSICALLY_LONG_RUNNING_TOOLS.has(name)) {
    return Infinity;
  }
  const base = FrictionLogger.SLOW_TOOL_THRESHOLD_MS;
  const durationMs = typeof args?.durationMs === 'number' ? args.durationMs : 0;
  const timeoutMs = typeof args?.timeoutMs === 'number' ? args.timeoutMs : 0;
  const sampleWindowMs = typeof args?.sampleWindowMs === 'number' ? args.sampleWindowMs : 0;
  const explicitWait = Math.max(durationMs, timeoutMs, sampleWindowMs);
  return explicitWait > 0 ? explicitWait + base : base;
}

const DEVGEN_SERVER_INSTRUCTIONS = `DevGen Lite is a local sensory-motor MCP bridge for the connected Android physical device or emulator. The connected agent interprets observations and decides what to do.

CORE OPERATIONAL INVARIANTS:
1. EXCLUSIVE HARDWARE ACTUATION & SENSORY AUTHORITY:
   - For all device perception (inspecting UI hierarchy, checking layout, identifying elements), physical actuation (tapping, swiping, gestures, typing, dismissing keyboard), and UX auditing (frame motion, layout shift, visual integrity), you MUST use the provided devgen_lite_* MCP tools.
    - Use the registered tool catalogue rather than ad-hoc device scripts for supported operations. Tool availability does not certify hardware fidelity or UX quality.

2. EVIDENCE-BASED OBSERVATION PIPELINE:
   - Screen Inspection: Call 'devgen_lite_inspect_screen' on arrival or after transitions for available hierarchy labels, clickables, inputs and scroll-container observations. Hierarchy coverage is incomplete; response consumes text tokens.
   - Screen Settling: Call 'devgen_lite_wait_for_change' after navigation or state changes to confirm screen settlement.
   - Physical Touch: Use 'devgen_lite_dispatch_gesture' to dispatch contact. Settling can record observed changes, not proof of the intended outcome. Optional feedback inspection returns an image; pixel changes alone do not establish a ripple or pressed state.
   - Visual Evidence: Use 'devgen_lite_capture_screen' for full-screen appearance and 'devgen_lite_capture_motion_reel' for three timestamped frames. Frame offsets are measured; stage labels do not establish transition phases, settled state, frame rate or smoothness. Image token costs depend on the client and model.

3. BOUNDED TELEMETRY:
   - NOMINAL means implemented checks reported no deviations; coverage is incomplete. Missing measurements and unverified properties are not evidence of health or compliance.
   - Interpret measurements and their limitations before deciding whether corrective action is appropriate. DevGen Lite supplies observations, not a UX verdict.

4. PER-DEVICE FIFO CONCURRENCY:
   - Calls targeting the same device serial execute strictly FIFO to prevent touch interleaving and hardware race conditions. Long-running observations delay subsequent calls on that device.
   - Supply distinct device serial values to run operations across separate devices in parallel.

${OPERATIONAL_GUIDANCE}`;

export class DevGenLiteMcpServer implements ServerContext {
  private server: Server;
  public bridge: AdbBridge;
  public captureService: ScreenCaptureService;
  public touchEngine: TouchEngine;
  public telemetryService: TelemetryService;
  public launchSpeedometer: LaunchSpeedometer;
  public motionTracker: MotionTracker;
  public motionPhysicsEngine: MotionPhysicsEngine;
  public lastScreenVisualHash: Map<string, { hash: string; timestamp: number }> = new Map();
  public settledFreshnessMap: Map<string, { context: ScreenContext; timestamp: number }> = new Map();
  private deviceQueues: Map<string, Promise<unknown>> = new Map();
  static readonly FRESHNESS_WINDOW_MS = 1500;

  constructor() {
    this.bridge = new AdbBridge();
    this.captureService = new ScreenCaptureService(this.bridge);
    this.touchEngine = new TouchEngine(this.bridge);
    this.telemetryService = new TelemetryService(this.bridge);
    this.launchSpeedometer = new LaunchSpeedometer(this.bridge);
    this.motionTracker = new MotionTracker(this.bridge, this.captureService, this.touchEngine);
    this.motionPhysicsEngine = new MotionPhysicsEngine(this.bridge, this.captureService, this.touchEngine);

    this.server = new Server(
      {
        name: 'devgen-lite-mcp-server',
        version: MCP_SERVER_VERSION,
      },
      {
        capabilities: {
          tools: {},
          prompts: {},
        },
        instructions: DEVGEN_SERVER_INSTRUCTIONS,
      }
    );

    this.registerHandlers();
  }

  private registerHandlers() {
    // 1. List Available DevGen Lite Tools
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: 'devgen_lite_capture_screen',
            description: 'Capture the active screen as a Base64 PNG for holistic visual inspection, with available foreground context and target-package drift observations. For routine UI hierarchy inspection, use devgen_lite_inspect_screen for text-only evidence. For a three-frame temporal sample, use devgen_lite_capture_motion_reel instead; it does not certify motion smoothness. Supply x, y, width and height together for a deliberate regional crop. A full-resolution still of a high-density screen is a multi-megabyte payload, so when neither scale nor maxDimension is supplied the long edge is capped at 1440 px; passing scale (including scale: 1 for native resolution) or maxDimension states the resolution explicitly instead of relying on that default. Token savings depend on the client and model and are not measured here.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                targetPackage: {
                  type: 'string',
                  description: 'Expected target app package name (e.g. "org.telegram.messenger"). If specified, warns immediately if the active window drifted out of the target app.',
                },
                x: { type: 'number', description: 'Crop top-left X in absolute px (needs y, width, height)' },
                y: { type: 'number', description: 'Crop top-left Y in absolute px' },
                width: { type: 'number', description: 'Crop width in px' },
                height: { type: 'number', description: 'Crop height in px' },
                crop: {
                  type: 'object',
                  description: 'Optional crop box as an object with x, y, width, height in absolute px.',
                  additionalProperties: false,
                  required: ['x', 'y', 'width', 'height'],
                  properties: {
                    x: { type: 'number' },
                    y: { type: 'number' },
                    width: { type: 'number' },
                    height: { type: 'number' },
                  },
                },
                scale: {
                  type: 'number',
                  description: 'Optional downscaling ratio (0.05 to 1.0, e.g. 0.5 for 50% scale) to reduce multimodal vision token consumption.',
                },
                maxDimension: {
                  type: 'number',
                  description: 'Optional maximum width or height in px (e.g. 1280) preserving aspect ratio; cuts token costs on high-DPI displays.',
                },
                serial: { type: 'string', description: 'Target device serial. Same serial: FIFO; distinct serials run in parallel.' },
                force: {
                  type: 'boolean',
                  description: 'If true, bypasses server-side visual deduplication and forces delivery of full Base64 image payload even if screen is pixel-identical to previous capture.',
                },
              },
            },
          },
          {
            name: 'devgen_lite_dispatch_gesture',
            description: 'PRIMARY PHYSICAL TOUCH & INPUT: Dispatches tactile contact (tap, press_and_hold, swipe, fling, pinch, text, key, dismiss_keyboard). Pixel differences do not establish a ripple, pressed state or intended action outcome; human-touch fidelity is not certified. Execution is not transactional: partial effects can remain on failure. settle:false skips the post-contact observation: no settle verdict, no post-action observation and no Next Screen Elements are returned, while a combined drift and crash health probe still runs and reports through driftAlert. settle:true reuses the tree the contact was aimed with as its settle baseline, so it adds no baseline dump and reports whether the screen changed together with the next elements. Chaining from coordinates observed in Next Screen Elements avoids the pre-contact settled baseline read.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                action: {
                  type: 'string',
                  enum: ['tap', 'press_and_hold', 'swipe', 'scroll', 'scroll_up', 'scroll_down', 'scroll_left', 'scroll_right', 'fling', 'pinch', 'text', 'key', 'dismiss_keyboard'],
                  description: 'Action type to dispatch: tap, press_and_hold, swipe, scroll, scroll_up/down/left/right, fling (requires direction or velocity: fast), pinch, text, key, or dismiss_keyboard (default: "tap" if target/coordinates provided, "text" if text provided without coords, or "swipe" if direction provided). For scroll_* actions, the direction specifies finger swipe movement (not viewport scroll direction): scroll_down drags finger downward (moves content down to reveal items above/toward the top); scroll_up drags finger upward (moves content up to reveal items below/toward the bottom); scroll_left drags finger left (reveals content on the right); scroll_right drags finger right (reveals content on the left). "scroll" defaults to direction "down".',
                },
                x: { type: 'number', description: 'Target X coordinate (normalized 0.0-1.0 or absolute pixels).' },
                y: { type: 'number', description: 'Target Y coordinate (normalized 0.0-1.0 or absolute pixels).' },
                x1: { type: 'number', description: 'Starting X coordinate for swipe (alias for x or startX).' },
                y1: { type: 'number', description: 'Starting Y coordinate for swipe (alias for y or startY).' },
                targetLabel: { type: 'string', description: 'Live element label matched against text, content-desc or resource-id.' },
                text: { type: 'string', description: 'Text string to type for text input, or alias for targetLabel. Android input text treats "%s" as a space; non-ASCII text uses clipboard fallback.' },
                desc: { type: 'string', description: 'Accessibility content-description selector.' },
                resourceId: { type: 'string', description: 'Android resource-id selector.' },
                targetTag: { type: 'string', description: 'Jetpack Compose testTag, or Android resource-id / content-description selector (matches Modifier.testTag(...)).' },
                tag: { type: 'string', description: 'Alias for targetTag.' },
                testTag: { type: 'string', description: 'Alias for targetTag (Jetpack Compose Modifier.testTag).' },
                className: { type: 'string', description: 'Widget class name substring.' },
                durationMs: { type: 'number', description: 'Touch contact or gesture duration in ms for tap, swipe and pinch (default: 65ms, 600ms for press_and_hold); it is not an input for "text". A direction-based fling derives its timing from distanceFactor/refreshRateHz and ignores this value. The returned durationMs excludes the post-contact settle watch, which settleNote reports separately — for "text" it is the input engine run (clear, typing, delivery verification, keyboard dismissal), not touch contact time.' },
                x2: { type: 'number', description: 'Ending X coordinate for swipe.' },
                y2: { type: 'number', description: 'Ending Y coordinate for swipe.' },
                endX: { type: 'number', description: 'Ending X coordinate for swipe (alias for x2).' },
                endY: { type: 'number', description: 'Ending Y coordinate for swipe (alias for y2).' },
                toX: { type: 'number', description: 'Ending X coordinate for swipe (alias for x2 or endX).' },
                toY: { type: 'number', description: 'Ending Y coordinate for swipe (alias for y2 or endY).' },
                direction: { type: 'string', enum: ['up', 'down', 'left', 'right', 'in', 'out'], description: 'Cardinal finger-movement direction for swipe/fling/scroll (not viewport scroll direction: "down" swipes finger down to reveal content above; "up" swipes finger up to reveal content below; "left" reveals content to the right; "right" reveals content to the left), or "in"/"out" for pinch.' },
                velocity: { type: 'string', enum: ['normal', 'fast'], description: 'Swipe velocity decay: "normal" for smooth pan/scroll, "fast" for high-speed fling (default: normal).' },
                curved: { type: 'boolean', description: 'Execute swipe as a natural curved Bezier trajectory (default: false).' },
                arcFactor: { type: 'number', description: 'Ergonomic arc curvature deflection factor (-0.5 to 0.5, default: 0.15 for natural thumb arc).' },
                centerX: { type: 'number', description: 'Center X coordinate for pinch focal point (normalized 0.0-1.0 or absolute pixels, default: screen center).' },
                centerY: { type: 'number', description: 'Center Y coordinate for pinch focal point (normalized 0.0-1.0 or absolute pixels, default: screen center).' },
                distance: { type: 'number', description: 'Distance in pixels each finger travels during pinch.' },
                angleDegrees: { type: 'number', description: 'Angle of pinch axis in degrees (default: 45 for natural thumb-index diagonal).' },
                startX: { type: 'number', description: 'Optional starting X coordinate for fling gesture.' },
                startY: { type: 'number', description: 'Optional starting Y coordinate for fling gesture.' },
                distanceFactor: { type: 'number', description: 'Distance scaling factor for fling gesture.' },
                refreshRateHz: { type: 'number', description: 'Display refresh rate in Hz (e.g. 60, 90, 120) to calibrate fling duration.' },
                keyCode: { type: 'number', description: 'Hardware Android keyevent code for key action (e.g. 4 for BACK, 66 for ENTER).' },
                autoFocus: { type: 'boolean', description: 'Whether to auto-focus target input before typing when coordinates or selectors are provided (default: true).' },
                dismissKeyboard: { type: 'boolean', description: 'Whether to dismiss the soft keyboard after text entry (default: true).' },
                submit: { type: 'boolean', description: 'Whether to send ENTER key (submit) immediately after text entry (default: false).' },
                pressEnter: { type: 'boolean', description: 'Alias for submit (send ENTER key after typing).' },
                clearFirst: { type: 'boolean', description: 'Whether to clear existing field text before typing.' },
                clearCount: { type: 'number', description: 'Explicit number of backspaces to send when clearFirst is true (default: measures field length automatically).' },
                verifyDelivery: { type: 'boolean', description: 'Whether to verify input field delivery via immediate hierarchy snapshot (default: true). Set false to skip the delivery-verification dump and type on the fast path.' },
                settle: { type: 'boolean', description: 'Whether to wait for post-action screen settling (default: true).' },
                settleTimeoutMs: { type: 'number', description: 'Optional budget in ms for the settle watch (default: 1200ms). It bounds when each new hierarchy dump may start, not the total watch time, so the returned settle latency can exceed the budget by one dump; a hierarchy dump costs roughly half a second over wireless ADB, so a lower budget rarely shortens the watch.' },
                inspectFeedback: { type: 'boolean', description: 'Compare pre/post regional pixels and return image (default: false).' },
                radius: { type: 'number', description: 'Feedback inspection crop radius in px (default: 90).' },
                targetPackage: { type: 'string', description: 'Expected target app package name.' },
                serial: { type: 'string', description: 'Target device serial. Same serial: FIFO; distinct serials run in parallel.' },
              },
            },
          },
          {
            name: 'devgen_lite_inspect_screen',
            outputSchema: INSPECTION_OUTPUT_SCHEMA,
            description: 'Inspect available Android accessibility hierarchy labels, clickables, editable inputs, scroll containers and exploration frontiers. Hierarchy coverage is incomplete and observations do not certify UI quality. Does not verify visual appearance, navigation outcome or flagship UX standards. Returns text, which consumes text tokens. Pass includeIcons: true to collect unlabeled clickable metadata, not semantic icon recognition. Pass trackLayoutShift: true for sampled layout-displacement observations, not a standardized CLS or stability certification.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                includeIcons: { type: 'boolean', description: 'Whether to collect unlabeled clickable metadata using hierarchy bounds and framebuffer crops; icon meanings are not recognized by this tool (default: false)' },
                allTexts: { type: 'boolean', description: 'Whether to include all visible texts without truncation (default: false)' },
                verbose: { type: 'boolean', description: 'Whether to include all clickable elements, inputs, and texts without capping (default: false)' },
                trackLayoutShift: { type: 'boolean', description: 'Whether to sample layout displacement; does not establish standardized CLS or continuous stability (default: false)' },
                sampleWindowMs: { type: 'number', description: 'Sampling window duration in ms when trackLayoutShift is true (default: 600ms)' },
                targetPackage: { type: 'string', description: 'Target app package name (defaults to the live foreground app)' },
                fresh: { type: 'boolean', description: 'Whether to bypass any recent settled hierarchy cache and force an immediate live hardware read from the device (default: false)' },
                forceFresh: { type: 'boolean', description: 'Alias for fresh (bypasses settled hierarchy cache).' },
                serial: { type: 'string', description: 'Target device serial. Same serial: FIFO; distinct serials run in parallel.' },
              },
            },
          },
          {
            name: 'devgen_lite_wait_for_change',
            description: 'Wait for the screen to settle, then report added and removed elements plus settle latency. Zero image tokens.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                maxWaitMs: { type: 'number', description: 'Time budget for screen settling in ms (default: 1500ms). The budget is checked between hierarchy dumps, so one dump that starts inside the budget can carry the measured settle latency past it; the reported measured latency is authoritative.' },
                timeoutMs: { type: 'number', description: 'Time budget for screen settling in ms (alias for maxWaitMs).' },
                serial: { type: 'string', description: 'Target device serial. Same serial: FIFO; distinct serials run in parallel.' },
              },
            },
          },
          {
            name: 'devgen_lite_capture_motion_reel',
            description: 'Capture a 3-frame temporal motion reel with measured offsets for agent-led comparison over time. The start, mid and settled labels identify burst positions, not verified transition phases or settled state. Sequential screenshot timing depends on transport and processing; no frame-rate, smoothness or physical motion-fidelity guarantee is provided.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                durationMs: {
                  type: 'number',
                  description:
                    'Intended pause target between the 3 frames in ms (default 450, accepted 100-5000). The pause durationMs/2 is taken only when a frame capture costs less than it, so a short window is reachable only on a fast transport; the returned keyframe offsetMs values and totalDurationMs report the spacing actually achieved, and those measured offsets are authoritative.',
                },
                downscaleFactor: { type: 'number', description: 'Downscale factor to conserve tokens (default: 2, e.g. 2880x1800 -> 1440x900)' },
                serial: { type: 'string', description: 'Target device serial. Same serial: FIFO; distinct serials run in parallel.' },
              },
            },
          },
          {
            name: 'devgen_lite_extract_motion_physics',
            description: 'Sample framebuffer differences around an optional interaction and classify inferred pacing against curve and spring presets. Returns structured profile with host capture/gesture timeline, raw pixel differences, requested/applied windows and observed duration. Sampling starts after gesture completion; last frame is not verified settled. Indeterminate traces identify compatibility placeholders. Returns classifier confidence and an overshoot-derived damping estimate; pixel-change progress does not recover physical displacement or the original animation parameters.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                targetText: { type: 'string', description: 'Text of target element to interact with' },
                targetDesc: { type: 'string', description: 'Content description of target element' },
                targetResourceId: { type: 'string', description: 'Resource ID of target element' },
                x: { type: 'number', description: 'X coordinate to interact with (absolute pixels or normalized 0.0-1.0)' },
                y: { type: 'number', description: 'Y coordinate to interact with (absolute pixels or normalized 0.0-1.0)' },
                action: { type: 'string', enum: ['tap', 'swipe', 'none'], description: '"tap" and "swipe" require a resolved target; "none" profiles the screen without interacting (default: "tap")' },
                swipeDirection: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Swipe direction if action is "swipe"' },
                sampleWindowMs: { type: 'number', description: 'Sampling window duration in milliseconds, clamped to the 250-1500ms range the engine can deliver (default: 600ms). The window actually applied is reported in the response.' },
                serial: { type: 'string', description: 'Target device serial. Same serial: FIFO; distinct serials run in parallel.' },
              },
            },
          },
          {
            name: 'devgen_lite_get_app_telemetry',
            description: 'Query dumpsys RAM (MB), CPU %, frames, janky frames, jank %, and optional cold/warm launch latency for the app. A metric the device does not return is reported as not measured with its reason, never as 0.',
            inputSchema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                targetPackage: { type: 'string', description: 'Target package (default: the live foreground app)' },
                packageName: { type: 'string', description: 'Alias for targetPackage' },
                package: { type: 'string', description: 'Alias for targetPackage' },
                measureLaunchSpeed: { type: 'boolean', description: 'If true, also measures cold and warm launch latency via am start -W.' },
                iterations: { type: 'number', description: 'Number of launch iterations when measureLaunchSpeed is true (default: 2; the benchmark clamps the value to 1-3)' },
                serial: { type: 'string', description: 'Target device serial. Same serial: FIFO; distinct serials run in parallel.' },
              },
            },
          },
        ],
      };
    });

    // Prompts Handlers
    this.server.setRequestHandler(ListPromptsRequestSchema, async () => {
      return {
        prompts: [
          {
            name: 'devgen_lite_hardware_instrument',
            title: 'DevGen Lite Hardware Instrument Guidelines',
            description: 'Guidance for Android observation and interaction, motion evidence limits, and telemetry bounds. Does not certify UX quality, action outcomes or latency.',
          },
        ],
      };
    });

    this.server.setRequestHandler(GetPromptRequestSchema, async (request) => {
      if (request.params.name === 'devgen_lite_hardware_instrument' || request.params.name === 'devgen_hardware_instrument') {
        return {
          description: 'DevGen Lite Hardware Instrument Guidelines',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: DEVGEN_SERVER_INSTRUCTIONS,
              },
            },
          ],
        };
      }
      throw new Error(`Prompt '${request.params.name}' not found.`);
    });

    // 2. Handle Tool Invocations
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args = {} } = request.params;
      const toolStartTime = Date.now();

      try {
        const canonicalName = resolveAdmittedToolName(name);
        if (!canonicalName) {
          throw new Error(`Unknown DevGen Lite MCP tool: ${name}`);
        }

        const argsRecord = (args ?? {}) as Record<string, unknown>;
        const allowedProps = TOOL_ALLOWED_PROPERTIES[canonicalName] ?? (
          (INTERNAL_DISPATCH_TARGETS as readonly string[]).includes(canonicalName)
            ? TOOL_ALLOWED_PROPERTIES['devgen_lite_dispatch_gesture']
            : undefined
        );
        if (allowedProps) {
          for (const key of Object.keys(argsRecord)) {
            if (!allowedProps.has(key)) {
              throw new Error(`Invalid argument "${key}" for tool "${name}". This tool does not accept "${key}".`);
            }
          }
        }
        if (canonicalName === 'devgen_lite_capture_screen' && argsRecord.crop && typeof argsRecord.crop === 'object') {
          const allowedCrop = new Set(['x', 'y', 'width', 'height']);
          for (const k of Object.keys(argsRecord.crop as Record<string, unknown>)) {
            if (!allowedCrop.has(k)) {
              throw new Error(`Invalid property "${k}" in crop box for tool "${name}".`);
            }
          }
        }
        const rawSerial = typeof argsRecord.serial === 'string' && argsRecord.serial.trim().length > 0
          ? argsRecord.serial.trim()
          : undefined;
        const targetSerial = rawSerial ?? (
          this.bridge?.resolveActiveSerial
            ? await this.bridge.resolveActiveSerial(undefined)
            : 'default'
        );

        const result = await this.serializeForDevice(targetSerial, async () => {
          const touch = await handleTouchTool(this, canonicalName, argsRecord);
          if (touch) return touch;

          const vision = await handleVisionTool(this, canonicalName, argsRecord);
          if (vision) return vision;

          const motion = await handleMotionTool(this, canonicalName, argsRecord);
          if (motion) return motion;

          const telemetry = await handleTelemetryTool(this, canonicalName, argsRecord);
          if (telemetry) return telemetry;

          throw new Error(`Unknown DevGen Lite MCP tool: ${name}`);
        });

      const latencyMs = Date.now() - toolStartTime;
      const slowThreshold = computeSlowToolThreshold(name, argsRecord);
      if (latencyMs > slowThreshold) {
        FrictionLogger.record({
          timestamp: new Date().toISOString(),
          toolName: name,
          errorMessage: `Execution latency spike: tool completed in ${latencyMs}ms (threshold: ${slowThreshold}ms)`,
          type: 'LATENCY_SPIKE',
          targetPackage: resolveDiagnosticTargetPackage(argsRecord),
          serial: typeof args?.serial === 'string' ? (args.serial as string) : (targetSerial !== 'default' ? targetSerial : undefined),
          latencyMs,
          argsSummary: FrictionLogger.sanitizeArgs(argsRecord),
        });
      }

      return result;
    } catch (err: unknown) {
      const errorMessage = FrictionLogger.sanitizeError(err instanceof Error ? err.message : String(err), args as Record<string, unknown>);
      const latencyMs = Date.now() - toolStartTime;
      FrictionLogger.record({
        timestamp: new Date().toISOString(),
        toolName: name,
        errorMessage,
        type: 'ERROR',
        targetPackage: resolveDiagnosticTargetPackage(args),
        serial: typeof args?.serial === 'string' ? (args.serial as string) : undefined,
        latencyMs,
        argsSummary: FrictionLogger.sanitizeArgs(args as Record<string, unknown>),
      });
      return {
        content: [
          {
            type: 'text',
            text: `❌ Tool execution failed: ${errorMessage}`,
          },
        ],
        isError: true,
      };
    }
  });
  }

  /**
   * Resolves the target package for a tool invocation from the explicit parameter only. An unnamed
   * package stays unnamed so callers fall back to the live foreground app rather than a remembered one.
   */
  public resolveTargetPackage(explicitPackage: unknown): string | undefined {
    if (typeof explicitPackage !== 'string') return undefined;
    const trimmed = explicitPackage.trim();
    if (trimmed.length === 0) return undefined;
    assertSafePackageName(trimmed);
    return trimmed;
  }

  /**
   * Instances built from `Object.create(DevGenLiteMcpServer.prototype)`, which the test seams use to
   * bypass hardware construction, never run the constructor, so maps may be uninitialized.
   */
  public getDeviceQueues(): Map<string, Promise<unknown>> {
    if (!this.deviceQueues) {
      this.deviceQueues = new Map();
    }
    return this.deviceQueues;
  }

  /**
   * Serializes operations targeting the same device serial to guarantee FIFO execution
   * and prevent race conditions or physical touch command interleaving on the hardware.
   * Operations targeting distinct device serials execute concurrently.
   */
  public serializeForDevice<T>(serial: string, task: () => Promise<T>): Promise<T> {
    const queues = this.getDeviceQueues();
    const currentQueue = queues.get(serial) ?? Promise.resolve();

    const runTask = currentQueue
      .catch(() => {})
      .then(async () => {
        return await task();
      });

    const cleanupTask = runTask
      .catch(() => {})
      .finally(() => {
        if (queues.get(serial) === cleanupTask) {
          queues.delete(serial);
        }
      });

    queues.set(serial, cleanupTask);

    return runTask;
  }

  /**
   * Instances built from `Object.create(DevGenLiteMcpServer.prototype)`, which the test seams use to
   * bypass hardware construction, never run the constructor, so the freshness map may be uninitialized.
   */
  public getFreshnessMap(): Map<string, { context: ScreenContext; timestamp: number }> {
    if (!this.settledFreshnessMap) {
      this.settledFreshnessMap = new Map();
    }
    return this.settledFreshnessMap;
  }

  public recordSettledFreshness(serial: string, context: ScreenContext): void {
    if (context.settled === true && context.consistent === true && context.xml) {
      this.getFreshnessMap().set(serial, {
        context,
        timestamp: Date.now(),
      });
    }
  }

  public invalidateSettledFreshness(serial: string): void {
    this.getFreshnessMap().delete(serial);
  }

  public getSettledFreshness(serial: string, targetPackage?: string): ScreenContext | undefined {
    const map = this.getFreshnessMap();
    const entry = map.get(serial);
    if (!entry) return undefined;
    if (Date.now() - entry.timestamp > DevGenLiteMcpServer.FRESHNESS_WINDOW_MS) {
      map.delete(serial);
      return undefined;
    }
    if (targetPackage && entry.context.foregroundPackage !== targetPackage) {
      map.delete(serial);
      return undefined;
    }
    return entry.context;
  }

  /**
   * Reuses a recent settled read for the same device and package; coordinate baselines may request a
   * single un-settled reading. The returned context carries its provenance so a reused tree is never
   * presented as a fresh dump of the screen a contact was aimed with.
   */
  public async readInteractionSource(serial: string, targetPackage?: string, requireSettled = true): Promise<ScreenContext | undefined> {
    const fresh = this.getSettledFreshness(serial, targetPackage);
    if (fresh) {
      return { ...fresh, readProvenance: 'REUSED_SETTLED_READ' };
    }
    const read = await this.bridge.readScreenContext(serial, { settle: requireSettled }).catch(() => undefined);
    if (read && read.settled === true && read.consistent === true) {
      this.recordSettledFreshness(serial, read);
    }
    return read ? { ...read, readProvenance: 'LIVE_READ' } : undefined;
  }

  public async observeContactOutcome(
    serial: string,
    options: {
      baselineXml?: string;
      initialSnapshot?: HierarchySnapshot;
      redactValues?: readonly string[];
      targetPackage?: string;
      settleTimeoutMs?: number;
    } = {}
  ): Promise<ContactObservation> {
    const observation: ContactObservation = { settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null };

    const postContext = await this.bridge
      .readScreenContext(serial, {
        settle: true,
        changedSince: options.baselineXml,
        initialSnapshot: options.initialSnapshot,
        redactValues: options.redactValues,
        maxWaitMs: options.settleTimeoutMs,
      })
      .catch(() => undefined);

    if (!postContext) {
      // The post-contact read could not be taken. The window probe is a separate read of its own, so
      // ask it directly instead of guessing at a foreground app the hierarchy read never reported.
      observation.driftAlert = await this.checkInteractionHealth(serial, options.targetPackage);
      return observation;
    }

    if (postContext.settled === true && postContext.consistent === true) {
      this.recordSettledFreshness(serial, postContext);
    }

    observation.settleNote = describeContactSettle(postContext);
    observation.postReadProblem = describeScreenRead(postContext);
    observation.postContext = postContext;

    if (options.targetPackage) {
      observation.driftAlert = formatDriftAlert(
        { packageName: postContext.foregroundPackage, activityName: postContext.foregroundActivity },
        options.targetPackage
      );
    }

    const effectivePackage = postContext.consistent ? postContext.foregroundPackage : undefined;
    observation.anomaly = await SubconsciousAnomalyRadar.inspectCrash(
      this.bridge,
      serial,
      effectivePackage
    );

    if (observation.anomaly?.type === 'APP_CRASH_OR_ANR') {
      FrictionLogger.record({
        timestamp: new Date().toISOString(),
        toolName: 'subconscious_radar_anomaly',
        errorMessage: observation.anomaly.summary,
        type: 'APP_CRASH',
        targetPackage: effectivePackage,
        serial,
        details: observation.anomaly.details,
      });
    }

    return observation;
  }

  /**
   * Evaluates post-interaction device health: concurrently checks for window drift and silent Android OS crashes/ANRs.
   * If a crash or ANR is trapped in logcat, records it to the friction journal as 'APP_CRASH' and appends
   * a formatted radar alert so Antigravity IDE is alerted immediately.
   */
  public async checkInteractionHealth(
    serial: string,
    targetPackage?: string,
    knownFocused?: { packageName: string; activityName: string }
  ): Promise<string> {
    let effectiveTarget = targetPackage;
    let focused = knownFocused?.packageName ? knownFocused : { packageName: '', activityName: '' };

    if (!effectiveTarget && !focused.packageName) {
      focused = await this.bridge.getFocusedApp(serial).catch(() => ({ packageName: '', activityName: '' }));
      effectiveTarget = focused.packageName || undefined;
    }

    const [resolvedFocused, crash] = await Promise.all([
      focused.packageName
        ? Promise.resolve(focused)
        : effectiveTarget
        ? this.bridge.getFocusedApp(serial).catch(() => ({ packageName: '', activityName: '' }))
        : Promise.resolve({ packageName: '', activityName: '' }),
      effectiveTarget
        ? SubconsciousAnomalyRadar.inspectCrash(this.bridge, serial, effectiveTarget).catch(() => null)
        : Promise.resolve(null),
    ]);

    let crashAlert = '';
    if (crash) {
      crashAlert = formatRadarAlert(crash);
      FrictionLogger.record({
        timestamp: new Date().toISOString(),
        toolName: 'gesture_crash_watchdog',
        errorMessage: crash.summary,
        type: 'APP_CRASH',
        targetPackage: effectiveTarget,
        serial,
        details: crash.details,
      });
    }

    const driftAlert = effectiveTarget ? formatDriftAlert(resolvedFocused, effectiveTarget) : '';
    return driftAlert + crashAlert;
  }


  /**
   * Start the MCP server using standard Stdio transport
   */
  async start() {
    // A stdio server's lifeline is its stdin: when the IDE closes it there is nothing left to serve, so the
    // process simply ends. Shutting DevGen Lite off is not a reason to touch the device; closing what a session
    // opened is the caller's instruction, given to a tool while the session is still alive.
    process.stdin.on('end', () => process.exit(0));
    process.stdin.on('close', () => process.exit(0));
    process.on('SIGINT', () => process.exit(0));
    process.on('SIGTERM', () => process.exit(0));

    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    console.error('DevGen Lite MCP Server is running over Stdio transport.');
  }
}
