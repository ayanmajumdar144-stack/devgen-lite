/**
 * DevGen Lite Android Clipboard Helper.
 * Enables 100% fidelity Unicode and multilingual text injection (Bengali, Indic, Emoji, CJK)
 * via Android's internal IClipboard service without external APK installation, while keeping
 * the soft keyboard (Gboard) visible and open on the screen to preserve realistic layout shifts.
 */

import { AdbBridge } from '../device/adb-bridge.js';
import { DexDeployer, DexDeploymentError } from './dex-deployer.js';

/** Strict UTF-8 byte cap for clipboard payloads dispatched to DevGenClip. */
export const MAX_CLIPBOARD_BYTES = 65_536;

export type ClipboardHelperErrorCode =
  | 'PAYLOAD_TOO_LARGE'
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
 * Known limitations: original .java source is not bundled; bytecode handles 5-, 4-, 2-, and
 * fallback 1-argument setPrimaryClip signatures (missing the 3-argument Android 10/11 signature).
 * Source Java compiler level cannot be verified from DEX metadata.
 */
const DEVGEN_LITE_CLIP_DEX_BASE64 =
  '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FUxqYXZhL2lvL1ByaW50U3RyZWFtOwAYTGphdmEvbGFuZy9DaGFyU2VxdWVuY2U7ABFMamF2YS9sYW5nL0NsYXNzOwATTGphdmEvbGFuZy9JbnRlZ2VyOwASTGphdmEvbGFuZy9PYmplY3Q7ABJMamF2YS9sYW5nL1N0cmluZzsAEkxqYXZhL2xhbmcvU3lzdGVtOwAVTGphdmEvbGFuZy9UaHJvd2FibGU7ABpMamF2YS9sYW5nL3JlZmxlY3QvTWV0aG9kOwAaTGphdmEvbmlvL2NoYXJzZXQvQ2hhcnNldDsAI0xqYXZhL25pby9jaGFyc2V0L1N0YW5kYXJkQ2hhcnNldHM7ABpMamF2YS91dGlsL0Jhc2U2NCREZWNvZGVyOwASTGphdmEvdXRpbC9CYXNlNjQ7AAVVVEZfOAAsVXNhZ2U6IERldkdlbkNsaXAgPGJhc2U2NF9lbmNvZGVkX3V0ZjhfdGV4dD4AAVYAAlZJAAJWTAADVkxMAAFaAAJaTAACW0IAEltMamF2YS9sYW5nL0NsYXNzOwATW0xqYXZhL2xhbmcvT2JqZWN0OwATW0xqYXZhL2xhbmcvU3RyaW5nOwAbW0xqYXZhL2xhbmcvcmVmbGVjdC9NZXRob2Q7AB9hbmRyb2lkLmNvbnRlbnQuSUNsaXBib2FyZCRTdHViABlhbmRyb2lkLm9zLlNlcnZpY2VNYW5hZ2VyAAthc0ludGVyZmFjZQAJY2xpcGJvYXJkABFjb20uYW5kcm9pZC5zaGVsbAAGZGVjb2RlAAZkZXZnZW4ABmVxdWFscwADZXJyAARleGl0AAdmb3JOYW1lAAhnZXRDbGFzcwAKZ2V0RGVjb2RlcgAJZ2V0TWV0aG9kAApnZXRNZXRob2RzAAdnZXROYW1lABFnZXRQYXJhbWV0ZXJUeXBlcwAKZ2V0U2VydmljZQAGaW52b2tlAARtYWluAAxuZXdQbGFpblRleHQAA291dAAPcHJpbnRTdGFja1RyYWNlAAdwcmludGxuAA5zZXRQcmltYXJ5Q2xpcAAHdmFsdWVPZgCbAX5+RDh7ImJhY2tlbmQiOiJkZXgiLCJjb21waWxhdGlvbi1tb2RlIjoiZGVidWciLCJoYXMtY2hlY2tzdW1zIjpmYWxzZSwibWluLWFwaSI6MSwic2hhLTEiOiJhYmFhYjQ2OWI1ZWJkNGRkMmJiOTFiYTBlZDZmNDUyNzdmYWFlNGNhIiwidmVyc2lvbiI6IjguNi4yLWRldiJ9AAAAAgABgYAE8AYBCYgHAAAAAA4AAAAAAAAAAQAAAAAAAAABAAAAQQAAAHAAAAACAAAAGAAAAHQBAAADAAAAEQAAANQBAAAEAAAAAwAAAKACAAAFAAAAEwAAALgCAAAGAAAAAQAAAFADAAABIAAAAgAAAHADAAADIAAAAgAAANAFAAABEAAACAAAAAwGAAACIAAAQQAAAEoGAAAAIAAAAQAAAMYKAAADEAAAAQAAANQKAAAAEAAAAQAAANgKAAA=';
const REMOTE_CLIP_DEX_PATH = '/data/local/tmp/devgen-lite-clip.dex';
const deployer = new DexDeployer({ remotePath: REMOTE_CLIP_DEX_PATH, base64: DEVGEN_LITE_CLIP_DEX_BASE64 });

export class ClipboardHelper {
  /**
   * Sets clipboard text on the device using devgen-lite-clip.dex via app_process.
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

    try {
      await deployer.ensureDeployed(bridge, serial);
    } catch (err) {
      if (err instanceof DexDeploymentError && err.code === 'DEX_INTEGRITY_FAILED') {
        throw new ClipboardHelperError('DEX_INTEGRITY_FAILED', err.message);
      }
      throw new ClipboardHelperError(
        'DEX_DEPLOYMENT_FAILED',
        'Failed to deploy clipboard helper DEX to device.'
      );
    }

    const b64Payload = Buffer.from(text, 'utf8').toString('base64');
    const cmd = `CLASSPATH=${REMOTE_CLIP_DEX_PATH} app_process /data/local/tmp devgen.DevGenClip '${b64Payload}'`;
    try {
      const out = await bridge.executeShell(serial, cmd, undefined, true);
      if (DexDeployer.isMissingOrCorruptDexError(out)) {
        deployer.clearDeploymentCache(serial);
        throw new ClipboardHelperError(
          'DEX_MISSING_OR_CORRUPT',
          'Clipboard helper DEX was missing or unreadable on device; deployment cache cleared.'
        );
      }
      if (DexDeployer.hasHelperErrorMarker(out)) {
        throw new ClipboardHelperError(
          'HELPER_REPORTED_ERROR',
          'Clipboard helper reported an error during execution.'
        );
      }
      return DexDeployer.hasExactOutputLine(out, 'DEVGEN_CLIP_OK');
    } catch (err) {
      if (err instanceof ClipboardHelperError) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : '';
      if (DexDeployer.isMissingOrCorruptDexError(msg)) {
        deployer.clearDeploymentCache(serial);
      }
      const safeMessage =
        SANITIZED_ADB_TIMEOUT_REGEX.test(msg) || SANITIZED_ADB_FAILURE_REGEX.test(msg)
          ? msg
          : 'Clipboard helper execution failed.';
      throw new ClipboardHelperError('HELPER_EXECUTION_FAILED', safeMessage);
    }
  }

  /**
   * Clears the deployment cache for a specific device or all devices.
   * Useful when a device is disconnected or when the DEX file needs redeployment.
   */
  static clearDeploymentCache(serial?: string): void {
    deployer.clearDeploymentCache(serial);
  }
}
