# Changelog

All notable changes to **DevGen Lite** will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and tagged releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.1] - 2026-12-26

### Changed
- Promoted reproducible clean-room `DevGenClip` **DEX 038** (`8,556` bytes, SHA-256 `a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231`) as the active production clipboard target (`ACTIVE_CLIP_TARGET = 'cleanRoom'`, pinned in `TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST`). Legacy `DevGenClip` DEX 035 (`2,948` bytes) is retained only for internal explicit opt-out and rollback.
- Updated `src/mcp/server.ts` to derive `MCP_SERVER_VERSION` dynamically from `package.json` (`1.0.1`) instead of using a hardcoded `'1.0.0'` string, with `package.json` and `package-lock.json` bumped to `1.0.1`.
- Expanded automated tests, Node.js `22.x` / `24.x` CI checks, DEX reproducibility verification, and controlled physical-device validation on Xiaomi Pad 6 (Android 14 / API 34, HyperOS `OS2.0`).

### Fixed
- Hardened clipboard SET, ambiguous-SET recovery, and cleanup lifecycles with bounded timeout budgets, nonce-guarded metadata-only cleanup, normalized `TextInputError` reporting, and per-attempt CSPRNG UI hierarchy dump paths to isolate Stage 1 / Stage 2 operations.

### Security
- Enforced strict Android API 34 (`ro.build.version.sdk === 34`) and ADB `shell_v2` requirements before DEX deployment or clipboard mutation on both SET and CLEAR paths; unsupported environments fail closed (`UNSUPPORTED_API_LEVEL` / `SHELL_V2_UNAVAILABLE`) with no silent fallback to `legacyEmbedded`.
- Tightened `verificationSnapshot.xml` privacy redaction with exact-value and targeted embedded-substring (`>= 8` Unicode code points) masking for unfocused mirrored `TextView` nodes.
- Added regression checks asserting that the real stdio MCP handshake reports `devgen-lite-mcp-server@1.0.1` matching `package.json`.

### Known Limitations
- Physical-device validation is limited to **Xiaomi Pad 6, Android 14 / API 34 (HyperOS `OS2.0`)**.
- Non-`shell_v2` and non-API-34 environments fail closed on the clean-room clipboard path.
- The separate destructive fresh-nonce `set`→replace→`clear` verification remains **`BLOCKED`** pending explicit clipboard-empty confirmation and is not described as passed.

## [1.0.0] - 2026-12-26

### Added
- Public repository baseline with 7 stateless Android MCP tools (`devgen_lite_inspect_screen`, `devgen_lite_capture_screen`, `devgen_lite_capture_motion_reel`, `devgen_lite_wait_for_change`, `devgen_lite_dispatch_gesture`, `devgen_lite_extract_motion_physics`, `devgen_lite_get_app_telemetry`) and 1 MCP prompt (`devgen_lite_hardware_instrument`).
- Community and governance documentation (`CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, GitHub YAML issue forms, PR template, and release notes template).
- GitHub Actions CI workflow (`.github/workflows/ci.yml`) with least-privilege permissions, SHA-pinned actions (`actions/checkout` v7.0.1, `actions/setup-node` v7.2.0), `npm audit --omit=dev --audit-level=high`, `npm run check`, and `npm run test-mcp -- --protocol-only`.
- Automated privacy check script (`scripts/check-privacy.mjs`, invoked via `npm run check:privacy`).

### Changed
- Updated `README.md` with Mermaid architecture diagram, real status badges, troubleshooting/FAQ, and links to community/security files.
- Expanded `ARCHITECTURE.md` with module responsibility map, MCP request sequence diagram, ADB/DEX transparency notes, error-redaction details, and build/test pipeline.
- Split `.github/dependabot.yml` into `minor`/`patch` groups for production and development dependencies, added monthly `github-actions` updates, and scoped major-version ignore rules for `typescript` and `@types/node`.
- Clarified `scroll_down`/`scroll_up` and `direction` finger-movement semantics in `devgen_lite_dispatch_gesture`.
- Replaced personal author metadata in `package.json` with `DevGen Lite Contributors` and genericized example ADB device metadata comment in `src/device/adb-bridge.ts`.

### Fixed
- Reported `0%` confidence and explicit insufficient-evidence messaging in `devgen_lite_extract_motion_physics` when fewer than 2 intermediate frames are sampled, and clearly distinguished requested, applied, and actual elapsed durations.
- Removed the duplicated `from` wording in `MotionPhysicsEngine.buildStaticProfile` when fewer than 2 frames are sampled.

### Security
- Patched transitive npm vulnerabilities via non-breaking `npm audit fix` (`cross-spawn` `7.0.6` → `7.1.2`, `hono` `4.13.19` → `4.13.28`, `minimatch` `11.0.9` → `11.0.23`, `@isaacs/nonrecursive-glob-match` `1.1.0` → `1.1.13`, `brace-expansion` `5.0.13` → `5.1.6`).
- Enabled GitHub Private Vulnerability Reporting, Dependabot alerts, Dependabot security updates, secret scanning, and push protection.
