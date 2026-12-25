import { AdbBridge, assertSafePackageName } from './adb-bridge.js';
import type { AppTelemetry } from '../types/telemetry.js';

export class TelemetryService {
  private bridge: AdbBridge;

  constructor(bridge?: AdbBridge) {
    this.bridge = bridge || new AdbBridge();
  }

  /**
   * Collects real-time memory, CPU, and gfxinfo frame stats
   */
  async collectTelemetry(targetPackage?: string, targetSerial?: string): Promise<AppTelemetry | null> {
    // Reject unsafe package names before any shell interpolation (throws to the caller)
    if (targetPackage) {
      assertSafePackageName(targetPackage);
    }
    try {
      let serial: string;
      try {
        serial = await this.bridge.resolveActiveSerial(targetSerial);
      } catch {
        return null;
      }
      const focused = targetPackage
        ? { packageName: targetPackage, activityName: '', pid: undefined }
        : await this.bridge.getFocusedApp(serial);

      const packageName = focused.packageName;
      // Every probe below is scoped by package or pid, so without a resolved app the dumps would measure
      // unrelated processes; the reading is reported as unavailable rather than as someone else's numbers.
      if (!packageName) {
        return null;
      }
      const activityName = focused.activityName;
      const warnings: string[] = [];
      let pid = focused.pid;

      // If pid not resolved yet, discover it via pidof
      if (!pid) {
        try {
          const pidOut = await this.bridge.executeShell(serial, `pidof ${packageName}`);
          const pids = pidOut.trim().split(/\s+/).filter(Boolean);
          if (pids.length > 0) {
            pid = parseInt(pids[0], 10);
          } else {
            warnings.push(`pidof returned no process id for ${packageName}; PID-scoped probes were skipped`);
          }
        } catch (error) {
          warnings.push(`pidof failed (${describeError(error)}); PID-scoped probes were skipped`);
        }
      }

      // Execute independent OS probes concurrently to eliminate serial dumpsys latency overhead
      const [ramMb, cpuPercent, frames, deviceModel] = await Promise.all([
        this.readMemoryMb(serial, packageName, pid, warnings),
        this.readCpuPercent(serial, packageName, pid, warnings),
        this.readFrameStats(serial, packageName, pid, warnings),
        this.readDeviceModel(serial, warnings),
      ]);

      return {
        packageName,
        activityName,
        ramMb,
        cpuPercent,
        totalFrames: frames.totalFrames,
        jankyFrames: frames.jankyFrames,
        jankPercent: frames.jankPercent,
        deviceModel,
        warnings,
        timestamp: Date.now(),
      };
    } catch {
      return null;
    }
  }

  /** Reads total PSS across the package's processes; undefined when meminfo cannot be read or parsed. */
  private async readMemoryMb(
    serial: string,
    packageName: string,
    pid: number | undefined,
    warnings: string[]
  ): Promise<number | undefined> {
    let lastError: unknown;
    try {
      const memOut = await this.bridge.executeShell(
        serial,
        `dumpsys meminfo --package ${packageName}`
      );
      const matches = [...memOut.matchAll(/TOTAL PSS:\s+(\d+)/g)];
      if (matches.length > 0) {
        const totalKb = matches.reduce((sum, m) => sum + parseInt(m[1], 10), 0);
        return Math.round(totalKb / 1024);
      }
    } catch (error) {
      lastError = error;
    }

    if (pid) {
      try {
        const pidMemOut = await this.bridge.executeShell(
          serial,
          `dumpsys meminfo ${pid}`
        );
        const pidMatch = pidMemOut.match(/TOTAL PSS:\s+(\d+)/);
        if (pidMatch) {
          return Math.round(parseInt(pidMatch[1], 10) / 1024);
        }
      } catch (error) {
        lastError = error;
      }
    }

    if (lastError) {
      warnings.push(`meminfo failed (${describeError(lastError)})`);
    } else {
      warnings.push('meminfo reported no TOTAL PSS value for this package');
    }

    return undefined;
  }

  /**
   * Reads the package CPU share from one cpuinfo dump; undefined when the dump holds no line for it.
   * The dump is filtered in memory rather than through the device's `grep`, because grep exits
   * non-zero the moment the sampled process is absent from the window, which would abort the probe
   * before the pid-scoped lookup that exists exactly for that case.
   */
  private async readCpuPercent(
    serial: string,
    packageName: string,
    pid: number | undefined,
    warnings: string[]
  ): Promise<number | undefined> {
    try {
      const cpuOut = await this.bridge.executeShell(serial, 'dumpsys cpuinfo');
      const cpuPercent = findProcessCpuPercent(cpuOut, packageName, pid);
      if (cpuPercent !== undefined) {
        return cpuPercent;
      }

      warnings.push('cpuinfo reported no CPU line for this package');
    } catch (error) {
      warnings.push(`cpuinfo failed (${describeError(error)})`);
    }

    return undefined;
  }

  /**
   * Reads gfxinfo frame counters; a counter is only reported when its own line was parsed, and the
   * jank ratio only exists when both counters were measured.
   */
  private async readFrameStats(
    serial: string,
    packageName: string,
    pid: number | undefined,
    warnings: string[]
  ): Promise<{ totalFrames?: number; jankyFrames?: number; jankPercent?: number }> {
    let lastError: unknown;
    let gfxOut = '';
    try {
      gfxOut = await this.bridge.executeShell(
        serial,
        `dumpsys gfxinfo ${packageName}`
      );
    } catch (error) {
      lastError = error;
    }

    if ((!gfxOut || gfxOut.includes('No process found')) && pid) {
      try {
        gfxOut = await this.bridge.executeShell(
          serial,
          `dumpsys gfxinfo ${pid}`
        );
      } catch (error) {
        lastError = error;
      }
    }

    const totalMatch = gfxOut.match(/Total frames rendered:\s+(\d+)/);
    const jankMatch = gfxOut.match(/Janky frames:\s+(\d+)/);
    if (!totalMatch && !jankMatch) {
      if (lastError) {
        warnings.push(`gfxinfo failed (${describeError(lastError)})`);
      } else {
        warnings.push('gfxinfo reported no frame counters for this package');
      }
      return {};
    }

    const totalFrames = totalMatch ? parseInt(totalMatch[1], 10) : undefined;
    const jankyFrames = jankMatch ? parseInt(jankMatch[1], 10) : undefined;
    const jankPercent =
      totalFrames && jankyFrames !== undefined
        ? Math.round((jankyFrames / totalFrames) * 1000) / 10
        : undefined;

    return { totalFrames, jankyFrames, jankPercent };
  }

  /** Reads the hardware model name; undefined when the device does not report one. */
  private async readDeviceModel(serial: string, warnings: string[]): Promise<string | undefined> {
    try {
      return (await this.bridge.getDeviceName(serial)) || undefined;
    } catch (error) {
      warnings.push(`device model could not be read (${describeError(error)})`);
      return undefined;
    }
  }
}

/**
 * Extracts the CPU percentage sampled for one process from a raw cpuinfo dump. The resolved pid wins
 * because it is authoritative, and an exact process-name match is the fallback for a process that was
 * restarted between the pid lookup and this dump. A process the dump never sampled stays unmatched
 * instead of borrowing a neighbouring line's percentage.
 */
function findProcessCpuPercent(dump: string, packageName: string, pid?: number): number | undefined {
  let byName: number | undefined;

  for (const line of dump.split('\n')) {
    const match = line.match(/^\s*\+?\s*([\d.]+)%\s+(\d+)\/([^:]+):/);
    if (!match) continue;

    const percent = parseFloat(match[1]);
    if (!Number.isFinite(percent)) continue;

    if (pid !== undefined && Number(match[2]) === pid) {
      return percent;
    }

    // Thread rows reuse the parent pid but carry a thread name, so only a full package name counts.
    if (byName === undefined && match[3].trim() === packageName) {
      byName = percent;
    }
  }

  return byName;
}

/** Normalizes an unknown thrown value into a short, reportable reason. */
function describeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const line = raw.split('\n').find((part) => part.trim().length > 0)?.trim() ?? 'unknown failure';
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
}
