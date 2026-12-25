# Contributing to DevGen Lite

Thank you for your interest in improving DevGen Lite. This repository is a local, stateless Android sensory-motor MCP bridge, and every change is held to strict architectural and evidence-boundary guarantees enforced by automated checks.

By participating, you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md). For security issues, see [SECURITY.md](SECURITY.md) — never report vulnerabilities in public issues.

## Prerequisites

- Node.js `^22.13.0 || >=24.0.0` (matching `package.json` `engines.node`).
- `npm` (use `npm ci` to match `package-lock.json`).
- ADB and an authorized Android device/emulator only when testing live-device behavior.

## Local Setup

```bash
npm ci
npm run check
```

## Required Quality Gates

Before opening a pull request, run:

```bash
npm run check
npm run test-mcp -- --protocol-only
```

What these enforce:

- `npm run check:arch` — Runs `scripts/check-architecture.mjs` and `scripts/test-architecture.mjs`, verifying the 7-tool surface, AST schema/handler parity, documentation invariants, and prohibition of heuristic/reporting/GUI modules.
- `tsc --noEmit` & `eslint src` — TypeScript strict checks and type-aware ESLint rules (including promise safety).
- `npm run build` — Clean compilation into `dist/`.
- `test:context`, `test:visual`, `test:protocol:unit` — Device-independent unit tests covering operational contracts, execution semantics, visual integrity, motion physics, redaction, FIFO queuing, and MCP safety.
- `npm run test-mcp -- --protocol-only` — Spawns the compiled stdio server and verifies handshake + exact 7-tool catalogue without calling a device.

Passing device-independent checks does not certify live-device behavior, timing, or cross-client compatibility. Clearly state in your PR (using [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md)) what was tested on a real device versus with unit tests.

## Architectural Guidelines

Keep changes minimal, well-typed, and aligned with [ARCHITECTURE.md](ARCHITECTURE.md) and [AGENTS.md](AGENTS.md):

1. **Preserve pure complementarity:** Report raw physical observations and dispatch requested gestures. Do not add UX verdicts, parity scores, HTML/report exporters, GUI dashboards, session cleanup tools, or general shell wrappers.
2. **Keep the bridge stateless:** Do not introduce persistent topology caches, operational modes, or automatic frontier resume.
3. **Maintain schema/handler parity:** Any tool argument read in `src/mcp/handlers/` must use static property access and be declared in the corresponding `inputSchema` in `src/mcp/server.ts`.
4. **Bound all claims:** Avoid fabricating latency guarantees, token-savings percentages, or verification claims in code, tool descriptions, or docs. Keep `PROGRESS.md` under its enforced size/line limits.
5. **Respect sensitive data:** Never commit `.env` files, API keys, tokens, personal emails, device serials, `.devgen/logs/`, machine-specific `.agents/mcp_config.json` paths, or private app details.
6. **Dependency hygiene:** Prefer small, independently verifiable updates. Do not bundle major compiler upgrades (such as TypeScript) with unrelated patch/minor updates.
7. **Language conventions:** Code symbols, comments, docstrings, documentation, and commit messages use Standard English.

## Pull Request Process

1. Fork the repository and create a focused branch from `main`.
2. Make a minimal change addressing one issue or feature.
3. Run `npm run check` and `npm run test-mcp -- --protocol-only`, and report the actual results.
4. Include clear reproduction steps or test coverage for bug fixes and schema/behavior changes.
5. Do not modify or replace the embedded `.dex` payloads in `src/touch/*-helper.ts` without providing verifiable source code, build instructions, and MIT license compatibility.

## Reporting Bugs & Feature Requests

Use the YAML forms under `.github/ISSUE_TEMPLATE/`:

- **Bug report:** Include Node.js version, OS, ADB transport, Android version (if applicable), reproduction steps, and sanitized logs.
- **Feature request:** Confirm alignment with DevGen Lite's stateless hardware-bridge boundary.

## Release & Versioning Strategy

Releases will follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html) (`MAJOR.MINOR.PATCH`) and [CHANGELOG.md](CHANGELOG.md):

- **Tag format:** Annotated Git tags named `vX.Y.Z` (e.g. `v1.0.0`, `v1.1.0`) matching `package.json` `version`.
- **Note:** No formal GitHub Release or Git tag has been published yet; `1.0.0` in `package.json` is the baseline package version.

### Release Checklist

1. Confirm `package.json` `version`, `package-lock.json` root version, and `CHANGELOG.md` heading all match `X.Y.Z`.
2. Run `npm ci`, `npm audit --omit=dev --audit-level=high`, `npm run check`, and `npm run test-mcp -- --protocol-only` on a clean checkout.
3. Record clearly in release notes what was verified on a real Android device versus device-independent checks.
4. Verify GitHub Actions CI passes on `main` for both Node.js `22.x` and `24.x`.
5. Create the annotated tag (`git tag -a vX.Y.Z -m "DevGen Lite vX.Y.Z"`), push the tag after owner approval, and draft the GitHub Release using [`.github/RELEASE_NOTES_TEMPLATE.md`](.github/RELEASE_NOTES_TEMPLATE.md).
