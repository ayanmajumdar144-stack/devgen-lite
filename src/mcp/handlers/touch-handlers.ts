import type { ServerContext, ToolResult } from './handler-context.js';
import { collectContactEvidence, parseNumeric, describePostObservation, formatActionEvidence, describeBaselineProvenance, jsonCard, formatTouchEvidence, settlePayloadFields } from './handler-context.js';
import { UiNodeFinder } from '../../touch/ui-node-finder.js';
import { TextInputError } from '../../touch/touch-engine.js';
import { FrictionLogger } from '../friction-logger.js';
import type { Point } from '../../types/gesture.js';
import type { ScreenContext } from '../../types/device.js';

export async function handleTouchTool(
  ctx: ServerContext,
  name: string,
  args: Record<string, unknown>
): Promise<ToolResult | undefined> {
  switch (name) {
    case 'devgen_lite_dispatch_gesture': {
            const rawAction = typeof args.action === 'string' ? args.action.toLowerCase().trim() : undefined;

            if (args.targetTag === undefined) {
              const fallbackTag = args.testTag ?? args.tag;
              if (typeof fallbackTag === 'string') args.targetTag = fallbackTag;
            }

            if (rawAction === 'scroll' || rawAction === 'scroll_down' || rawAction === 'scroll_up' || rawAction === 'scroll_left' || rawAction === 'scroll_right') {
              if (args.direction === undefined && args.x2 === undefined && args.y2 === undefined) {
                if (rawAction === 'scroll_up') {
                  args.direction = 'up';
                } else if (rawAction === 'scroll_left') {
                  args.direction = 'left';
                } else if (rawAction === 'scroll_right') {
                  args.direction = 'right';
                } else {
                  args.direction = 'down';
                }
              }
              return handleTouchTool(ctx, 'devgen_lite_swipe', args);
            }

            const action = rawAction ?? (
              args.direction === 'in' || args.direction === 'out' ? 'pinch'
                : (args.direction || args.x2 !== undefined || args.y2 !== undefined) ? 'swipe'
                : (args.keyCode !== undefined) ? 'key'
                : (args.text !== undefined) ? 'text'
                : 'tap'
            );

            if (action === 'swipe' || action === 'fling') {
              return handleTouchTool(ctx, 'devgen_lite_swipe', args);
            }
            if (action === 'press_and_hold' || action === 'press' || action === 'long_press') {
              return handleTouchTool(ctx, 'devgen_lite_press_and_hold', args);
            }
            if (action === 'pinch') {
              return handleTouchTool(ctx, 'devgen_lite_pinch', args);
            }
            if (action === 'text' || action === 'input') {
              const hasTargetCoords = args.x !== undefined && args.y !== undefined;
              const hasTargetSelector = Boolean(args.targetLabel || args.targetTag || args.testTag || args.tag || args.desc || args.resourceId);
              if (args.autoFocus !== false && (hasTargetCoords || hasTargetSelector)) {
                await handleTouchTool(ctx, 'devgen_lite_tap', {
                  ...args,
                  text: undefined,
                  settle: false,
                });
                await new Promise((resolve) => setTimeout(resolve, 300));
              }
              if (args.clearFirst !== false && (args.clearFirst === true || hasTargetSelector || hasTargetCoords)) {
                args.clearFirst = true;
              }
              return handleTouchTool(ctx, 'devgen_lite_input_text', args);
            }
            if (action === 'dismiss_keyboard') {
              const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
              // The cached hierarchy was read with the keyboard possibly occluding the viewport, so it is
              // dropped before the contact instead of being reused as a later baseline.
              ctx.invalidateSettledFreshness(serial);
              const result = await ctx.bridge.dismissKeyboard(serial);
              const details = `Keyboard dismissal: ${result.status}. ` + ({
                already_hidden: 'Keyboard was observed hidden before dispatch; no Back key was sent.',
                dismissed: 'Keyboard was observed open before Back and hidden afterward; full viewport accessibility is not established.',
                still_open: 'Keyboard remains open after Back; dismissal was not observed.',
                unknown: 'Keyboard dismissal could not be determined; do not assume the keyboard is hidden.',
              }[result.status]) + ` Back key dispatch confirmed: ${result.backKeyDispatched}.`;
              const payload = {
                action: 'dismiss_keyboard',
                status: result.status,
                backKeyDispatched: result.backKeyDispatched,
                details,
              };
              return jsonCard(payload);
            }
            if (action === 'key') {
              const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
              const keyCode = parseNumeric(args.keyCode ?? 4, 'keyCode');
              await ctx.bridge.executeShell(serial, `input keyevent ${keyCode}`);
              const payload = {
                action: 'key',
                keyCode,
                dispatched: true,
                details: `Keyevent ${keyCode} dispatched.`,
              };
              return jsonCard(payload);
            }
            return handleTouchTool(ctx, 'devgen_lite_tap', args);
          }

    case 'devgen_tap':
    case 'devgen_lite_tap': {
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);
            const targetLabel = (typeof args.targetLabel === 'string' ? args.targetLabel : typeof args.text === 'string' ? args.text : undefined)?.trim();
            const desc = typeof args.desc === 'string' ? args.desc.trim() : undefined;
            const resourceId = typeof args.resourceId === 'string' ? args.resourceId.trim() : undefined;
            const className = typeof args.className === 'string' ? args.className.trim() : undefined;
            const targetTag = (typeof args.targetTag === 'string' ? args.targetTag : typeof args.testTag === 'string' ? args.testTag : typeof args.tag === 'string' ? args.tag : undefined)?.trim();

            let x: number;
            let y: number;
            let resolvedLabel = targetLabel ?? targetTag;
            let baselineSource: ScreenContext | undefined;

            if (args.x !== undefined && args.y !== undefined) {
              x = parseNumeric(args.x, 'x');
              y = parseNumeric(args.y, 'y');
            } else if (targetLabel || desc || resourceId || className || targetTag) {
              baselineSource = (await ctx.readInteractionSource(serial, targetPackage)) ?? (await ctx.bridge.readScreenContext(serial));
              const element = UiNodeFinder.resolveTapTarget(
                baselineSource.xml,
                { desc, resourceId, className, targetTag, packageName: targetPackage || baselineSource.foregroundPackage },
                targetLabel
              );
              if (!element) {
                const available = UiNodeFinder.getScreenSummary(baselineSource.xml, 6, targetPackage);
                const hint = UiNodeFinder.getDiagnosticHint(baselineSource.xml);
                throw new Error(`UI element matching the provided selector was not found on screen. Visible elements: [${available}]${hint}`);
              }
              x = element.center.x;
              y = element.center.y;
              resolvedLabel = UiNodeFinder.getSafeDisplayLabel(element);
            } else {
              throw new Error('Either "x" and "y" coordinates or "targetLabel"/"text"/"desc"/"resourceId"/"targetTag" must be provided for devgen_lite_tap.');
            }

            const durationMs = args.durationMs !== undefined ? Math.max(0, parseNumeric(args.durationMs, 'durationMs')) : undefined;
            // Coordinates need a change baseline, not a settled selector lookup or learning source.
            baselineSource ??= await ctx.readInteractionSource(serial, targetPackage, false);
            const baselineNote = describeBaselineProvenance(baselineSource);

            if (args.inspectFeedback === true) {
              const radius = args.radius !== undefined ? parseNumeric(args.radius, 'radius') : undefined;
              ctx.invalidateSettledFreshness(serial);
              const feedback = await ctx.motionTracker.tapWithFeedback({ x, y, radius, durationMs, serial });
              const healthAlert = await ctx.checkInteractionHealth(serial, targetPackage);
              let postObservation = 'UNAVAILABLE';
              try {
                const outcome = await ctx.observeContactOutcome(serial, { baselineXml: baselineSource?.xml, targetPackage });
                postObservation = describePostObservation(outcome, targetPackage);
                
              } catch {
                // Observation failure must not turn a delivered contact into a tool failure.
              }
              const statusDesc = feedback.feedbackDetected
                ? 'Regional pixel difference exceeded the 1% detection threshold'
                : 'Regional pixel difference did not exceed the 1% detection threshold';
              const cardLines = [
                `🎯 Tactile Event: Tap (Regional Pixel Observation)`,
                `• Target Coordinate: (${feedback.coordinate.x}, ${feedback.coordinate.y})` + (resolvedLabel ? ` [${resolvedLabel}]` : ''),
                `• Contact Dwell: ${durationMs ?? 65}ms | Latency: ${feedback.latencyMs}ms`,
                `• Visual Status: ${statusDesc}`,
                `• Optical Delta: ${feedback.diffPercent}% regional pixel difference`,
                '• Evidence Limits: Sequential regional samples do not establish a ripple, pressed state, responsiveness or intended action outcome. Other visual changes can affect the difference; a below-threshold result does not establish failure.',
              ];
              const payload = {
                action: 'tap',
                inspectFeedback: true,
                feedbackDetected: feedback.feedbackDetected,
                diffPercent: feedback.diffPercent,
                coordinate: feedback.coordinate,
                targetLabel: resolvedLabel,
                dwellMs: durationMs ?? 65,
                latencyMs: feedback.latencyMs,
                actionDispatch: 'DISPATCHED',
                postObservation,
                actionEvidence: formatActionEvidence(true, postObservation).trim(),
                visualStatus: statusDesc,
                summary: cardLines.join('\n'),
                healthAlert: healthAlert || undefined,
                baselineNote: baselineNote || undefined,
              };
              return {
                structuredContent: payload,
                content: [
                  {
                    type: 'image',
                    data: feedback.postBase64,
                    mimeType: 'image/png',
                  },
                  {
                    type: 'text',
                    text: formatTouchEvidence(payload),
                  },
                ],
              };
            }

            ctx.invalidateSettledFreshness(serial);
            const result = await ctx.touchEngine.tap(x, y, durationMs, serial);
            const target = (result.target as Point | undefined) ?? { x, y };

            const settleTimeoutMs = typeof args.settleTimeoutMs === 'number' ? args.settleTimeoutMs : undefined;
            const evidence = await collectContactEvidence(ctx, serial, targetPackage, {
              baselineXml: baselineSource?.xml,
              settle: args.settle !== false,
              settleTimeoutMs,
              healthCheckWhenSkipped: true,
              reportPostObservation: true,
              announceAnomalyOnlyOnContactSuccess: true,
              contactSucceeded: result.success,
            });

            const payload = {
              action: 'tap',
              success: result.success,
              target,
              targetLabel: resolvedLabel,
              durationMs: result.durationMs,
              actionDispatch: result.success ? 'DISPATCHED' : 'NOT_CONFIRMED',
              postObservation: evidence.postObservation,
              actionEvidence: formatActionEvidence(result.success, evidence.postObservation).trim(),
              baselineNote: baselineNote || undefined,
              ...settlePayloadFields(evidence),
              driftAlert: evidence.driftAlert || undefined,
              anomalyWarning: evidence.anomalyWarning || undefined,
              nextElementsSummary: evidence.nextStateSummary || undefined,
            };

            return jsonCard(payload);
          }

    case 'devgen_lite_press_and_hold': {
            const x = parseNumeric(args.x, 'x');
            const y = parseNumeric(args.y, 'y');
            const durationMs = args.durationMs !== undefined ? Math.max(0, parseNumeric(args.durationMs, 'durationMs')) : undefined;
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);
            ctx.invalidateSettledFreshness(serial);
            const result = await ctx.touchEngine.pressAndHold(x, y, durationMs, serial);
            const healthAlert = await ctx.checkInteractionHealth(serial, targetPackage);
            const target = (result.target as Point | undefined) ?? { x, y };
            const holdMs = durationMs ?? 600;
            const cardLines = [
              `⏱️ Tactile Event: Long Press (Press & Hold)`,
              `• Target Coordinate: (${target.x}, ${target.y})`,
              `• Hold Duration: ${holdMs}ms | Total Latency: ${result.durationMs}ms`,
              `• Physics: Natural fingertip micro-drift within Android touch-slop boundary`,
            ];
            const payload = {
              action: 'press_and_hold',
              success: result.success,
              target,
              holdDurationMs: holdMs,
              durationMs: result.durationMs,
              healthAlert: healthAlert || undefined,
              summary: cardLines.join('\n'),
            };
            return jsonCard(payload);
          }

    case 'devgen_swipe':
    case 'devgen_lite_swipe': {
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);
            // The baseline only answers "did the screen change?", so a plain read is enough; a settled read would
            // repeat the settle watch the post-contact observation already pays for.
            const baselineSource = await ctx.readInteractionSource(serial, targetPackage, false);
            ctx.invalidateSettledFreshness(serial);

            const direction = args.direction as 'up' | 'down' | 'left' | 'right' | undefined;
            const velocity = args.velocity as 'normal' | 'fast' | undefined;

            // Cardinal direction flick / fast swipe delegation
            if (direction && ['up', 'down', 'left', 'right'].includes(direction)) {
              const startX = args.startX !== undefined ? parseNumeric(args.startX, 'startX') : (args.x !== undefined ? parseNumeric(args.x, 'x') : undefined);
              const startY = args.startY !== undefined ? parseNumeric(args.startY, 'startY') : (args.y !== undefined ? parseNumeric(args.y, 'y') : undefined);
              const distanceFactor =
                args.distanceFactor !== undefined ? parseNumeric(args.distanceFactor, 'distanceFactor') : undefined;
              const refreshRateHz =
                args.refreshRateHz !== undefined ? parseNumeric(args.refreshRateHz, 'refreshRateHz') : undefined;

              const result = await ctx.touchEngine.flick(
                direction,
                { startX, startY, distanceFactor, refreshRateHz },
                serial
              );
              const targetObj = result.target as { from: Point; to: Point } | undefined;
              const trajectoryLine = targetObj
                ? `• Trajectory: (${targetObj.from.x}, ${targetObj.from.y}) ➔ (${targetObj.to.x}, ${targetObj.to.y})`
                : `• Trajectory: Anchored flick ${direction}`;

              const settleTimeoutMs = typeof args.settleTimeoutMs === 'number' ? args.settleTimeoutMs : undefined;
              const evidence = await collectContactEvidence(ctx, serial, targetPackage, {
                baselineXml: baselineSource?.xml,
                settle: true,
                settleTimeoutMs,
                healthCheckWhenSkipped: false,
                reportPostObservation: false,
                announceAnomalyOnlyOnContactSuccess: false,
              });

              const cardLines = [
                `⚡ Tactile Event: Rapid Inertial Flick (${direction.toUpperCase()})`,
                trajectoryLine,
                `• Physics: Refresh-calibrated flick decay (Latency: ${result.durationMs}ms)`,
              ];

              const payload = {
                action: 'flick',
                direction,
                trajectory: targetObj,
                durationMs: result.durationMs,
                success: result.success,
                actionDispatch: result.success ? 'DISPATCHED' : 'NOT_CONFIRMED',
                ...settlePayloadFields(evidence),
                driftAlert: evidence.driftAlert || undefined,
                anomalyWarning: evidence.anomalyWarning || undefined,
                nextElementsSummary: evidence.nextStateSummary || undefined,
                summary: cardLines.join('\n'),
              };
              return jsonCard(payload);
            }

            const rawX1 = args.x1 ?? args.x ?? args.startX;
            const rawY1 = args.y1 ?? args.y ?? args.startY;
            const rawX2 = args.x2 ?? args.endX ?? args.toX;
            const rawY2 = args.y2 ?? args.endY ?? args.toY;
            const x1 = parseNumeric(rawX1, 'x1');
            const y1 = parseNumeric(rawY1, 'y1');
            const x2 = parseNumeric(rawX2, 'x2');
            const y2 = parseNumeric(rawY2, 'y2');
            let durationMs = args.durationMs !== undefined ? Math.max(0, parseNumeric(args.durationMs, 'durationMs')) : undefined;
            if (velocity === 'fast' && durationMs === undefined) {
              durationMs = 120;
            }

            const curved = args.curved === true || args.arcFactor !== undefined;
            const arcFactor = args.arcFactor !== undefined ? parseNumeric(args.arcFactor, 'arcFactor') : undefined;

            const result = curved
              ? await ctx.touchEngine.swipeCurve(x1, y1, x2, y2, { arcFactor, durationMs }, serial)
              : await ctx.touchEngine.swipe(x1, y1, x2, y2, durationMs, serial);

            const targetObj = result.target as { from: Point; to: Point } | undefined;
            const from = targetObj?.from ?? { x: x1, y: y1 };
            const to = targetObj?.to ?? { x: x2, y: y2 };
            const distancePx = Math.round(Math.hypot(to.x - from.x, to.y - from.y));
            const motionType = curved ? 'Curved Bezier Swipe' : (velocity === 'fast' ? 'Fast Inertial Swipe' : 'Linear Swipe / Drag');
            const dynamics = curved
              ? `Cubic Bezier curve (arc factor: ${arcFactor ?? 0.15})`
              : (velocity === 'fast' ? 'Rapid fling velocity with high terminal momentum' : 'Natural velocity decay with ergonomic ease-out');

            const settleTimeoutMs = typeof args.settleTimeoutMs === 'number' ? args.settleTimeoutMs : undefined;
            const evidence = await collectContactEvidence(ctx, serial, targetPackage, {
              baselineXml: baselineSource?.xml,
              settle: true,
              settleTimeoutMs,
              healthCheckWhenSkipped: false,
              reportPostObservation: false,
              announceAnomalyOnlyOnContactSuccess: false,
            });

            const cardLines = [
              `👆 Tactile Event: ${motionType}`,
              `• Trajectory: (${from.x}, ${from.y}) ➔ (${to.x}, ${to.y})`,
              `• Distance: ${distancePx}px | Total Latency: ${result.durationMs}ms`,
              `• Dynamics: ${dynamics}`,
            ];

            const payload = {
              action: 'swipe',
              motionType,
              from,
              to,
              distancePx,
              durationMs: result.durationMs,
              success: result.success,
              actionDispatch: result.success ? 'DISPATCHED' : 'NOT_CONFIRMED',
              ...settlePayloadFields(evidence),
              driftAlert: evidence.driftAlert || undefined,
              anomalyWarning: evidence.anomalyWarning || undefined,
              nextElementsSummary: evidence.nextStateSummary || undefined,
              summary: cardLines.join('\n'),
            };

            return jsonCard(payload);
          }

    case 'devgen_pinch':
    case 'devgen_lite_pinch': {
            const direction = args.direction as 'in' | 'out';
            if (direction !== 'in' && direction !== 'out') {
              throw new Error(`Invalid pinch direction: '${direction}'. Must be 'in' or 'out'.`);
            }
            const centerX = args.centerX !== undefined ? parseNumeric(args.centerX, 'centerX') : undefined;
            const centerY = args.centerY !== undefined ? parseNumeric(args.centerY, 'centerY') : undefined;
            const distance = args.distance !== undefined ? parseNumeric(args.distance, 'distance') : undefined;
            const angleDegrees = args.angleDegrees !== undefined ? parseNumeric(args.angleDegrees, 'angleDegrees') : undefined;
            const durationMs = args.durationMs !== undefined ? Math.max(0, parseNumeric(args.durationMs, 'durationMs')) : undefined;
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);

            const result = await ctx.touchEngine.pinch(
              direction,
              {
                centerX,
                centerY,
                distance,
                angleDegrees,
                durationMs,
              },
              serial
            );
            const healthAlert = await ctx.checkInteractionHealth(serial, targetPackage);
            const gestureLabel = direction === 'out' ? 'Pinch-Out (Zoom In)' : 'Pinch-In (Zoom Out)';
            const cardLines = [
              `🤏 Tactile Event: ${gestureLabel}`,
              `• Finger 1: (${result.finger1.from.x}, ${result.finger1.from.y}) ➔ (${result.finger1.to.x}, ${result.finger1.to.y})`,
              `• Finger 2: (${result.finger2.from.x}, ${result.finger2.from.y}) ➔ (${result.finger2.to.x}, ${result.finger2.to.y})`,
              `• Dispatch Mode: ${result.dispatchMode} (Total Latency: ${result.durationMs}ms)`,
              result.dispatchMode === 'dual_pointer_helper'
                ? '• Evidence Limits: Dual-pointer helper reported completion; app reception and intended zoom outcome are unverified.'
                : '• Evidence Limits: Parallel swipe fallback was used; synchronized dual-pointer reception and intended zoom outcome are unverified.',
            ];

            const payload = {
              action: 'pinch',
              direction,
              dispatchMode: result.dispatchMode,
              durationMs: result.durationMs,
              finger1: result.finger1,
              finger2: result.finger2,
              success: result.success,
              healthAlert: healthAlert || undefined,
              summary: cardLines.join('\n'),
            };

            return jsonCard(payload);
          }

    case 'devgen_input_text':
    case 'devgen_lite_input_text': {
            if (args.text === undefined || args.text === null) {
              throw new Error('Parameter "text" is required for devgen_lite_input_text.');
            }
            const text = String(args.text);
            const isAutoSubmit = args.submit === true || args.pressEnter === true;
            const dismissKeyboard = isAutoSubmit ? false : args.dismissKeyboard !== false;
            const serial = await ctx.bridge.resolveActiveSerial(args.serial as string | undefined);
            const targetPackage = ctx.resolveTargetPackage(args.targetPackage);
            if (args.clearFirst === true) {
              const clearCount = args.clearCount !== undefined ? parseNumeric(args.clearCount, 'clearCount') : undefined;
              await ctx.touchEngine.clearFocusedInput(clearCount, serial, targetPackage);
            } else if (args.clearCount !== undefined) {
              throw new Error('Parameter "clearCount" requires "clearFirst: true".');
            }
            // The baseline only answers "did the field change?", so it needs a read, not a settled read: a settle
            // watch here would repeat the work the post-input observation already pays for.
            const baselineSource = await ctx.readInteractionSource(serial, targetPackage, false);
            ctx.invalidateSettledFreshness(serial);
            const verifyDelivery = args.verifyDelivery !== false;
            const shouldSettle = args.settle !== false;
            let result;
            try {
              result = await ctx.touchEngine.inputText(text, {
                dismissKeyboard,
                serial,
                packageName: targetPackage,
                verifyDelivery,
              });
            } catch (err) {
              if (err instanceof TextInputError) {
                const safeError = FrictionLogger.sanitizeError(err.message, args);
                FrictionLogger.record({
                  timestamp: new Date().toISOString(),
                  toolName: name,
                  errorMessage: safeError,
                  type: 'ERROR',
                  targetPackage,
                  serial: typeof args.serial === 'string' ? args.serial : undefined,
                  argsSummary: FrictionLogger.sanitizeArgs(args),
                });
                const errPayload = {
                  action: 'input_text',
                  success: false,
                  code: err.code,
                  error: safeError,
                  payloadLength: text.length,
                  characterCount: text.length,
                  verificationPerformed: verifyDelivery,
                  ...(err.pasteVerification ? { pasteVerification: err.pasteVerification } : {}),
                  ...(err.clipboardCleanup ? { clipboardCleanup: err.clipboardCleanup } : {}),
                  ...(err.clipboardCleanupDetail ? { clipboardCleanupDetail: err.clipboardCleanupDetail } : {}),
                  summary: `❌ Text Injection Failed (${err.code}): ${safeError}`,
                };
                return { ...jsonCard(errPayload), isError: true };
              }
              throw err;
            }

            let autoSubmitNote = '';
            if (isAutoSubmit) {
              await ctx.bridge.executeShell(serial, 'input keyevent 66');
              autoSubmitNote = '\n• Auto-Submit: Dispatched ENTER (keyevent 66)';
            }

            const settleTimeoutMs = typeof args.settleTimeoutMs === 'number' ? args.settleTimeoutMs : 800;
            const evidence = await collectContactEvidence(ctx, serial, targetPackage, {
              baselineXml: baselineSource?.xml,
              initialSnapshot: dismissKeyboard ? undefined : result.verificationSnapshot,
              redactValues: dismissKeyboard ? undefined : [text],
              settle: shouldSettle,
              settleTimeoutMs,
              healthCheckWhenSkipped: false,
              reportPostObservation: true,
              announceAnomalyOnlyOnContactSuccess: true,
              contactSucceeded: result.success,
            });

            const targetMeta =
              result.target && typeof result.target === 'object' && 'method' in result.target
                ? result.target
                : undefined;
            const dispatchMethod = targetMeta?.method ?? 'unknown';
            const statusMatch = /Input (?:observation|delivery): ([A-Z_]+)/.exec(result.details);
            const verificationStatus =
              result.pasteVerification ??
              (statusMatch ? statusMatch[1] : (verifyDelivery ? 'UNKNOWN' : 'FAST_PATH_NOT_VERIFIED'));
            const charLabel = `${text.length} char${text.length === 1 ? '' : 's'}`;

            const cardLines = [
              `⌨️ Input Event: Text Injection`,
              `• Payload: ${charLabel} (dispatch: ${dispatchMethod}, verification: ${verifyDelivery ? verificationStatus : 'skipped'})`,
              `• Execution: ${result.details}` + autoSubmitNote,
            ];

            const payload = {
              action: 'input_text',
              success: result.success,
              payloadLength: text.length,
              characterCount: text.length,
              dispatchMethod,
              verificationPerformed: verifyDelivery,
              verificationStatus,
              ...(result.pasteVerification ? { pasteVerification: result.pasteVerification } : {}),
              isAutoSubmit,
              dismissKeyboard,
              durationMs: result.durationMs,
              actionDispatch: result.success ? 'DISPATCHED' : 'NOT_CONFIRMED',
              postObservation: evidence.postObservation,
              actionEvidence: formatActionEvidence(result.success, evidence.postObservation).trim(),
              details: result.details,
              ...(result.clipboardCleanup ? { clipboardCleanup: result.clipboardCleanup } : {}),
              ...(result.clipboardCleanupDetail ? { clipboardCleanupDetail: result.clipboardCleanupDetail } : {}),
              autoSubmit: autoSubmitNote || undefined,
              ...settlePayloadFields(evidence),
              driftAlert: evidence.driftAlert || undefined,
              anomalyWarning: evidence.anomalyWarning || undefined,
              nextElementsSummary: evidence.nextStateSummary || undefined,
              summary: cardLines.join('\n'),
            };

            return jsonCard(payload);
          }

          default:
      return undefined;
  }
}
