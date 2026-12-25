import type { ServerContext, ToolResult } from './handler-context.js';
import { parseNumeric } from './handler-context.js';
import { assertSafePackageName } from '../../device/adb-bridge.js';
import type { LaunchBenchmarkResult } from '../../types/benchmark.js';

export async function handleTelemetryTool(
  ctx: ServerContext,
  name: string,
  args: Record<string, unknown>
): Promise<ToolResult | undefined> {
  switch (name) {
          case 'devgen_lite_get_app_telemetry': {
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const rawPkg = args.targetPackage ?? args.packageName ?? args.package;
            const explicitPackage = typeof rawPkg === 'string' ? rawPkg.trim() : undefined;
            if (explicitPackage) {
              assertSafePackageName(explicitPackage);
            }
            const targetPackage = ctx.resolveTargetPackage(explicitPackage);
            const telemetry = await ctx.telemetryService.collectTelemetry(targetPackage, serial);
            if (!telemetry) {
              return {
                content: [
                  {
                    type: 'text',
                    text: '⚠️ Could not collect hardware telemetry for the target package.',
                  },
                ],
                isError: true,
              };
            }
            let launchResult: LaunchBenchmarkResult | undefined;
            if (args.measureLaunchSpeed === true) {
              const iterations = args.iterations !== undefined ? parseNumeric(args.iterations, 'iterations') : undefined;
              launchResult = await ctx.launchSpeedometer.benchmark({
                serial,
                packageName: targetPackage,
                iterations,
              });
            }

            const payload = {
              telemetry,
              ...(launchResult ? { launchSpeed: launchResult } : {}),
            };

            const lines: string[] = [
              `📊 **Hardware Telemetry:** \`${telemetry.packageName}${telemetry.activityName ? `/${telemetry.activityName}` : ''}\``,
              `• 📱 Device: ${telemetry.deviceModel || 'Unknown Device'}`,
              `• 💾 Memory: ${telemetry.ramMb} MB RAM`,
              `• ⚡ CPU: ${telemetry.cpuPercent}% load`,
              `• 🎞️ Rendering: ${telemetry.jankPercent}% jank (${telemetry.jankyFrames}/${telemetry.totalFrames} frames)`,
            ];

            if (telemetry.warnings && telemetry.warnings.length > 0) {
              lines.push(`⚠️ Warnings: ${telemetry.warnings.join('; ')}`);
            }

            if (launchResult) {
              lines.push(
                `🚀 Launch Speed: Cold Start ${launchResult.coldStartMs}ms | Warm Start ${launchResult.warmStartMs}ms (${launchResult.activity})`
              );
            }

            return {
              structuredContent: payload,
              content: [
                {
                  type: 'text',
                  text: lines.join('\n'),
                },
              ],
            };
          }

          default:
            return undefined;
  }
}
