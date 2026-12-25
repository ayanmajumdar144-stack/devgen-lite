# DevGen Lite — Local MCP Architecture

## Responsibility boundary

DevGen Lite supplies Android observations and requested gesture dispatch through a local stdio MCP server. Antigravity interprets evidence, manages scope/approvals and performs separately authorized implementation. DevGen Lite does not enforce external editor permissions or certify application success.

No HTML/report exporters, general shell wrappers, session cleanup tools or heuristic safety interlocks belong in this architecture. Source inspection during discovery, audit and execution is read-only. Reference source stays read-only during cloning.

## Runtime structure

`src/mcp/server.ts` registers tools, schemas and runtime guidance; `src/mcp/handlers/` delegates operations. Device, touch, and vision engines provide live ADB observations, gesture dispatch, optical captures, and kinetic motion profiling as a pure stateless hardware bridge. `src/types/operational-contract.ts` defines task authority, independent roles/visibility, and evidence boundaries.

The runtime `tools/list` catalogue is authoritative: 7 tools. `devgen_lite_hardware_instrument` is an MCP prompt, not a tool. See README for the operation groups rather than maintaining a second detailed catalogue.

## Task and authority contracts

DevGen Lite operates as a pure stateless hardware bridge without artificial operational modes or persistent topology. Every task proceeds through direct, verified live device observations and gesture actuation. Contact delivery and completion do not independently verify intended outcomes. Observation and comparison are not clone certification.

White-box/black-box visibility is independent of reference/target role and grants neither interaction nor editing authority. These are agent contracts, not global tool allowlists.

## Evidence and execution

Structural responses consume text tokens and device-read latency; hierarchy coverage is incomplete. Use full-screen capture for holistic appearance and three-frame motion reels for temporal samples, not continuous video or smoothness certification. Gesture dispatch has no heuristic keyboard interlock; inspect available geometry and request dismissal separately.

Live hierarchy inspection observes element bounds and text without density conversion. Motion profiles classify pixel-change pacing against presets, not original animation parameters or verified physical displacement. Missing data and `NOMINAL` are not compliance evidence.

Missing/ambiguous targets fail explicitly. Declared text/screen checks verify only those observations; absent indicators and modal-absence-only checks remain unverified. Execution is not transactional; partial effects can remain on failure.

## Discovery and persistence

DevGen Lite operates as a pure stateless bridge. Traversal stack and attempted labels remain call-local: automatic frontier resume is not supported. New exploration sessions start fresh without persistent disk caching.

## Comparison & Verification

Evidence comparison evaluates live observations without a parity grade. Explicit IDs choose evidence, not equivalent screen states. Invalid live evidence is reported when observed.

`evidenceBoundary` exposes motion and observation limits. Correspondence, build freshness and visual/behavioral parity remain unverified. Numeric deltas imply neither defects nor acceptance thresholds. Package metadata supports invalidation, not per-capture build provenance.

## Quality gates

`npm run check` runs architecture checks, TypeScript validation, ESLint, build and the device-independent suites (execution contracts, visual integrity, MCP protocol). `npm run test:all` runs the same suites without the type, lint and build steps. These are bounded checks, not proof of every runtime property.

Live-device behavior, timing/fidelity, security, package installation and client compatibility require separate evidence. Passing checks is not release certification. See `AGENTS.md` for approval and collaboration rules.
