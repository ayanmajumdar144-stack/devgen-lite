# DevGen Lite MCP Server

DevGen Lite is a local, stateless Android sensory-motor [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) bridge over stdio. It gives an MCP-compatible AI client live Android accessibility observations, screen captures, requested gesture dispatch, motion-profile measurements, and device telemetry.

> **Responsibility boundary:** DevGen Lite *perceives physical facts and dispatches requested contacts*. Your AI client interprets observations, chooses scope, manages approvals, and evaluates outcomes — DevGen Lite does not supply UX verdicts, parity grades, HTML/report exporters, session cleanup tools, or general shell wrappers.

---

## Prerequisites

- **Node.js:** `^22.13.0 || >=24.0.0` (declared in `package.json` `engines.node`). Use the latest security patch of a supported release line; the minimum version is a compatibility floor, not a security recommendation.
- **ADB (Android Debug Bridge):** Available on `PATH` (or configured via `ADB_PATH`).
- **Android device or emulator:** USB debugging (or authorized wireless ADB) enabled and authorized. A single connected online device is adopted automatically; pass `serial` when targeting a specific device among multiple.

---

## Installation & Local Setup

```bash
npm ci
npm run check
```

To run the MCP server directly from the compiled build:

```bash
npm run mcp
# or during local TypeScript development:
npm run mcp:dev
```

`npm run build` outputs the server entrypoint at `dist/mcp/index.js`.

---

## Configuration

Copy `.env.example` if you want to reference supported environment variables, or pass them through your MCP client's `env` block:

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `ADB_PATH` | No | `adb` on `PATH` | Custom path to the `adb` executable. |
| `DEVGEN_FRICTION_LOG_DIR` | No | `.devgen/logs` under launcher cwd | Directory (not a file path) for the local JSONL friction journal. |
| `DEVGEN_SLOW_TOOL_MS` | No | `5000` | Latency threshold (ms) above which a tool call is logged as a spike. |

**Local friction journal:** Tool failures, latency spikes, and trapped logcat crash/ANR alerts are written locally to `DEVGEN_FRICTION_LOG_DIR` (or `.devgen/logs` under the process working directory). Entries record device serial, sanitized numeric/boolean arguments, and local logcat crash traces (up to 4,000 characters). Logs stay on disk and can be cleared by deleting the log directory.

---

## MCP Client Configuration

Configure your MCP client's stdio launcher with `node` and the absolute path to `dist/mcp/index.js` in your local build (see `.agents/mcp_config.example.json`):

```json
{
  "mcpServers": {
    "devgen-lite": {
      "command": "node",
      "args": ["<absolute-path-to-this-repository>/dist/mcp/index.js"],
      "env": {}
    }
  }
}
```

Client-specific configuration, published-package installation, and cross-client compatibility require separate validation.

---

## Architecture Overview

DevGen Lite operates as a **pure stateless hardware bridge** with no persistent app topology cache or artificial operational modes:

```text
src/
├── mcp/            # Stdio server, tool/prompt registration, handlers, friction logger
├── device/         # ADB bridge, crash/ANR radar, dumpsys telemetry service
├── touch/          # Gesture math, input sanitizer, UI node finder, DEX helper deployers
├── vision/         # Screen capture, PNG codec, motion tracker, motion physics engine
├── benchmark/      # Cold/warm launch speedometer (am start -W)
├── types/          # Device, gesture, observation, telemetry, vision & contract types
└── testing/        # Device-independent protocol/contract/visual tests & smoke harness
```

- **Concurrency:** Calls targeting the same device `serial` execute strictly FIFO to prevent touch interleaving and state corruption on the physical device; calls targeting distinct serials run in parallel.
- **Helper DEX deployment:** Fast hierarchy inspection (`src/touch/inspect-helper.ts`), dual-pointer pinch (`src/touch/pinch-helper.ts`), and Unicode clipboard input fallback (`src/touch/clipboard-helper.ts`) deploy precompiled single-class `.dex` payloads to `/data/local/tmp/` via `app_process` under shell UID (2000).
- **Contracts & boundaries:** See [ARCHITECTURE.md](ARCHITECTURE.md) for the full responsibility boundary and `src/types/operational-contract.ts` for runtime contracts.

---

## Registered Tools & Prompt

The runtime `tools/list` catalogue is authoritative. There are **7 tools**; `devgen_lite_hardware_instrument` is an MCP prompt, not a tool.

| Category | Tool | Summary & Key Parameters |
| --- | --- | --- |
| Observation | `devgen_lite_inspect_screen` | Reads live Android accessibility hierarchy labels, clickables, editable inputs, scroll containers, and frontiers (`includeIcons`, `allTexts`, `verbose`, `trackLayoutShift`, `sampleWindowMs`, `targetPackage`, `fresh`, `forceFresh`, `serial`). |
| Observation | `devgen_lite_capture_screen` | Captures the active screen as a Base64 PNG for holistic visual inspection (`targetPackage`, `crop` or `x`/`y`/`width`/`height`, `scale`, `maxDimension`, `force`, `serial`). Caps the long edge at 1440 px when neither `scale` nor `maxDimension` is set. |
| Observation | `devgen_lite_capture_motion_reel` | Captures a 3-frame temporal motion reel with measured `offsetMs` values (`durationMs` 100–5000, `downscaleFactor`, `serial`). |
| Observation | `devgen_lite_wait_for_change` | Waits for screen settling and reports added/removed elements and measured settle latency (`maxWaitMs`, `timeoutMs`, `serial`). |
| Interaction | `devgen_lite_dispatch_gesture` | Dispatches physical touch or input (`action`: `tap`, `press_and_hold`, `swipe`, `scroll`, `scroll_up`, `scroll_down`, `scroll_left`, `scroll_right`, `fling`, `pinch`, `text`, `key`, `dismiss_keyboard`). Supports coordinates/selectors (`x`, `y`, `targetLabel`, `desc`, `resourceId`, `targetTag`/`tag`/`testTag`, `className`), motion options (`durationMs`, `direction`, `velocity`, `curved`, `arcFactor`, `centerX`, `centerY`, `distance`, `angleDegrees`, `distanceFactor`, `refreshRateHz`), input options (`text`, `keyCode`, `autoFocus`, `dismissKeyboard`, `submit`/`pressEnter`, `clearFirst`, `clearCount`, `verifyDelivery`), observation options (`settle`, `settleTimeoutMs`, `inspectFeedback`, `radius`), `targetPackage`, and `serial`. |
| Motion evidence | `devgen_lite_extract_motion_physics` | Samples framebuffer differences around an optional interaction and classifies inferred pacing against presets (`targetText`, `targetDesc`, `targetResourceId`, `x`, `y`, `action`: `tap`\|`swipe`\|`none`, `swipeDirection`, `sampleWindowMs` clamped 250–1500, `serial`). |
| Telemetry | `devgen_lite_get_app_telemetry` | Queries `dumpsys` RAM (MB), CPU %, frames, janky frames, jank %, and optional launch latency via `am start -W` (`targetPackage`/`packageName`/`package`, `measureLaunchSpeed`, `iterations` clamped 1–3, `serial`). |

- **Prompt:** `devgen_lite_hardware_instrument` — Returns the server's runtime observation, gesture, motion, and evidence-boundary guidelines.

---

## Usage Examples

Example MCP `tools/call` argument payloads:

**Inspect the current screen (without image payloads):**

```json
{
  "name": "devgen_lite_inspect_screen",
  "arguments": {
    "targetPackage": "com.example.app",
    "fresh": true
  }
}
```

**Capture a full screen image capped at 1280 px on the long edge:**

```json
{
  "name": "devgen_lite_capture_screen",
  "arguments": {
    "maxDimension": 1280,
    "targetPackage": "com.example.app"
  }
}
```

**Tap a button by accessibility label and wait for settling:**

```json
{
  "name": "devgen_lite_dispatch_gesture",
  "arguments": {
    "action": "tap",
    "targetLabel": "Continue",
    "settle": true,
    "targetPackage": "com.example.app"
  }
}
```

**Type text into the focused input and submit:**

```json
{
  "name": "devgen_lite_dispatch_gesture",
  "arguments": {
    "action": "text",
    "text": "hello world",
    "clearFirst": true,
    "submit": true
  }
}
```

**Collect RAM/CPU/jank telemetry and 2 launch-speed runs:**

```json
{
  "name": "devgen_lite_get_app_telemetry",
  "arguments": {
    "targetPackage": "com.example.app",
    "measureLaunchSpeed": true,
    "iterations": 2
  }
}
```

---

## Validation

| Command | Purpose |
| --- | --- |
| `npm run check` | Runs architecture gate & tests (`check:arch`), `tsc --noEmit`, `eslint src`, clean `build`, and device-independent unit suites (`test:context`, `test:visual`, `test:protocol:unit`). |
| `npm run test:all` | Runs `check:arch`, `test:context`, `test:visual`, and `test:protocol` (builds first, then runs protocol unit tests). |
| `npm run check:arch` | Verifies architectural invariants, tool surface/schema parity, and documentation rules. |
| `npm run test-mcp -- --protocol-only` | Smoke-tests the compiled stdio server without calling an Android device. |

The default device smoke harness (`npm run test-mcp`) uses a reviewed no-touch request allowlist; `--interactions` explicitly enables state-changing device tests. Harness policy does not alter production permissions.

Live-device behavior, timing/fidelity, dependency security, installation, and client compatibility require separate evidence. Passing checks is not release certification.

---

## Task Authority, Evidence Limits & Known Limitations

- **Task boundaries:** White-box/black-box visibility is independent of reference/target role and editing authority. Source availability grants neither interaction nor editing permission. Evidence comparison is not clone certification. Contracts guide the agent; they are not a global tool lock or external editor permission enforcement.
- **Structural inspection:** Structural responses avoid image payloads but still consume text tokens and device-read latency. Inspection does not verify visual appearance or intended outcomes. Hierarchy coverage is incomplete.
- **Visual & motion captures:** Full-screen capture supports holistic inspection. Motion reels contain three timestamped frames, not continuous video; stage labels (`start`, `mid`, `settled`) do not prove settlement, frame rate, or smoothness. A capture that states no resolution is capped at 1440 px on the long edge; `scale` (including `scale: 1`) or `maxDimension` states the resolution explicitly.
- **Touch & input limits:** Device interactions can change application state. Contacts have no heuristic keyboard interlock — inspect available geometry and request keyboard dismissal explicitly; missing geometry does not prove clearance. Android `input text` treats `%s` as a space; non-ASCII text falls back to clipboard injection via the embedded helper DEX.
- **Action verification & atomicity:** Interaction responses report `Action Dispatch` (`DISPATCHED` or `NOT_CONFIRMED`), `Post-action Observation` (`UNAVAILABLE`, `UNCONFIRMED`, or `READ`), and `Intended User Outcome: NOT_VERIFIED`. Missing indicators and modal-absence-only checks remain unverified. Execution is not transactional; partial effects can remain on failure.
- **Discovery & statelessness:** Eligible-label exhaustion does not prove full app coverage. Exploration can activate state-changing controls; no semantic safety screening is performed. Navigation-label filtering remains a traversal policy, not a safety guarantee. Traversal stack and attempted labels are call-local: automatic frontier resume is not supported. Re-check live state before using routes; new explorations start fresh.
- **Motion & physical evidence:** Optical capture and motion profiles are raw observations, not recovered source tokens or original animation parameters. Motion classification matches pixel-change traces against presets; no parity score, acceptance threshold, or automatic correspondence is supplied. `liveEvidence` explains inspection eligibility or rejection. `evidenceBoundary` exposes motion limits and live observation boundaries. Correspondence, build freshness, and visual/behavioral parity remain unverified. Missing metadata does not prove an unchanged build.
- **Telemetry:** `NOMINAL` means implemented checks reported no deviations; coverage is incomplete. Missing measurements are reported as not measured with their reason, never as `0`. Missing measurements are not health, compliance, or defect evidence.
- **Embedded DEX binaries:** The repository includes three first-party, base64-encoded precompiled Android `.dex` helpers (`devgen.DevGenClip`, `devgen.DevGenInspect`, `devgen.DevGenPinch`) redistributed under the project's MIT License (`src/touch/clipboard-helper.ts`, `src/touch/inspect-helper.ts`, `src/touch/pinch-helper.ts`). Their corresponding `.java` sources are not currently bundled in this repository.

---

## Contributing & License

Contributions are welcome — please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

This project is licensed under the **MIT License**; see [LICENSE](LICENSE). See [AGENTS.md](AGENTS.md) for developer invariants and [instructions.md](instructions.md) for packaged agent guidance.
