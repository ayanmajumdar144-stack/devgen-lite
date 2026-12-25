type LaunchType = 'COLD' | 'WARM' | 'HOT';

export interface SingleLaunchResult {
  type: LaunchType;
  /** Time to draw initial display frame in milliseconds */
  totalTimeMs: number;
  /** OS window transition and process creation time in milliseconds; absent when am start did not report WaitTime */
  waitTimeMs?: number;
  activity: string;
  timestamp: number;
}

export interface LaunchBenchmarkResult {
  packageName: string;
  activity: string;
  /** Hardware model name; absent when the device did not report one */
  deviceModel?: string;
  coldStartMs: number;
  warmStartMs: number;
  timestamp: string;
  /** True when the app was already running before the benchmark, so it was left exactly as found. */
  targetPreexisting: boolean;
  /** True when the benchmark closed the app again because the benchmark itself had started it. */
  restoredAfterBenchmark: boolean;
  details: {
    coldRuns: SingleLaunchResult[];
    warmRuns: SingleLaunchResult[];
  };
}

export interface BenchmarkOptions {
  serial?: string;
  packageName?: string;
  iterations?: number;
  onProgress?: (message: string) => void;
}
