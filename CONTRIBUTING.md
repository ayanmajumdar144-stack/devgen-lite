# Contributing to DevGen Lite

Thank you for your interest in improving DevGen Lite. This repository is a local, stateless Android sensory-motor MCP bridge, and every change is held to strict architectural and evidence-boundary guarantees enforced by automated checks.

## Prerequisites

- Node.js `^22.13.0 || >=24.0.0` (matching `package.json` `engines.node`).
- `npm` (use `npm ci` to match `package-lock.json`).
- ADB and an authorized Android device/emulator only if you are testing live-device behavior.

## Local Setup

```bash
npm ci
npm run check
```

## Required Quality Gates

Before opening a pull request, make sure the automated checks pass:

```bash
npm run check
npm run test:all
npm run test-mcp -- --protocol-only
```

What these enforce:

- `npm run check:arch` — Runs `scripts/check-architecture.mjs` and `scripts/test-architecture.mjs`, verifying the 7-tool surface, AST schema/handler parity, documentation invariants, and prohibition of heuristic/reporting/GUI modules.
- `tsc --noEmit` & `eslint src` — TypeScript strict checks and type-aware ESLint rules (including promise safety).
- `npm run build` — Clean compilation into `dist/`.
- `test:context`, `test:visual`, `test:protocol:unit` — Device-independent unit tests covering operational contracts, execution semantics, visual integrity, motion physics, and MCP safety.

Note: Passing device-independent checks does not certify live-device behavior, timing, or cross-client compatibility. Describe clearly in your PR what was tested on a real device versus with unit tests.

## Architectural Guidelines

Please keep changes minimal, well-typed, and aligned with [ARCHITECTURE.md](ARCHITECTURE.md) and [AGENTS.md](AGENTS.md):

1. **Preserve pure complementarity:** DevGen Lite reports raw physical observations and dispatches requested gestures. Do not add UX verdicts, parity scores, HTML/report exporters, GUI dashboards, session cleanup tools, or general shell wrappers.
2. **Keep the bridge stateless:** Do not introduce persistent topology caches, operational modes, or automatic frontier resume.
3. **Maintain schema/handler parity:** Any tool argument read in `src/mcp/handlers/` must be accessed via static property access and declared in the corresponding `inputSchema` in `src/mcp/server.ts`. Do not add undeclared arguments or dynamic `args[key]` access.
4. **Bound all claims:** Avoid fabricating latency guarantees, token-savings percentages, or verification claims in code, tool descriptions, or docs. Keep `PROGRESS.md` under the enforced size/line limits.
5. **Respect sensitive data:** Never commit `.env` files, API keys, tokens, device serials, `.devgen/logs/`, machine-specific `.agents/mcp_config.json` paths, or private app details.
6. **Follow repository language conventions:** Code symbols, comments, docstrings, documentation, and commit messages should be in clear Standard English.

## Pull Request Process

1. Fork the repository and create a focused branch from `main`.
2. Make a minimal change addressing one issue or feature.
3. Run `npm run check` and (if relevant) `npm run test:all` and report the actual results.
4. Include clear reproduction steps or test coverage for bug fixes and schema/behavior changes.
5. Do not modify or replace the embedded `.dex` payloads in `src/touch/*-helper.ts` without providing verifiable source code, build instructions, and license compatibility.

## Reporting Bugs and Security Issues

- For bugs or feature requests, open an issue describing your Node.js version, OS, ADB transport (USB/wireless), Android version, reproduction steps, and sanitized logs (remove device serials and personal data).
- If you discover a security vulnerability, do not post secrets or exploit details publicly; contact the repository maintainer privately through GitHub's security advisory or private reporting channel once enabled on the repository.
