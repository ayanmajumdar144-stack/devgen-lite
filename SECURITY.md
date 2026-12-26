# Security Policy

## Supported Versions

Security fixes target the latest `1.0.x` release and the latest commit on the `main` branch.

| Branch / Version | Supported |
| --- | --- |
| `main` (latest commit) | Yes |
| `1.0.x` (latest release) | Yes |
| Older commits / superseded releases | No |

## Reporting a Vulnerability

**Do not report security vulnerabilities, exploit payloads, credentials, or device logs in public GitHub issues or pull requests.**

GitHub **Private Vulnerability Reporting** is enabled on `ayanmajumdar144-stack/devgen-lite`:

1. Navigate to the repository's **Security** tab.
2. Select **Advisories → Report a vulnerability**.
3. Include a concise description, affected file/tool, reproduction steps (with sanitized inputs), and potential impact.

This opens a private advisory visible only to you and the repository maintainer.

## Security Boundaries & Scope

Security reports are especially relevant for:

- Shell command injection or escaping bypasses in `src/device/adb-bridge.ts`, `src/touch/input-sanitizer.ts`, or `src/touch/dex-deployer.ts`.
- Secret/payload leakage or incomplete redaction in `src/mcp/friction-logger.ts` or tool error responses.
- Path traversal or unsafe file handling in local logging or PNG/capture handling.
- Supply-chain vulnerabilities in runtime npm dependencies.

**Out of scope / intentional design:**

- DevGen Lite intentionally grants its connected local stdio MCP client access to observe the active Android screen and dispatch shell-UID (2000) interactions on authorized ADB devices. It provides no network listener, remote auth layer, or semantic safety screening of user-requested taps.

## Crash Diagnostics & Logging Privacy

- **Crash alerts (default):** `SubconsciousAnomalyRadar` returns allowlist-parsed summaries (`incidentId`, `classification`, `logTimestamp`, `packageName`, `exceptionType`, and up to 5 safe `class.method(File:line)` frames). Exception message text and raw Logcat excerpts are suppressed by default because MCP clients may be cloud-connected.
- **Local raw excerpt opt-in:** `DEVGEN_INCLUDE_RAW_CRASH_EXCERPT=1` re-enables bounded raw Logcat excerpts (up to 4,000 chars) for local troubleshooting only. Do not enable it when connected to a remote/cloud MCP client.
- **Friction journal (`friction.jsonl`):** Tool failures, latency spikes, and crash/ANR records are written locally to `DEVGEN_FRICTION_LOG_DIR` (or `.devgen/logs/friction.jsonl` under the launcher's working directory). Device serials are always pseudonymized (`device:<12-hex-sha256>` — deterministic pseudonymization for correlation, not irreversible anonymization). `targetPackage` and `APP_CRASH` `details` are omitted by default unless `DEVGEN_FRICTION_LOG_PACKAGES=1` is explicitly set (which may persist application identifiers and crash diagnostic details to disk). Raw Logcat excerpts are never persisted unless `DEVGEN_INCLUDE_RAW_CRASH_EXCERPT=1` is **also** explicitly set (which may persist sensitive user text, tokens, or file paths).
- Clean-room MIT-licensed `android-helpers/src/devgen/DevGenClip.java` builds reproducibly in CI (`DEX 038`, `8,556 B`, static `dexdump -d` policy scan passed) and is the **active production `DevGenClip` target** (`ACTIVE_CLIP_TARGET = 'cleanRoom'`, `TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST` pinned strictly to `a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231`), enforcing Android 14 (API 34) and `shell_v2` fail-closed with no silent legacy fallback on MCP routes (see [ARCHITECTURE.md](ARCHITECTURE.md)). The retained legacy embedded `DevGenClip` (`DEX 035`, `2,948 B`) is used only for rollback and explicit internal programmatic opt-out (unreachable via MCP). Legacy first-party `devgen.DevGenInspect` (`5,832 B`, calls `VMRuntime.setHiddenApiExemptions`) and `devgen.DevGenPinch` (`4,268 B`) remain embedded; their original `.java` sources are absent.

## Contributor Environment & Credential Hygiene

- Never commit `.env` files, API keys, tokens, signing keys (`*.pem`, `*.key`, `*.p12`, `*.jks`, `*.keystore`), real device serials, or `.devgen/logs/`.
- Use placeholder paths (e.g. `C:\Users\<username>\...` or `<absolute-path-to-this-repository>/...`) in documentation and config examples.
- Run `npm run check:privacy` before opening a pull request; this zero-dependency check scans for common credential patterns, private connection strings, internal IDE paths, and non-placeholder local home paths without printing matched values.
- Use a GitHub noreply email (`<username>@users.noreply.github.com`) for commits if you prefer not to expose a personal email address in Git history.

## Response Expectations

This is a single-maintainer open-source project without a formal SLA. Reports will be reviewed on a best-effort basis, and confirmed fixes will be documented in `CHANGELOG.md` once published.
