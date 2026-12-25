import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Diagnostic record representing an operational friction, tool failure, or anomaly
 * encountered by an AI agent while interacting with physical devices via DevGen Lite.
 */
type FrictionType = 'ERROR' | 'LATENCY_SPIKE' | 'APP_CRASH';

export interface FrictionRecord {
  timestamp: string;
  toolName: string;
  errorMessage: string;
  type?: FrictionType;
  targetPackage?: string;
  serial?: string;
  details?: string;
  latencyMs?: number;
  argsSummary?: Record<string, unknown>;
}

/**
 * High-performance, zero-overhead append-only operational friction journal.
 * Records exceptions, tool failures, and subconscious anomalies into `.devgen/logs/friction.jsonl`.
 *
 * Adheres strictly to the Pure Complementarity & Radical Simplicity doctrine:
 * - Completely non-fatal: errors during logging never break or propagate to MCP callers.
 * - Zero GUI/dashboard bloat: pure, token-frugal JSONL format for easy parsing and audits.
 * - Bounded retention: periodically prunes oldest entries to prevent unbounded disk growth.
 */
export class FrictionLogger {
  /**
   * Spike threshold for a tool call. The default sits above the settled-read cost measured on a
   * wireless ADB transport (2.6-3.9s for one inspection with repeated hierarchy dumps). Genuine
   * stalls of tens of seconds still exceed it. Set DEVGEN_SLOW_TOOL_MS to match another transport.
   */
  static readonly SLOW_TOOL_THRESHOLD_MS = (() => {
    const configured = Number(process.env.DEVGEN_SLOW_TOOL_MS?.trim());
    return Number.isFinite(configured) && configured > 0 ? configured : 5000;
  })();
  private static readonly MAX_ENTRIES = 1000;
  /**
   * Diagnostics land in DEVGEN_FRICTION_LOG_DIR when it is set. Otherwise they land under the process
   * working directory, which for a stdio server the client launches is that client's directory rather
   * than this package's, so set the variable whenever the location has to be predictable.
   */
  private static baseDir = process.env.DEVGEN_FRICTION_LOG_DIR?.trim() || path.resolve(process.cwd(), '.devgen', 'logs');
  private static logFile = path.join(FrictionLogger.baseDir, 'friction.jsonl');

  /**
   * Overrides base storage directory (useful for testing or customized deployments)
   */
  static setBaseDir(dir: string): void {
    FrictionLogger.baseDir = dir;
    FrictionLogger.logFile = path.join(dir, 'friction.jsonl');
  }

  /**
   * Produces a deterministic SHA-256 pseudonym for a device serial (not irreversible anonymization,
   * because short hardware serials can be low-entropy) so raw serials are not persisted to friction
   * logs or stderr diagnostics by default. The 12-hex prefix (48 bits) is sized for local correlation.
   */
  static pseudonymizeSerial(serial: string | undefined): string | undefined {
    if (!serial) return undefined;
    const trimmed = serial.trim();
    if (!trimmed) return undefined;
    if (/^device:[0-9a-f]{12}$/.test(trimmed)) return trimmed;
    const digest = crypto
      .createHash('sha256')
      .update(`devgen-lite-serial:${trimmed}`)
      .digest('hex')
      .slice(0, 12);
    return `device:${digest}`;
  }

  /**
   * Package names and raw crash excerpts are omitted from persisted friction logs by default.
   * Set DEVGEN_FRICTION_LOG_PACKAGES=1 to opt in during local troubleshooting.
   */
  static shouldLogPackageName(): boolean {
    const raw = process.env.DEVGEN_FRICTION_LOG_PACKAGES?.trim().toLowerCase();
    return raw === '1' || raw === 'true';
  }

  /**
   * Appends an operational friction or failure record atomically.
   * Completely non-fatal by construction: logging failures never crash the server.
   */
  static record(entry: FrictionRecord): void {
    try {
      if (!fs.existsSync(FrictionLogger.baseDir)) {
        fs.mkdirSync(FrictionLogger.baseDir, { recursive: true });
      }

      const logPackages = FrictionLogger.shouldLogPackageName();
      const safeEntry: FrictionRecord = {
        ...entry,
        serial: FrictionLogger.pseudonymizeSerial(entry.serial),
        targetPackage: logPackages ? entry.targetPackage : undefined,
        details: entry.type === 'APP_CRASH' && !logPackages ? undefined : entry.details,
      };

      const line = JSON.stringify(safeEntry) + '\n';
      fs.appendFileSync(FrictionLogger.logFile, line, 'utf-8');

      FrictionLogger.pruneIfNeeded();
    } catch {
      // Non-fatal by construction: diagnostic telemetry must never break server flow
    }
  }

  /**
   * Keeps only reviewed numeric and boolean diagnostic metadata, never input payloads.
   */
  static sanitizeArgs(args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!args || typeof args !== 'object') return undefined;
    const sanitized: Record<string, unknown> = {};
    const numericKeys = new Set(['x', 'y', 'startX', 'startY', 'endX', 'endY', 'durationMs', 'timeoutMs', 'sampleWindowMs', 'radius', 'limit', 'refreshRateHz', 'distanceFactor']);
    const booleanKeys = new Set(['settle', 'inspectFeedback', 'dismissKeyboard', 'curved']);
    for (const [k, v] of Object.entries(args)) {
      if ((numericKeys.has(k) && typeof v === 'number' && Number.isFinite(v)) ||
          (booleanKeys.has(k) && typeof v === 'boolean')) {
        sanitized[k] = v;
      }
    }
    return Object.keys(sanitized).length > 0 ? sanitized : undefined;
  }

  /** Removes request strings, extra sensitive values, and their transport encodings from diagnostic errors. */
  static sanitizeError(
    message: string,
    args: Record<string, unknown>,
    extraSensitiveValues: readonly string[] = []
  ): string {
    const values = new Set<string>();
    const addVariants = (value: string): void => {
      if (value.length === 0) return;
      values.add(value);
      values.add(JSON.stringify(value).slice(1, -1));
      values.add(Buffer.from(value, 'utf8').toString('base64'));
      values.add(encodeURIComponent(value));
      values.add(value.replace(/ /g, '%s').replace(/'/g, "'\\''"));
    };
    const visit = (value: unknown): void => {
      if (typeof value === 'string') {
        addVariants(value);
      } else if (Array.isArray(value)) {
        value.forEach(visit);
      } else if (value && typeof value === 'object') {
        Object.values(value).forEach(visit);
      }
    };
    visit(args);
    extraSensitiveValues.forEach(addVariants);
    const pattern = [...values].sort((a, b) => b.length - a.length)
      .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    return pattern ? message.replace(new RegExp(pattern, 'g'), '[REDACTED]') : message;
  }

  /**
   * Truncates the log file if it exceeds MAX_ENTRIES to prevent unbounded disk usage.
   */
  private static pruneIfNeeded(): void {
    try {
      if (!fs.existsSync(FrictionLogger.logFile)) return;
      const stats = fs.statSync(FrictionLogger.logFile);
      // Only inspect line count if file size exceeds ~250 KB
      if (stats.size < 256 * 1024) return;

      const content = fs.readFileSync(FrictionLogger.logFile, 'utf-8');
      const lines = content.trim().split('\n');
      if (lines.length > FrictionLogger.MAX_ENTRIES) {
        const retained = lines.slice(-FrictionLogger.MAX_ENTRIES);
        fs.writeFileSync(FrictionLogger.logFile, retained.join('\n') + '\n', 'utf-8');
      }
    } catch {
      // Non-critical
    }
  }

}
