---
name: devgen-app-learning
description: Guide Android screen discovery, requested workflows, live inspections and kinetic studies through DevGen Lite. Use when interacting with Android apps or evaluating UI capabilities through direct, stateless hardware actuation.
---

# DevGen Lite Mobile App Learning

## Task authority and boundaries

DevGen Lite operates as a pure stateless hardware bridge without artificial operational modes or persistent topology. Execute user-requested workflows directly against verified live device evidence.

Use the Atomic Tool Quick Matrix below as the tool contract; never read the MCP schema JSON files or local config to discover tool signatures. Track reference/target role, visibility and interaction/source-editing authority separately. Source availability is not permission to interact or edit. Target application source code is strictly read-only; reference source stays read-only during reference study. Observation and comparison are not clone certification. DevGen Lite does not enforce external editor permissions.

## Atomic Tool Quick Matrix (Direct execution without raw schema reads)

- `devgen_lite_inspect_screen`: `{ fresh?: boolean, forceFresh?: boolean, allTexts?: boolean, verbose?: boolean, includeIcons?: boolean, trackLayoutShift?: boolean, sampleWindowMs?: number, targetPackage?: string, serial?: string }`
- `devgen_lite_dispatch_gesture`: `{ action?: "tap"|"press_and_hold"|"swipe"|"scroll"|"scroll_up"|"scroll_down"|"scroll_left"|"scroll_right"|"fling"|"pinch"|"text"|"key"|"dismiss_keyboard", x?: number, y?: number, x1?: number, y1?: number, targetLabel?: string, text?: string, desc?: string, resourceId?: string, targetTag?: string, tag?: string, testTag?: string, className?: string, durationMs?: number, x2?: number, y2?: number, endX?: number, endY?: number, toX?: number, toY?: number, direction?: "up"|"down"|"left"|"right"|"in"|"out", velocity?: "normal"|"fast", curved?: boolean, arcFactor?: number, centerX?: number, centerY?: number, distance?: number, angleDegrees?: number, startX?: number, startY?: number, distanceFactor?: number, refreshRateHz?: number, keyCode?: number, autoFocus?: boolean, dismissKeyboard?: boolean, submit?: boolean, pressEnter?: boolean, clearFirst?: boolean, clearCount?: number, verifyDelivery?: boolean, settle?: boolean, settleTimeoutMs?: number, inspectFeedback?: boolean, radius?: number, targetPackage?: string, serial?: string }`
- `devgen_lite_capture_screen`: `{ maxDimension?: number, scale?: number, force?: boolean, x?: number, y?: number, width?: number, height?: number, crop?: { x?: number, y?: number, width?: number, height?: number }, targetPackage?: string, serial?: string }`
- `devgen_lite_wait_for_change`: `{ maxWaitMs?: number, timeoutMs?: number, serial?: string }`
- `devgen_lite_capture_motion_reel`: `{ durationMs?: number, downscaleFactor?: number, serial?: string }`
- `devgen_lite_extract_motion_physics`: `{ targetText?: string, targetDesc?: string, targetResourceId?: string, x?: number, y?: number, action?: "tap"|"swipe"|"none", swipeDirection?: "up"|"down"|"left"|"right", sampleWindowMs?: number, serial?: string }`
- `devgen_lite_get_app_telemetry`: `{ targetPackage?: string, packageName?: string, package?: string, measureLaunchSpeed?: boolean, iterations?: number, serial?: string }`

## Establish live evidence

1. Resolve intended device/application using supported tools and explicit serial/package arguments when available. Never infer live identity from an old screenshot.
2. Use `devgen_lite_inspect_screen` for hierarchy evidence. Current-screen observation requires no topology.
3. Use `devgen_lite_capture_screen` for holistic visual appearance and `devgen_lite_capture_motion_reel` for three timestamped frames, not smoothness certification.
4. Use supported DevGen Lite tools rather than ad-hoc device scripts. Dispatch approved contacts against live, unambiguous targets. Do not substitute the first clickable element, blind coordinates or automatic ENTER when resolution fails.
5. Contacts have no heuristic keyboard interlock. Inspect available geometry and request `devgen_lite_dispatch_gesture` with action "dismiss_keyboard" when appropriate; missing geometry does not prove clearance.

## Discovery and continuity

Explore individual screens with `devgen_lite_inspect_screen`; observe screen settling with `devgen_lite_wait_for_change`. Read termination, applied limits and skipped/unresolved observations. Gestures can activate state-changing controls; no semantic safety screening is performed. Label filtering remains an observation policy, not a safety guarantee. Element exhaustion does not establish full application coverage.

Verify live starting state before following routes. DevGen Lite operates as a stateless hardware bridge. Traversal stack and attempted labels are call-local: automatic frontier resume is not supported. New exploration sessions start fresh.

## Audit without invented diagnosis

Inspect provenance before interpreting friction. `NOMINAL` means implemented checks reported no deviations; coverage is incomplete. Missing measurements are not health, compliance or defect evidence.

An unchanged hierarchy is not proof of a stub. For authorized code inspection, read actual handlers, validation and navigation logic; a TODO comment alone does not prove behavior. For black-box targets, separate observed feedback from unresolved behavior. Pixel changes do not establish ripple identity or business success. Do not claim a root cause without evidence.

## Execution discipline

Dispatch operations require a verified live starting state and destination checks. Inspect the complete action parameters first; never fabricate labels or coordinates. For target interactions, dispatch atomic contacts with `devgen_lite_dispatch_gesture` (tap, text, swipe, scroll, pinch, key, dismiss_keyboard) using coordinate or semantic targets with closed-loop sensory verification.

Read `Action Dispatch`, `Post-action Observation` and `Intended User Outcome` separately. A completed dispatch does not prove the intended outcome. Missing indicators and modal-absence-only checks remain unverified; text/screen checks verify only declared observations. Execution is not transactional; partial effects can remain on failure. Check live effects before repeating a failed write.

### Adaptive Closed-Loop Chaining

1. **Fast-Path Chaining:** When `devgen_lite_dispatch_gesture` reports `Next Screen Elements` and the next intended target is clearly and unambiguously present in those elements, dispatch the next action directly using those observed coordinates/labels without redundant intermediate `devgen_lite_inspect_screen` calls.
2. **Safe-Path Fallback:** Immediately invoke full `devgen_lite_inspect_screen` whenever the next target is missing from `Next Screen Elements`, when off-screen scroll horizons must be inspected, or when recovering from an unconfirmed dispatch.
3. **Keyboard Dismissal Safeguard:** Always set `dismissKeyboard: true` on text input actions to guarantee input delivery and prevent the virtual keyboard from occluding subsequent action targets.
4. **Terminal Outcome Verification (no duplicate read):** A settled contact already returns `postObservation`, `settleEvidence` and `Next Screen Elements`; treat those as the terminal read when they prove the outcome and the required element or count falls inside the delivered window. Open a fresh `devgen_lite_inspect_screen` only when that evidence is unconfirmed (`UNCONFIRMED`/`UNAVAILABLE`), when the needed element or count falls outside the delivered window, or when deep state beyond the contacted screen must be read. `devgen_lite_capture_screen` is owed only for visual evidence that was explicitly requested, never by default.
5. **Coordinate-First Chaining:** When the next target appears in `Next Screen Elements`, dispatch by its observed `x`/`y` instead of re-targeting the label: a coordinate contact needs only a plain change baseline, while a label contact may pay a settled baseline read first.
6. **One Settle Decision Per Step:** `settle: false` hides the settle verdict, the post-action observation and `Next Screen Elements`, while the health probe still reports drift and crash through `driftAlert`. Use it only when the next action is already known and no transition evidence is needed.
7. **Call Budget:** aim for at most one contact per user-visible step, plus a single terminal verification. In one measured five-call flow, roughly three quarters of the wall clock was spent outside the bridge, so an avoided repeat call saves an agent round-trip rather than device time alone.
8. **Input-First Form Entry:** a disabled control stays in the visible text list while being absent from the clickable list, so a blank form legitimately reports no submit target; when a form input is present in the returned elements, deliver the text first and read the activated controls from that response instead of hunting for the submit button beforehand.

### Evidence Ledger and Self-Check

Record per step: target, settle choice, injection `durationMs`, `settleNote` latency with its `settleEvidence` label, `postObservation`, and evidence source (live read, reused settled read, Next Screen Elements, NOT_REQUESTED).

Internal evaluation invariant (silent; do NOT output in user-facing reports): evaluate `SELF-CHECK: I1 continuity | I2 dispatch is not outcome | I3 one settle per step | I4 durations not mixed | terminal=live-or-reused | VERDICT=GREEN-or-AMBER-or-RED` internally. User-facing responses must omit raw self-check diagnostic lines and maintain clean, outcome-focused reporting.

Claim Audit: every number must name the field it came from; otherwise remove the number.

## Cloning boundaries

Study reference evidence, obtain separate explicit approval for target-source implementation, then evaluate selected evidence. Reference/target visibility is independent. Optical capture and hierarchy inspection observe live layout without recovering source design tokens. Motion profiles classify pixel changes against presets, not original animation parameters.

Read `evidenceBoundary` and provenance. Correspondence, build freshness and visual/behavioral parity remain unverified. Explicit evidence selection identifies observed facts, not equivalent states. Inspection is not clone certification.

## Session discipline

During explicitly approved autonomous exploration, continue within scope without per-gesture markdown logs or source fixes. Otherwise follow stepwise approval rules. Do not create reports/progress markdown files.

Finish with an Actionable Findings & Remediation Proposals table in chat: screen, observed evidence, limits/uncertainty, proposed remediation. Separate observations from inferred causes. The user decides intentional behavior versus defects and explicitly approves target-source fixes. Do not claim live-device validation from device-independent tests.
