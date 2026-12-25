import { AdbBridge } from './adb-bridge.js';
import { FrictionLogger } from '../mcp/friction-logger.js';
import type { AnomalyAlert } from '../types/observation.js';

/** Reports package-scoped Android OS crash and ANR evidence from logcat, announcing each incident once per device. */
export class SubconsciousAnomalyRadar {
  private static readonly CRASH_HEADER_REGEX = /FATAL EXCEPTION|ANR in|Fatal signal|\*\*\* \*\*\* \*\*\*/i;

  /** Upper bound on the crash excerpt attached to an alert, keeping alerts token-frugal */
  private static readonly MAX_CRASH_EXCERPT_CHARS = 4000;

  private static readonly lastSeenIncidentBySerial = new Map<string, string>();

  /**
   * Fast, zero-overhead OS Crash & ANR check directly from Android logcat crash buffer (<30ms).
   * Extracts the newest crash or ANR incident belonging to the package. An incident already reported on
   * this device is skipped, so one persistent crash is announced once instead of riding along with every
   * later contact; a different incident is still reported.
   */
  static async inspectCrash(
    bridge: AdbBridge,
    serial: string,
    packageName?: string
  ): Promise<AnomalyAlert | null> {
    try {
      const crashLogs = await bridge.executeShell(serial, 'logcat -d -b crash');
      const incident = SubconsciousAnomalyRadar.extractCrashIncident(crashLogs, packageName);
      if (!incident) return null;
      if (SubconsciousAnomalyRadar.lastSeenIncidentBySerial.get(serial) === incident) return null;
      SubconsciousAnomalyRadar.lastSeenIncidentBySerial.set(serial, incident);

      return {
        type: 'APP_CRASH_OR_ANR',
        summary: 'Application Fatal Crash or ANR detected in Android OS telemetry!',
        details: incident,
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
