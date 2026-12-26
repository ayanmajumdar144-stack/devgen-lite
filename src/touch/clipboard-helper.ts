/**
 * DevGen Lite Android Clipboard Helper.
 * Enables 100% fidelity Unicode and multilingual text injection (Bengali, Indic, Emoji, CJK)
 * via Android's internal IClipboard service without external APK installation, while keeping
 * the soft keyboard (Gboard) visible and open on the screen to preserve realistic layout shifts.
 */

import crypto from 'node:crypto';
import { AdbBridge, SHELL_V2_UNAVAILABLE_MESSAGE, type ShellExecutionResult } from '../device/adb-bridge.js';
import { DexDeployer, DexDeploymentError } from './dex-deployer.js';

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

export type ClipboardClearStatus = 'CLEARED' | 'SKIPPED_CHANGED' | 'UNSUPPORTED' | 'FAILED';

export type ClipboardHelperErrorCode =
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_ARGS'
  | 'INVALID_BASE64'
  | 'UNSUPPORTED_SET_SIGNATURE'
  | 'SERVICE_UNAVAILABLE'
  | 'INVOKE_FAILED'
  | 'CLEAN_ROOM_DEX_UNAVAILABLE'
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
 * Immutable, module-private allowlist of trusted clean-room DevGenClip SHA-256 digests.
 * Intentionally empty until a separately approved promotion updates android-helpers/dex-manifest.json
 * after Android API 26-35 verification. Never exposed or mutable through any public API.
 */
const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze([]);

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

async function ensureDeployerSafe(
  targetDeployer: DexDeployer,
  bridge: AdbBridge,
  serial: string
): Promise<void> {
  try {
    await targetDeployer.ensureDeployed(bridge, serial);
  } catch (err) {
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
  allowlist: readonly string[]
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
  const targetDeployer = getOrCreateCleanRoomDeployer(validated);
  await ensureDeployerSafe(targetDeployer, bridge, serial);

  const cmd = `CLASSPATH=${validated.remotePath} app_process /data/local/tmp devgen.DevGenClip set ${nonce}`;
  try {
    const result = await bridge.executeShellWithStdinResult(serial, cmd, b64Payload, undefined, true);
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

async function clearClipboardWithAllowlist(
  bridge: AdbBridge,
  serial: string,
  nonce: string,
  artifact: CleanRoomDexArtifact | undefined,
  allowlist: readonly string[]
): Promise<ClipboardClearStatus> {
  if (!ClipboardHelper.isValidNonce(nonce)) {
    throw new ClipboardHelperError('INVALID_ARGS', 'Clipboard nonce must be 32 lowercase hex characters.');
  }

  const validated = validateCleanRoomArtifactWithAllowlist(artifact, allowlist);
  const targetDeployer = getOrCreateCleanRoomDeployer(validated);
  await ensureDeployerSafe(targetDeployer, bridge, serial);

  const cmd = `CLASSPATH=${validated.remotePath} app_process /data/local/tmp devgen.DevGenClip clear ${nonce}`;
  try {
    const out = await bridge.executeShell(serial, cmd, undefined, true);
    if (DexDeployer.isMissingOrCorruptDexError(out)) {
      targetDeployer.clearDeploymentCache(serial);
      return 'FAILED';
    }
    return ClipboardHelper.parseClearStatus(out);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (DexDeployer.isMissingOrCorruptDexError(msg)) {
      targetDeployer.clearDeploymentCache(serial);
    }
    return 'FAILED';
  }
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

  /**
   * Validates a clean-room DEX artifact candidate against the immutable trusted production allowlist,
   * strict size bounds, canonical Base64 encoding, DEX header magic, and legacy-digest rejection.
   */
  static validateCleanRoomArtifact(artifact: CleanRoomDexArtifact | undefined): void {
    validateCleanRoomArtifactWithAllowlist(artifact, TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST);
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
    return setClipboardWithStdinWithAllowlist(
      bridge,
      text,
      serial,
      nonce,
      cleanRoomDex,
      TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST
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
    return clearClipboardWithAllowlist(
      bridge,
      serial,
      nonce,
      cleanRoomDex,
      TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST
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
