# Changelog

All notable changes to **DevGen Lite** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and future tagged releases will follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Note:** `package.json` currently specifies version `1.0.0`, but **no formal GitHub Release or Git tag (`v1.0.0`) has been published yet**. All entries remain under `[Unreleased]` until an official tag and release are created.

## [Unreleased]

### Added
- Public repository baseline with 7 stateless Android MCP tools (`devgen_lite_inspect_screen`, `devgen_lite_capture_screen`, `devgen_lite_capture_motion_reel`, `devgen_lite_wait_for_change`, `devgen_lite_dispatch_gesture`, `devgen_lite_extract_motion_physics`, `devgen_lite_get_app_telemetry`) and 1 MCP prompt (`devgen_lite_hardware_instrument`).
- Community and governance documentation (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, GitHub YAML issue forms, PR template, and release notes template).
- GitHub Actions CI workflow (`.github/workflows/ci.yml`) with least-privilege permissions, SHA-pinned actions, `npm audit --omit=dev --audit-level=high`, `npm run check`, and `npm run test-mcp -- --protocol-only`.

### Changed
- Updated `README.md` with Mermaid architecture diagram, real status badges, troubleshooting/FAQ, and links to community/security files.
- Expanded `ARCHITECTURE.md` with module responsibility map, MCP request sequence diagram, ADB/DEX transparency notes, error-redaction details, and build/test pipeline.
- Split `.github/dependabot.yml` into `minor`/`patch` groups for production and development dependencies (keeping major upgrades as isolated PRs) and added monthly `github-actions` updates.

### Security
- Patched transitive npm vulnerabilities via non-breaking `npm audit fix` (`cross-spawn` `7.0.6` → `7.1.2`, `hono` `4.13.19` → `4.13.28`, `minimatch` `11.0.9` → `11.0.23`, `@isaacs/nonrecursive-glob-match` `1.1.0` → `1.1.13`, `brace-expansion` `5.0.13` → `5.1.6`).
