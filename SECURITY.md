# Security Policy

## Supported Versions

No formal versioned GitHub Release or Git tag has been published yet. Security fixes target the latest commit on the `main` branch.

| Branch / Version | Supported |
| --- | --- |
| `main` (latest commit) | Yes |
| Older commits / untagged snapshots | No |

## Reporting a Vulnerability

**Do not report security vulnerabilities, exploit payloads, credentials, or device logs in public GitHub issues or pull requests.**

### Current private reporting status

> **Note:** As of the last repository audit, GitHub **Private Vulnerability Reporting** is **not yet enabled** on `ayanmajumdar144-stack/devgen-lite`. Until the repository owner enables it under **Settings → Code security → Private vulnerability reporting**, do not post sensitive vulnerability details publicly.

Once Private Vulnerability Reporting is enabled on GitHub:

1. Navigate to the repository's **Security** tab.
2. Select **Advisories → Report a vulnerability**.
3. Include a concise description, affected file/tool, reproduction steps (with sanitized inputs), and potential impact.

Before that channel is enabled, open a brief public issue **only** to request a private contact channel — include zero exploit details, payloads, secrets, or sensitive logs.

## Security Boundaries & Scope

Security reports are especially relevant for:

- Shell command injection or escaping bypasses in `src/device/adb-bridge.ts`, `src/touch/input-sanitizer.ts`, or `src/touch/dex-deployer.ts`.
- Secret/payload leakage or incomplete redaction in `src/mcp/friction-logger.ts` or tool error responses.
- Path traversal or unsafe file handling in local logging or PNG/capture handling.
- Supply-chain vulnerabilities in runtime npm dependencies.

**Out of scope / intentional design:**

- DevGen Lite intentionally grants its connected local stdio MCP client access to observe the active Android screen and dispatch shell-UID (2000) interactions on authorized ADB devices. It provides no network listener, remote auth layer, or semantic safety screening of user-requested taps.
- Precompiled first-party DEX helpers (`devgen.DevGenClip`, `devgen.DevGenInspect`, `devgen.DevGenPinch`) intentionally invoke Android shell-privileged internal APIs (`IClipboard`, `UiAutomation`, `IInputManager`). `DevGenInspect` calls `VMRuntime.setHiddenApiExemptions`. Their `.java` sources are not currently bundled in this repository (see [ARCHITECTURE.md](ARCHITECTURE.md)).
- Tool failures, latency spikes, and logcat crash excerpts (up to 4,000 characters) are written locally to `DEVGEN_FRICTION_LOG_DIR` (or `.devgen/logs/friction.jsonl` under the launcher's working directory).

## Contributor Environment & Credential Hygiene

- Never commit `.env` files, API keys, tokens, signing keys (`*.pem`, `*.key`, `*.p12`, `*.jks`, `*.keystore`), real device serials, or `.devgen/logs/`.
- Use placeholder paths (e.g. `C:\Users\<username>\...` or `<absolute-path-to-this-repository>/...`) in documentation and config examples.
- Run `npm run check:privacy` before opening a pull request; this zero-dependency check scans for common credential patterns, private connection strings, internal IDE paths, and non-placeholder local home paths without printing matched values.
- Use a GitHub noreply email (`<username>@users.noreply.github.com`) for commits if you prefer not to expose a personal email address in Git history.

## Response Expectations

This is a single-maintainer open-source project without a formal SLA. Reports will be reviewed on a best-effort basis, and confirmed fixes will be documented in `CHANGELOG.md` once published.
