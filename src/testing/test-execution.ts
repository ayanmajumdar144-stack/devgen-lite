import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleTouchTool } from '../mcp/handlers/touch-handlers.js';
import { handleVisionTool } from '../mcp/handlers/vision-handlers.js';
import { UiNodeFinder } from '../touch/ui-node-finder.js';
import { TouchEngine } from '../touch/touch-engine.js';
import type { AdbBridge } from '../device/adb-bridge.js';
import { handleTelemetryTool } from '../mcp/handlers/telemetry-handlers.js';
import { describeContactSettle, describePostObservation, settlePayloadFields } from '../mcp/handlers/handler-context.js';
import type { ContactObservation, ServerContext } from '../mcp/handlers/handler-context.js';
import type { ScreenContext } from '../types/device.js';

const pkg = 'com.example.execution';

test('UiNodeFinder.getDiagnosticHint provides scrollable container hints for off-screen targets', async () => {
  const xmlWithScroll = `<hierarchy rotation="0">
    <node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node class="android.widget.ScrollView" scrollable="true" bounds="[0,200][1080,2200]">
        <node class="android.widget.TextView" text="Item 1" bounds="[0,200][1080,400]"/>
      </node>
    </node>
  </hierarchy>`;
  const hint = UiNodeFinder.getDiagnosticHint(xmlWithScroll);
  assert.match(hint, /Diagnostic Hint: Screen has 1 scrollable container/);
  assert.match(hint, /ScrollView/);
  assert.match(hint, /devgen_lite_dispatch_gesture { direction: 'down' }/);

  const xmlWithoutScroll = `<hierarchy rotation="0"><node class="android.widget.FrameLayout" bounds="[0,0][1080,2400]"/></hierarchy>`;
  assert.equal(UiNodeFinder.getDiagnosticHint(xmlWithoutScroll), '');
});

test('text input takes a change baseline without paying for a second settle watch', async () => {
  const requireSettledReads: Array<boolean | undefined> = [];
  const ctx = {
    bridge: { resolveActiveSerial: async () => 'input-baseline' },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async (_serial: string, _pkg?: string, requireSettled?: boolean) => {
      requireSettledReads.push(requireSettled);
      return {
        xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg,
        foregroundActivity: 'Main', consistent: true,
      };
    },
    invalidateSettledFreshness: () => { },
    touchEngine: {
      inputText: async () => ({ success: true, durationMs: 1, details: 'Typed "hello"' }),
    },
    observeContactOutcome: async () => ({
      settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null,
    }),
  } as unknown as ServerContext;

  await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'text', text: 'hello', autoFocus: false });

  assert.deepEqual(requireSettledReads, [false],
    'A change baseline must be a plain read; a settled baseline repeats the post-input settle watch');
});

test('handleTouchTool devgen_dispatch_gesture supports action: scroll and coordinate swipe aliases', async () => {
  let swipedCoords: { x1: number; y1: number; x2: number; y2: number } | undefined;
  let flickDir: string | undefined;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
      readScreenContext: async () => ({
        xml: '<hierarchy/>',
        foregroundPackage: pkg,
        foregroundActivity: 'Main',
        consistent: true,
        settled: true,
      }),
    },
    resolveTargetPackage: () => pkg,
    invalidateSettledFreshness: () => { },
    readInteractionSource: async () => undefined,
    observeContactOutcome: async () => ({
      settleNote: '',
      driftAlert: '',
      postObservation: 'READ (hierarchy only; not intended outcome verification)',
    }),
    checkInteractionHealth: async () => '',
    touchEngine: {
      flick: async (direction: string) => {
        flickDir = direction;
        return { success: true, durationMs: 50, details: `Flicked ${direction}` };
      },
      swipe: async (x1: number, y1: number, x2: number, y2: number) => {
        swipedCoords = { x1, y1, x2, y2 };
        return { success: true, durationMs: 100, details: `Swiped ${x1},${y1} -> ${x2},${y2}` };
      },
    },
  } as unknown as ServerContext;

  // 1. action: 'scroll' with directional fallback to 'down'
  const scrollRes = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'scroll' });
  assert.ok(scrollRes);
  assert.equal(flickDir, 'down');

  // 2. action: 'swipe' with x, y, x2, y2 coordinate mapping
  const swipeRes = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', {
    action: 'swipe',
    x: 500,
    y: 1200,
    x2: 500,
    y2: 400,
  });
  assert.ok(swipeRes);
  assert.deepEqual(swipedCoords, { x1: 500, y1: 1200, x2: 500, y2: 400 });
});

test('UiNodeFinder.getCompactInspection and devgen_inspect_screen expose resourceIdSuffix', async () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Log In" resource-id="${pkg}:id/btn_login" bounds="[100,100][400,200]" clickable="true"/>
      <node package="${pkg}" class="android.widget.EditText" text="" resource-id="${pkg}:id/input_user" bounds="[100,300][400,400]"/>
    </node>
  </hierarchy>`;

  const inspection = UiNodeFinder.getCompactInspection(xml, pkg);
  assert.equal(inspection.clickables.length, 1);
  assert.equal(inspection.clickables[0].label, 'Log In');
  assert.equal(inspection.clickables[0].resourceIdSuffix, 'btn_login');

  assert.equal(inspection.inputs.length, 1);
  assert.equal(inspection.inputs[0].resourceIdSuffix, 'input_user');

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-inspect',
      readScreenContext: async () => ({
        xml,
        foregroundPackage: pkg,
        foregroundActivity: 'LoginActivity',
        treePackage: pkg,
        consistent: true,
        settled: true,
      }),
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    },
    resolveTargetPackage: () => pkg,
    getSettledFreshness: () => undefined,
  } as unknown as ServerContext;

  const result = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', {});
  assert.ok(result);
  const text = result.content.find(item => item.type === 'text')?.text || '';
  const evidence = result.structuredContent as unknown as {
    measurements: {
      hierarchyDerived: {
        data: {
          inspection: {
            clickables: Array<{ resourceIdSuffix?: string }>;
            inputs: Array<{ resourceIdSuffix?: string }>;
          };
        };
      };
    };
  };
  const parsed = evidence.measurements.hierarchyDerived.data.inspection;
  assert.equal(parsed.clickables[0].resourceIdSuffix, 'btn_login');
  assert.equal(parsed.inputs[0].resourceIdSuffix, 'input_user');
  assert.ok(text.includes('btn_login'));
  assert.ok(text.includes('input_user'));
});

test('inspection and label resolution preserve non-ASCII labels without CP1252 artifacts', async () => {
  // Bengali "বন্ধ করুন" written as escapes so this fixture never depends on file encoding.
  const label = '\u09AC\u09A8\u09CD\u09A7 \u0995\u09B0\u09C1\u09A8';
  const xml = `<hierarchy><node package="${pkg}" class="android.widget.Button" text="${label}" clickable="true" bounds="[100,100][400,200]"/></hierarchy>`;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-bengali',
      readScreenContext: async () => ({
        xml, foregroundPackage: pkg, foregroundActivity: 'MainActivity', treePackage: pkg, consistent: true,
      }),
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    },
    resolveTargetPackage: () => pkg,
    getSettledFreshness: () => undefined,
  } as unknown as ServerContext;

  const result = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', {});
  assert.ok(result);
  const text = result.content.find(item => item.type === 'text')?.text || '';
  assert.ok(text.includes(label), 'A non-ASCII label must survive inspection unchanged');
  assert.equal(/[\u00c0-\u00ff][\u00a0-\u00bf]/.test(text), false,
    'Inspection output must not carry CP1252-mangled label bytes');

  const target = UiNodeFinder.resolveTapTarget(xml, { packageName: pkg }, label);
  assert.equal(target?.text, label, 'A non-ASCII target label must resolve against the same tree');
});

test('handleVisionTool devgen_capture_screen unpacks crop object', async () => {
  let capturedRegion: { x: number; y: number; width: number; height: number } | undefined;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-crop',
      getFocusedApp: async () => ({ packageName: pkg, activityName: 'Main' }),
    },
    resolveTargetPackage: () => pkg,
    captureService: {
      captureRegion: async (options: { x: number; y: number; width: number; height: number }) => {
        capturedRegion = options;
        return {
          base64: 'fake-png',
          width: options.width,
          height: options.height,
          byteLength: 100,
          latencyMs: 10,
          region: { x: options.x, y: options.y },
        };
      },
    },
  } as unknown as ServerContext;

  const res = await handleVisionTool(ctx, 'devgen_lite_capture_screen', {
    crop: { x: 50, y: 100, width: 200, height: 150 },
  });
  assert.ok(res);
  assert.deepEqual(capturedRegion, { x: 50, y: 100, width: 200, height: 150, serial: 'mock-crop' });
});

test('handleVisionTool devgen_wait_for_change accepts timeoutMs alias', async () => {
  let passedWaitMs: number | undefined;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-wait',
      dumpUiHierarchy: async () => '<hierarchy/>',
      waitForScreenSettled: async (_serial: string, initialXml: string, maxWaitMs: number) => {
        passedWaitMs = maxWaitMs;
        return {
          settled: true,
          transitionOccurred: false,
          settleLatencyMs: 50,
          settleEvidence: 'CONSECUTIVE_DUMPS_AGREED',
          settledXml: initialXml,
        };
      },
    },
  } as unknown as ServerContext;

  const res = await handleVisionTool(ctx, 'devgen_lite_wait_for_change', { timeoutMs: 2500 });
  assert.ok(res);
  assert.equal(passedWaitMs, 2500);
  assert.equal((res.structuredContent as { settleEvidence?: string }).settleEvidence, 'CONSECUTIVE_DUMPS_AGREED',
    'The wait tool reports how the settle verdict was reached');
  const textContent = res.content.find((item) => item.type === 'text')?.text || '';
  assert.match(textContent, /Screen Static/);
  assert.doesNotMatch(textContent, /^\{.*\}$/);
});

test('handleTelemetryTool devgen_get_app_telemetry accepts targetPackage alias', async () => {
  let queriedPkg: string | undefined;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-telemetry',
    },
    resolveTargetPackage: (pkg: unknown) => pkg as string | undefined,
    telemetryService: {
      collectTelemetry: async (pkg?: string) => {
        queriedPkg = pkg;
        return {
          packageName: pkg || 'unknown',
          deviceModel: 'TestModel',
          ramMb: 128,
          cpuPercent: 5,
          totalFrames: 100,
          jankyFrames: 2,
          jankPercent: 2,
          warnings: [],
        };
      },
    },
  } as unknown as ServerContext;

  const res = await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.telemetry',
  });
  assert.ok(res);
  assert.equal(queriedPkg, 'com.example.telemetry');
});

test('launch iteration requests reach the benchmark engine unclamped', async () => {
  let requested: number | undefined;
  const ctx = {
    bridge: { resolveActiveSerial: async () => 'mock-telemetry' },
    resolveTargetPackage: (pkg: unknown) => pkg as string | undefined,
    telemetryService: {
      collectTelemetry: async (pkg?: string) => ({
        packageName: pkg || 'unknown', deviceModel: 'TestModel', ramMb: 128, cpuPercent: 5,
        totalFrames: 100, jankyFrames: 2, jankPercent: 2, warnings: [],
      }),
    },
    launchSpeedometer: {
      benchmark: async (options: { iterations?: number }) => {
        requested = options.iterations;
        return { coldStartMs: 100, warmStartMs: 50, activity: 'MainActivity' };
      },
    },
  } as unknown as ServerContext;

  await handleTelemetryTool(ctx, 'devgen_lite_get_app_telemetry', {
    targetPackage: 'com.example.telemetry', measureLaunchSpeed: true, iterations: 9,
  });
  assert.equal(requested, 9, 'The benchmark owns the accepted range, so the handler must not clamp it');
});

test('handleTouchTool devgen_dispatch_gesture action text auto-focuses target when coordinates or selectors are passed', async () => {
  const tappedCoords: Array<{ x: number; y: number }> = [];
  let typedText: string | undefined;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
      readScreenContext: async () => ({
        xml: `<hierarchy><node package="${pkg}" class="android.widget.EditText" text="Enter Name" resource-id="${pkg}:id/input_name" bounds="[100,200][300,260]"/></hierarchy>`,
        foregroundPackage: pkg,
        foregroundActivity: 'Main',
        treePackage: pkg,
        consistent: true,
      }),
    },
    resolveTargetPackage: (p: unknown) => p as string | undefined,
    readInteractionSource: async () => ({
      xml: `<hierarchy><node package="${pkg}" class="android.widget.EditText" text="Enter Name" resource-id="${pkg}:id/input_name" bounds="[100,200][300,260]"/></hierarchy>`,
      foregroundPackage: pkg,
      foregroundActivity: 'Main',
      treePackage: pkg,
      consistent: true,
    }),
    invalidateSettledFreshness: () => { },
    observeContactOutcome: async () => ({ settleNote: '', driftAlert: '', outcome: 'SETTLED' }),
    checkInteractionHealth: async () => '',
    touchEngine: {
      tap: async (x: number, y: number) => {
        tappedCoords.push({ x, y });
        return { success: true, target: { x, y }, durationMs: 50, action: 'tap', details: 'tap' };
      },
      clearFocusedInput: async () => 'cleared',
      inputText: async (text: string) => {
        typedText = text;
        return { success: true, action: 'input_text', details: 'Typed', durationMs: 100 };
      },
    },
  } as unknown as ServerContext;

  // 1. With explicit coordinates
  const res1 = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', {
    action: 'text',
    text: 'Test Coordinate Input',
    x: 150,
    y: 250,
  });
  assert.ok(res1);
  assert.equal(typedText, 'Test Coordinate Input');
  assert.equal(tappedCoords.length, 1);
  assert.deepEqual(tappedCoords[0], { x: 150, y: 250 });

  // 2. With targetLabel selector
  const res2 = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', {
    action: 'text',
    text: 'Test Selector Input',
    targetLabel: 'Enter Name',
  });
  assert.ok(res2);
  assert.equal(typedText, 'Test Selector Input');
  assert.equal(tappedCoords.length, 2);
  assert.deepEqual(tappedCoords[1], { x: 200, y: 230 });

  // 3. Without target coordinates or selectors (direct input to already-focused field)
  const res3 = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', {
    action: 'text',
    text: 'Test Direct Input',
  });
  assert.ok(res3);
  assert.equal(typedText, 'Test Direct Input');
  assert.equal(tappedCoords.length, 2); // No extra tap dispatched
});

test('UiNodeFinder.resolveTapTarget formats rich collision details on ambiguity', () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.TextView" text="Save" bounds="[10,10][100,50]"/>
      <node package="${pkg}" class="android.widget.Button" text="Save" resource-id="${pkg}:id/btn_save" bounds="[10,60][100,100]"/>
    </node>
  </hierarchy>`;

  assert.throws(
    () => UiNodeFinder.resolveTapTarget(xml, {}, 'Save'),
    /Ambiguous tap selector: 2 live elements match/
  );
  try {
    UiNodeFinder.resolveTapTarget(xml, {}, 'Save');
    assert.fail('Should have thrown');
  } catch (err) {
    const msg = (err as Error).message;
    assert.ok(msg.includes('at (55, 30)'));
    assert.ok(msg.includes('at (55, 80)'));
    assert.ok(msg.includes('[#btn_save]'));
  }
});

test('TouchEngine.tapElement rejects ambiguous selectors explicitly instead of falling back to heuristics', async () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Cancel" bounds="[10,10][100,50]"/>
      <node package="${pkg}" class="android.widget.Button" text="Cancel" bounds="[10,60][100,100]"/>
    </node>
  </hierarchy>`;
  const bridge = {
    ensureSerial: async () => 'mock-serial',
    resolveActiveSerial: async () => 'mock-serial',
    dumpUiHierarchy: async () => xml,
  } as unknown as AdbBridge;
  const engine = new TouchEngine(bridge);
  await assert.rejects(
    () => engine.tapElement({ text: 'Cancel' }, 65, 'mock-serial', xml),
    /Ambiguous tap selector: 2 live elements match/
  );
});

test('UiNodeFinder.resolveTapTarget disambiguates clickable button wrapping passive label', () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.view.View" content-desc="Memo Desk" clickable="true" bounds="[100,100][300,200]">
        <node package="${pkg}" class="android.widget.TextView" text="Memo Desk" bounds="[120,120][280,180]"/>
      </node>
    </node>
  </hierarchy>`;

  const target = UiNodeFinder.resolveTapTarget(xml, {}, 'Memo Desk');
  assert.ok(target);
  assert.equal(target.className, 'android.view.View');
  assert.equal(target.clickable, true);
});

test('UiNodeFinder.resolveTapTarget matches Unicode ellipsis, smart quotes, and typographical characters', () => {
  const xml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="খুঁজুন…" bounds="[10,10][200,60]" clickable="true"/>
      <node package="${pkg}" class="android.widget.Button" text="“Submit Now”" bounds="[10,80][200,130]" clickable="true"/>
      <node package="${pkg}" class="android.widget.Button" text="Save — Later" bounds="[10,150][200,200]" clickable="true"/>
    </node>
  </hierarchy>`;

  // 1. Unicode ellipsis U+2026 matched via ASCII three dots
  const target1 = UiNodeFinder.resolveTapTarget(xml, {}, 'খুঁজুন...');
  assert.ok(target1);
  assert.equal(target1.center.x, 105);

  // 2. Unicode ellipsis matched via stripped base text
  const target2 = UiNodeFinder.resolveTapTarget(xml, {}, 'খুঁজুন');
  assert.ok(target2);
  assert.equal(target2.center.x, 105);

  // 3. Typographical curly double quotes matched via standard ASCII quotes
  const target3 = UiNodeFinder.resolveTapTarget(xml, {}, '"Submit Now"');
  assert.ok(target3);
  assert.equal(target3.center.y, 105);

  // 4. Typographical em-dash matched via standard ASCII hyphen
  const target4 = UiNodeFinder.resolveTapTarget(xml, {}, 'Save - Later');
  assert.ok(target4);
  assert.equal(target4.center.y, 175);
});

test('handleVisionTool devgen_inspect_screen supports allTexts flag', async () => {
  const texts = Array.from({ length: 30 }, (_, i) => `<node text="Item ${i}" bounds="[0,${i * 10}][100,${i * 10 + 10}]"/>`).join('');
  const xml = `<hierarchy><node package="${pkg}" class="android.view.View" bounds="[0,0][1000,1000]">${texts}</node></hierarchy>`;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-inspect',
      readScreenContext: async () => ({
        xml,
        foregroundPackage: pkg,
        foregroundActivity: 'MainActivity',
        treePackage: pkg,
        consistent: true,
      }),
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    },
    resolveTargetPackage: (p: unknown) => p as string | undefined,
    getSettledFreshness: () => undefined,
  } as unknown as ServerContext;

  const resTruncated = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', {});
  assert.ok(resTruncated);
  const truncatedText = resTruncated.content.find(item => item.type === 'text')?.text || '';
  assert.ok(truncatedText.includes('more visible texts'));

  const resAll = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', { allTexts: true });
  assert.ok(resAll);
  const allText = resAll.content.find(item => item.type === 'text')?.text || '';
  assert.ok(!allText.includes('more visible texts'));
  assert.ok(allText.includes('Item 29'));
});

test('handleVisionTool devgen_inspect_screen supports verbose flag for clickables and texts', async () => {
  const buttons = Array.from({ length: 30 }, (_, i) => `<node text="Button ${i}" clickable="true" bounds="[0,${i * 10}][100,${i * 10 + 10}]"/>`).join('');
  const xml = `<hierarchy><node package="${pkg}" class="android.view.View" bounds="[0,0][1000,1000]">${buttons}</node></hierarchy>`;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-inspect',
      readScreenContext: async () => ({
        xml,
        foregroundPackage: pkg,
        foregroundActivity: 'MainActivity',
        treePackage: pkg,
        consistent: true,
      }),
      getKeyboardState: async () => ({ isKeyboardOpen: false }),
    },
    resolveTargetPackage: (p: unknown) => p as string | undefined,
    getSettledFreshness: () => undefined,
  } as unknown as ServerContext;

  const resCapped = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', {});
  assert.ok(resCapped);
  const cappedText = resCapped.content.find(item => item.type === 'text')?.text || '';
  assert.ok(cappedText.includes('showing 25 of 30'));

  const resVerbose = await handleVisionTool(ctx, 'devgen_lite_inspect_screen', { verbose: true });
  assert.ok(resVerbose);
  const verboseText = resVerbose.content.find(item => item.type === 'text')?.text || '';
  assert.ok(!verboseText.includes('showing 25 of 30'));
  assert.ok(verboseText.includes('Button 29'));
});

test('handleTouchTool devgen_lite_dispatch_gesture pipelines next-state elements into action response', async () => {
  const nextXml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.Button" text="Next Button" clickable="true" bounds="[100,100][300,200]"/>
    </node>
  </hierarchy>`;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
    },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => ({
      xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg,
      foregroundActivity: 'Main', consistent: true,
    }),
    invalidateSettledFreshness: () => { },
    touchEngine: {
      tap: async () => ({ success: true, durationMs: 50, target: { x: 100, y: 100 } }),
    },
    observeContactOutcome: async () => ({
      settleNote: '\n• ⚡ State Mutation: ✅ Layout Mutated (Settled in 120ms)',
      postReadProblem: '',
      driftAlert: '',
      anomaly: null,
      postContext: {
        xml: nextXml,
        treePackage: pkg,
        foregroundPackage: pkg,
        foregroundActivity: 'NextActivity',
        consistent: true,
        settled: true,
        settleEvidence: 'CONSECUTIVE_DUMPS_AGREED',
      },
    }),
  } as unknown as ServerContext;

  const res = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'tap', x: 100, y: 100 });
  assert.ok(res);
  const text = res.content.find((item) => item.type === 'text')?.text || '';
  assert.match(text, /📱 Next Screen Elements/);
  assert.match(text, /Next Button/);
  const payload = res.structuredContent as { settleEvidence?: string };
  assert.equal(payload.settleEvidence, 'CONSECUTIVE_DUMPS_AGREED',
    'The settle verdict rides in the payload as a field, not only inside the prose note');
});

test('a settled contact response is self-sufficient as the terminal read and discloses its own window', async () => {
  const formXml = `<hierarchy rotation="0">
    <node package="${pkg}" class="android.widget.FrameLayout" bounds="[0,0][1080,2400]">
      <node package="${pkg}" class="android.widget.TextView" text="Create Subjects" bounds="[40,300][600,360]"/>
      <node package="${pkg}" class="android.widget.EditText" clickable="true" bounds="[40,420][1040,520]"/>
      <node package="${pkg}" class="android.widget.Button" text="+ Add Subject" clickable="false" enabled="false" bounds="[40,1320][1040,1440]"/>
      <node package="${pkg}" class="android.widget.Button" text="Create 1 Subject" clickable="true" bounds="[40,1480][1040,1600]"/>
    </node>
  </hierarchy>`;

  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
    },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => ({
      xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg,
      foregroundActivity: 'Main', consistent: true,
    }),
    invalidateSettledFreshness: () => { },
    touchEngine: {
      tap: async () => ({ success: true, durationMs: 50, target: { x: 100, y: 100 } }),
    },
    observeContactOutcome: async () => ({
      settleNote: '\n• ⚡ State Mutation: ✅ Layout Mutated (Settled in 400ms, single change after 400ms, stability not proven)',
      postReadProblem: '',
      driftAlert: '',
      anomaly: null,
      postContext: {
        xml: formXml,
        treePackage: pkg,
        foregroundPackage: pkg,
        foregroundActivity: 'CreateSubjectsDialog',
        consistent: true,
        settled: true,
        settleEvidence: 'SINGLE_CHANGE_AFTER_400MS',
      },
    }),
  } as unknown as ServerContext;

  const res = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'tap', x: 100, y: 100 });
  assert.ok(res);
  const text = res.content.find((item) => item.type === 'text')?.text || '';
  const payload = res.structuredContent as { postObservation?: string; settleNote?: string; settleEvidence?: string };

  // The contact returns its own live terminal read, which is why no follow-up inspection is owed.
  assert.equal(payload.postObservation, 'READ (hierarchy only; not intended outcome verification)',
    'A settled contact must deliver a live terminal read verdict instead of forcing a second inspection');
  assert.equal(payload.settleEvidence, 'SINGLE_CHANGE_AFTER_400MS');
  assert.match(payload.settleNote ?? '', /Layout Mutated/);

  // The delivered window states its own size, so the "outside the delivered window" carve-out stays checkable.
  assert.match(text, /📱 Next Screen Elements \(1 clickables, 1 inputs\)/);
  assert.match(text, /- \[Input\] "Text Field" \(540, 470\)/,
    'The form input must arrive with coordinates so text entry precedes control discovery');
  assert.match(text, /1\. "Create 1 Subject" \(540, 1540\)/,
    'The activated control must arrive in the same response that follows the text entry');

  // A disabled control stays in the visible text list while being absent from the clickable list.
  const compact = UiNodeFinder.getCompactInspection(formXml, pkg);
  assert.ok(compact.texts.includes('+ Add Subject'),
    'A disabled control must remain visible in the text list rather than disappearing from the screen report');
  assert.equal(compact.clickables.some((entry) => entry.label === '+ Add Subject'), false,
    'A disabled control must not be reported as a clickable contact target');
  assert.equal(compact.totalClickables, 1);
});

test('handleTouchTool devgen_lite_dispatch_gesture action text with submit sends ENTER keyevent', async () => {
  const executedShells: string[] = [];
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
      executeShell: async (_serial: string, cmd: string) => {
        executedShells.push(cmd);
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => ({
      xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg,
      foregroundActivity: 'Main', consistent: true,
    }),
    invalidateSettledFreshness: () => { },
    touchEngine: {
      inputText: async () => ({ success: true, durationMs: 10, details: 'Typed "query"' }),
    },
    observeContactOutcome: async () => ({
      settleNote: '',
      postReadProblem: '',
      driftAlert: '',
      anomaly: null,
    }),
  } as unknown as ServerContext;

  const res = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'text', text: 'query', submit: true, autoFocus: false });
  assert.ok(res);
  const text = res.content.find((item) => item.type === 'text')?.text || '';
  assert.match(text, /Auto-Submit: Dispatched ENTER \(keyevent 66\)/);
  assert.ok(executedShells.includes('input keyevent 66'), 'Must dispatch keyevent 66 when submit: true is specified');
});

test('handleTouchTool devgen_lite_dispatch_gesture infers action text when text is provided with targetLabel', async () => {
  let typed = false;
  const ctx = {
    bridge: {
      resolveActiveSerial: async () => 'mock-serial',
      executeShell: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => ({
      xml: `<hierarchy><node package="${pkg}" text="Search" class="android.widget.EditText" clickable="true" bounds="[0,0][100,100]"/></hierarchy>`,
      treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: true,
    }),
    invalidateSettledFreshness: () => { },
    touchEngine: {
      tapCoordinates: async () => ({ success: true, durationMs: 10, details: 'Tapped' }),
      clearFocusedInput: async () => ({ success: true, durationMs: 10, details: 'Cleared' }),
      inputText: async () => { typed = true; return { success: true, durationMs: 10, details: 'Typed' }; },
    },
    observeContactOutcome: async () => ({
      settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null,
    }),
  } as unknown as ServerContext;

  const res = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { targetLabel: 'Search', text: 'cat', autoFocus: false });
  assert.ok(res);
  assert.equal(typed, true, 'Must infer action text and call inputText when text is provided');
});

test('post-action observation verdicts use the documented vocabulary', () => {
  const postContext: ScreenContext = {
    xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main',
    consistent: true, settled: true,
  };
  const base: ContactObservation = {
    postContext, settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null,
  };

  assert.equal(describePostObservation(base, pkg), 'READ (hierarchy only; not intended outcome verification)');
  assert.equal(describePostObservation({ ...base, postContext: undefined }), 'UNAVAILABLE');
  assert.equal(describePostObservation({ ...base, postContext: { ...postContext, settled: false } }, pkg), 'UNCONFIRMED');
  assert.equal(describePostObservation({ ...base, postContext: { ...postContext, consistent: false } }, pkg), 'UNCONFIRMED');
  assert.equal(describePostObservation({ ...base, postReadProblem: 'tree and window disagreed' }, pkg), 'UNCONFIRMED');
  assert.equal(describePostObservation(base, 'com.other.app'), 'UNCONFIRMED');
  assert.doesNotMatch(describePostObservation(base, pkg), /MUTATED/);
});

test('settle notes name the observation that ended the watch', () => {
  const context: ScreenContext = {
    xml: '<hierarchy/>', treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main',
    consistent: true, settled: true, settleLatencyMs: 571, transitionOccurred: true,
    settleEvidence: 'SINGLE_CHANGE_AFTER_400MS',
  };

  assert.match(describeContactSettle(context),
    /Layout Mutated \(Settled in 571ms, single change after 400ms, stability not proven\)/);
  assert.match(describeContactSettle({ ...context, settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' }),
    /Layout Mutated \(Settled in 571ms, two dumps agreed\)/);
  assert.match(describeContactSettle({ ...context, transitionOccurred: false, settleEvidence: 'BASELINE_MATCHED_IMMEDIATELY' }),
    /No Layout Change Detected \(Settled in 571ms, baseline matched on first observation\)/);
  assert.match(describeContactSettle({ ...context, settled: false, settleEvidence: 'BUDGET_EXHAUSTED' }),
    /Screen still settling \(571ms elapsed, budget exhausted\)/);
  assert.doesNotMatch(describeContactSettle({ ...context, settleEvidence: undefined }),
    /budget exhausted|two dumps agreed|stability not proven/,
    'A note without settle evidence keeps its original wording');
});

test('settle payload fields expose the verdict without prose parsing', () => {
  assert.deepEqual(settlePayloadFields({ settleNote: 'note', settleEvidence: 'BUDGET_EXHAUSTED' }),
    { settleNote: 'note', settleEvidence: 'BUDGET_EXHAUSTED' });
  assert.deepEqual(settlePayloadFields({ settleNote: '' }),
    { settleNote: undefined, settleEvidence: undefined },
    'A contact without settle evidence reports neither field');
});
