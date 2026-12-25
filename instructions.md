# DevGen Lite - Native MCP Operating Instructions

DevGen Lite is a local sensory-motor MCP bridge for a connected Android device or emulator. Use the registered tool catalogue for available operations; the connected agent interprets evidence and decides what to do.

## 1. Exclusive Hardware Actuation & Sensory Invariant
- **Strictly No Ad-hoc Shell Scripts:** For all device interactions—inspecting UI hierarchy, observing screens, dispatching taps/swipes, entering text, dismissing the soft keyboard (`devgen_lite_dispatch_gesture` with action "dismiss_keyboard"), or measuring launch latency (`devgen_lite_get_app_telemetry` with measureLaunchSpeed)—you MUST use DevGen Lite's official devgen_lite_* MCP tools. A launch-speed measurement force-stops the package to time a cold start, so it is never used inside an interaction flow.
- **Supported Device Operations:** Use registered DevGen Lite tools rather than ad-hoc device scripts for supported operations. Tool availability does not guarantee latency, touch fidelity, keyboard clearance or UX quality.

## 2. Evidence-Based Observation Pipeline
Structural text responses avoid image payloads but still consume text tokens; latency depends on device reads and processing.
1. **Structural Inspection (devgen_lite_inspect_screen):** Read available hierarchy labels, clickables, inputs and scroll containers after arrival or transitions. Hierarchy coverage is incomplete; response consumes text tokens.
2. **Physical Touch Actuation (devgen_lite_dispatch_gesture):**
   - Dispatch coordinate or semantic-label contact; settling can record changes, not proof of the intended outcome.
   - Set settle: false to skip the post-contact observation: no settle verdict, no post-action observation and no Next Screen Elements are returned, while a combined drift and crash health probe still runs and reports through driftAlert. No latency guarantee is provided either way. Optional feedback inspection returns an image; pixel changes do not establish ripple identity.
   - Text Input: Android input text treats "%s" as a space. Non-ASCII characters (e.g. Indic/Unicode/Emoji) route via clipboard injection.
3. **Screen Settling & Temporal Sampling (devgen_lite_wait_for_change / devgen_lite_capture_motion_reel):**
   - Wait for screen settling after actions; text tokens and live device-read latency remain.
   - Motion reels contain three timestamped frames, not 60fps video. Stage labels do not verify transition phases, settled state or smoothness.
4. **Selective Vision Escalation (devgen_lite_capture_screen):**
   - Use devgen_lite_capture_screen for full-screen visual evidence. Deliberate crops are optional; image token costs depend on the client and model.
   - A capture that states no resolution is capped at 1440 px on the long edge; passing scale (including scale: 1 for native resolution) or maxDimension states the resolution explicitly.

## 3. Dark Cockpit Telemetry
- NOMINAL means implemented checks reported no deviations; coverage is incomplete. Missing measurements are not evidence of health or compliance.
- The agent interprets observations and their limits before deciding whether corrective action is appropriate; DevGen Lite does not supply a UX verdict.

## 4. Authority and Execution
- DevGen Lite operates as a pure stateless hardware bridge without artificial operational modes. Execute requested tasks directly against verified live device evidence.
- White-box/black-box visibility is independent of reference/target role and editing authority. Source inspection is read-only. Reference source stays read-only; target implementation requires separate explicit approval. Contracts are not a global tool lock or external editor permission enforcement.
- Current-screen observation requires no topology. Recorded routes require relevant evidence, a verified live starting state and destination checks.
- Execution is not transactional; partial effects can remain on failure. Missing indicators and modal-absence-only checks remain unverified; declared text/screen checks establish only those observations.
- Contacts have no heuristic keyboard interlock. Available geometry can inform the agent; missing geometry does not prove clearance.
- Calls targeting the same device serial execute strictly FIFO via an on-device concurrency queue; long-running observations delay subsequent calls on that device. Supply distinct serial values to parallelize operations across distinct devices.

## 5. Discovery and Cloning Limits
- Bounded discovery reports applied limits and live observations. Discovery interactions can activate state-changing controls; no semantic safety screening is performed. Label filtering remains a heuristic policy, not a safety guarantee; eligible-label exhaustion does not establish full app coverage.
- DevGen Lite operates as a stateless hardware bridge without persistent topology caching. Traversal stack and attempted labels are call-local: automatic frontier resume is not supported. New exploration sessions start fresh; re-check live state before using recorded routes.
- Cloning proceeds through reference study, separately approved target implementation and evidence comparison. Optical captures and motion traces are raw observations; source design tokens and original animation parameters are not recovered. Read `evidenceBoundary` and provenance: correspondence, build freshness and visual/behavioral parity remain unverified. Comparison is not clone certification.
- Inferred motion physics profiles match pixel-change traces against presets rather than recovered animator curves. Only live consistent, settled target reads yield dependable observations.

## 6. Privacy & Diagnostics Retention
- Friction logs and crash excerpts are written to `.devgen/logs/friction.jsonl` (or `DEVGEN_FRICTION_LOG_DIR`).
- Entries record device serial, sanitized numeric/boolean arguments, and up to 4,000 characters of local logcat crash traces. Logs remain strictly local and can be purged at any time by removing the `.devgen/logs` directory.
