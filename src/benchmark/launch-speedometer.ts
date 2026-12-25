import { AdbBridge, assertSafePackageName, assertSafeComponentName } from '../device/adb-bridge.js';
import type {
  LaunchBenchmarkResult,
  SingleLaunchResult,
  BenchmarkOptions,
} from '../types/benchmark.js';

export class LaunchSpeedometer {
  private bridge: AdbBridge;

  constructor(bridge?: AdbBridge) {
    this.bridge = bridge || new AdbBridge();
  }

  /**
   * Automatically discover the default launcher Activity for a target package.
   * A package whose launchable activity cannot be resolved is reported as an error rather than
   * being replaced by a guessed '.MainActivity', which would benchmark a different entry point.
   */
  async resolveLauncherComponent(
    serial: string,
    packageName: string
  ): Promise<{ packageName: string; activity: string; fullComponent: string }> {
    assertSafePackageName(packageName);
    let output = '';
    try {
      output = await this.bridge.executeShell(
        serial,
        `cmd package resolve-activity --brief ${packageName}`
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Android could not resolve a launcher activity for "${packageName}": ${reason}`);
    }

    const match = output.match(/([a-zA-Z0-9._$]+)\/([a-zA-Z0-9._$]+)/);
    if (!match) {
      throw new Error(
        `Android did not report a launchable activity for "${packageName}"; check the package name before benchmarking.`
      );
    }

    return {
      packageName: match[1],
      activity: match[2],
      fullComponent: `${match[1]}/${match[2]}`,
    };
  }

  /**
   * Parse the output emitted by Android's `am start -W`
   */
  private parseAmOutput(rawOutput: string): {
    totalTimeMs: number;
    waitTimeMs?: number;
    launchState: 'COLD' | 'WARM' | 'HOT';
    activity: string;
  } {
    const totalMatch = rawOutput.match(/TotalTime:\s*(\d+)/i);
    const waitMatch = rawOutput.match(/WaitTime:\s*(\d+)/i);
    const stateMatch = rawOutput.match(/LaunchState:\s*([A-Za-z]+)/i);
    const actMatch = rawOutput.match(/Activity:\s*(\S+)/i);

    // A missing TotalTime means 'am start' failed (e.g. component does not exist);
    // surface the real error instead of reporting a misleading 0ms launch.
    if (!totalMatch) {
      throw new Error(
        `Android 'am start' did not report launch timing. Output: ${rawOutput.trim() || '(empty)'}`
      );
    }

    const totalTimeMs = parseInt(totalMatch[1], 10);
    const waitTimeMs = waitMatch ? parseInt(waitMatch[1], 10) : undefined;
    const rawState = stateMatch ? stateMatch[1].toUpperCase() : 'COLD';
    const launchState =
      rawState === 'HOT' ? 'HOT' : rawState === 'WARM' ? 'WARM' : 'COLD';
    const activity = actMatch ? actMatch[1] : '';

    return {
      totalTimeMs,
      waitTimeMs,
      launchState,
      activity,
    };
  }

  /**
   * Measures cold start latency by force-stopping the app and starting from scratch
   */
  async measureColdStart(
    serial: string,
    packageName: string,
    component?: string
  ): Promise<SingleLaunchResult> {
    if (component) assertSafeComponentName(component);
    const targetComp =
      component || (await this.resolveLauncherComponent(serial, packageName)).fullComponent;

    // Use -W -S to force-stop first and measure cold start
    const cmd = `am start -W -S -n ${targetComp}`;
    const rawOutput = await this.bridge.executeShell(serial, cmd);
    const parsed = this.parseAmOutput(rawOutput);

    return {
      type: parsed.launchState,
      totalTimeMs: parsed.totalTimeMs,
      waitTimeMs: parsed.waitTimeMs,
      activity: parsed.activity || targetComp,
      timestamp: Date.now(),
    };
  }

  /**
   * Measures warm start latency by bringing the backgrounded app to the foreground
   */
  async measureWarmStart(
    serial: string,
    packageName: string,
    component?: string
  ): Promise<SingleLaunchResult> {
    if (component) assertSafeComponentName(component);
    const targetComp =
      component || (await this.resolveLauncherComponent(serial, packageName)).fullComponent;

    // Send app to background via Home key
    await this.bridge.executeShell(serial, 'input keyevent 3');
    await new Promise((r) => setTimeout(r, 1000));

    // Bring back to foreground without -S
    const cmd = `am start -W -n ${targetComp}`;
    const rawOutput = await this.bridge.executeShell(serial, cmd);
    const parsed = this.parseAmOutput(rawOutput);

    return {
      type: parsed.launchState,
      totalTimeMs: parsed.totalTimeMs,
      waitTimeMs: parsed.waitTimeMs,
      activity: parsed.activity || targetComp,
      timestamp: Date.now(),
    };
  }

  /**
   * Execute full Cold & Warm startup latency benchmark
   */
  async benchmark(options: BenchmarkOptions = {}): Promise<LaunchBenchmarkResult> {
    const iterations = Math.max(1, Math.min(3, options.iterations || 2));

    // Resolve serial via single source of truth
    const serial = await this.bridge.resolveActiveSerial(options.serial);

    // Resolve package
    let packageName: string = options.packageName || '';
    if (!packageName) {
      const active = await this.bridge.getFocusedApp(serial);
      if (!active.packageName) {
        throw new Error(
          'Cannot benchmark an app: no package name was supplied and the device did not report a foreground app.'
        );
      }
      packageName = active.packageName;
    }

    const [deviceModel, compInfo] = await Promise.all([
      this.bridge.getDeviceName(serial),
      this.resolveLauncherComponent(serial, packageName),
    ]);

    // Whether the app was already running decides how this run tidies up after itself: an app DevGen Lite
    // started is closed again, an app the owner already had open is left alone. A device that cannot
    // answer counts as "already running", so an unknown state never leads to closing someone's app.
    const alive = await this.bridge.isPackageProcessAlive(serial, packageName).catch(() => undefined);
    const targetPreexisting = alive ?? true;

    options.onProgress?.(`Starting launch speed benchmark on ${packageName} (${iterations} iterations)...`);

    const coldRuns: SingleLaunchResult[] = [];
    const warmRuns: SingleLaunchResult[] = [];

    // Run Cold Starts
    for (let i = 1; i <= iterations; i++) {
      options.onProgress?.(`Measuring Cold Start (Run ${i}/${iterations})...`);
      const res = await this.measureColdStart(serial, packageName, compInfo.fullComponent);
      coldRuns.push(res);
      await new Promise((r) => setTimeout(r, 800));
    }

    // Run Warm Starts
    for (let i = 1; i <= iterations; i++) {
      options.onProgress?.(`Measuring Warm Start (Run ${i}/${iterations})...`);
      const res = await this.measureWarmStart(serial, packageName, compInfo.fullComponent);
      warmRuns.push(res);
      await new Promise((r) => setTimeout(r, 800));
    }

    // Calculate averages
    const avgCold = Math.round(
      coldRuns.reduce((sum, r) => sum + r.totalTimeMs, 0) / coldRuns.length
    );
    const avgWarm = Math.round(
      warmRuns.reduce((sum, r) => sum + r.totalTimeMs, 0) / warmRuns.length
    );

    // Leave nothing running that this benchmark started: a measured launch is not a reason to add an app
    // to the device's dock.
    let restoredAfterBenchmark = false;
    if (!targetPreexisting) {
      restoredAfterBenchmark = await this.bridge
        .forceStopPackage(serial, packageName)
        .then(() => true)
        .catch(() => false);
    }

    const result: LaunchBenchmarkResult = {
      packageName,
      activity: compInfo.activity,
      deviceModel: deviceModel || undefined,
      coldStartMs: avgCold,
      warmStartMs: avgWarm,
      timestamp: new Date().toISOString(),
      targetPreexisting,
      restoredAfterBenchmark,
      details: {
        coldRuns,
        warmRuns,
      },
    };

    return result;
  }
}
