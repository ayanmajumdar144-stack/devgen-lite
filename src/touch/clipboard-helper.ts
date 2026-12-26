/**
 * DevGen Lite Android Clipboard Helper.
 * Enables 100% fidelity Unicode and multilingual text injection (Bengali, Indic, Emoji, CJK)
 * via Android's internal IClipboard service without external APK installation, while keeping
 * the soft keyboard (Gboard) visible and open on the screen to preserve realistic layout shifts.
 */

import crypto from 'node:crypto';
import {
  AdbBridge,
  CLEAN_ROOM_SUPPORTED_SDK_LEVELS,
  SHELL_V2_UNAVAILABLE_MESSAGE,
  UNSUPPORTED_SDK_LEVEL_MESSAGE,
  isAbortError,
  type ShellExecutionResult,
} from '../device/adb-bridge.js';
import { DexDeployer, DexDeploymentError, type DexEnsureOptions } from './dex-deployer.js';
import { CLEAN_ROOM_CLIP_DEX_BASE64 } from './clean-room-clip-dex.js';
import type {
  ClipboardClearStatus,
  ClipboardCleanupDetail,
  ClipboardCleanupReason,
} from '../types/gesture.js';

export type { ClipboardClearStatus, ClipboardCleanupDetail, ClipboardCleanupReason };

/** Strict UTF-8 byte cap for clipboard payloads dispatched to DevGenClip. */
export const MAX_CLIPBOARD_BYTES = 65_536;

/** Strict Base64 stdin byte cap (covers 65,536 UTF-8 bytes encoded + optional trailing CR/LF). */
export const MAX_CLIPBOARD_BASE64_BYTES = 88_000;

/** Strict decoded clean-room DEX size cap (32 KiB; ~3.8x headroom over the verified 8,556 B CI build). */
export const MAX_CLEAN_ROOM_CLIP_DEX_BYTES = 32_768;

/** Strict canonical Base64 length cap corresponding to MAX_CLEAN_ROOM_CLIP_DEX_BYTES (43,692 bytes). */
export const MAX_CLEAN_ROOM_CLIP_DEX_BASE64_BYTES = Math.ceil(MAX_CLEAN_ROOM_CLIP_DEX_BYTES / 3) * 4;

const NONCE_HEX_REGEX = /^[0-9a-f]{32}$/;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const CANONICAL_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const DEX_MAGIC_REGEX = /^dex\n\d{3}\0$/;
const STRUCTURED_INVOKE_ERR_REGEX = /^DEVGEN_CLIP_ERR:INVOKE_FAILED:([A-Za-z0-9_$]+)$/;

/** Clean-room DEX artifact candidate supplied for validation against the trusted package allowlist. */
export interface CleanRoomDexArtifact {
  readonly base64: string;
  readonly expectedSha256: string;
}

interface ValidatedCleanRoomArtifact {
  readonly base64: string;
  readonly expectedSha256: string;
  readonly remotePath: string;
}

export type ClipboardHelperErrorCode =
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_ARGS'
  | 'INVALID_BASE64'
  | 'UNSUPPORTED_SET_SIGNATURE'
  | 'SERVICE_UNAVAILABLE'
  | 'INVOKE_FAILED'
  | 'CLEAN_ROOM_DEX_UNAVAILABLE'
  | 'CLEAN_ROOM_TARGET_INACTIVE'
  | 'UNSUPPORTED_API_LEVEL'
  | 'DEX_INTEGRITY_FAILED'
  | 'DEX_DEPLOYMENT_FAILED'
  | 'DEX_MISSING_OR_CORRUPT'
  | 'HELPER_REPORTED_ERROR'
  | 'HELPER_EXECUTION_FAILED';

/**
 * Typed, content-free error thrown by ClipboardHelper.
 * Never embeds raw clipboard text, unredacted shell/exception payloads, or raw error causes.
 */
export class ClipboardHelperError extends Error {
  readonly code: ClipboardHelperErrorCode;

  constructor(code: ClipboardHelperErrorCode, message: string) {
    super(message);
    this.name = 'ClipboardHelperError';
    this.code = code;
  }
}

const SANITIZED_ADB_TIMEOUT_REGEX = /^ADB command timed out after \d+ms \[sensitive payload omitted\]$/;
const SANITIZED_ADB_FAILURE_REGEX = /^ADB command failed \[sensitive payload omitted\](?: \(code (?:\d+|E[A-Z]+)\))?$/;

/** Per-invocation timeout for clean-room `DevGenClip set <nonce>` over `shell_v2`. */
const CLEAN_ROOM_SET_TIMEOUT_MS = 8_000;
/** Shared wall-clock budget for ambiguous-`SET` recovery (`ps -ef` + deploy if needed + best-effort `clear`). */
const CLEAN_ROOM_RECOVERY_BUDGET_MS = 8_000;
/** Cap for the `ps -ef` probe inside ambiguous-`SET` recovery. */
const CLEAN_ROOM_RECOVERY_PS_TIMEOUT_MS = 3_000;
/** Minimum remaining budget required before starting a new recovery subprocess. */
const CLEAN_ROOM_MIN_STEP_BUDGET_MS = 250;

export interface ClipboardBudgetOptions {
  /** Optional wall-clock deadline (epoch ms). Standalone `clear` keeps inherited 15s when omitted. */
  deadlineAt?: number;
  /** Optional cancellation signal propagated into `DexDeployer` and `shell_v2` calls. */
  signal?: AbortSignal;
}

/**
 * Precompiled Android DEX binary of devgen.DevGenClip (DEX 035, 2,948 B).
 * D8 metadata: version 8.6.2-dev, compilation-mode debug, min-api 1, has-checksums false.
 * Calls java.util.Base64 (effective runtime floor API 26 / Android 8.0+) and invokes
 * IClipboard.setPrimaryClip via ServiceManager reflection under shell UID (2000).
 * Known limitations: original .java source for this legacy binary is not bundled (a clean-room
 * replacement source exists at android-helpers/src/devgen/DevGenClip.java and is not yet promoted);
 * legacy bytecode handles 5-, 4-, 2-, and fallback 1-argument setPrimaryClip signatures (missing the
 * 3-argument Android 10/11 signature).
 * Source Java compiler level cannot be verified from DEX metadata.
 */
const DEVGEN_LITE_CLIP_DEX_BASE64 =
  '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FUxqYXZhL2lvL1ByaW50U3RyZWFtOwAYTGphdmEvbGFuZy9DaGFyU2VxdWVuY2U7ABFMamF2YS9sYW5nL0NsYXNzOwATTGphdmEvbGFuZy9JbnRlZ2VyOwASTGphdmEvbGFuZy9PYmplY3Q7ABJMamF2YS9sYW5nL1N0cmluZzsAEkxqYXZhL2xhbmcvU3lzdGVtOwAVTGphdmEvbGFuZy9UaHJvd2FibGU7ABpMamF2YS9sYW5nL3JlZmxlY3QvTWV0aG9kOwAaTGphdmEvbmlvL2NoYXJzZXQvQ2hhcnNldDsAI0xqYXZhL25pby9jaGFyc2V0L1N0YW5kYXJkQ2hhcnNldHM7ABpMamF2YS91dGlsL0Jhc2U2NCREZWNvZGVyOwASTGphdmEvdXRpbC9CYXNlNjQ7AAVVVEZfOAAsVXNhZ2U6IERldkdlbkNsaXAgPGJhc2U2NF9lbmNvZGVkX3V0ZjhfdGV4dD4AAVYAAlZJAAJWTAADVkxMAAFaAAJaTAACW0IAEltMamF2YS9sYW5nL0NsYXNzOwATW0xqYXZhL2xhbmcvT2JqZWN0OwATW0xqYXZhL2xhbmcvU3RyaW5nOwAbW0xqYXZhL2xhbmcvcmVmbGVjdC9NZXRob2Q7AB9hbmRyb2lkLmNvbnRlbnQuSUNsaXBib2FyZCRTdHViABlhbmRyb2lkLm9zLlNlcnZpY2VNYW5hZ2VyAAthc0ludGVyZmFjZQAJY2xpcGJvYXJkABFjb20uYW5kcm9pZC5zaGVsbAAGZGVjb2RlAAZkZXZnZW4ABmVxdWFscwADZXJyAARleGl0AAdmb3JOYW1lAAhnZXRDbGFzcwAKZ2V0RGVjb2RlcgAJZ2V0TWV0aG9kAApnZXRNZXRob2RzAAdnZXROYW1lABFnZXRQYXJhbWV0ZXJUeXBlcwAKZ2V0U2VydmljZQAGaW52b2tlAARtYWluAAxuZXdQbGFpblRleHQAA291dAAPcHJpbnRTdGFja1RyYWNlAAdwcmludGxuAA5zZXRQcmltYXJ5Q2xpcAAHdmFsdWVPZgCbAX5+RDh7ImJhY2tlbmQiOiJkZXgiLCJjb21waWxhdGlvbi1tb2RlIjoiZGVidWciLCJoYXMtY2hlY2tzdW1zIjpmYWxzZSwibWluLWFwaSI6MSwic2hhLTEiOiJhYmFhYjQ2OWI1ZWJkNGRkMmJiOTFiYTBlZDZmNDUyNzdmYWFlNGNhIiwidmVyc2lvbiI6IjguNi4yLWRldiJ9AAAAAgABgYAE8AYBCYgHAAAAAA4AAAAAAAAAAQAAAAAAAAABAAAAQQAAAHAAAAACAAAAGAAAAHQBAAADAAAAEQAAANQBAAAEAAAAAwAAAKACAAAFAAAAEwAAALgCAAAGAAAAAQAAAFADAAABIAAAAgAAAHADAAADIAAAAgAAANAFAAABEAAACAAAAAwGAAACIAAAQQAAAEoGAAAAIAAAAQAAAMYKAAADEAAAAQAAANQKAAAAEAAAAQAAANgKAAA=';
const REMOTE_CLIP_DEX_PATH = '/data/local/tmp/devgen-lite-clip.dex';
const CLEAN_ROOM_CLIP_DEX_PREFIX = 'devgen-lite-clip-cleanroom-';
const LEGACY_CLIP_DEX_SHA256 = crypto
  .createHash('sha256')
  .update(Buffer.from(DEVGEN_LITE_CLIP_DEX_BASE64, 'base64'))
  .digest('hex');

/**
 * Internal production target selector promoted to `cleanRoom` for initial controlled rollout.
 * Enforces strict fail-closed `shell_v2` behavior with no silent fallback to `legacyEmbedded`.
 * Checked statically by `scripts/verify-dex.mjs`.
 */
const ACTIVE_CLIP_TARGET: 'legacyEmbedded' | 'cleanRoom' = 'cleanRoom';

/**
 * Immutable, module-private allowlist of trusted clean-room DevGenClip SHA-256 digests.
 * Pinned strictly to the reproducible, Xiaomi Pad 6-validated clean-room DEX 038 build.
 * Never exposed or mutable through any public API.
 */
const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze([
  'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
]);

function getInternalCleanRoomCandidate(): CleanRoomDexArtifact | undefined {
  if (ACTIVE_CLIP_TARGET !== 'cleanRoom') {
    return undefined;
  }
  const decoded = Buffer.from(CLEAN_ROOM_CLIP_DEX_BASE64, 'base64');
  const expectedSha256 = crypto.createHash('sha256').update(decoded).digest('hex');
  return { base64: CLEAN_ROOM_CLIP_DEX_BASE64, expectedSha256 };
}

const legacyDeployer = new DexDeployer({
  remotePath: REMOTE_CLIP_DEX_PATH,
  base64: DEVGEN_LITE_CLIP_DEX_BASE64,
});
const cleanRoomDeployers = new Map<string, DexDeployer>();

function cleanRoomRemotePath(sha256: string): string {
  // Basename: 27 + 64 + 4 = 95 chars; full remote path: 16 + 95 = 111 chars.
  return `/data/local/tmp/${CLEAN_ROOM_CLIP_DEX_PREFIX}${sha256}.dex`;
}

function validateCleanRoomArtifactWithAllowlist(
  artifact: CleanRoomDexArtifact | undefined,
  allowlist: readonly string[]
): ValidatedCleanRoomArtifact {
  if (!artifact || allowlist.length === 0) {
    throw new ClipboardHelperError(
      'CLEAN_ROOM_DEX_UNAVAILABLE',
      'Clean-room clipboard helper DEX is not provisioned in the trusted allowlist.'
    );
  }
  if (
    typeof artifact !== 'object' ||
    typeof artifact.base64 !== 'string' ||
    typeof artifact.expectedSha256 !== 'string'
  ) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      'Clean-room DEX artifact specification is invalid.'
    );
  }

  const base64 = artifact.base64;
  const expectedSha256 = artifact.expectedSha256;

  if (!SHA256_HEX_REGEX.test(expectedSha256)) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      'Clean-room DEX expected SHA-256 must be 64 lowercase hex characters.'
    );
  }
  if (expectedSha256 === LEGACY_CLIP_DEX_SHA256) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      'Legacy embedded clipboard DEX cannot be used on the clean-room path.'
    );
  }
  if (!allowlist.includes(expectedSha256)) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      'Clean-room DEX digest is not in the trusted allowlist.'
    );
  }
  if (base64.length === 0 || base64.length > MAX_CLEAN_ROOM_CLIP_DEX_BASE64_BYTES) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      `Clean-room DEX Base64 payload exceeds allowed bounds (${MAX_CLEAN_ROOM_CLIP_DEX_BASE64_BYTES} bytes max).`
    );
  }
  if (!CANONICAL_BASE64_REGEX.test(base64)) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      'Clean-room DEX artifact Base64 is invalid or non-canonical.'
    );
  }

  const decoded = Buffer.from(base64, 'base64');
  if (decoded.toString('base64') !== base64) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      'Clean-room DEX artifact Base64 contains non-canonical padding bits.'
    );
  }
  if (decoded.length > MAX_CLEAN_ROOM_CLIP_DEX_BYTES) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      `Clean-room DEX artifact exceeds maximum size (${MAX_CLEAN_ROOM_CLIP_DEX_BYTES} bytes).`
    );
  }
  if (decoded.length < 8 || !DEX_MAGIC_REGEX.test(decoded.subarray(0, 8).toString('ascii'))) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      'Clean-room DEX artifact header magic is invalid.'
    );
  }

  const actualSha256 = crypto.createHash('sha256').update(decoded).digest('hex');
  if (actualSha256 === LEGACY_CLIP_DEX_SHA256) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      'Legacy embedded clipboard DEX cannot be used on the clean-room path.'
    );
  }
  if (!allowlist.includes(actualSha256) || actualSha256 !== expectedSha256) {
    throw new ClipboardHelperError(
      'DEX_INTEGRITY_FAILED',
      'Clean-room DEX artifact digest mismatch.'
    );
  }

  return {
    base64,
    expectedSha256,
    remotePath: cleanRoomRemotePath(expectedSha256),
  };
}

function getOrCreateCleanRoomDeployer(validated: ValidatedCleanRoomArtifact): DexDeployer {
  let entry = cleanRoomDeployers.get(validated.expectedSha256);
  if (!entry) {
    entry = new DexDeployer({
      remotePath: validated.remotePath,
      base64: validated.base64,
      requireSha256: true,
    });
    cleanRoomDeployers.set(validated.expectedSha256, entry);
  }
  return entry;
}

async function assertSupportedCleanRoomSdk(
  bridge: AdbBridge,
  serial: string,
  options?: ClipboardBudgetOptions
): Promise<void> {
  const sdkTimeoutMs = options?.deadlineAt !== undefined
    ? options.deadlineAt - Date.now()
    : undefined;
  const sdkInt = await bridge.getSdkVersion(serial, {
    ...(sdkTimeoutMs !== undefined ? { timeoutMs: sdkTimeoutMs } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (sdkInt === undefined || !CLEAN_ROOM_SUPPORTED_SDK_LEVELS.includes(sdkInt)) {
    throw new ClipboardHelperError('UNSUPPORTED_API_LEVEL', UNSUPPORTED_SDK_LEVEL_MESSAGE);
  }
}

async function ensureDeployerSafe(
  targetDeployer: DexDeployer,
  bridge: AdbBridge,
  serial: string,
  options?: DexEnsureOptions
): Promise<void> {
  try {
    await targetDeployer.ensureDeployed(bridge, serial, options);
  } catch (err) {
    if (isAbortError(err)) {
      throw err;
    }
    if (err instanceof DexDeploymentError && err.code === 'DEX_INTEGRITY_FAILED') {
      throw new ClipboardHelperError('DEX_INTEGRITY_FAILED', err.message);
    }
    throw new ClipboardHelperError(
      'DEX_DEPLOYMENT_FAILED',
      'Failed to deploy clipboard helper DEX to device.'
    );
  }
}

async function setClipboardWithStdinWithAllowlist(
  bridge: AdbBridge,
  text: string,
  serial: string,
  nonce: string,
  artifact: CleanRoomDexArtifact | undefined,
  allowlist: readonly string[],
  options?: ClipboardBudgetOptions
): Promise<boolean> {
  if (!ClipboardHelper.isValidNonce(nonce)) {
    throw new ClipboardHelperError('INVALID_ARGS', 'Clipboard nonce must be 32 lowercase hex characters.');
  }
  const byteLength = Buffer.byteLength(text, 'utf8');
  if (byteLength > MAX_CLIPBOARD_BYTES) {
    throw new ClipboardHelperError(
      'PAYLOAD_TOO_LARGE',
      `Clipboard payload exceeds limit (${byteLength} bytes > ${MAX_CLIPBOARD_BYTES} bytes).`
    );
  }

  const b64Payload = Buffer.from(text, 'utf8').toString('base64');
  if (Buffer.byteLength(b64Payload, 'utf8') > MAX_CLIPBOARD_BASE64_BYTES) {
    throw new ClipboardHelperError(
      'PAYLOAD_TOO_LARGE',
      `Encoded clipboard payload exceeds stdin limit (${MAX_CLIPBOARD_BASE64_BYTES} bytes).`
    );
  }

  const validated = validateCleanRoomArtifactWithAllowlist(artifact, allowlist);
  // Enforce Android API 34 support boundary strictly before DEX deployment or clipboard mutation.
  await assertSupportedCleanRoomSdk(bridge, serial, options);
  const targetDeployer = getOrCreateCleanRoomDeployer(validated);
  const dexOptions = options ? { deadlineAt: options.deadlineAt, signal: options.signal } : undefined;
  await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions);

  const cmd = `CLASSPATH=${validated.remotePath} app_process /data/local/tmp devgen.DevGenClip set ${nonce}`;
  const setTimeoutMs = options?.deadlineAt !== undefined
    ? Math.max(1, Math.min(CLEAN_ROOM_SET_TIMEOUT_MS, options.deadlineAt - Date.now()))
    : CLEAN_ROOM_SET_TIMEOUT_MS;
  try {
    const result = await bridge.executeShellWithStdinResult(
      serial,
      cmd,
      b64Payload,
      setTimeoutMs,
      true,
      options?.signal
    );
    return validateSetResult(result, serial, targetDeployer);
  } catch (err) {
    throw toSanitizedExecutionError(err, serial, targetDeployer);
  }
}

function validateSetResult(
  result: ShellExecutionResult,
  serial: string,
  targetDeployer: DexDeployer
): boolean {
  if (
    DexDeployer.isMissingOrCorruptDexError(result.stdout) ||
    DexDeployer.isMissingOrCorruptDexError(result.stderr)
  ) {
    targetDeployer.clearDeploymentCache(serial);
    throw new ClipboardHelperError(
      'DEX_MISSING_OR_CORRUPT',
      'Clipboard helper DEX was missing or unreadable on device; deployment cache cleared.'
    );
  }
  const structuredError = ClipboardHelper.parseStructuredError(result.stdout);
  if (structuredError) {
    throw structuredError;
  }
  if (
    DexDeployer.hasHelperErrorMarker(result.stdout) ||
    DexDeployer.hasHelperErrorMarker(result.stderr)
  ) {
    throw new ClipboardHelperError(
      'HELPER_REPORTED_ERROR',
      'Clipboard helper reported an error during execution.'
    );
  }
  if (result.exitCode !== 0) {
    const codeSuffix = typeof result.exitCode === 'number' ? ` (code ${result.exitCode})` : '';
    throw new ClipboardHelperError(
      'HELPER_EXECUTION_FAILED',
      `ADB command failed [sensitive payload omitted]${codeSuffix}`
    );
  }
  return DexDeployer.hasExactOutputLine(result.stdout, 'DEVGEN_CLIP_OK');
}

function validateSetOutput(
  out: string,
  serial: string,
  targetDeployer: DexDeployer
): boolean {
  if (DexDeployer.isMissingOrCorruptDexError(out)) {
    targetDeployer.clearDeploymentCache(serial);
    throw new ClipboardHelperError(
      'DEX_MISSING_OR_CORRUPT',
      'Clipboard helper DEX was missing or unreadable on device; deployment cache cleared.'
    );
  }
  const structuredError = ClipboardHelper.parseStructuredError(out);
  if (structuredError) {
    throw structuredError;
  }
  if (DexDeployer.hasHelperErrorMarker(out)) {
    throw new ClipboardHelperError(
      'HELPER_REPORTED_ERROR',
      'Clipboard helper reported an error during execution.'
    );
  }
  return DexDeployer.hasExactOutputLine(out, 'DEVGEN_CLIP_OK');
}

function toSanitizedExecutionError(
  err: unknown,
  serial: string,
  targetDeployer: DexDeployer
): ClipboardHelperError {
  if (err instanceof ClipboardHelperError) {
    return err;
  }
  const msg = err instanceof Error ? err.message : '';
  if (DexDeployer.isMissingOrCorruptDexError(msg)) {
    targetDeployer.clearDeploymentCache(serial);
  }
  const safeMessage =
    SANITIZED_ADB_TIMEOUT_REGEX.test(msg) ||
    SANITIZED_ADB_FAILURE_REGEX.test(msg) ||
    msg === SHELL_V2_UNAVAILABLE_MESSAGE
      ? msg
      : 'Clipboard helper execution failed.';
  return new ClipboardHelperError('HELPER_EXECUTION_FAILED', safeMessage);
}

const UNREACHABLE_DEVICE_REGEX = /no devices\/emulators found|device '[^']+' not found|device offline|device unauthorized/i;

function parseAndroidPsEfRows(stdout: string): { ok: true; rows: Array<{ pid: number; ppid: number; cmd: string }> } | { ok: false } {
  const rawLines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
  if (rawLines.length < 2) {
    return { ok: false };
  }
  const headerMatches = [...rawLines[0].matchAll(/\S+/g)];
  const cols = headerMatches.map((m) => ({ name: m[0].toUpperCase(), start: m.index ?? -1 }));
  const pidIdx = cols.findIndex((c) => c.name === 'PID');
  const ppidIdx = cols.findIndex((c) => c.name === 'PPID');
  const lastCol = cols[cols.length - 1];
  const cmdNames = new Set(['CMD', 'COMMAND', 'ARGS']);
  if (pidIdx < 0 || ppidIdx < 0 || !lastCol || !cmdNames.has(lastCol.name) || lastCol.start < 0) {
    return { ok: false };
  }

  const cmdStart = lastCol.start;
  const rows: Array<{ pid: number; ppid: number; cmd: string }> = [];
  const seenPids = new Set<number>();

  for (let i = 1; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line.length <= cmdStart) return { ok: false };
    if (cmdStart > 0 && !/\s/.test(line[cmdStart - 1])) return { ok: false };
    const prefixTokens = line.slice(0, cmdStart).trim().split(/\s+/);
    if (prefixTokens.length !== cols.length - 1) return { ok: false };
    const pid = Number(prefixTokens[pidIdx]);
    const ppid = Number(prefixTokens[ppidIdx]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0 || seenPids.has(pid)) {
      return { ok: false };
    }
    seenPids.add(pid);
    rows.push({ pid, ppid, cmd: line.slice(cmdStart).trim() });
  }
  return { ok: true, rows };
}

function classifyRemoteSetMatch(rows: Array<{ pid: number; ppid: number; cmd: string }>, nonce: string): boolean {
  for (const row of rows) {
    const tokens = row.cmd.length > 0 ? row.cmd.split(/\s+/) : [];
    const isExact =
      tokens.length === 5 &&
      /^(?:\/system\/bin\/)?app_process(?:32|64)?$/.test(tokens[0]) &&
      tokens[1] === '/data/local/tmp' &&
      tokens[2] === 'devgen.DevGenClip' &&
      tokens[3] === 'set' &&
      tokens[4] === nonce;
    if (isExact || row.cmd.includes(nonce) || row.cmd.includes('devgen.DevGenClip')) {
      return true;
    }
  }
  return false;
}

function parseClearDetailFromResult(result: ShellExecutionResult): ClipboardCleanupDetail {
  if (
    DexDeployer.isMissingOrCorruptDexError(result.stdout) ||
    DexDeployer.isMissingOrCorruptDexError(result.stderr)
  ) {
    return { status: 'FAILED', reason: 'DEX_MISSING_OR_CORRUPT' };
  }
  const structuredError = ClipboardHelper.parseStructuredError(result.stdout);
  if (structuredError) {
    if (structuredError.code === 'SERVICE_UNAVAILABLE') {
      return { status: 'FAILED', reason: 'SERVICE_UNAVAILABLE' };
    }
    if (structuredError.code === 'INVOKE_FAILED') {
      const m = /\(([A-Za-z0-9_$]+)\)\.$/.exec(structuredError.message);
      return {
        status: 'FAILED',
        reason: 'INVOKE_FAILED',
        ...(m ? { exceptionClass: m[1] } : {}),
      };
    }
    return { status: 'FAILED', reason: 'UNRECOGNIZED_OUTPUT' };
  }
  if (
    DexDeployer.hasHelperErrorMarker(result.stdout) ||
    DexDeployer.hasHelperErrorMarker(result.stderr)
  ) {
    return { status: 'FAILED', reason: 'UNRECOGNIZED_OUTPUT' };
  }
  if (result.exitCode === null) {
    return { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
  }
  if (result.exitCode !== 0) {
    return { status: 'FAILED', reason: 'UNRECOGNIZED_OUTPUT' };
  }

  const matched: ClipboardCleanupDetail[] = [];
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === 'DEVGEN_CLIP_CLEAR_OK') matched.push({ status: 'CLEARED' });
    else if (line === 'DEVGEN_CLIP_CLEAR_SKIPPED_CHANGED') matched.push({ status: 'SKIPPED_CHANGED' });
    else if (line === 'DEVGEN_CLIP_CLEAR_UNSUPPORTED') {
      matched.push({ status: 'UNSUPPORTED', reason: 'UNSUPPORTED_CLEAR_SIGNATURE' });
    }
  }
  if (matched.length === 1) return matched[0];
  if (matched.length > 1) return { status: 'FAILED', reason: 'AMBIGUOUS_OUTPUT' };
  return { status: 'FAILED', reason: 'UNRECOGNIZED_OUTPUT' };
}

async function clearClipboardDetailWithAllowlist(
  bridge: AdbBridge,
  serial: string,
  nonce: string,
  artifact: CleanRoomDexArtifact | undefined,
  allowlist: readonly string[],
  options?: ClipboardBudgetOptions
): Promise<ClipboardCleanupDetail> {
  if (!ClipboardHelper.isValidNonce(nonce)) {
    throw new ClipboardHelperError('INVALID_ARGS', 'Clipboard nonce must be 32 lowercase hex characters.');
  }

  const hasBudget = options?.deadlineAt !== undefined;
  const remainingMs = () => (options?.deadlineAt !== undefined ? options.deadlineAt - Date.now() : Infinity);
  if (options?.signal?.aborted || (hasBudget && remainingMs() < CLEAN_ROOM_MIN_STEP_BUDGET_MS)) {
    return { status: 'UNCONFIRMED', reason: 'TIMEOUT' };
  }

  const validated = validateCleanRoomArtifactWithAllowlist(artifact, allowlist);
  try {
    await assertSupportedCleanRoomSdk(bridge, serial, options);
  } catch (err) {
    if (err instanceof ClipboardHelperError && err.code === 'UNSUPPORTED_API_LEVEL') {
      return { status: 'UNSUPPORTED', reason: 'UNSUPPORTED_API_LEVEL' };
    }
    if (isAbortError(err) || options?.signal?.aborted || (hasBudget && remainingMs() <= 0)) {
      return { status: 'UNCONFIRMED', reason: 'TIMEOUT' };
    }
    const msg = err instanceof Error ? err.message : '';
    if (UNREACHABLE_DEVICE_REGEX.test(msg)) {
      return { status: 'UNCONFIRMED', reason: 'DISCONNECTED' };
    }
    return { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
  }
  const targetDeployer = getOrCreateCleanRoomDeployer(validated);
  try {
    const dexOptions = options ? { deadlineAt: options.deadlineAt, signal: options.signal } : undefined;
    await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions);
  } catch (err) {
    if (isAbortError(err) || options?.signal?.aborted || (hasBudget && remainingMs() <= 0)) {
      return { status: 'UNCONFIRMED', reason: 'TIMEOUT' };
    }
    if (err instanceof ClipboardHelperError && err.code === 'DEX_INTEGRITY_FAILED') {
      return { status: 'FAILED', reason: 'DEX_MISSING_OR_CORRUPT' };
    }
    const msg = err instanceof Error ? err.message : '';
    if (UNREACHABLE_DEVICE_REGEX.test(msg)) {
      return { status: 'UNCONFIRMED', reason: 'DISCONNECTED' };
    }
    return { status: 'FAILED', reason: 'DEX_MISSING_OR_CORRUPT' };
  }

  if (options?.signal?.aborted || (hasBudget && remainingMs() < CLEAN_ROOM_MIN_STEP_BUDGET_MS)) {
    return { status: 'UNCONFIRMED', reason: 'TIMEOUT' };
  }

  const cmd = `CLASSPATH=${validated.remotePath} app_process /data/local/tmp devgen.DevGenClip clear ${nonce}`;
  // Standalone clear keeps timeoutMs = undefined (inherited 15,000 ms) unless caller supplied deadlineAt.
  const clearTimeoutMs = hasBudget ? Math.max(1, remainingMs()) : undefined;
  try {
    // Owner decision: require shell_v2 for structured cleanup (no weaker transport fallback).
    const result = await bridge.executeShellWithStdinResult(
      serial,
      cmd,
      Buffer.alloc(0),
      clearTimeoutMs,
      true,
      options?.signal
    );
    const detail = parseClearDetailFromResult(result);
    if (detail.reason === 'DEX_MISSING_OR_CORRUPT') {
      targetDeployer.clearDeploymentCache(serial);
    }
    return detail;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg === SHELL_V2_UNAVAILABLE_MESSAGE) {
      return { status: 'UNSUPPORTED', reason: 'SHELL_V2_UNAVAILABLE' };
    }
    if (DexDeployer.isMissingOrCorruptDexError(msg)) {
      targetDeployer.clearDeploymentCache(serial);
      return { status: 'FAILED', reason: 'DEX_MISSING_OR_CORRUPT' };
    }
    if (isAbortError(err) || SANITIZED_ADB_TIMEOUT_REGEX.test(msg) || (hasBudget && remainingMs() <= 0)) {
      return { status: 'UNCONFIRMED', reason: 'TIMEOUT' };
    }
    if (UNREACHABLE_DEVICE_REGEX.test(msg)) {
      targetDeployer.clearDeploymentCache(serial);
      return { status: 'UNCONFIRMED', reason: 'DISCONNECTED' };
    }
    return { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
  }
}

async function clearClipboardWithAllowlist(
  bridge: AdbBridge,
  serial: string,
  nonce: string,
  artifact: CleanRoomDexArtifact | undefined,
  allowlist: readonly string[]
): Promise<ClipboardClearStatus> {
  const detail = await clearClipboardDetailWithAllowlist(bridge, serial, nonce, artifact, allowlist);
  return detail.status;
}

async function recoverAfterAmbiguousSetWithAllowlist(
  bridge: AdbBridge,
  serial: string,
  nonce: string,
  artifact: CleanRoomDexArtifact | undefined,
  allowlist: readonly string[],
  options?: ClipboardBudgetOptions
): Promise<ClipboardCleanupDetail> {
  if (!ClipboardHelper.isValidNonce(nonce)) {
    throw new ClipboardHelperError('INVALID_ARGS', 'Clipboard nonce must be 32 lowercase hex characters.');
  }
  validateCleanRoomArtifactWithAllowlist(artifact, allowlist);

  // Establish one shared wall-clock recovery deadline; never retry inside recovery.
  const ownDeadlineAt = Date.now() + CLEAN_ROOM_RECOVERY_BUDGET_MS;
  const recoveryDeadlineAt =
    options?.deadlineAt !== undefined ? Math.min(options.deadlineAt, ownDeadlineAt) : ownDeadlineAt;
  const remainingMs = () => recoveryDeadlineAt - Date.now();
  if (options?.signal?.aborted || remainingMs() < CLEAN_ROOM_MIN_STEP_BUDGET_MS) {
    return { status: 'UNCONFIRMED', reason: 'TIMEOUT' };
  }

  // Bounded strict column-aligned ps -ef probe via shell_v2 (no grep / || true / fallback).
  // Even zero matches in a single snapshot does NOT prove a late remote SET cannot finish later.
  const psTimeoutMs = Math.min(CLEAN_ROOM_RECOVERY_PS_TIMEOUT_MS, remainingMs());
  let psRes: ShellExecutionResult;
  try {
    psRes = await bridge.executeShellWithStdinResult(
      serial,
      'ps -ef',
      Buffer.alloc(0),
      psTimeoutMs,
      true,
      options?.signal
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg === SHELL_V2_UNAVAILABLE_MESSAGE) {
      return { status: 'UNSUPPORTED', reason: 'SHELL_V2_UNAVAILABLE' };
    }
    if (isAbortError(err) || SANITIZED_ADB_TIMEOUT_REGEX.test(msg) || remainingMs() <= 0) {
      return { status: 'UNCONFIRMED', reason: 'TIMEOUT' };
    }
    if (UNREACHABLE_DEVICE_REGEX.test(msg)) {
      return { status: 'UNCONFIRMED', reason: 'DISCONNECTED' };
    }
    return { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
  }

  if (psRes.exitCode !== 0) {
    return { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
  }
  const parsedPs = parseAndroidPsEfRows(psRes.stdout);
  if (!parsedPs.ok) {
    return { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
  }
  if (classifyRemoteSetMatch(parsedPs.rows, nonce)) {
    return { status: 'UNCONFIRMED', reason: 'REMOTE_SET_MAY_BE_ACTIVE' };
  }

  if (options?.signal?.aborted || remainingMs() < CLEAN_ROOM_MIN_STEP_BUDGET_MS) {
    return { status: 'UNCONFIRMED', reason: 'TIMEOUT' };
  }

  // Best-effort single nonce-guarded clear sharing the recovery deadline; outcome stays UNCONFIRMED while SET is ambiguous.
  const clearDetail = await clearClipboardDetailWithAllowlist(
    bridge,
    serial,
    nonce,
    artifact,
    allowlist,
    { deadlineAt: recoveryDeadlineAt, signal: options?.signal }
  );
  if (clearDetail.reason === 'SHELL_V2_UNAVAILABLE') {
    return { status: 'UNSUPPORTED', reason: 'SHELL_V2_UNAVAILABLE' };
  }
  if (clearDetail.reason === 'UNSUPPORTED_API_LEVEL') {
    return { status: 'UNSUPPORTED', reason: 'UNSUPPORTED_API_LEVEL' };
  }
  if (
    clearDetail.status === 'UNCONFIRMED' &&
    clearDetail.reason === 'TIMEOUT' &&
    (options?.signal?.aborted || remainingMs() <= 0)
  ) {
    return { status: 'UNCONFIRMED', reason: 'TIMEOUT' };
  }
  if (clearDetail.status === 'CLEARED') {
    return { status: 'UNCONFIRMED', reason: 'BEST_EFFORT_CLEAR_OK_REMOTE_SET_AMBIGUOUS' };
  }
  if (clearDetail.status === 'SKIPPED_CHANGED') {
    return { status: 'UNCONFIRMED', reason: 'EMPTY_OR_REPLACED_AFTER_AMBIGUOUS_SET' };
  }
  return {
    status: 'UNCONFIRMED',
    reason: 'BEST_EFFORT_CLEAR_FAILED_AFTER_AMBIGUOUS_SET',
    ...(clearDetail.exceptionClass ? { exceptionClass: clearDetail.exceptionClass } : {}),
  };
}

export class ClipboardHelper {
  /** Generates a 32-character lowercase hexadecimal opaque nonce for clipboard cleanup guarding. */
  static generateNonce(): string {
    return crypto.randomBytes(16).toString('hex');
  }

  /** Returns true when `nonce` is a valid 32-character lowercase hexadecimal token. */
  static isValidNonce(nonce: string): boolean {
    return NONCE_HEX_REGEX.test(nonce);
  }

  /** Parses structured clean-room `DEVGEN_CLIP_ERR:*` tokens into typed, content-free errors. */
  static parseStructuredError(output: string): ClipboardHelperError | undefined {
    for (const rawLine of output.split(/\r?\n/)) {
      const line = rawLine.trim();
      switch (line) {
        case 'DEVGEN_CLIP_ERR:INVALID_ARGS':
          return new ClipboardHelperError('INVALID_ARGS', 'Clipboard helper rejected invalid arguments.');
        case 'DEVGEN_CLIP_ERR:PAYLOAD_TOO_LARGE':
          return new ClipboardHelperError('PAYLOAD_TOO_LARGE', `Clipboard payload exceeds limit (${MAX_CLIPBOARD_BYTES} bytes).`);
        case 'DEVGEN_CLIP_ERR:INVALID_BASE64':
          return new ClipboardHelperError('INVALID_BASE64', 'Clipboard helper rejected invalid Base64 input.');
        case 'DEVGEN_CLIP_ERR:UNSUPPORTED_SET_SIGNATURE':
          return new ClipboardHelperError('UNSUPPORTED_SET_SIGNATURE', 'Device IClipboard.setPrimaryClip signature is unsupported.');
        case 'DEVGEN_CLIP_ERR:SERVICE_UNAVAILABLE':
          return new ClipboardHelperError('SERVICE_UNAVAILABLE', 'Android clipboard service is unavailable.');
        default: {
          const invokeMatch = STRUCTURED_INVOKE_ERR_REGEX.exec(line);
          if (invokeMatch) {
            return new ClipboardHelperError('INVOKE_FAILED', `Clipboard helper invocation failed (${invokeMatch[1]}).`);
          }
        }
      }
    }
    return undefined;
  }

  /**
   * Parses clean-room `clear` stdout into a distinct cleanup status without guessing.
   * Fails closed unless no errors are present and exactly one recognized clear-status line appears.
   */
  static parseClearStatus(output: string): ClipboardClearStatus {
    if (ClipboardHelper.parseStructuredError(output) || DexDeployer.hasHelperErrorMarker(output)) {
      return 'FAILED';
    }
    const matched: ClipboardClearStatus[] = [];
    for (const rawLine of output.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === 'DEVGEN_CLIP_CLEAR_OK') matched.push('CLEARED');
      else if (line === 'DEVGEN_CLIP_CLEAR_SKIPPED_CHANGED') matched.push('SKIPPED_CHANGED');
      else if (line === 'DEVGEN_CLIP_CLEAR_UNSUPPORTED') matched.push('UNSUPPORTED');
    }
    return matched.length === 1 ? matched[0] : 'FAILED';
  }

  /** Returns true when the internal production target selector routes clipboard injection to clean-room DEX 038. */
  static isCleanRoomTargetActive(): boolean {
    return ACTIVE_CLIP_TARGET === 'cleanRoom';
  }

  /**
   * Validates a clean-room DEX artifact candidate against the immutable trusted production allowlist,
   * strict size bounds, canonical Base64 encoding, DEX header magic, and legacy-digest rejection.
   */
  static validateCleanRoomArtifact(artifact: CleanRoomDexArtifact | undefined): void {
    validateCleanRoomArtifactWithAllowlist(
      artifact ?? getInternalCleanRoomCandidate(),
      TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST
    );
  }

  /**
   * Sets clipboard text on the device using the currently embedded legacy devgen-lite-clip.dex via app_process.
   * Rejects payloads larger than MAX_CLIPBOARD_BYTES (UTF-8) before deployment or process spawn.
   * Throws typed, content-free ClipboardHelperError on validation, deployment, integrity, or execution failure.
   */
  static async setClipboard(bridge: AdbBridge, text: string, serial: string): Promise<boolean> {
    const byteLength = Buffer.byteLength(text, 'utf8');
    if (byteLength > MAX_CLIPBOARD_BYTES) {
      throw new ClipboardHelperError(
        'PAYLOAD_TOO_LARGE',
        `Clipboard payload exceeds limit (${byteLength} bytes > ${MAX_CLIPBOARD_BYTES} bytes).`
      );
    }

    await ensureDeployerSafe(legacyDeployer, bridge, serial);

    const b64Payload = Buffer.from(text, 'utf8').toString('base64');
    const cmd = `CLASSPATH=${REMOTE_CLIP_DEX_PATH} app_process /data/local/tmp devgen.DevGenClip '${b64Payload}'`;
    try {
      const out = await bridge.executeShell(serial, cmd, undefined, true);
      return validateSetOutput(out, serial, legacyDeployer);
    } catch (err) {
      throw toSanitizedExecutionError(err, serial, legacyDeployer);
    }
  }

  /**
   * Clean-room stdin transport path (`set <nonce>` via `adb shell -T` / shell v2).
   * Requires a clean-room DEX artifact matching the immutable trusted production allowlist and
   * deploys only to its SHA-256-derived remote path with mandatory remote SHA-256 verification.
   * Fails closed without touching the legacy DEX path when unprovisioned, invalid, or lacking shell_v2.
   */
  static async setClipboardWithStdin(
    bridge: AdbBridge,
    text: string,
    serial: string,
    nonce: string,
    cleanRoomDex?: CleanRoomDexArtifact
  ): Promise<boolean> {
    const candidate = cleanRoomDex ?? getInternalCleanRoomCandidate();
    return setClipboardWithStdinWithAllowlist(
      bridge,
      text,
      serial,
      nonce,
      candidate,
      TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST
    );
  }

  /**
   * Clean-room metadata-only, nonce-guarded clipboard cleanup (`clear <nonce>`) returning
   * structured content-free diagnostics via `shell_v2`.
   */
  static async clearClipboardWithDetail(
    bridge: AdbBridge,
    serial: string,
    nonce: string,
    cleanRoomDex?: CleanRoomDexArtifact,
    options?: ClipboardBudgetOptions
  ): Promise<ClipboardCleanupDetail> {
    const candidate = cleanRoomDex ?? getInternalCleanRoomCandidate();
    return clearClipboardDetailWithAllowlist(
      bridge,
      serial,
      nonce,
      candidate,
      TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST,
      options
    );
  }

  /**
   * Clean-room metadata-only, nonce-guarded clipboard cleanup (`clear <nonce>`).
   * Requires a clean-room DEX artifact matching the immutable trusted production allowlist.
   * Never calls getPrimaryClip(); never overwrites newer user clipboard entries.
   */
  static async clearClipboard(
    bridge: AdbBridge,
    serial: string,
    nonce: string,
    cleanRoomDex?: CleanRoomDexArtifact
  ): Promise<ClipboardClearStatus> {
    const candidate = cleanRoomDex ?? getInternalCleanRoomCandidate();
    return clearClipboardWithAllowlist(
      bridge,
      serial,
      nonce,
      candidate,
      TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST
    );
  }

  /**
   * Best-effort recovery after an ambiguous clean-room `set` transport error.
   * Never reports confirmed `CLEARED` while remote `SET` completion remains ambiguous.
   */
  static async recoverAfterAmbiguousSet(
    bridge: AdbBridge,
    serial: string,
    nonce: string,
    cleanRoomDex?: CleanRoomDexArtifact,
    options?: ClipboardBudgetOptions
  ): Promise<ClipboardCleanupDetail> {
    const candidate = cleanRoomDex ?? getInternalCleanRoomCandidate();
    return recoverAfterAmbiguousSetWithAllowlist(
      bridge,
      serial,
      nonce,
      candidate,
      TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST,
      options
    );
  }

  /**
   * Clears the deployment cache (legacy and clean-room) for a specific device or all devices.
   * Useful when a device is disconnected or when the DEX files need redeployment.
   */
  static clearDeploymentCache(serial?: string): void {
    legacyDeployer.clearDeploymentCache(serial);
    for (const entry of cleanRoomDeployers.values()) {
      entry.clearDeploymentCache(serial);
    }
  }
}
