import crypto from 'node:crypto';
import { type AdbBridge, createAbortError, isAbortError } from '../device/adb-bridge.js';
import { FrictionLogger } from '../mcp/friction-logger.js';

/** Strict allowlist for on-device helper DEX paths to prevent unexpected shell interpolation. */
const SAFE_DEX_REMOTE_PATH_REGEX = /^\/data\/local\/tmp\/[a-zA-Z0-9._-]+\.dex$/;

/** Strict regex matching Android Toybox/GNU `sha256sum <path>` output lines. */
const SHA256SUM_LINE_REGEX = /^([0-9a-fA-F]{64})\s+(\S+)$/;

/** Detects execution failures indicating a missing, unreadable, or corrupt deployed DEX file. */
const MISSING_OR_CORRUPT_DEX_REGEX =
  /ClassNotFoundException|NoClassDefFoundError|DexException|failed to open dex|unable to find class|no such file or directory|cannot open|bad dex|invalid dex|corrupt/i;

/** Detects helper error banners, fatal signals, or Java exception lines that invalidate a success token on another line. */
const HELPER_ERROR_MARKER_REGEX =
  /(?:DEVGEN_[A-Z0-9_]*ERR(?:OR)?|DevGen[A-Za-z]+:\s+[^\r\n]*\b(?:not\s+found|failed|error|exception|invalid|denied|unsupported|missing|cannot|unable)\b|Usage:\s*DevGen[A-Za-z]+|\b(?:[a-z][a-z0-9_]*\.)+[A-Z][A-Za-z0-9_$]*(?:Exception|Error|Throwable)\b|\b[A-Za-z0-9_$]*(?:Exception|Error):|^\s*at\s+[A-Za-z0-9_.$<>]+\(|\bCaused\s+by:|\bFATAL\s+EXCEPTION\b|\bException\s+in\s+thread\b|\bSegmentation\s+fault\b|^\s*Aborted(?:\s*\(core\s+dumped\))?\s*$|^\s*Killed\s*$|\bFAILED:)/m;

export type DexVerificationMode = 'sha256' | 'size_fallback';
export type DexDeploymentErrorCode = 'DEX_INTEGRITY_FAILED';

/** Typed, content-free error thrown when deployed DEX integrity verification fails. */
export class DexDeploymentError extends Error {
  readonly code: DexDeploymentErrorCode;
  readonly reason: string;

  constructor(code: DexDeploymentErrorCode, reason: string, message: string) {
    super(message);
    this.name = 'DexDeploymentError';
    this.code = code;
    this.reason = reason;
  }
}

/** On-device deployment target for one precompiled helper DEX shipped inside this package. */
interface DexDeployment {
  /** Android path the DEX is written to; must match `/data/local/tmp/<safe-name>.dex`. */
  remotePath: string;
  /** Base64 payload of the precompiled DEX. */
  base64: string;
  /** When true, remote `sha256sum` verification is mandatory and size-only fallback is disabled. */
  requireSha256?: boolean;
}

type VerifyResult =
  | { ok: true; mode: DexVerificationMode }
  | { ok: false; mode?: DexVerificationMode; reason: string };

export interface DexEnsureOptions {
  /** Optional cancellation signal for this caller; aborts shared deployment only when no active callers remain. */
  signal?: AbortSignal;
  /** Optional wall-clock deadline (epoch ms) for this caller. */
  deadlineAt?: number;
}

interface DeploymentWaiter {
  deadlineAt?: number;
  resolve: () => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

interface ActiveDeployment {
  controller: AbortController;
  waiters: Set<DeploymentWaiter>;
  aborted: boolean;
  settled: boolean;
}

/**
 * Deploys a precompiled helper DEX to a device once with read-only (`chmod 444`) permissions and
 * remembers which devices already carry a verified copy.
 *
 * Thread-safe: concurrent calls for the same device wait for the first deployment instead of racing
 * it. Cancellation is ref-counted across active callers so aborting one caller never cancels another
 * independent caller's in-flight deployment. Prefers strict SHA-256 verification via `sha256sum`,
 * falling back to strict `wc -c` byte-size verification only when `sha256sum` is genuinely unavailable
 * on the device (and disclosing that degraded mode via stderr and `getVerificationMode`).
 */
export class DexDeployer {
  private readonly deployedSerials = new Set<string>();
  private readonly verificationModeBySerial = new Map<string, DexVerificationMode>();
  private readonly activeDeployments = new Map<string, ActiveDeployment>();
  private readonly fileName: string;
  private readonly byteSize: number;
  private readonly expectedSha256: string;

  constructor(private readonly deployment: DexDeployment) {
    if (!SAFE_DEX_REMOTE_PATH_REGEX.test(deployment.remotePath)) {
      throw new Error(`Invalid DEX deployment path: must match /data/local/tmp/<safe-name>.dex`);
    }
    this.fileName = deployment.remotePath.split('/').pop() ?? '';
    const rawBytes = Buffer.from(deployment.base64, 'base64');
    this.byteSize = rawBytes.length;
    this.expectedSha256 = crypto.createHash('sha256').update(rawBytes).digest('hex');
  }

  /** Returns true when a shell output or error message indicates a missing or corrupt DEX file. */
  static isMissingOrCorruptDexError(outputOrMessage: string): boolean {
    return MISSING_OR_CORRUPT_DEX_REGEX.test(outputOrMessage);
  }

  /** Returns true when output contains a helper error marker or Java exception line. */
  static hasHelperErrorMarker(output: string): boolean {
    return HELPER_ERROR_MARKER_REGEX.test(output);
  }

  /** Returns true only when no helper error marker is present and an exact trimmed line matches `token`. */
  static hasExactOutputLine(output: string, token: string): boolean {
    if (HELPER_ERROR_MARKER_REGEX.test(output)) {
      return false;
    }
    return output.split(/\r?\n/).some((line) => line.trim() === token);
  }

  /** Returns how the currently cached DEX was verified for `serial`, if deployed. */
  getVerificationMode(serial: string): DexVerificationMode | undefined {
    return this.verificationModeBySerial.get(serial);
  }

  /** Ensures the DEX is present and verified on the target device; concurrent calls share one deployment. */
  async ensureDeployed(bridge: AdbBridge, serial: string, options?: DexEnsureOptions): Promise<void> {
    const callerSignal = options?.signal;
    const callerDeadlineAt = options?.deadlineAt;
    if (callerSignal?.aborted) {
      throw createAbortError('DEX deployment aborted');
    }
    if (callerDeadlineAt !== undefined && Date.now() >= callerDeadlineAt) {
      throw createAbortError('DEX deployment deadline exceeded');
    }
    if (this.deployedSerials.has(serial)) {
      return;
    }

    let entry = this.activeDeployments.get(serial);
    const isStarter = !entry || entry.aborted || entry.settled;
    if (isStarter) {
      entry = {
        controller: new AbortController(),
        waiters: new Set<DeploymentWaiter>(),
        aborted: false,
        settled: false,
      };
      this.activeDeployments.set(serial, entry);
    }

    const activeEntry = entry!;
    const waiterPromise = new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (callerSignal && onAbort) {
          callerSignal.removeEventListener('abort', onAbort);
          onAbort = undefined;
        }
      };
      const waiter: DeploymentWaiter = {
        deadlineAt: callerDeadlineAt,
        resolve,
        reject,
        cleanup,
      };
      const cancelWaiter = (err: Error) => {
        if (!activeEntry.waiters.delete(waiter)) return;
        cleanup();
        if (activeEntry.waiters.size === 0 && !activeEntry.settled) {
          activeEntry.aborted = true;
          if (this.activeDeployments.get(serial) === activeEntry) {
            this.activeDeployments.delete(serial);
          }
          activeEntry.controller.abort(err);
        }
        reject(err);
      };

      activeEntry.waiters.add(waiter);

      if (callerSignal) {
        onAbort = () => cancelWaiter(createAbortError('DEX deployment aborted'));
        callerSignal.addEventListener('abort', onAbort, { once: true });
      }
      if (callerDeadlineAt !== undefined) {
        const remaining = callerDeadlineAt - Date.now();
        if (remaining <= 0) {
          cancelWaiter(createAbortError('DEX deployment deadline exceeded'));
          return;
        }
        timer = setTimeout(() => cancelWaiter(createAbortError('DEX deployment deadline exceeded')), remaining);
      }
    });

    if (isStarter && !activeEntry.aborted) {
      void this.runDeployment(bridge, serial, activeEntry);
    }

    return waiterPromise;
  }

  private effectiveDeadlineAt(entry: ActiveDeployment): number | undefined {
    let maxDeadline: number | undefined;
    for (const waiter of entry.waiters) {
      if (waiter.deadlineAt === undefined) {
        return undefined;
      }
      if (maxDeadline === undefined || waiter.deadlineAt > maxDeadline) {
        maxDeadline = waiter.deadlineAt;
      }
    }
    return maxDeadline;
  }

  private ensureEntryActive(entry: ActiveDeployment): void {
    if (entry.aborted || entry.controller.signal.aborted) {
      throw createAbortError('DEX deployment aborted');
    }
    const deadlineAt = this.effectiveDeadlineAt(entry);
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
      throw createAbortError('DEX deployment deadline exceeded');
    }
  }

  private boundedTimeoutMs(entry: ActiveDeployment): number | undefined {
    this.ensureEntryActive(entry);
    const deadlineAt = this.effectiveDeadlineAt(entry);
    if (deadlineAt === undefined) return undefined;
    return Math.max(1, deadlineAt - Date.now());
  }

  private async runDeployment(bridge: AdbBridge, serial: string, entry: ActiveDeployment): Promise<void> {
    const signal = entry.controller.signal;
    const settleAll = (err?: unknown) => {
      entry.settled = true;
      if (this.activeDeployments.get(serial) === entry) {
        this.activeDeployments.delete(serial);
      }
      const pending = Array.from(entry.waiters);
      entry.waiters.clear();
      for (const waiter of pending) {
        waiter.cleanup();
        if (err !== undefined) {
          waiter.reject(err);
        } else {
          waiter.resolve();
        }
      }
    };

    try {
      this.ensureEntryActive(entry);
      if (this.deployedSerials.has(serial)) {
        settleAll();
        return;
      }

      // Check if a verified copy is already present on device
      const existingCheck = await this.verifyRemote(bridge, serial, entry);
      this.ensureEntryActive(entry);
      if (existingCheck.ok) {
        this.markVerified(serial, existingCheck.mode);
        settleAll();
        return;
      }
      if (this.deployment.requireSha256 && existingCheck.reason === 'sha256_unavailable') {
        this.clearDeploymentCache(serial);
        const deviceTag = FrictionLogger.pseudonymizeSerial(serial) ?? 'unknown';
        throw new DexDeploymentError(
          'DEX_INTEGRITY_FAILED',
          existingCheck.reason,
          `DEX deployment integrity verification failed for ${this.deployment.remotePath} on ${deviceTag} (${existingCheck.reason})`
        );
      }

      // Remove any existing read-only/corrupt file before recreating with chmod 444
      const deployTimeout = this.boundedTimeoutMs(entry);
      await bridge.executeShell(
        serial,
        `rm -f ${this.deployment.remotePath} && echo '${this.deployment.base64}' | base64 -d > ${this.deployment.remotePath} && chmod 444 ${this.deployment.remotePath}`,
        deployTimeout,
        false,
        signal
      );
      this.ensureEntryActive(entry);

      const postCheck = await this.verifyRemote(bridge, serial, entry);
      this.ensureEntryActive(entry);
      if (!postCheck.ok) {
        const cleanupTimeout = this.boundedTimeoutMs(entry);
        await bridge.executeShell(serial, `rm -f ${this.deployment.remotePath}`, cleanupTimeout, false, signal).catch((err) => {
          if (entry.aborted || signal.aborted || isAbortError(err)) throw err;
          return '';
        });
        this.clearDeploymentCache(serial);
        const deviceTag = FrictionLogger.pseudonymizeSerial(serial) ?? 'unknown';
        throw new DexDeploymentError(
          'DEX_INTEGRITY_FAILED',
          postCheck.reason,
          `DEX deployment integrity verification failed for ${this.deployment.remotePath} on ${deviceTag} (${postCheck.reason})`
        );
      }
      this.markVerified(serial, postCheck.mode);
      settleAll();
    } catch (err) {
      if (!entry.aborted || this.activeDeployments.get(serial) === entry) {
        this.clearDeploymentCache(serial);
      }
      settleAll(err);
    }
  }

  private markVerified(serial: string, mode: DexVerificationMode): void {
    this.deployedSerials.add(serial);
    this.verificationModeBySerial.set(serial, mode);
    if (mode === 'size_fallback') {
      const deviceTag = FrictionLogger.pseudonymizeSerial(serial) ?? 'unknown';
      console.error(
        `[DevGen Lite DexDeployer] sha256sum unavailable on ${deviceTag}; verified ${this.fileName} by strict byte size only (not cryptographic integrity).`
      );
    }
  }

  private async verifyRemote(bridge: AdbBridge, serial: string, entry: ActiveDeployment): Promise<VerifyResult> {
    const signal = entry.controller.signal;
    this.ensureEntryActive(entry);

    // 1. Prefer strict SHA-256 verification via sha256sum
    let shaOut = '';
    let shaFailed = false;
    try {
      shaOut = await bridge.executeShell(
        serial,
        `sha256sum ${this.deployment.remotePath} 2>/dev/null`,
        this.boundedTimeoutMs(entry),
        false,
        signal
      );
    } catch (err) {
      if (entry.aborted || signal.aborted || isAbortError(err)) {
        throw isAbortError(err) ? err : createAbortError('DEX deployment aborted');
      }
      const deadlineAt = this.effectiveDeadlineAt(entry);
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw createAbortError('DEX deployment deadline exceeded');
      }
      shaFailed = true;
    }
    this.ensureEntryActive(entry);

    if (this.deployment.requireSha256) {
      const nonEmptyLines = shaOut
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (nonEmptyLines.length === 1) {
        const shaMatch = SHA256SUM_LINE_REGEX.exec(nonEmptyLines[0]);
        if (shaMatch && shaMatch[2] === this.deployment.remotePath) {
          if (shaMatch[1].toLowerCase() === this.expectedSha256) {
            return { ok: true, mode: 'sha256' };
          }
          return { ok: false, mode: 'sha256', reason: 'sha256_mismatch' };
        }
      }
    } else {
      const shaLine = shaOut.trim().split(/\r?\n/)[0]?.trim() ?? '';
      const shaMatch = SHA256SUM_LINE_REGEX.exec(shaLine);
      if (shaMatch && shaMatch[2] === this.deployment.remotePath) {
        if (shaMatch[1].toLowerCase() === this.expectedSha256) {
          return { ok: true, mode: 'sha256' };
        }
        return { ok: false, mode: 'sha256', reason: 'sha256_mismatch' };
      }
    }

    // Determine whether sha256sum is genuinely unavailable before considering size fallback
    const shaToolAvailable = await this.hasSha256Sum(bridge, serial, entry);
    this.ensureEntryActive(entry);
    if (shaToolAvailable) {
      return {
        ok: false,
        mode: 'sha256',
        reason: shaFailed ? 'sha256_command_failed' : 'sha256_missing_or_malformed',
      };
    }

    if (this.deployment.requireSha256) {
      return { ok: false, mode: 'sha256', reason: 'sha256_unavailable' };
    }

    // 2. Degraded fallback: strict single-integer byte-size check via `wc -c < <path>`
    try {
      const sizeOut = await bridge.executeShell(
        serial,
        `wc -c < ${this.deployment.remotePath} 2>/dev/null`,
        this.boundedTimeoutMs(entry),
        false,
        signal
      );
      this.ensureEntryActive(entry);
      const trimmed = sizeOut.trim();
      if (!/^\d+$/.test(trimmed)) {
        return { ok: false, mode: 'size_fallback', reason: 'size_malformed' };
      }
      if (Number(trimmed) !== this.byteSize) {
        return { ok: false, mode: 'size_fallback', reason: 'size_mismatch' };
      }
      return { ok: true, mode: 'size_fallback' };
    } catch (err) {
      if (entry.aborted || signal.aborted || isAbortError(err)) {
        throw isAbortError(err) ? err : createAbortError('DEX deployment aborted');
      }
      const deadlineAt = this.effectiveDeadlineAt(entry);
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw createAbortError('DEX deployment deadline exceeded');
      }
      return { ok: false, mode: 'size_fallback', reason: 'size_command_failed' };
    }
  }

  private async hasSha256Sum(bridge: AdbBridge, serial: string, entry: ActiveDeployment): Promise<boolean> {
    const signal = entry.controller.signal;
    this.ensureEntryActive(entry);
    try {
      const out = await bridge.executeShell(
        serial,
        'command -v sha256sum 2>/dev/null',
        this.boundedTimeoutMs(entry),
        false,
        signal
      );
      this.ensureEntryActive(entry);
      return out.trim().length > 0;
    } catch (err) {
      if (entry.aborted || signal.aborted || isAbortError(err)) {
        throw isAbortError(err) ? err : createAbortError('DEX deployment aborted');
      }
      const deadlineAt = this.effectiveDeadlineAt(entry);
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw createAbortError('DEX deployment deadline exceeded');
      }
      return false;
    }
  }

  /** Forgets the deployment of one device, or of every device when no serial is given. */
  clearDeploymentCache(serial?: string): void {
    if (serial) {
      this.deployedSerials.delete(serial);
      this.verificationModeBySerial.delete(serial);
    } else {
      this.deployedSerials.clear();
      this.verificationModeBySerial.clear();
    }
  }
}
