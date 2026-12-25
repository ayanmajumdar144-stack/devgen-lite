export interface AppTelemetry {
  packageName: string;
  activityName: string;
  /** Resident memory in MB; absent when dumpsys meminfo could not be read or parsed */
  ramMb?: number;
  /** CPU usage percentage; absent when dumpsys cpuinfo could not be read or parsed */
  cpuPercent?: number;
  /** Frames rendered since process start; absent when dumpsys gfxinfo could not be read or parsed */
  totalFrames?: number;
  /** Janky frames reported by gfxinfo; absent when the counter could not be read or parsed */
  jankyFrames?: number;
  /** Janky-to-total ratio in percent; only present when both frame counters were measured */
  jankPercent?: number;
  /** Device model name; absent when the device did not report one */
  deviceModel?: string;
  /** Metrics that could not be measured on this run, each with the reason the probe failed */
  warnings: string[];
  timestamp: number;
}
