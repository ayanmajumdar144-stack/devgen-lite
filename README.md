# DevGen Lite

[![CI](https://github.com/ayanmajumdar144-stack/devgen-lite/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ayanmajumdar144-stack/devgen-lite/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/node-%5E22.13.0%20%7C%7C%20%3E%3D24.0.0-339933?logo=node.js&logoColor=white)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**DevGen Lite** is a local, stateless Android sensory-motor [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server over stdio. It gives MCP-compatible AI coding agents direct access to live Android UI hierarchies, screen captures, requested gesture dispatch, pixel-based motion profiling, and `dumpsys` app telemetry — without baking in subjective UX verdicts, report generators, or hidden state.

> **Pure complementarity:** DevGen Lite *perceives physical facts and dispatches requested contacts*. Your AI client interprets observations, decides scope, manages approvals, and evaluates outcomes.

---

## Who It Is For

- Developers pairing an MCP-capable AI client with a physical Android device or emulator over ADB.
- Engineers who want deterministic, auditable tool responses (`DISPATCHED` vs `NOT_CONFIRMED`, `NOT_VERIFIED` outcomes, explicit missing-metric reasons) instead of heuristic pass/fail verdicts.
- Teams building or inspecting Android UI flows who need clean separation between observation, gesture dispatch, and source-code edits.

---

## Key Capabilities

| Area | Capability |
| --- | --- |
| **Structural Observation** | Reads live Android accessibility hierarchy labels, clickables, editable inputs, scroll containers, and keyboard geometry via `devgen_lite_inspect_screen`. |
| **Visual Observation** | Captures full-screen or cropped Base64 PNG images (`devgen_lite_capture_screen`) with optional scaling/deduplication, plus 3-frame temporal reels (`devgen_lite_capture_motion_reel`). |
| **Interaction & Input** | Dispatches `tap`, `press_and_hold`, `swipe`, `scroll`, `fling`, dual-pointer `pinch`, `text` (ASCII direct + Unicode clipboard fallback), hardware `key`, and `dismiss_keyboard` via `devgen_lite_dispatch_gesture`. |
| **Settling & Change Detection** | Waits for screen settlement and diffs added/removed hierarchy nodes (`devgen_lite_wait_for_change`). |
| **Motion Evidence** | Samples framebuffer differences around an optional interaction and classifies inferred pacing against curve/spring presets (`devgen_lite_extract_motion_physics`). |
| **OS Telemetry** | Queries `dumpsys` RAM (MB), CPU %, frame/jank metrics, and optional cold/warm launch latency via `am start -W` (`devgen_lite_get_app_telemetry`). |
| **Concurrency & Diagnostics** | Strict per-device FIFO queue (distinct serials run in parallel), package/component shell validation, secret-redacted local JSONL friction journal, and logcat crash/ANR radar. |

---

## Architecture

```mermaid
flowchart LR
  Client["MCP Client (AI Agent / IDE)"] <-->|"JSON-RPC over stdio"| Server["DevGenLiteMcpServer (src/mcp/server.ts)"]
  Server --> Queue["Per-Device FIFO Queue"]
  Queue --> Handlers["Handlers (src/mcp/handlers/*)"]
  Handlers --> Touch["TouchEngine & UiNodeFinder"]
  Handlers --> Vision["ScreenCapture & Motion Engines"]
  Handlers --> Telemetry["TelemetryService & LaunchSpeedometer"]
  Touch --> Dex["DexDeployer (DevGenClip / Inspect / Pinch)"]
  Touch --> Adb["AdbBridge (src/device/adb-bridge.ts)"]
  Vision --> Adb
  Telemetry --> Adb
  Dex --> Adb
  Adb --> Device["Android Device / Emulator (ADB)"]
  Server --> Journal["FrictionLogger (.devgen/logs/friction.jsonl)"]
```

- **Stateless execution:** No persistent app topology cache, operational modes, or disk-backed route graph. Calls targeting the same device `serial` execute strictly FIFO to prevent touch interleaving; distinct serials execute in parallel.
- **On-device helpers:** Three single-class `.dex` helpers (`devgen.DevGenClip`, `devgen.DevGenInspect`, `devgen.DevGenPinch`) are deployed to `/data/local/tmp/` with read-only permissions (`chmod 444`) and SHA-256 verification via `sha256sum`, and run via `app_process` under shell UID (2000). Legacy embedded helpers fall back to strict `wc -c` byte-size verification only when `sha256sum` is unavailable; clean-room `DevGenClip` (`DEX 038`, `8,556 B`) is the **promoted active target** on `shell_v2`-capable Android 14 (API 34) devices, uses immutable SHA-256-derived remote paths, requires strict single-line `sha256sum` verification with **no** `wc -c` fallback, and fails closed on non-API-34 or non-`shell_v2` devices (no silent legacy fallback).
- See [ARCHITECTURE.md](ARCHITECTURE.md) for the full sequence diagram, module responsibilities, error handling, and security boundaries.

---

## Prerequisites

- **Node.js:** `^22.13.0 || >=24.0.0` (compatibility floor declared in `package.json`; use the latest security patch of a supported release line).
- **ADB (Android Debug Bridge):** Available on `PATH` or configured via `ADB_PATH`.
- **Android device or emulator:** USB debugging (or authorized wireless ADB) enabled and authorized. A single connected online device is adopted automatically; pass `serial` when targeting a specific device among multiple.

---

## Installation & Setup

```bash
git clone https://github.com/ayanmajumdar144-stack/devgen-lite.git
cd devgen-lite
npm ci
npm run check
```

Run the server directly from the compiled output (`dist/mcp/index.js`):

```bash
npm run mcp
# or during local TypeScript development:
npm run mcp:dev
```

---

## Configuration

See [.env.example](.env.example) for the supported environment variables:

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `ADB_PATH` | No | `adb` on `PATH` | Custom path to the `adb` executable. |
| `DEVGEN_FRICTION_LOG_DIR` | No | `.devgen/logs` under launcher cwd | Directory (not a file path) for the local JSONL friction journal. |
| `DEVGEN_SLOW_TOOL_MS` | No | `5000` | Latency threshold (ms) above which a tool call is recorded as a spike. |

**MCP client configuration** (see [.agents/mcp_config.example.json](.agents/mcp_config.example.json)):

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

## Registered Tools & Prompt

The runtime `tools/list` catalogue is authoritative. There are **7 tools**; `devgen_lite_hardware_instrument` is an MCP prompt, not a tool.

| Category | Name | Summary & Key Parameters |
| --- | --- | --- |
| Observation | `devgen_lite_inspect_screen` | Live accessibility hierarchy labels, clickables, inputs, scroll containers, and keyboard geometry (`includeIcons`, `allTexts`, `verbose`, `trackLayoutShift`, `sampleWindowMs`, `targetPackage`, `fresh`, `forceFresh`, `serial`). |
| Observation | `devgen_lite_capture_screen` | Base64 PNG capture for holistic inspection (`targetPackage`, `crop` or `x`/`y`/`width`/`height`, `scale`, `maxDimension`, `force`, `serial`). Caps the long edge at 1440 px when neither `scale` nor `maxDimension` is set. |
| Observation | `devgen_lite_capture_motion_reel` | 3-frame temporal motion reel with measured `offsetMs` values (`durationMs` 100–5000, `downscaleFactor`, `serial`). |
| Observation | `devgen_lite_wait_for_change` | Waits for settling and reports added/removed elements and measured latency (`maxWaitMs`, `timeoutMs`, `serial`). |
| Interaction | `devgen_lite_dispatch_gesture` | Physical touch/input (`action`: `tap`, `press_and_hold`, `swipe`, `scroll`, `scroll_up`, `scroll_down`, `scroll_left`, `scroll_right`, `fling`, `pinch`, `text`, `key`, `dismiss_keyboard`). Supports coordinates/selectors, motion options, input options (`text`, `keyCode`, `autoFocus`, `dismissKeyboard`, `submit`/`pressEnter`, `clearFirst`, `clearCount`, `verifyDelivery`), observation options (`settle`, `settleTimeoutMs`, `inspectFeedback`, `radius`), `targetPackage`, and `serial`. |
| Motion evidence | `devgen_lite_extract_motion_physics` | Framebuffer difference sampling and preset pacing classification (`targetText`, `targetDesc`, `targetResourceId`, `x`, `y`, `action`: `tap`\|`swipe`\|`none`, `swipeDirection`, `sampleWindowMs` clamped 250–1500, `serial`). |
| Telemetry | `devgen_lite_get_app_telemetry` | `dumpsys` RAM (MB), CPU %, frames, janky frames, jank %, and optional `am start -W` launch latency (`targetPackage`/`packageName`/`package`, `measureLaunchSpeed`, `iterations` clamped 1–3, `serial`). |
| Prompt | `devgen_lite_hardware_instrument` | Returns runtime observation, gesture, motion, and evidence-boundary guidelines. |

---

## Usage Examples

**1. Inspect the active screen (text only, no image payload):**

```json
{
  "name": "devgen_lite_inspect_screen",
  "arguments": {
    "targetPackage": "com.example.app",
    "fresh": true
  }
}
```

**2. Capture a full-screen screenshot capped at 1280 px on the long edge:**

```json
{
  "name": "devgen_lite_capture_screen",
  "arguments": {
    "maxDimension": 1280,
    "targetPackage": "com.example.app"
  }
}
```

**3. Tap by accessibility label and wait for settling:**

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

**4. Enter text into the focused field and submit:**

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

**5. Collect RAM/CPU/jank telemetry and launch latency (2 iterations):**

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
| `npm run check` | Runs `check:arch`, `tsc --noEmit`, `eslint src`, clean `build`, and device-independent unit suites (`test:context`, `test:visual`, `test:protocol:unit`). |
| `npm run test:all` | Runs `check:arch`, `test:context`, `test:visual`, and `test:protocol` (rebuilds first, then runs protocol unit tests). |
| `npm run check:arch` | Enforces architectural invariants, tool surface/schema parity, and documentation contracts. |
| `npm run test-mcp -- --protocol-only` | Smoke-tests the compiled stdio server handshake and 7-tool catalogue without device calls. |

The default device harness (`npm run test-mcp`) uses a reviewed no-touch request allowlist; `--interactions` explicitly enables state-changing device tests. Live-device behavior, timing/fidelity, dependency security, installation, and client compatibility require separate evidence. Passing checks is not release certification.

---

## Capabilities, Evidence Limits & Known Limitations

- **Task boundaries:** White-box/black-box visibility is independent of reference/target role and editing authority. Source availability grants neither interaction nor editing permission. Evidence comparison is not clone certification. Contracts guide the agent; they are not a global tool lock or external editor permission enforcement.
- **Structural inspection:** Structural responses avoid image payloads but still consume text tokens and device-read latency. Hierarchy coverage is incomplete and does not verify visual appearance or intended outcomes.
- **Visual & motion captures:** Motion reels contain three timestamped frames, not continuous video; stage labels (`start`, `mid`, `settled`) do not prove settlement, frame rate, or smoothness. Captures without explicit resolution cap the long edge at 1440 px; pass `scale` (including `scale: 1`) or `maxDimension` to state resolution explicitly.
- **Touch & input:** Contacts have no heuristic keyboard interlock — inspect available geometry and dismiss the keyboard explicitly. Scroll/flick directions (`scroll_up`, `scroll_down`, `scroll_left`, `scroll_right`, `direction`) specify **finger movement**, not viewport scroll direction: `scroll_down` swipes the finger downward (dragging content down to reveal items above/toward the top), while `scroll_up` swipes the finger upward (dragging content up to reveal items below/toward the bottom). Android `input text` treats `%s` as a space; non-ASCII text falls back to clipboard injection via `devgen.DevGenClip`.
- **Action verification & atomicity:** Interaction responses report `Action Dispatch` (`DISPATCHED` or `NOT_CONFIRMED`), `Post-action Observation` (`UNAVAILABLE`, `UNCONFIRMED`, or `READ`), and `Intended User Outcome: NOT_VERIFIED`. Missing indicators and modal-absence-only checks remain unverified. Execution is not transactional; partial effects can remain on failure.
- **Discovery & statelessness:** Eligible-label exhaustion does not prove full app coverage. Exploration can activate state-changing controls; no semantic safety screening is performed. Traversal stack and attempted labels are call-local: automatic frontier resume is not supported. New explorations start fresh.
- **Motion evidence:** Profiles match pixel-change traces against presets and do not recover original animation parameters or physical displacement. `liveEvidence` explains inspection eligibility or rejection. `evidenceBoundary` exposes motion limits and live observation boundaries. Correspondence, build freshness, and visual/behavioral parity remain unverified.
- **Telemetry:** `NOMINAL` means implemented checks reported no deviations; coverage is incomplete. Missing metrics are reported as not measured with their reason, never as `0`. Launch-speed benchmarking force-stops the target package.
- **Embedded DEX binaries & clean-room source:** Clean-room MIT-licensed `android-helpers/src/devgen/DevGenClip.java` builds reproducibly in CI (`DEX 038`, `8,556 B`, static `dexdump -d` policy scan passed), passed Xiaomi Pad 6 (Android 14 / API 34, HyperOS `OS2.0`) physical validation, and is the **active production `DevGenClip` target** (`src/touch/clean-room-clip-dex.ts`, strict API 34 + `shell_v2` fail-closed policy, pinned allowlist). The retained legacy embedded `DevGenClip` (`DEX 035`, `2,948 B`, `src/touch/clipboard-helper.ts`) serves only rollback and explicit internal programmatic opt-out (unreachable via MCP). Legacy `devgen.DevGenInspect` (`5,832 B`) and `devgen.DevGenPinch` (`4,268 B`) remain embedded under the MIT License; their original `.java` sources are absent.

---

## Troubleshooting & FAQ

- **`device unauthorized` / no devices found:** Enable USB debugging on the device, unlock the screen, accept the RSA fingerprint prompt, and verify `adb devices` shows `device`. Set `ADB_PATH` if `adb` is not on `PATH`.
- **Multiple devices connected:** Pass `"serial": "<device-serial>"` explicitly on tool calls.
- **Where are failure/latency logs stored?** Under `DEVGEN_FRICTION_LOG_DIR`, or `.devgen/logs/friction.jsonl` relative to the launcher's working directory (which may be your IDE/client directory unless `DEVGEN_FRICTION_LOG_DIR` is set). Device serials are always pseudonymized (`device:<12-hex-sha256>`), request args retain only reviewed numeric/boolean metadata, and `targetPackage` plus `APP_CRASH` `details` are omitted by default. Persisting `targetPackage` and sanitized crash summaries requires `DEVGEN_FRICTION_LOG_PACKAGES=1`; persisting raw Logcat crash excerpts (up to 4,000 characters) requires **both** `DEVGEN_FRICTION_LOG_PACKAGES=1` and `DEVGEN_INCLUDE_RAW_CRASH_EXCERPT=1`. See [SECURITY.md](SECURITY.md) for privacy warnings. Delete the directory to clear logs.
- **Why does `npm ci` warn about `esbuild` install script?** `esbuild` is a dev-only dependency pulled in by `tsx`. Its platform binary is installed via `optionalDependencies`, so blocking the `postinstall` script does not affect builds or tests.
- **Wireless ADB feels slow:** Wireless hierarchy dumps can take ~0.5 s each; raise `DEVGEN_SLOW_TOOL_MS` if routine calls trigger latency-spike entries in the friction journal.
- **Does DevGen Lite work as a published npm package?** It is currently designed for local build usage via `dist/mcp/index.js`; npm registry publishing has not been configured or validated.

---

## Community, Security & License

- **Contributing & Release Process:** [CONTRIBUTING.md](CONTRIBUTING.md)
- **Code of Conduct:** [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Security Policy:** [SECURITY.md](SECURITY.md)
- **Changelog:** [CHANGELOG.md](CHANGELOG.md)
- **Developer Invariants:** [AGENTS.md](AGENTS.md) and [instructions.md](instructions.md)
- **License:** [MIT License](LICENSE)
