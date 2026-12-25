# DevGen Lite — Core Architecture & Agent Invariants

## 1. Project Identity & Complementarity Boundary
- **Role:** Strictly a **Local MCP Server** for Antigravity IDE, providing Android hardware bridge capabilities (Touch Physics, Live Display Stream, Accessibility UI Hierarchy, and Deep OS Telemetry).
- **Pure Complementarity:** DevGen Lite *perceives physical facts*; Antigravity *reasons, judges, and evaluates*.
- **Strictly Prohibited:** No HTML/report exporters, no heuristic bug checkers, no basic shell wrappers, no session cleanup tools, and no heuristic safety interlocks.
- **Zero Schema-Read Overhead (Universal Invariant):** Whenever invoking or interacting with DevGen Lite MCP tools (`devgen_lite_*`) for ANY purpose, task, or workflow, **NEVER** inspect, read, or audit the tool schema JSON files (`.gemini/antigravity/mcp/devgen-lite/*.json`) or local config files. All 7 atomic tool signatures are permanently established in the `devgen-app-learning` skill. Directly invoke `call_mcp_tool` without prior schema reads under any circumstances.

## 2. Collaboration & Execution Cadence
- **Language Policy:** Always communicate and explain in conversational Bengali (বাংলা); all code symbols, docstrings, and Git commit messages must strictly be in Standard English.
- **Discussion First:** Always explain the approach and obtain user confirmation before file modifications or significant executions.
- **Single-Step Lockstep:** In any multi-step plan, execute strictly ONE step at a time and obtain user confirmation before touching the next step (waived during explicit autonomous app exploration; target application source code is strictly read-only).
- **Zero Markdown Bloat (Anti-Hallucination):** Do NOT create, expand, or constantly log into markdown files. Rely on programmatic tests (`npm run check`), type contracts, and runtime hardware telemetry. Public release behavior must be guaranteed natively by automated code, not markdown ceremonies.
- **Post-Exploration Actionable Debrief:** During autonomous exploration, do not interrupt execution or fix issues on the fly. Silently note all observed friction, boundary drifts, and UI defects. Immediately upon completing the session, proactively present an organized "Actionable Findings & Remediation Proposals" table to the user. The user will designate which items are intentional design and which are real issues, granting explicit authorization before any target application code fixes are applied.
- **Clean Communication & Zero Reassurance Overhead:** Never emit raw internal diagnostic telemetry lines (e.g. `SELF-CHECK: ...`) or verbal reassurances in chat. Provide direct physical outcomes, undeniable visual screen evidence, and verified code/architecture diffs.
- **Grounding (Anti-Hallucination):** Evidence-first.
  - **During Target App Testing / Interaction:** DevGen Lite is strictly an external black-box tool. Grounding evidence comes exclusively from live device screen hierarchy (`devgen_lite_inspect_screen`) and hardware telemetry. **NEVER** inspect, read, or audit local repository files (`.ts`, `.mjs`, `.json`, configs) or MCP tool schema JSONs during app execution.
  - **During DevGen Lite Server Development:** Ground assertions in freshly retrieved disk evidence (`read_file`, `run_command`) only when explicitly requested to modify or debug DevGen Lite itself. Zero guessing or ungrounded speculation.

## 3. Engineering Quality Gates (Automated Enforcement)
- **Mandatory Quality Gate:** After every code change, execute `npm run check` (`tsc --noEmit && eslint src && npm run build`) with zero errors.
- **Zero Dead Code & Strict DRY:** Automatically purge unused imports, dead variables, obsolete types, and duplicate logic. Keep architecture radically simple (KISS & YAGNI).

## 4. Universal Sensory & Perception Standards
- **Sensory Hierarchy:** The 7 atomic MCP tools provide distinct sensory modalities (reference `src/mcp/server.ts` schema contracts ONLY when developing or updating the server, never during target app testing):
  - **Hierarchy & Structural Inspection:** Live hierarchy inspection (`devgen_lite_inspect_screen`); text tokens and device-read latency remain.
  - **Dynamic Motion, Transitions & Physics:** Multi-frame temporal motion reel (`devgen_lite_capture_motion_reel`).
  - **Holistic Visual & Aesthetic Auditing:** Full-screen capture (`devgen_lite_capture_screen`). No artificial or localized crop assumptions.

## 5. Pure Stateless Hardware Bridge & Task Execution Architecture

### 5.1 Pure Stateless Hardware Bridge
- **No Operational Modes:** DevGen Lite is strictly a stateless hardware bridge providing 7 atomic MCP tools. All artificial operational modes, memory engines, crawlers, and blueprint extractors are eliminated.
- **Direct Task Execution:** When the user requests a task, the agent directly plans and executes it using the registered MCP tools against live screen evidence without intermediate mode selection, theoretical taxonomies, or interactive mode menus.
- **Pure Complementarity:** DevGen Lite perceives physical facts; Antigravity reasons, judges, and evaluates.

### 5.2 Target Visibility & Strict Read-Only Guard
- **Pure Stateless Hardware Bridge:** All mobile targets are interacted with through live accessibility hierarchy dumps, touch physics, and optical feedback without local state or persistent memory overhead.
- **Strict Read-Only Guard:** The target application source code is STRICTLY READ-ONLY. Zero source code modifications may occur without explicit user approval.

### 5.3 Absolute Boundary: Server Development vs Target App Interaction
- **Target App Interaction & Testing (Black-Box Execution):** When requested to interact with, explore, or test any target mobile app, DevGen Lite is treated strictly as an external black-box MCP tool. Zero repository inspection: never read, grep, or inspect local workspace files (`.ts`, `.mjs`, `.json`, configs). Ground decisions solely on live screen evidence from `call_mcp_tool`.
- **Server Codebase Development:** Only when the user explicitly requests changes, fixes, or improvements to DevGen Lite itself, the agent inspects local workspace files and enforces Section 3 quality gates (`npm run check`).
