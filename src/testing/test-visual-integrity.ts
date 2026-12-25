import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PNG } from 'pngjs';
import { handleMotionTool } from '../mcp/handlers/motion-handlers.js';
import type { ServerContext } from '../mcp/handlers/handler-context.js';
import type { ScreenContext } from '../types/device.js';
import type { MotionPhysicsProfile } from '../types/vision.js';
import { MotionPhysicsEngine } from '../vision/motion-physics-engine.js';
import { ScreenCaptureService } from '../vision/screen-capture.js';
import { AdbBridge } from '../device/adb-bridge.js';
import { MotionTracker } from '../vision/motion-tracker.js';
import { handleVisionTool } from '../mcp/handlers/vision-handlers.js';

async function compactInspectionFixture(xmlOverride?: string): Promise<string> {
  const pkg = 'com.example.audit';
  const xml = xmlOverride ?? `<hierarchy><node package="${pkg}" class="android.widget.LinearLayout" bounds="[0,0][100,100]">` +
    `<node package="${pkg}" text="Loading..." class="android.widget.Button" clickable="true" enabled="true" bounds="[0,0][50,50]" />` +
    `<node package="${pkg}" text="Next" class="android.widget.Button" clickable="true" enabled="true" bounds="[30,0][80,50]" />` +
    '</node></hierarchy>';
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'inspection-fixture',
      readScreenContext: async () => ({
        xml, foregroundPackage: pkg, foregroundActivity: 'MainActivity',
        treePackage: pkg, consistent: true, settled: true,
      }),
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    },
    resolveTargetPackage: () => pkg,
    getSettledFreshness: () => undefined,
  } as unknown as ServerContext;
  const result = await handleVisionTool(ctx, 'devgen_inspect_screen', {});
  assert.ok(result);
  const text = result.content.find(item => item.type === 'text')?.text;
  assert.equal(typeof text, 'string');
  return text!;
}

function conflictButton(label: string, bounds: string): string {
  return `<node package="com.example.audit" text="${label}" class="android.widget.Button" clickable="true" enabled="true" bounds="${bounds}" />`;
}

for (const scenario of ['open', 'keyboard-failure', 'identity-mismatch', 'hierarchy-failure'] as const) {
  test(`inspection overlaps keyboard and hierarchy reads without changing failure handling (${scenario})`, async () => {
    const pkg = 'com.example.audit';
    let releaseKeyboard!: () => void;
    let markHierarchyStarted!: () => void;
    const keyboardGate = new Promise<void>(resolve => { releaseKeyboard = resolve; });
    const hierarchyStarted = new Promise<void>(resolve => { markHierarchyStarted = resolve; });
    let keyboardCalls = 0;
    let hierarchyCalls = 0;
    let keyboardFinished = false;
    const ctx = {
      bridge: {
        resolveActiveSerial: async () => 'parallel-inspection',
        getKeyboardState: async (serial: string) => {
          assert.equal(serial, 'parallel-inspection');
          keyboardCalls++;
          await keyboardGate;
          keyboardFinished = true;
          if (scenario === 'keyboard-failure' || scenario === 'hierarchy-failure') {
            throw new Error('Keyboard read unavailable');
          }
          return { isKeyboardOpen: true, keyboardHeight: 300, occludedY: 900 };
        },
        readScreenContext: async (serial: string) => {
          assert.equal(serial, 'parallel-inspection');
          hierarchyCalls++;
          markHierarchyStarted();
          assert.equal(keyboardCalls, 1, 'Keyboard read must start before the hierarchy completes');
          assert.equal(keyboardFinished, false, 'Hierarchy read must not wait for the keyboard');
          if (scenario === 'hierarchy-failure') throw new Error('Hierarchy read unavailable');
          return {
            xml: `<hierarchy>${conflictButton('Save', '[0,0][100,100]')}</hierarchy>`,
            foregroundPackage: pkg, foregroundActivity: 'MainActivity',
            treePackage: scenario === 'identity-mismatch' ? 'com.example.other' : pkg,
            consistent: scenario !== 'identity-mismatch',
          };
        },
      },
      resolveTargetPackage: () => pkg,
      getSettledFreshness: () => undefined,
    } as unknown as ServerContext;
    let completed = false;
    const inspection = handleVisionTool(ctx, 'devgen_inspect_screen', {});
    const outcome = inspection.then(
      value => { completed = true; return { value, error: undefined }; },
      (error: unknown) => { completed = true; return { value: undefined, error }; }
    );
    await hierarchyStarted;
    // Let hierarchy processing finish while the keyboard remains deliberately pending.
    await new Promise<void>(resolve => setImmediate(resolve));
    if (scenario !== 'hierarchy-failure') assert.equal(completed, false);
    releaseKeyboard();
    const result = await outcome;
    // Drain the keyboard rejection even when the hierarchy fails first.
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(keyboardFinished, true);
    assert.equal(keyboardCalls, 1);
    assert.equal(hierarchyCalls, 1);
    if (scenario === 'hierarchy-failure') {
      assert.ok(result.error instanceof Error);
      assert.equal(result.error.message, 'Hierarchy read unavailable');
      return;
    }
    assert.equal(result.error, undefined);
    assert.ok(result.value);
    const text = result.value.content.map(item => item.text ?? '').join('\n');
    assert.match(text, /Save/);
    if (scenario === 'keyboard-failure') {
      assert.doesNotMatch(text, /Active Keyboard:/);
      assert.match(text, /Measurement keyboard: UNAVAILABLE/);
    } else {
      assert.match(text, /Reported boundary Y=900 \(300px tall\)/);
      assert.match(text, /individual element occlusion is not verified/);
    }
    if (scenario === 'identity-mismatch') assert.match(text, /Screen identity unconfirmed:/);
    else assert.doesNotMatch(text, /Screen identity unconfirmed:/);
  });
}

test('compact inspection reports literal ellipsis without a truncation verdict', async () => {
  const text = await compactInspectionFixture();
  assert.match(text, /Loading\.\.\./);
  assert.doesNotMatch(text, /Text Truncation \/ Ellipsis Detected/);
  assert.match(text, /(?:truncation|clipping)[^\n]*(?:not verified|not established|unverified)/i);
});

test('compact inspection does not equate the 80px heuristic with a 48dp measurement', async () => {
  const text = await compactInspectionFixture();
  assert.match(text, /50x50px/);
  assert.doesNotMatch(text, /below recommended 48dp threshold/);
  assert.match(text, /(?:density|dp)[^\n]*(?:unavailable|not verified|not measured)/i);
});

test('compact inspection reports center proximity without certifying accidental-tap risk', async () => {
  const text = await compactInspectionFixture();
  assert.match(text, /30px apart/);
  assert.doesNotMatch(text, /Accidental-Tap Risk \(Tight Spacing/);
  assert.match(text, /(?:risk|accidental.tap)[^\n]*(?:not verified|not established|unverified)/i);
});

for (const invalidSide of ['before', 'after'] as const) {
  test(`pixel comparison rejects unreadable ${invalidSide} evidence instead of measured zero`, () => {
    const invalid = Buffer.from('Unreadable PNG fixture');
    const valid = frameBuffer();
    assert.throws(() => MotionTracker.comparePixelBuffers(
      invalidSide === 'before' ? invalid : valid,
      invalidSide === 'after' ? invalid : valid
    ), /PNG|decode|unreadable|unavailable/i);
  });
}

test('valid identical frames retain a measured zero pixel difference', () => {
  const frame = frameBuffer();
  assert.equal(MotionTracker.comparePixelBuffers(frame, frame), 0);
});

test('blank detection rejects unreadable evidence rather than reporting nonblank', () => {
  assert.throws(() => ScreenCaptureService.isBufferBlank(Buffer.from('Unreadable PNG fixture')),
    /PNG|decode|unreadable|unavailable/i);
});

test('valid blank and nonblank frames retain distinct blank readings', () => {
  const black = new PNG({ width: 100, height: 100 });
  for (let i = 3; i < black.data.length; i += 4) black.data[i] = 255;
  assert.equal(ScreenCaptureService.isBufferBlank(PNG.sync.write(black)), true);
  assert.equal(ScreenCaptureService.isBufferBlank(frameBuffer()), false);
});

for (const checkBlank of [false, true]) {
  test(`capture rejects a header-only PNG instead of returning image evidence (checkBlank=${checkBlank})`, async () => {
    const buffer = frameBuffer().subarray(0, 33);
    assert.throws(() => PNG.sync.read(buffer));
    const bridge = {
      resolveActiveSerial: async () => 'capture-fixture',
      captureRawFrame: async () => ({ buffer, latencyMs: 0 }),
    } as unknown as AdbBridge;
    const capture = new ScreenCaptureService(bridge);
    await assert.rejects(capture.captureFrame({ checkBlank }), /PNG|decode|unreadable|invalid/i);
    assert.equal(capture.getLastCapturedFrame('capture-fixture'), undefined,
      'Rejected image evidence must not enter the frame cache');
  });
}

test('valid capture retains dimensions and a measured nonblank result', async () => {
  const buffer = frameBuffer();
  const bridge = {
    resolveActiveSerial: async () => 'capture-fixture',
    captureRawFrame: async () => ({ buffer, latencyMs: 0 }),
  } as unknown as AdbBridge;
  const frame = await new ScreenCaptureService(bridge).captureFrame({ checkBlank: true });
  assert.equal(frame.width, 100);
  assert.equal(frame.height, 100);
  assert.equal(frame.isBlank, false);
  assert.deepEqual(frame.buffer, buffer);
});

test('icon inspection rejects decode failure instead of returning an empty icon result', async () => {
  const bridge = { resolveActiveSerial: async () => 'icon-fixture' } as unknown as AdbBridge;
  const capture = {
    captureFrame: async () => ({ buffer: Buffer.from('Unreadable PNG fixture') }),
  } as unknown as ScreenCaptureService;
  const tracker = new MotionTracker(bridge, capture);
  await assert.rejects(tracker.inspectVisualIcons({
    visualRegions: [{ left: 10, top: 10, right: 30, bottom: 30 }],
  }), /PNG|decode|unreadable|unavailable/i);
});

test('icon inspection preserves a genuine no-target result without capturing a frame', async () => {
  let captures = 0;
  const bridge = {
    resolveActiveSerial: async () => 'icon-fixture',
    dumpUiHierarchy: async () => `<hierarchy>${node('No icons')}</hierarchy>`,
  } as unknown as AdbBridge;
  const capture = {
    captureFrame: async () => { captures++; throw new Error('Unexpected capture'); },
  } as unknown as ScreenCaptureService;
  const result = await new MotionTracker(bridge, capture).inspectVisualIcons();
  assert.equal(result.totalFound, 0);
  assert.deepEqual(result.icons, []);
  assert.equal(captures, 0);
});

function frameBuffer(centerBlack = false): Buffer {
  const png = new PNG({ width: 100, height: 100 });
  png.data.fill(255);
  if (centerBlack) {
    const index = (50 * 100 + 50) * 4;
    png.data[index] = 0;
    png.data[index + 1] = 0;
    png.data[index + 2] = 0;
  }
  return PNG.sync.write(png);
}

function node(text: string, bounds = '[10,10][90,90]'): string {
  return `<node text="${text}" class="android.widget.TextView" package="com.example.audit" bounds="${bounds}" enabled="true" />`;
}

async function profileMotionFrames(frames: Buffer[]) {
  let captures = 0;
  const bridge = {
    resolveActiveSerial: async () => 'motion-fixture',
  } as unknown as AdbBridge;
  const captureService = new ScreenCaptureService(bridge);
  captureService.captureFrame = async () => {
    const buffer = frames[captures++];
    assert.ok(buffer, 'The fixture provides baseline, intermediate, and final frames only');
    return {
      buffer, base64: '', width: 100, height: 100, scale: 1,
      orientation: 'portrait', aspectRatio: 1, byteLength: buffer.length,
      latencyMs: 200, timestamp: Date.now(),
    };
  };
  const profile = await new MotionPhysicsEngine(bridge, captureService).extractMotionPhysics({
    action: 'none', sampleWindowMs: 250,
  });
  assert.equal(captures, 3);
  const temporal = profile.temporalEvidence!;
  assert.equal(temporal.clock, 'HOST_WALL_CLOCK_MS');
  assert.equal(temporal.requestedSampleWindowMs, 250);
  assert.equal(temporal.appliedSampleWindowMs, 250);
  assert.equal(temporal.observedSamplingDurationMs, profile.durationMs);
  assert.equal(temporal.settledState, 'NOT_VERIFIED');
  assert.equal(temporal.interaction, undefined);
  assert.deepEqual(temporal.captures.map(item => item.stage), ['BASELINE', 'INTERMEDIATE', 'LAST']);
  assert.equal(temporal.pixelDifferences.length, captures);
  assert.equal(temporal.captures[0].rawCaptureStartedOffsetMs, undefined);
  return profile;
}

test('motion timeline separates gesture dispatch, delayed capture and applied scheduling window', async () => {
  const buffer = frameBuffer();
  const bridge = { resolveActiveSerial: async () => 'timeline-device' } as unknown as AdbBridge;
  const captureService = new ScreenCaptureService(bridge);
  captureService.captureFrame = async () => {
    const captureStartedAt = Date.now();
    await new Promise(resolve => setTimeout(resolve, 5));
    const captureCompletedAt = Date.now();
    return {
      buffer, base64: '', width: 100, height: 100, scale: 1, orientation: 'portrait',
      aspectRatio: 1, byteLength: buffer.length, latencyMs: 200, timestamp: Date.now(),
      captureStartedAt, captureCompletedAt,
    };
  };
  let contacts = 0;
  const touch = {
    normalizePoint: async (x: number, y: number) => ({ x, y }),
    tap: async () => { contacts++; await new Promise(resolve => setTimeout(resolve, 5)); },
  } as unknown as import('../touch/touch-engine.js').TouchEngine;
  const profile = await new MotionPhysicsEngine(bridge, captureService, touch).extractMotionPhysics({
    action: 'tap', x: 50, y: 50, sampleWindowMs: 1,
  });
  const evidence = profile.temporalEvidence!;
  assert.equal(contacts, 1);
  assert.equal(evidence.requestedSampleWindowMs, 1);
  assert.equal(evidence.appliedSampleWindowMs, 250);
  assert.ok(evidence.observedSamplingDurationMs > evidence.appliedSampleWindowMs);
  assert.ok(evidence.interaction!.startedOffsetMs >= evidence.captures[0].responseCompletedOffsetMs);
  assert.ok(evidence.interaction!.completedOffsetMs >= evidence.interaction!.startedOffsetMs);
  assert.ok(evidence.captures[1].requestStartedOffsetMs >= evidence.interaction!.completedOffsetMs);
  for (const capture of evidence.captures) {
    assert.ok(capture.rawCaptureStartedOffsetMs! >= capture.requestStartedOffsetMs);
    assert.ok(capture.rawCaptureCompletedOffsetMs! >= capture.rawCaptureStartedOffsetMs!);
    assert.ok(capture.responseCompletedOffsetMs >= capture.rawCaptureCompletedOffsetMs!);
  }
  assert.equal(evidence.classification, 'NO_CHANGE_SAMPLED');
  assert.equal(evidence.settledState, 'NOT_VERIFIED');
});

test('motion engine rejects nonfinite sampling requests before device access', async () => {
  const engine = new MotionPhysicsEngine({} as AdbBridge);
  for (const sampleWindowMs of [NaN, Infinity, -Infinity]) {
    await assert.rejects(() => engine.extractMotionPhysics({ sampleWindowMs }), /must be finite/);
  }
});

test('motion trace preserves raw endpoint difference separately from inferred preset', async () => {
  const baseline = frameBuffer();
  const changed = PNG.sync.read(baseline);
  for (let index = 0; index < changed.data.length; index += 4) {
    changed.data[index] = 0;
    changed.data[index + 1] = 0;
    changed.data[index + 2] = 0;
  }
  const profile = await profileMotionFrames([baseline, baseline, PNG.sync.write(changed)]);
  assert.equal(profile.temporalEvidence?.classification, 'INFERRED_PRESET');
  assert.equal(profile.temporalEvidence?.progressNormalization, 'LAST_FRAME_DIFFERENCE');
  assert.deepEqual(profile.temporalEvidence?.pixelDifferences.map(item => item.changedPixelPercent), [0, 0, 100]);
});

for (const scenario of ['full', 'scaled', 'crop', 'deduplicated'] as const) {
  test(`capture response reports payload evidence without invented token costs (${scenario})`, async () => {
    const buffer = frameBuffer();
    const frame = {
      buffer, base64: buffer.toString('base64'), width: 100, height: 100,
      scale: scenario === 'scaled' ? 0.5 : 1,
      originalWidth: scenario === 'scaled' ? 200 : undefined,
      originalHeight: scenario === 'scaled' ? 200 : undefined,
      orientation: 'portrait', aspectRatio: 1, byteLength: buffer.length,
      latencyMs: 5, timestamp: 0,
    };
    const ctx = {
      bridge: {
        resolveActiveSerial: async () => 'capture-fixture',
        getFocusedApp: async () => ({ packageName: 'com.example.audit', activityName: 'Main' }),
      },
      resolveTargetPackage: () => 'com.example.audit',
      lastScreenVisualHash: new Map<string, { hash: string; timestamp: number }>(),
      captureService: {
        captureFrame: async () => frame,
        captureRegion: async () => ({
          ...frame, region: { x: 10, y: 20, width: 100, height: 100 },
          screenWidth: 1000, screenHeight: 2000,
        }),
      },
    } as unknown as ServerContext;
    const args = scenario === 'crop'
      ? { x: 10, y: 20, width: 100, height: 100 }
      : scenario === 'scaled' ? { scale: 0.5 } : {};
    if (scenario === 'deduplicated') {
      const first = await handleVisionTool(ctx, 'devgen_capture_screen', args);
      assert.ok(first?.content.some(item => item.type === 'image'));
    }
    const result = await handleVisionTool(ctx, 'devgen_capture_screen', args);
    assert.ok(result);
    assert.equal(result.content.filter(item => item.type === 'image').length,
      scenario === 'deduplicated' ? 0 : 1);
    const text = result.content.map(item => item.text ?? '').join('\n');
    if (scenario === 'deduplicated') assert.match(text, /payload omitted/i);
    else assert.match(text, /100x100/);
    assert.doesNotMatch(text, /\d[\d,.]*\s*(?:multimodal\s+)?tokens\b|\d[\d,.]*%[^\n]*token savings/i,
      'Image dimensions and payload deduplication do not measure client/model token costs');
  });
}

test('capture states a default resolution cap while an explicit resolution stays the caller choice', async () => {
  const buffer = frameBuffer();
  const seen: Array<{ scale?: number; maxDimension?: number }> = [];
  const frame = {
    buffer, base64: buffer.toString('base64'), width: 1440, height: 900, scale: 0.5,
    originalWidth: 2880, originalHeight: 1800,
    orientation: 'landscape', aspectRatio: 1.6, byteLength: buffer.length,
    latencyMs: 5, timestamp: 0,
  };
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'cap-fixture',
      getFocusedApp: async () => ({ packageName: 'com.example.audit', activityName: 'Main' }),
    },
    resolveTargetPackage: () => 'com.example.audit',
    lastScreenVisualHash: new Map<string, { hash: string; timestamp: number }>(),
    captureService: {
      captureFrame: async (options: { scale?: number; maxDimension?: number }) => { seen.push(options); return frame; },
      captureRegion: async () => ({
        ...frame, region: { x: 0, y: 0, width: 1, height: 1 }, screenWidth: 1, screenHeight: 1,
      }),
    },
  } as unknown as ServerContext;

  const uncapped = await handleVisionTool(ctx, 'devgen_capture_screen', {});
  await handleVisionTool(ctx, 'devgen_capture_screen', { scale: 1 });
  await handleVisionTool(ctx, 'devgen_capture_screen', { maxDimension: 4000 });

  assert.equal(seen[0]?.maxDimension, 1440,
    'A capture that states no resolution is capped so a high-density still is not multi-megabyte');
  assert.equal(seen[1]?.maxDimension, undefined, 'An explicit scale states the caller resolution and is never capped');
  assert.equal(seen[1]?.scale, 1, 'scale: 1 must reach the capture service as the caller wrote it');
  assert.equal(seen[2]?.maxDimension, 4000, 'An explicit maxDimension is used as given');

  assert.ok(uncapped);
  const text = uncapped.content.map(item => item.text ?? '').join('\n');
  assert.match(text, /Scaled from 2880x1800 to 1440x900/,
    'The applied default must be disclosed in the response rather than applied silently');
});

for (const scenario of ['unreadable-before', 'unreadable-after', 'dimension-change', 'unchanged'] as const) {
  test(`layout shift inspection does not certify stability from unavailable optical evidence (${scenario})`, async () => {
    const xml = '<hierarchy><node package="com.example.audit" class="android.view.View" bounds="[0,0][100,100]" /></hierarchy>';
    const context: ScreenContext = {
      xml, foregroundPackage: 'com.example.audit', treePackage: 'com.example.audit',
      foregroundActivity: 'MainActivity', consistent: true,
    };
    const invalid = Buffer.alloc(32, 0xff);
    const resized = new PNG({ width: 120, height: 100 });
    resized.data.fill(255);
    const frames = [
      scenario === 'unreadable-before' ? invalid : frameBuffer(),
      scenario === 'unreadable-after' ? invalid
        : scenario === 'dimension-change' ? PNG.sync.write(resized) : frameBuffer(),
    ];
    const bridge = {
      resolveActiveSerial: async () => 'layout-fixture',
      dumpUiHierarchy: async () => xml,
      readScreenContext: async () => context,
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    } as unknown as AdbBridge;
    const captureService = new ScreenCaptureService(bridge);
    let captures = 0;
    captureService.captureFrame = async () => {
      const buffer = frames[captures++];
      assert.ok(buffer, 'Layout inspection requires exactly two optical captures');
      return {
        buffer, base64: '', width: 100, height: 100, scale: 1,
        orientation: 'portrait', aspectRatio: 1, byteLength: buffer.length,
        latencyMs: 0, timestamp: Date.now(),
      };
    };
    const tracker = new MotionTracker(bridge, captureService);
    const ctx = {
      bridge, motionTracker: tracker,
      resolveTargetPackage: () => 'com.example.audit',
      getSettledFreshness: () => undefined,
    } as unknown as ServerContext;

    const result = await handleVisionTool(ctx, 'devgen_inspect_screen', {
      trackLayoutShift: true, sampleWindowMs: 50,
    });
    assert.ok(result);
    const text = result.content.map(item => item.text ?? '').join('\n');
    assert.equal(captures, 2);
    assert.match(text, /Layout Shift Radar:/);
    assert.doesNotMatch(text, /Screen layout is stable/);
    if (scenario === 'unchanged') {
      assert.doesNotMatch(text, /Could not measure layout shift/);
      assert.match(text, /No displacement meeting the detection thresholds/);
      assert.match(text, /Stability between observations is not verified/);
    } else {
      assert.match(text, /Could not measure layout shift: Optical layout-shift measurement unavailable/);
      const reason = scenario === 'dimension-change'
        ? 'frame dimensions differ (100x100 vs 120x100)'
        : `${scenario === 'unreadable-before' ? 'before' : 'after'} PNG could not be decoded`;
      assert.ok(text.includes(reason));
    }
  });
}

for (const invalidStage of ['baseline', 'intermediate', 'final'] as const) {
  test(`motion profiling rejects unreadable PNG evidence instead of reporting no change (${invalidStage})`, async () => {
    const valid = frameBuffer();
    const stages = ['baseline', 'intermediate', 'final'] as const;
    const frames = stages.map(stage => stage === invalidStage
      ? Buffer.alloc(32, 0xff)
      : valid);

    await assert.rejects(() => profileMotionFrames(frames),
      { message: `Motion profiling unavailable: ${invalidStage} PNG could not be decoded.` },
      'Unreadable frame evidence must not produce a motion classification');
  });
}

for (const transientChange of [false, true]) {
  test(`motion profiling retains intermediate evidence when endpoints match (transientChange=${transientChange})`, async () => {
    const baseline = frameBuffer();
    const changedPng = PNG.sync.read(baseline);
    for (let index = 0; index < changedPng.data.length; index += 4) {
      changedPng.data[index] = 0;
      changedPng.data[index + 1] = 0;
      changedPng.data[index + 2] = 0;
    }
    const intermediate = transientChange ? PNG.sync.write(changedPng) : baseline;
    const frames = [baseline, intermediate, baseline];
    const profile = await profileMotionFrames(frames);
    assert.equal(profile.sampledFrames, 1);
    if (transientChange) {
      assert.notEqual(profile.curveType, 'INSTANT',
        'Matching endpoints do not establish a static screen when an intermediate frame changed');
      assert.ok(profile.samplePoints.some(point => (point.pixelDeviation ?? 0) > 0),
        'The profile must retain the measured intermediate pixel change');
      assert.equal(profile.confidence, 0);
      assert.equal(profile.temporalEvidence?.classification, 'INDETERMINATE');
      assert.equal(profile.temporalEvidence?.progressNormalization, 'OBSERVED_PEAK');
      assert.equal(profile.cubicBezier, undefined);
      assert.equal(profile.dampingRatio, undefined);
      assert.equal(profile.stiffness, undefined);
      assert.match(profile.summary, /indeterminate/);
      assert.equal(profile.samplePoints.length, 3);
      assert.equal(profile.samplePoints[1].pixelDeviation, 100);
      assert.equal(profile.samplePoints[2].pixelDeviation, 0);
      for (const point of profile.samplePoints) assert.ok(Number.isFinite(point.progress));
    } else {
      assert.equal(profile.curveType, 'INSTANT');
      assert.ok(profile.samplePoints.every(point => (point.pixelDeviation ?? 0) === 0));
    }
  });
}

async function motionHandlerFixture(scenario: 'consistent' | 'inconsistent' | 'unsettled' = 'consistent') {
  const profile: MotionPhysicsProfile = {
    curveType: 'LINEAR', durationMs: 100, confidence: 0, sampledFrames: 1,
    sampleWindowMs: 250, overshootPercent: 0,
    summary: 'Synthetic motion reading without capture-window screen provenance',
    samplePoints: [
      { timestampMs: 0, progress: 0, pixelDeviation: 0 },
      { timestampMs: 50, progress: 0.5, pixelDeviation: 25 },
      { timestampMs: 100, progress: 1 },
    ],
  };
  const context: ScreenContext = {
    xml: node('Post screen'), foregroundPackage: 'com.example.audit',
    foregroundActivity: 'PostActivity',
    treePackage: scenario === 'inconsistent' ? 'com.example.other' : 'com.example.audit',
    consistent: scenario !== 'inconsistent', settled: scenario !== 'unsettled',
  };
  const writes: string[] = [];
  let extractions = 0;
  const ctx = {
    motionPhysicsEngine: {
      extractMotionPhysics: async () => {
        extractions++;
        return profile;
      },
    },
    bridge: {
      resolveActiveSerial: async () => 'motion-handler-fixture',
      readScreenContext: async () => context,
    },
  } as unknown as ServerContext;
  const result = await handleMotionTool(ctx, 'devgen_extract_motion_physics', { action: 'none' });
  assert.ok(result);
  assert.deepEqual(result.structuredContent?.evidenceBoundary, {
    evidenceKind: 'PIXEL_CHANGE_PROFILE_WITH_INFERRED_PRESETS', screenAssociation: 'NOT_VERIFIED',
    buildFreshness: 'NOT_VERIFIED', originalAnimationParameters: 'NOT_RECOVERED',
    finalFrameSettlement: 'NOT_VERIFIED', visualBehavioralParity: 'NOT_VERIFIED',
  });
  const text = result.content.find(item => item.type === 'text')?.text;
  assert.equal(typeof text, 'string');
  assert.equal(extractions, 1);
  return { text: text!, writes, profile, structuredContent: result.structuredContent };
}

test('motion handler labels changed-pixel percentage rather than displacement in pixels', async () => {
  const { text, structuredContent } = await motionHandlerFixture();
  const summary = (structuredContent as { samplePointsSummary?: string[] })?.samplePointsSummary ?? text.split('\n');
  const sample = summary.find(line => line.includes('50ms:'));
  assert.ok(sample);
  assert.match(sample, /(?:changed pixels|pixel difference|pixel deviation)[^\n]*25(?:\.0+)?%/i);
  assert.doesNotMatch(sample, /25(?:\.0+)?px/);
});

test('motion handler distinguishes missing deviation from measured zero', async () => {
  const { text, structuredContent } = await motionHandlerFixture();
  const summary = (structuredContent as { samplePointsSummary?: string[] })?.samplePointsSummary ?? text.split('\n');
  const missing = summary.find(line => line.includes('100ms:'));
  const measuredZero = summary.find(line => /(?:^|\s|•\s*)0ms:/.test(line));
  assert.ok(missing);
  assert.ok(measuredZero);
  assert.match(missing, /unavailable|not measured|unknown/i);
  assert.doesNotMatch(measuredZero, /unavailable|not measured|unknown/i);
  assert.match(measuredZero, /0(?:\.0+)?%/);
});

for (const scenario of ['inconsistent', 'unsettled', 'consistent'] as const) {
  test(`motion handler does not persist unverified screen association (${scenario})`, async () => {
    const { text, writes } = await motionHandlerFixture(scenario);
    assert.deepEqual(writes, [], scenario === 'consistent'
      ? 'A consistent post-read alone does not establish capture-window screen provenance'
      : 'Unconfirmed post-context must not persist state');
    assert.match(text, /(?:screen|association|provenance)[^\n]*(?:unconfirmed|unverified|unavailable|not verified)/i);
  });
}

test('motion handler retains returned measurements when screen provenance is absent', async () => {
  const { text, profile } = await motionHandlerFixture();
  assert.ok(text.includes(profile.summary));
  assert.match(text, /Confidence: 0% \(insufficient temporal evidence: 1 sampled frame; requested 250ms, applied 250ms\)/);
  for (const timestamp of [0, 50, 100]) assert.ok(text.includes(`${timestamp}ms:`));
  assert.equal(profile.samplePoints[1].pixelDeviation, 25);
  assert.equal(profile.samplePoints[2].pixelDeviation, undefined);
});

test('motion engine reports zero confidence and insufficient evidence when only one static frame is sampled', async () => {
  const baseline = frameBuffer();
  const profile = await profileMotionFrames([baseline, baseline, baseline]);
  assert.equal(profile.sampledFrames, 1);
  assert.equal(profile.curveType, 'INSTANT');
  assert.equal(profile.confidence, 0);
  assert.match(profile.summary, /measurable \(insufficient temporal evidence: 1 sampled frame\)\./);
  assert.match(profile.summary, /elapsed/);
});

test('motion handler distinguishes requested, applied, and actual elapsed durations across 0, 1, and 3 frames', async () => {
  const cases = [
    { sampledFrames: 0, confidence: 0, expected: /Confidence: 0% \(insufficient temporal evidence: 0 sampled frames; requested 400ms, applied 400ms, actual elapsed 1573ms\)/ },
    { sampledFrames: 1, confidence: 0.55, expected: /Confidence: 0% \(insufficient temporal evidence: 1 sampled frame; requested 400ms, applied 400ms, actual elapsed 1573ms\)/ },
    { sampledFrames: 3, confidence: 0.85, expected: /Confidence: 85% derived from 3 sampled frames \(requested 400ms, applied 400ms, actual elapsed 1573ms\)/ },
  ] as const;

  for (const c of cases) {
    const profile: MotionPhysicsProfile = {
      curveType: 'INSTANT',
      durationMs: 1573,
      confidence: c.confidence,
      sampledFrames: c.sampledFrames,
      sampleWindowMs: 400,
      overshootPercent: 0,
      summary: 'Synthetic profile',
      samplePoints: [{ timestampMs: 0, progress: 0, pixelDeviation: 0 }],
      temporalEvidence: {
        clock: 'HOST_WALL_CLOCK_MS',
        originAt: 0,
        requestedSampleWindowMs: 400,
        appliedSampleWindowMs: 400,
        samplingStartedOffsetMs: 0,
        observedSamplingDurationMs: 1573,
        action: 'none',
        captures: [],
        pixelDifferences: [],
        progressNormalization: 'OBSERVED_PEAK',
        classification: 'NO_CHANGE_SAMPLED',
        settledState: 'NOT_VERIFIED',
        limitations: [],
      },
    };
    const ctx = {
      motionPhysicsEngine: { extractMotionPhysics: async () => profile },
      bridge: { resolveActiveSerial: async () => 'duration-fixture' },
    } as unknown as ServerContext;
    const result = await handleMotionTool(ctx, 'devgen_lite_extract_motion_physics', { action: 'none', sampleWindowMs: 400 });
    assert.ok(result);
    const text = result.content.find(item => item.type === 'text')?.text ?? '';
    assert.match(text, c.expected);
  }
});

test('motion engine assigns positive confidence when multiple intermediate frames provide evidence', async () => {
  const baseline = frameBuffer();
  const bridge = { resolveActiveSerial: async () => 'multi-frame-fixture' } as unknown as AdbBridge;
  const captureService = new ScreenCaptureService(bridge);
  captureService.captureFrame = async () => ({
    buffer: baseline, base64: '', width: 100, height: 100, scale: 1,
    orientation: 'portrait', aspectRatio: 1, byteLength: baseline.length,
    latencyMs: 25, timestamp: Date.now(),
  });
  const profile = await new MotionPhysicsEngine(bridge, captureService).extractMotionPhysics({
    action: 'none', sampleWindowMs: 250,
  });
  assert.ok(profile.sampledFrames >= 2, `Expected multiple intermediate frames, got ${profile.sampledFrames}`);
  assert.ok(profile.confidence > 0, `Expected positive confidence with ${profile.sampledFrames} frames, got ${profile.confidence}`);
  assert.doesNotMatch(profile.summary, /insufficient temporal evidence/);
});

