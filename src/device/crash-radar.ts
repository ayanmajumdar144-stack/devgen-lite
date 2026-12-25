import crypto from 'node:crypto';
import { AdbBridge } from './adb-bridge.js';
import { FrictionLogger } from '../mcp/friction-logger.js';
import type { AnomalyAlert, CrashDiagnosticSummary } from '../types/observation.js';

/** Reports package-scoped Android OS crash and ANR evidence from logcat, announcing each incident once per device. */
export class SubconsciousAnomalyRadar {
  private static readonly CRASH_HEADER_REGEX = /FATAL EXCEPTION|ANR in|Fatal signal|\*\*\* \*\*\* \*\*\*/i;
  private static readonly LOGCAT_TIMESTAMP_REGEX = /\b(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\b/;
  private static readonly JAVA_EXCEPTION_REGEX = /\b((?:[a-z][a-z0-9_]*\.)+[A-Z][A-Za-z0-9_$]*(?:Exception|Error|Throwable))\b/;
  private static readonly NATIVE_SIGNAL_REGEX = /\bFatal signal\s+(\d+\s*\(SIG[A-Z0-9]+\)|SIG[A-Z0-9]+)/i;
  private static readonly SAFE_JAVA_FRAME_REGEX = /^\s*at\s+([A-Za-z0-9_.$<>]+\((?:[A-Za-z0-9_.$<>-]+\.(?:java|kt|scala|groovy):\d+|Native Method|Unknown Source)\))\s*$/;
  private static readonly MAX_SAFE_FRAMES = 5;

  /** Upper bound on raw crash excerpts when explicitly opted in for local troubleshooting. */
  private static readonly MAX_CRASH_EXCERPT_CHARS = 4000;

  private static readonly lastSeenIncidentBySerial = new Map<string, string>();

  /**
   * Raw logcat excerpts are suppressed by default because MCP clients may be cloud-connected.
   * Set DEVGEN_INCLUDE_RAW_CRASH_EXCERPT=1 only for strictly local troubleshooting.
   */
  static shouldIncludeRawExcerpt(): boolean {
    const raw = process.env.DEVGEN_INCLUDE_RAW_CRASH_EXCERPT?.trim().toLowerCase();
    return raw === '1' || raw === 'true';
  }

  /**
   * Fast, zero-overhead OS Crash & ANR check directly from Android logcat crash buffer (<30ms).
   * Extracts the newest crash or ANR incident belonging to the package, returning a sanitized
   * allowlist-parsed summary by default. An incident already reported on this device is skipped
   * using its correlation hash without retaining the raw logcat text in memory.
   */
  static async inspectCrash(
    bridge: AdbBridge,
    serial: string,
    packageName?: string
  ): Promise<AnomalyAlert | null> {
    try {
      const crashLogs = await bridge.executeShell(serial, 'logcat -d -b crash', undefined, true);
      const incident = SubconsciousAnomalyRadar.extractCrashIncident(crashLogs, packageName);
      if (!incident) return null;

      const incidentId = SubconsciousAnomalyRadar.computeIncidentId(incident);
      if (SubconsciousAnomalyRadar.lastSeenIncidentBySerial.get(serial) === incidentId) return null;
      SubconsciousAnomalyRadar.lastSeenIncidentBySerial.set(serial, incidentId);

      const includeRaw = SubconsciousAnomalyRadar.shouldIncludeRawExcerpt();
      const diagnostic = SubconsciousAnomalyRadar.buildDiagnosticSummary(
        incident,
        incidentId,
        packageName?.trim(),
        includeRaw
      );
      const details = includeRaw
        ? `${SubconsciousAnomalyRadar.formatDiagnosticSummary(diagnostic)}\n[Raw local excerpt — DEVGEN_INCLUDE_RAW_CRASH_EXCERPT=1]:\n${incident}`
        : SubconsciousAnomalyRadar.formatDiagnosticSummary(diagnostic);

      return {
        type: 'APP_CRASH_OR_ANR',
        summary: 'Application Fatal Crash or ANR detected in Android OS telemetry!',
        details,
        diagnostic,
      };
    } catch (error) {
      const deviceTag = FrictionLogger.pseudonymizeSerial(serial) ?? 'unknown';
      console.error(
        `[DevGen Lite Anomaly] Failed to read crash telemetry for ${deviceTag}:`,
        error instanceof Error ? error.message : String(error)
      );
      return null;
    }
  }

  private static computeIncidentId(incident: string): string {
    const digest = crypto
      .createHash('sha256')
      .update(`devgen-lite-crash:${incident}`)
      .digest('hex')
      .slice(0, 12);
    return `crash:${digest}`;
  }

  /**
   * Builds a safe diagnostic summary using strict allowlist extraction so arbitrary exception
   * messages, user-entered text, credentials, file paths, and unrelated logcat lines cannot pass
   * through into MCP alerts by default.
   */
  private static buildDiagnosticSummary(
    incident: string,
    incidentId: string,
    packageName: string | undefined,
    includeRaw: boolean
  ): CrashDiagnosticSummary {
    const lines = incident.split(/\r?\n/);
    let classification: CrashDiagnosticSummary['classification'] = 'CRASH_OR_ANR';
    if (/FATAL EXCEPTION/i.test(incident)) classification = 'JAVA_CRASH';
    else if (/ANR in/i.test(incident)) classification = 'ANR';
    else if (/Fatal signal|\*\*\* \*\*\* \*\*\*/i.test(incident)) classification = 'NATIVE_CRASH';

    const tsMatch = SubconsciousAnomalyRadar.LOGCAT_TIMESTAMP_REGEX.exec(incident);
    let exceptionType: string | undefined;
    if (classification === 'NATIVE_CRASH') {
      const sigMatch = SubconsciousAnomalyRadar.NATIVE_SIGNAL_REGEX.exec(incident);
      exceptionType = sigMatch ? sigMatch[1].trim() : undefined;
    } else if (classification === 'ANR') {
      exceptionType = 'ANR';
    } else {
      const exMatch = SubconsciousAnomalyRadar.JAVA_EXCEPTION_REGEX.exec(incident);
      exceptionType = exMatch ? exMatch[1] : undefined;
    }

    const stackFrames: string[] = [];
    for (const line of lines) {
      if (stackFrames.length >= SubconsciousAnomalyRadar.MAX_SAFE_FRAMES) break;
      // Strip optional logcat prefix (e.g. "11-16 11:34:59.808 123 123 E AndroidRuntime: ")
      const body = line.replace(/^.*?\bAndroidRuntime:\s*/, '').replace(/^.*?:\s*(?=\s*at\s+)/, '');
      const frameMatch = SubconsciousAnomalyRadar.SAFE_JAVA_FRAME_REGEX.exec(body);
      if (frameMatch) {
        stackFrames.push(`at ${frameMatch[1]}`);
      }
    }

    return {
      incidentId,
      classification,
      logTimestamp: tsMatch ? tsMatch[1] : undefined,
      exceptionType,
      packageName: packageName || undefined,
      stackFrames,
      messageRedacted: !includeRaw,
      rawExcerptIncluded: includeRaw,
    };
  }

  private static formatDiagnosticSummary(diagnostic: CrashDiagnosticSummary): string {
    const classLabel =
      diagnostic.classification === 'JAVA_CRASH'
        ? 'JAVA_CRASH (FATAL EXCEPTION)'
        : diagnostic.classification === 'NATIVE_CRASH'
          ? 'NATIVE_CRASH (Fatal signal)'
          : diagnostic.classification;
    const parts = [
      `Incident ID: ${diagnostic.incidentId}`,
      `Classification: ${classLabel}`,
    ];
    if (diagnostic.logTimestamp) parts.push(`Timestamp: ${diagnostic.logTimestamp}`);
    if (diagnostic.packageName) parts.push(`Package: ${diagnostic.packageName}`);
    if (diagnostic.exceptionType) parts.push(`Exception: ${diagnostic.exceptionType}`);
    if (diagnostic.messageRedacted) parts.push('Message: [REDACTED by default]');
    if (diagnostic.stackFrames.length > 0) {
      parts.push(`Top frames: ${diagnostic.stackFrames.join('; ')}`);
    }
    if (!diagnostic.rawExcerptIncluded) {
      parts.push('Raw logcat excerpt: suppressed by default (set DEVGEN_INCLUDE_RAW_CRASH_EXCERPT=1 only for local troubleshooting)');
    }
    return parts.join(' | ');
  }

  /**
   * Extracts the newest crash/ANR incident from a crash dump, returning only that incident's
   * header and leading stack frames. A whole-buffer slice would misattribute unrelated apps and
   * earlier sessions, and its tail cut would drop the very header that explains the failure.
   */
  private static extractCrashIncident(crashLogs: string, packageName?: string): string | null {
    if (!crashLogs) return null;
    const safePkg = packageName?.trim();
    if (!safePkg) {
      // Un-scoped crash logs must not trigger false alarms for unrelated background OS services
      return null;
    }

    const lines = crashLogs.split('\n');
    const incidentStarts: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (SubconsciousAnomalyRadar.CRASH_HEADER_REGEX.test(lines[i])) {
        incidentStarts.push(i);
      }
    }

    for (let i = incidentStarts.length - 1; i >= 0; i--) {
      const from = incidentStarts[i];
      const to = i + 1 < incidentStarts.length ? incidentStarts[i + 1] : lines.length;
      const incident = lines.slice(from, to).join('\n').trim();

      if (incident.includes(safePkg)) {
        const budget = SubconsciousAnomalyRadar.MAX_CRASH_EXCERPT_CHARS;
        return incident.length <= budget
          ? incident
          : `${incident.slice(0, budget).trimEnd()}\n… (truncated)`;
      }
    }

    return null;
  }
}
