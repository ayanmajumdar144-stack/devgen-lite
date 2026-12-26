import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as util from 'node:util';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  AdbBridge,
  SHELL_V2_UNAVAILABLE_MESSAGE,
  buildShellV2StdinArgs,
  createAbortError,
  executeShellV2Process,
  isAbortError,
  parseShellV2Feature,
} from '../device/adb-bridge.js';
import { DevGenLiteMcpServer, MCP_SERVER_VERSION } from '../mcp/server.js';
import { assertTestRequestAllowed, OBSERVATION_TOOLS } from './mcp-test-policy.js';
import { INTERACTION_SMOKE_REQUESTS, OBSERVATION_SMOKE_REQUESTS } from './mcp-smoke-plan.js';
import { FrictionLogger } from '../mcp/friction-logger.js';
import { TouchEngine, TextInputError } from '../touch/touch-engine.js';
import {
  ClipboardHelper,
  ClipboardHelperError,
  MAX_CLIPBOARD_BYTES,
  MAX_CLEAN_ROOM_CLIP_DEX_BYTES,
  MAX_CLEAN_ROOM_CLIP_DEX_BASE64_BYTES,
  type CleanRoomDexArtifact,
} from '../touch/clipboard-helper.js';
import { PinchHelper } from '../touch/pinch-helper.js';
import { InspectHelper } from '../touch/inspect-helper.js';
import { DexDeployer, DexDeploymentError } from '../touch/dex-deployer.js';
import { SubconsciousAnomalyRadar } from '../device/crash-radar.js';
import type { ServerContext } from '../mcp/handlers/handler-context.js';
import { formatRadarAlert } from '../mcp/handlers/handler-context.js';
import { handleTouchTool } from '../mcp/handlers/touch-handlers.js';
import { UiNodeFinder } from '../touch/ui-node-finder.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { ScreenContext } from '../types/device.js';
import { createInspectionEvidence, formatInspectionEvidence, INSPECTION_OUTPUT_SCHEMA } from '../mcp/handlers/inspection-evidence.js';

for (const scenario of ['normal', 'unknown-time', 'invalid-time', 'future-time', 'inconsistent', 'foreign', 'settling', 'probe-failure', 'optional-success', 'optional-failure']) {
  test(`MCP inspection evidence preserves observation boundaries (${scenario})`, async (t) => {
    const pkg = 'com.example.inspection';
    const context: ScreenContext = {
      xml: `<hierarchy><node package="${pkg}" text="Open" class="android.widget.Button" clickable="true" bounds="[0,0][100,100]"/></hierarchy>`,
      treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: scenario !== 'inconsistent',
      ...(scenario === 'settling' ? { settled: false } : {}),
      hierarchyCapturedAt: scenario === 'unknown-time' ? undefined : scenario === 'invalid-time' ? NaN : scenario === 'future-time' ? Date.now() + 100000 : Date.now() - 1000,
    };
    const server = new Server({ name: 'inspection-test', version: '1' }, { capabilities: { tools: {}, prompts: {} } });
    const client = new Client({ name: 'inspection-client', version: '1' });
    t.after(async () => { await client.close(); await server.close(); });
    const application = Object.create(DevGenLiteMcpServer.prototype) as { registerHandlers(): void };
    Object.assign(application, {
      server, bridge: {
        resolveActiveSerial: async () => 'inspection-device', readScreenContext: async () => context,
        getKeyboardState: async () => {
          if (scenario === 'probe-failure') throw new Error('Keyboard probe failed');
          return { isKeyboardOpen: false, keyboardHeight: 0, occludedY: null };
        },
      },
            motionTracker: {
        inspectVisualIcons: async () => {
          if (scenario === 'optional-failure') throw new Error('Icon probe failed');
          return { icons: [], totalFound: 0 };
        },
        detectLayoutShift: async () => {
          if (scenario === 'optional-failure') throw new Error('Shift probe failed');
          return { hasLayoutShift: false, sampleWindowMs: 600, maxShiftPx: 0, risk: 'NONE' };
        },
      },
    });
    application.registerHandlers();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st); await client.connect(ct);
    const registration = (await client.listTools()).tools.find(tool => tool.name === 'devgen_lite_inspect_screen');
    assert.deepEqual(registration?.outputSchema, INSPECTION_OUTPUT_SCHEMA);
    const optional = scenario.startsWith('optional-');
    const result = await client.callTool({ name: 'devgen_lite_inspect_screen', arguments: { includeIcons: optional, trackLayoutShift: optional, ...(scenario === 'foreign' ? { targetPackage: 'com.other' } : {}) } });
    assert.notEqual(result.isError, true);
    const evidence = result.structuredContent as unknown as ReturnType<typeof createInspectionEvidence>;
    assert.equal(new AjvJsonSchemaValidator().getValidator(registration!.outputSchema!)(evidence).valid, true);
    const text = (result.content as Array<{ type: string; text?: string }>)[0].text!;
    assert.equal(text, formatInspectionEvidence(evidence));
    assert.equal(evidence.deviceSerial, 'inspection-device');
    assert.equal(evidence.identity.consistent, context.consistent);
    assert.equal(evidence.identity.targetMatch, scenario === 'inconsistent' ? 'UNCONFIRMED' : scenario === 'foreign' ? 'MISMATCH' : 'MATCH');
    assert.equal(evidence.hierarchy.capturedAt, ['unknown-time', 'invalid-time', 'future-time'].includes(scenario) ? null : context.hierarchyCapturedAt);
    assert.equal(evidence.hierarchy.freshness, 'NOT_VERIFIED');
    assert.equal(evidence.hierarchy.settling, scenario === 'settling' ? 'STILL_SETTLING' : 'NOT_MEASURED');
    assert.equal(evidence.measurements.keyboard.status, scenario === 'probe-failure' ? 'UNAVAILABLE' : 'AVAILABLE');
    assert.equal(evidence.measurements.sourceTextMatches.status, 'UNAVAILABLE');
    for (const name of ['icons', 'layoutShift'] as const) {
      assert.equal(evidence.measurements[name].status, !optional ? 'NOT_REQUESTED' : scenario === 'optional-failure' ? 'UNAVAILABLE' : 'AVAILABLE');
    }
    assert.match(text, /not device render time/);
    assert.match(text, /Defect, compliance and intended user outcome: NOT_VERIFIED/);
    const invalid = structuredClone(evidence);
    invalid.measurements.keyboard = { status: 'AVAILABLE', data: null, reason: 'failed' } as never;
    assert.equal(new AjvJsonSchemaValidator().getValidator(INSPECTION_OUTPUT_SCHEMA)(invalid).valid, false);
  });
}

test('inspection evidence reports read provenance and settle evidence without guessing', () => {
  const pkg = 'com.example.provenance';
  const context: ScreenContext = {
    xml: `<hierarchy><node package="${pkg}" text="Open" class="android.widget.Button" clickable="true" bounds="[0,0][100,100]"/></hierarchy>`,
    treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: true,
    hierarchyCapturedAt: Date.now() - 500,
  };
  const measurements: Parameters<typeof createInspectionEvidence>[3] = {
    hierarchyDerived: { status: 'UNAVAILABLE', data: null, reason: 'Not requested' },
    contactHistory: { status: 'UNAVAILABLE', data: null, reason: 'Stateless bridge' },
    sourceTextMatches: { status: 'UNAVAILABLE', data: null, reason: 'Disabled' },
    keyboard: { status: 'UNAVAILABLE', data: null, reason: 'Not requested' },
    icons: { status: 'NOT_REQUESTED', data: null, reason: 'Not requested' },
    layoutShift: { status: 'NOT_REQUESTED', data: null, reason: 'Not requested' },
  };

  const live = createInspectionEvidence('provenance-device', context, pkg, measurements, []);
  assert.equal(live.hierarchy.readProvenance, 'LIVE_READ',
    'A read that declares no reuse is reported as a live bridge dump rather than undefined');

  const reused = createInspectionEvidence(
    'provenance-device', { ...context, readProvenance: 'REUSED_SETTLED_READ' }, pkg, measurements, []
  );
  assert.equal(reused.hierarchy.readProvenance, 'REUSED_SETTLED_READ', 'A reused tree must declare itself');
  assert.equal(new AjvJsonSchemaValidator().getValidator(INSPECTION_OUTPUT_SCHEMA)(reused).valid, true);

  assert.equal(live.hierarchy.settleEvidence, undefined, 'A read without a settle watch reports no settle evidence');
  const settled = createInspectionEvidence('provenance-device',
    { ...context, settled: true, settleEvidence: 'SINGLE_CHANGE_AFTER_400MS' }, pkg, measurements, []);
  assert.equal(settled.hierarchy.settleEvidence, 'SINGLE_CHANGE_AFTER_400MS',
    'The inspection reports how the settle verdict was reached');
  assert.equal(new AjvJsonSchemaValidator().getValidator(INSPECTION_OUTPUT_SCHEMA)(settled).valid, true);
});

test('devgen_lite_inspect_screen reuses a fresh settled read instead of dumping the same screen again', async (t) => {
  const pkg = 'com.example.reuse';
  const served: ScreenContext = {
    xml: `<hierarchy><node package="${pkg}" text="Deck" class="android.widget.Button" clickable="true" bounds="[0,0][100,100]"/></hierarchy>`,
    treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'MemoDesk', consistent: true,
    settled: true, settleLatencyMs: 1400, hierarchyCapturedAt: Date.now() - 400,
  };
  let hierarchyReads = 0;
  const server = new Server({ name: 'reuse-test', version: '1' }, { capabilities: { tools: {}, prompts: {} } });
  const client = new Client({ name: 'reuse-client', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  const application = Object.create(DevGenLiteMcpServer.prototype) as {
    registerHandlers(): void;
    recordSettledFreshness(serial: string, context: ScreenContext): void;
  };
  Object.assign(application, {
    server,
    bridge: {
      resolveActiveSerial: async () => 'reuse-device',
      readScreenContext: async () => { hierarchyReads++; return served; },
      getKeyboardState: async () => ({ isKeyboardOpen: false, keyboardHeight: 0, occludedY: null }),
    },
  });
  application.registerHandlers();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st); await client.connect(ct);

  const cold = await client.callTool({ name: 'devgen_lite_inspect_screen', arguments: {} });
  assert.notEqual(cold.isError, true);
  assert.equal(hierarchyReads, 1, 'A cold freshness cache must still take exactly one live hierarchy read');
  const coldText = (cold.content as Array<{ type: string; text?: string }>)[0].text!;
  assert.doesNotMatch(coldText, /REUSED_SETTLED_READ/, 'A live read must not present itself as a reused read');

  // A settled post-contact read from this session stands in for what the freshness window holds.
  application.recordSettledFreshness('reuse-device', served);
  const warm = await client.callTool({ name: 'devgen_lite_inspect_screen', arguments: {} });
  assert.notEqual(warm.isError, true);
  assert.equal(hierarchyReads, 1, 'A fresh settled read must be reused instead of dumping the screen again');
  const warmText = (warm.content as Array<{ type: string; text?: string }>)[0].text!;
  assert.match(warmText, /Hierarchy provenance: REUSED_SETTLED_READ/);
  const warmEvidence = warm.structuredContent as unknown as ReturnType<typeof createInspectionEvidence>;
  assert.equal(warmEvidence.hierarchy.settling, 'SETTLED');
  assert.equal(new AjvJsonSchemaValidator().getValidator(INSPECTION_OUTPUT_SCHEMA)(warmEvidence).valid, true);
});

for (const tool of ['devgen_tap', 'devgen_input_text']) {
  for (const scenario of ['unavailable', 'missing', 'conflict', 'moving', 'foreign', 'read', 'not-confirmed', 'observe-failure', ...(tool === 'devgen_tap' ? ['not-requested'] : [])]) {
    test(`${tool} separates dispatch and post-action evidence (${scenario})`, async () => {
      const pkg = 'com.example.outcomes';
      const context: ScreenContext = {
        xml: `<hierarchy><node package="${pkg}" text="Save" clickable="true" bounds="[0,0][100,100]"/></hierarchy>`,
        treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: true, settled: true,
      };
      let actions = 0;
      const dispatch = async () => {
        actions++;
        return { success: scenario !== 'not-confirmed', durationMs: 1, target: { x: 50, y: 50 }, sourceTreeXml: context.xml, details: 'Input observation: EXACT_MATCH — field evidence only' };
      };
      const ctx = {
        bridge: { resolveActiveSerial: async () => 'outcome-device', executeShell: async () => '' },
        resolveTargetPackage: () => pkg,
        readInteractionSource: async () => context,
        invalidateSettledFreshness: () => {},
        checkInteractionHealth: async () => '',
        touchEngine: { tap: dispatch, tapElement: dispatch, inputText: dispatch },
        observeContactOutcome: async () => {
          if (scenario === 'unavailable' || scenario === 'observe-failure') throw new Error('Injected post-read failure');
          return {
            postContext: scenario === 'missing' ? undefined : { ...context,
              consistent: scenario !== 'conflict', settled: scenario !== 'moving',
              foregroundPackage: scenario === 'foreign' ? 'com.foreign' : pkg,
            },
            settleNote: '', postReadProblem: '', driftAlert: '', anomaly: null,
          };
        },
      } as unknown as ServerContext;
      const result = await handleTouchTool(ctx, tool, { x: 50, y: 50, text: 'Save', ...(scenario === 'not-requested' ? { settle: false } : {}) });
      assert.equal(actions, 1);
      const text = result!.content.find(item => item.type === 'text')!.text!;
      const post = scenario === 'not-requested' ? 'NOT_REQUESTED'
        : ['unavailable', 'missing', 'observe-failure'].includes(scenario) ? 'UNAVAILABLE'
        : ['conflict', 'moving', 'foreign'].includes(scenario) ? 'UNCONFIRMED' : 'READ';
      assert.ok(text.includes(`Action Dispatch: ${scenario === 'not-confirmed' ? 'NOT_CONFIRMED' : 'DISPATCHED'}`));
      assert.ok(text.includes(`Post-action Observation: ${post}`));
      assert.match(text, /Intended User Outcome: NOT_VERIFIED/);
      assert.doesNotMatch(text, /No-Op Tap|produced 0% state mutation/);
      if (tool === 'devgen_input_text') assert.match(text, /EXACT_MATCH/);
    });
  }
}

for (const settle of [false, true]) {
  test(`hierarchy capture time survives context acquisition and cache reuse (settle=${settle})`, async () => {
    const bridge = new AdbBridge();
    const pkg = 'com.example.timestamps';
    const xml = `<hierarchy><node package="${pkg}" text="Open" bounds="[0,0][100,100]"/></hierarchy>`;
    let dumps = 0;
    bridge.executeShell = async (_serial, command) => {
      assert.ok(command.startsWith('uiautomator dump'));
      dumps++;
      return xml;
    };
    bridge.getFocusedApp = async () => ({ packageName: pkg, activityName: 'Main' });
    const before = Date.now();
    const first = await bridge.readScreenContext('time-device', { settle });
    assert.ok(first.hierarchyCapturedAt !== undefined);
    assert.ok(first.hierarchyCapturedAt >= before && first.hierarchyCapturedAt <= Date.now());
    const count = dumps;
    await new Promise(resolve => setTimeout(resolve, 10));
    const cached = await bridge.readScreenContext('time-device');
    assert.equal(dumps, count);
    assert.equal(cached.hierarchyCapturedAt, first.hierarchyCapturedAt);

    bridge.invalidateHierarchyCache('time-device');
    const refreshed = await bridge.readScreenContext('time-device');
    assert.equal(dumps, count + 1);
    assert.ok(refreshed.hierarchyCapturedAt! > first.hierarchyCapturedAt);
  });
}

test('hierarchy timestamps remain device-scoped and survive foreground identity retry', async () => {
  const bridge = new AdbBridge();
  const pkg = 'com.example.timestamps';
  bridge.executeShell = async () => `<hierarchy><node package="${pkg}"/></hierarchy>`;
  let focusReads = 0;
  bridge.getFocusedApp = async () => ({ packageName: focusReads++ === 0 ? 'com.foreign' : pkg, activityName: 'Main' });
  const first = await bridge.readScreenContext('first-device', { settle: true });
  assert.equal(first.consistent, true);
  assert.equal(focusReads, 2);
  await new Promise(resolve => setTimeout(resolve, 10));
  const second = await bridge.readScreenContext('second-device');
  assert.ok(second.hierarchyCapturedAt! > first.hierarchyCapturedAt!);
  const cachedFirst = await bridge.readScreenContext('first-device');
  assert.equal(cachedFirst.hierarchyCapturedAt, first.hierarchyCapturedAt);
});

test('a hierarchy override without capture provenance does not inherit a cached timestamp', async () => {
  const bridge = new AdbBridge();
  const pkg = 'com.example.timestamps';
  const xml = `<hierarchy><node package="${pkg}"/></hierarchy>`;
  bridge.executeShell = async () => xml;
  bridge.getFocusedApp = async () => ({ packageName: pkg, activityName: 'Main' });
  const original = await bridge.readScreenContext('time-device');
  assert.ok(original.hierarchyCapturedAt !== undefined);
  bridge.dumpUiHierarchy = async () => xml;
  const untracked = await bridge.readScreenContext('time-device');
  assert.equal(untracked.hierarchyCapturedAt, undefined);
});

test('fallback hierarchy time excludes subsequent cleanup and foreground probes', async () => {
  const bridge = new AdbBridge();
  const pkg = 'com.example.timestamps';
  let dumps = 0;
  let cleanupCompletedAt = 0;
  bridge.executeShell = async (_serial, command) => {
    if (command.startsWith('uiautomator dump')) {
      if (dumps++ === 0) return 'No hierarchy';
      return `<hierarchy><node package="${pkg}"/></hierarchy>`;
    }
    assert.ok(command.startsWith('rm -f'));
    await new Promise(resolve => setTimeout(resolve, 10));
    cleanupCompletedAt = Date.now();
    return '';
  };
  bridge.getFocusedApp = async () => ({ packageName: pkg, activityName: 'Main' });
  const context = await bridge.readScreenContext('time-device');
  assert.equal(dumps, 2);
  assert.ok(context.hierarchyCapturedAt! < cleanupCompletedAt);
});

test('settle timeout preserves only the supplied baseline capture time', async () => {
  const bridge = new AdbBridge();
  const xml = '<hierarchy/>';
  const timestamp = Date.now();
  bridge.dumpUiHierarchy = async () => { throw new Error('No dump expected after budget expires'); };
  const clock = Date.now;
  let calls = 0;
  Date.now = () => timestamp + (calls++ < 2 ? 0 : 1000);
  try {
    const result = await bridge.waitForScreenSettled('time-device', xml, 100, { serial: 'time-device', xml, timestamp });
    assert.equal(result.settled, false);
    assert.equal(result.settleEvidence, 'BUDGET_EXHAUSTED');
    assert.equal(result.hierarchyCapturedAt, timestamp);
  } finally {
    Date.now = clock;
  }
});

for (const scenario of ['combined', 'conflict', 'ambiguous', 'foreign', 'class-only', 'description', 'alias'] as const) {
  test(`tap selectors resolve live conjunctive matches (${scenario})`, async () => {
    const pkg = 'com.example.selectors';
    const xml = `<hierarchy>
      <node package="${pkg}" text="Save" content-desc="Primary" resource-id="${pkg}:id/first" class="android.widget.Button" clickable="true" bounds="[10,10][90,90]"/>
      <node package="${pkg}" text="Save" content-desc="Secondary" resource-id="${pkg}:id/second" class="android.widget.ImageButton" clickable="true" bounds="[110,10][190,90]"/>
      <node package="com.foreign" text="Save" resource-id="com.foreign:id/foreign" bounds="[210,10][290,90]"/>
    </hierarchy>`;
    const contacts: number[][] = [];
    const ctx = {
      bridge: { resolveActiveSerial: async () => 'selector-device' },
      resolveTargetPackage: () => pkg,
      readInteractionSource: async () => ({ xml, foregroundPackage: pkg, consistent: true }),
      invalidateSettledFreshness: () => {},
      checkInteractionHealth: async () => '',
      touchEngine: { tap: async (x: number, y: number) => {
        contacts.push([x, y]);
        return { success: true, target: { x, y }, durationMs: 1 };
      } },
    } as unknown as ServerContext;
    const selectors: Record<string, unknown> = scenario === 'combined'
      ? { targetLabel: 'Save', resourceId: 'second', className: 'ImageButton', desc: 'Secondary' }
      : scenario === 'conflict' ? { targetLabel: 'Save', resourceId: 'first', desc: 'Secondary' }
      : scenario === 'ambiguous' ? { targetLabel: 'Save' }
      : scenario === 'foreign' ? { resourceId: 'foreign' }
      : scenario === 'class-only' ? { className: 'ImageButton' }
      : scenario === 'description' ? { targetLabel: 'Secondary' }
      : { text: 'Save', resourceId: 'second' };
    const invoke = () => handleTouchTool(ctx, 'devgen_tap', { ...selectors, settle: false });
    if (scenario === 'conflict' || scenario === 'foreign' || scenario === 'ambiguous') {
      await assert.rejects(invoke, scenario === 'ambiguous' ? /Ambiguous tap selector/ : /not found/);
      assert.deepEqual(contacts, []);
    } else {
      await invoke();
      assert.deepEqual(contacts, [[150, 50]]);
    }
  });
}

for (const scenario of ['selector', 'selector-fallback', 'coordinates', 'feedback'] as const) {
  test(`tap reuses its lookup context as the observation baseline (${scenario})`, async () => {
    const pkg = 'com.example.reuse';
    const source = {
      xml: `<hierarchy><node package="${pkg}" text="Save" clickable="true" bounds="[10,10][90,90]"/></hierarchy>`,
      foregroundPackage: pkg,
      foregroundActivity: `${pkg}.MainActivity`,
      consistent: true,
      settled: true,
    };
    let sourceReads = 0;
    let fallbackReads = 0;
    let observations = 0;
    let contacts = 0;
    const ctx = {
      bridge: {
        resolveActiveSerial: async () => 'reuse-device',
        readScreenContext: async () => { fallbackReads++; return source; },
      },
      resolveTargetPackage: () => pkg,
      readInteractionSource: async (_serial: string, _packageName?: string, requireSettled = true) => {
        sourceReads++;
        assert.equal(sourceReads, 1, 'The pre-action context must only be requested once');
        assert.equal(requireSettled, scenario !== 'coordinates');
        return scenario === 'selector-fallback' ? undefined : source;
      },
      invalidateSettledFreshness: () => {},
      checkInteractionHealth: async () => '',
      observeContactOutcome: async (_serial: string, options: { baselineXml?: string }) => {
        observations++;
        assert.equal(options.baselineXml, source.xml);
        return { settleNote: '', driftAlert: '', anomaly: null };
      },
      touchEngine: { tap: async (x: number, y: number) => {
        contacts++;
        return { success: true, target: { x, y }, durationMs: 1 };
      } },
      motionTracker: { tapWithFeedback: async () => {
        contacts++;
        return { feedbackDetected: false, diffPercent: 0, coordinate: { x: 50, y: 50 }, postBase64: '', latencyMs: 1 };
      } },
    } as unknown as ServerContext;
    await handleTouchTool(ctx, 'devgen_tap', scenario === 'coordinates'
      ? { x: 50, y: 50 }
      : { targetLabel: 'Save', inspectFeedback: scenario === 'feedback' });
    assert.equal(sourceReads, 1);
    assert.equal(fallbackReads, scenario === 'selector-fallback' ? 1 : 0);
    assert.equal(observations, 1);
    assert.equal(contacts, 1);
  });
}

for (const requireSettled of [false, true]) {
  test(`interaction source preserves baseline settlement evidence (${requireSettled})`, async () => {
    const server = Object.create(DevGenLiteMcpServer.prototype) as DevGenLiteMcpServer;
    const source = {
      xml: '<hierarchy/>', foregroundPackage: 'com.example.baseline', treePackage: 'com.example.baseline',
      foregroundActivity: 'MainActivity', consistent: true,
      ...(requireSettled ? { settled: true } : {}),
    };
    let reads = 0;
    server.bridge = {
      readScreenContext: async (_serial: string, options: { settle: boolean }) => {
        reads++;
        assert.equal(options.settle, requireSettled);
        return source;
      },
    } as unknown as AdbBridge;
    const read = await server.readInteractionSource('baseline-device', source.foregroundPackage, requireSettled);
    assert.equal(read?.foregroundPackage, source.foregroundPackage);
    assert.equal(read?.readProvenance, 'LIVE_READ', 'A baseline taken from the device is reported as a live read');
    assert.equal(server.getSettledFreshness('baseline-device', source.foregroundPackage), requireSettled ? source : undefined);
    if (requireSettled) {
      const reused = await server.readInteractionSource('baseline-device', source.foregroundPackage, false);
      assert.equal(reused?.foregroundPackage, source.foregroundPackage);
      assert.equal(reused?.readProvenance, 'REUSED_SETTLED_READ', 'A reused settled baseline must declare itself');
      assert.equal(reads, 1, 'Fresh settled evidence must be reused without another device read');
    } else {
      assert.equal(read?.settled, undefined, 'A single baseline read must not claim settlement');
    }
  });
}

test('coordinate baseline read failure does not block delivery', async () => {
  const server = Object.create(DevGenLiteMcpServer.prototype) as DevGenLiteMcpServer;
  server.bridge = { readScreenContext: async () => { throw new Error('Read failed'); } } as unknown as AdbBridge;
  assert.equal(await server.readInteractionSource('failed-device', undefined, false), undefined);
});

test('a reused settled baseline is disclosed in contact evidence', async () => {
  const pkg = 'com.example.provenance';
  const context: ScreenContext = {
    xml: `<hierarchy><node package="${pkg}" text="Save" clickable="true" bounds="[0,0][100,100]"/></hierarchy>`,
    treePackage: pkg, foregroundPackage: pkg, foregroundActivity: 'Main', consistent: true, settled: true,
  };
  const ctx = (provenance: 'LIVE_READ' | 'REUSED_SETTLED_READ') => ({
    bridge: { resolveActiveSerial: async () => 'provenance-device' },
    resolveTargetPackage: () => pkg,
    readInteractionSource: async () => ({ ...context, readProvenance: provenance }),
    invalidateSettledFreshness: () => {},
    checkInteractionHealth: async () => '',
    touchEngine: { tap: async () => ({ success: true, durationMs: 1, target: { x: 50, y: 50 } }) },
  }) as unknown as ServerContext;

  const reused = await handleTouchTool(ctx('REUSED_SETTLED_READ'), 'devgen_lite_tap', { targetLabel: 'Save', settle: false });
  assert.match(reused!.content.find(item => item.type === 'text')!.text!, /Baseline Evidence: REUSED_SETTLED_READ/,
    'A reused tree that resolved the contact target must declare itself');

  const live = await handleTouchTool(ctx('LIVE_READ'), 'devgen_lite_tap', { targetLabel: 'Save', settle: false });
  assert.doesNotMatch(live!.content.find(item => item.type === 'text')!.text!, /Baseline Evidence/,
    'A live dump needs no provenance note');
});

test('tap label resolution prioritizes exact labels and preserves resource-id labels', () => {
  const xml = '<hierarchy><node bounds="[0,0][100,100]">' +
    '<node text="Save draft" bounds="[0,0][50,50]"/>' +
    '<node text="Save" resource-id="com.example:id/save_button" bounds="[50,0][100,50]"/></node></hierarchy>';
  assert.equal(UiNodeFinder.resolveTapTarget(xml, {}, 'Save')?.text, 'Save');
  assert.equal(UiNodeFinder.resolveTapTarget(xml, {}, 'save_button')?.text, 'Save');
  assert.equal(UiNodeFinder.resolveTapTarget(xml, {}), undefined);
});

for (const className of ['android.widget.EditText', 'android.view.View', 'android.widget.TextView']) {
  test(`focused input preserves explicit package scope (${className})`, () => {
    const xml = `<hierarchy><node bounds="[0,0][500,500]">
      <node package="com.foreign" class="${className}" focused="true" text="foreign value" bounds="[10,10][100,100]"/>
      <node package="com.example.target" class="${className}" focused="false" text="target value" bounds="[110,10][200,100]"/>
    </node></hierarchy>`;
    assert.equal(UiNodeFinder.findFocusedInput(xml, 'com.example.target'), undefined);
    assert.equal(UiNodeFinder.findFocusedInput(xml)?.package, 'com.foreign');
    assert.equal(UiNodeFinder.findFocusedInput(xml.replace('focused="false"', 'focused="true"'), 'com.example.target')?.text, 'target value');
  });
}

test('scoped input verification cannot use a foreign focused field as evidence', async () => {
  const xml = '<hierarchy><node package="com.foreign" class="android.widget.EditText" focused="true" text="hello" bounds="[0,0][100,100]"/></hierarchy>';
  const commands: string[] = [];
  const bridge = {
    resolveActiveSerial: async () => 'scope-device',
    invalidateHierarchyCache: () => {},
    executeShell: async (_serial: string, command: string) => { commands.push(command); return ''; },
    dumpUiHierarchy: async () => xml,
  } as unknown as AdbBridge;
  const engine = new TouchEngine(bridge);
  await assert.rejects(
    engine.inputText('hello', { serial: 'scope-device', packageName: 'com.example.target' }),
    /Input verification failed: No focused input field/
  );
  assert.equal(commands.length, 1);
  assert.match(commands[0], /input text/);
  commands.length = 0;
  const result = await engine.clearFocusedInput(undefined, 'scope-device', 'com.example.target');
  assert.match(result, /30 fallback backspaces/);
  assert.match(result, /no focused text field was detected/);
  assert.equal(commands.length, 1);
});

test('an unscoped clear is scoped to the tree dominant package instead of a foreign focused window', async () => {
  const runClear = async (xml: string) => {
    const commands: string[] = [];
    const bridge = {
      resolveActiveSerial: async () => 'dominant-device',
      invalidateHierarchyCache: () => {},
      executeShell: async (_serial: string, command: string) => { commands.push(command); return ''; },
      dumpUiHierarchy: async () => xml,
    } as unknown as AdbBridge;
    const message = await new TouchEngine(bridge).clearFocusedInput();
    const backspaces = commands.flatMap(command => command.split(' ')).filter(token => token === '67').length;
    return { message, backspaces };
  };

  const foreignFocus = await runClear('<hierarchy>' +
    '<node package="com.example.app" class="android.view.View" bounds="[0,0][100,200]">' +
    '<node package="com.example.app" class="android.widget.TextView" text="Deck" bounds="[0,0][100,50]"/>' +
    '<node package="com.foreign" class="android.widget.EditText" focused="true" text="foreign value" bounds="[0,50][100,100]"/>' +
    '</node></hierarchy>');
  assert.match(foreignFocus.message, /no focused text field was detected/,
    'A field outside the dominant package must not become the delete-count source');
  assert.equal(foreignFocus.backspaces, 30, 'The bounded fallback sweep is used instead of a foreign length');

  const ownFocus = await runClear('<hierarchy>' +
    '<node package="com.example.app" class="android.view.View" bounds="[0,0][100,200]">' +
    '<node package="com.example.app" class="android.widget.EditText" focused="true" text="abcd" bounds="[0,0][100,50]"/>' +
    '<node package="com.example.app" class="android.widget.TextView" text="Label" bounds="[0,50][100,100]"/>' +
    '</node></hierarchy>');
  assert.equal(ownFocus.backspaces, 4, 'The dominant package field is still measured when no scope is named');
  assert.match(ownFocus.message, /4 detected characters/);
});

for (const invalid of [-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, '2', null, true, {}, []]) {
  test(`clear count rejects malformed values before device access (${JSON.stringify(invalid)}:${typeof invalid})`, async () => {
    let deviceCalls = 0;
    const bridge = {
      resolveActiveSerial: async () => { deviceCalls++; return 'clear-device'; },
      dumpUiHierarchy: async () => { deviceCalls++; return ''; },
      executeShell: async () => { deviceCalls++; return ''; },
    } as unknown as AdbBridge;
    await assert.rejects(new TouchEngine(bridge).clearFocusedInput(invalid as number), /finite non-negative safe integer/);
    assert.equal(deviceCalls, 0);
  });
}

for (const count of [0, 1, 201]) {
  test(`explicit clear count dispatches the requested backspaces (${count})`, async () => {
    const commands: string[] = [];
    let reads = 0;
    const bridge = {
      resolveActiveSerial: async () => 'clear-device',
      dumpUiHierarchy: async () => { reads++; return ''; },
      invalidateHierarchyCache: () => {},
      executeShell: async (_serial: string, command: string) => { commands.push(command); return ''; },
    } as unknown as AdbBridge;
    const result = await new TouchEngine(bridge).clearFocusedInput(count);
    assert.equal(commands.flatMap(command => command.split(' ').filter(token => token === '67')).length, count);
    assert.equal(commands.length, Math.ceil(count / 200));
    assert.equal(reads, 0);
    assert.match(result, count === 0 ? /explicit clearCount is 0/ : /explicit clearCount/);
  });
}

for (const scenario of [
  { name: 'exact', payload: 'hello', actual: 'hello', status: 'EXACT_MATCH' },
  { name: 'whitespace', payload: ' hello ', actual: 'hello', status: 'NORMALIZED_MATCH' },
  { name: 'substring', payload: 'hello', actual: 'prefix hello suffix', status: 'REJECT' },
  { name: 'case', payload: 'hello', actual: 'HELLO', status: 'NORMALIZED_MATCH' },
  { name: 'punctuation', payload: '123-456', actual: '123456', status: 'REJECT' },
  { name: 'masked', payload: 'secret', actual: '', status: 'MASKED_UNVERIFIABLE' },
  { name: 'read-failure', payload: 'hello', actual: '', status: 'UNVERIFIABLE' },
  { name: 'empty', payload: '', actual: '', status: 'EXACT_MATCH' },
  { name: 'empty-nonempty-field', payload: '', actual: 'existing', status: 'UNVERIFIABLE' },
  { name: 'whitespace-nonempty-field', payload: ' ', actual: 'existing', status: 'UNVERIFIABLE' },
  { name: 'mismatch', payload: 'hello', actual: 'different', status: 'REJECT' },
]) {
  test(`input reports the limits of field observations (${scenario.name})`, async () => {
    const xml = `<hierarchy><node package="com.example.input" class="android.widget.EditText" focused="true" password="${scenario.name === 'masked'}" text="${scenario.actual}" bounds="[0,0][100,100]"/></hierarchy>`;
    const bridge = {
      resolveActiveSerial: async () => 'input-device',
      invalidateHierarchyCache: () => {},
      executeShell: async () => '',
      dumpUiHierarchy: async () => {
        if (scenario.name === 'read-failure') throw new Error('Hierarchy unavailable');
        return xml;
      },
    } as unknown as AdbBridge;
    const invoke = () => new TouchEngine(bridge).inputText(scenario.payload, { packageName: 'com.example.input' });
    if (scenario.status === 'REJECT') {
      await assert.rejects(
        invoke,
        (err: unknown) => err instanceof TextInputError && err.pasteVerification === 'MISMATCHED' && /Input verification failed/.test(err.message)
      );
    } else {
      const result = await invoke();
      assert.match(result.details, new RegExp(`Input observation: ${scenario.status} —`));
      assert.doesNotMatch(result.details, /Verified:|Password field received input/);
      assert.equal(result.success, true);
    }
  });
}

for (const diffPercent of [0, 0.5, 1, 1.01, 25]) {
  test(`tap feedback reports regional pixel evidence without outcome verdicts (${diffPercent}%)`, async () => {
    const calls: unknown[] = [];
    const ctx = {
      bridge: { resolveActiveSerial: async () => 'feedback-device' },
      resolveTargetPackage: () => 'com.example.feedback',
      readInteractionSource: async () => undefined,
      invalidateSettledFreshness: () => {},
      motionTracker: {
        tapWithFeedback: async (options: unknown) => {
          calls.push(options);
          return { feedbackDetected: diffPercent > 1, diffPercent,
            coordinate: { x: 100, y: 200 }, postBase64: 'post-frame', latencyMs: 123 };
        },
      },
      checkInteractionHealth: async () => '\nDEVICE OBSERVATION: test health context',
      observeContactOutcome: async () => { throw new Error('Contact outcome observation unavailable'); },
    } as unknown as ServerContext;
    const result = await handleTouchTool(ctx, 'devgen_tap', {
      x: 100, y: 200, inspectFeedback: true, radius: 120, durationMs: 80,
    });
    assert.deepEqual(calls, [{ x: 100, y: 200, radius: 120, durationMs: 80, serial: 'feedback-device' }]);
    assert.equal(result?.content.length, 2);
    assert.deepEqual(result.content[0], { type: 'image', data: 'post-frame', mimeType: 'image/png' });
    const text = result.content[1];
    assert.equal(text.type, 'text');
    if (text.type !== 'text' || typeof text.text !== 'string') throw new Error('Expected feedback text');
    assert.ok(text.text.includes(`Optical Delta: ${diffPercent}% regional pixel difference`));
    assert.ok(text.text.includes(diffPercent > 1
      ? 'Regional pixel difference exceeded the 1% detection threshold'
      : 'Regional pixel difference did not exceed the 1% detection threshold'));
    assert.match(text.text, /do not establish a ripple, pressed state, responsiveness or intended action outcome/);
    assert.match(text.text, /below-threshold result does not establish failure/);
    assert.match(text.text, /DEVICE OBSERVATION: test health context/);
    assert.doesNotMatch(text.text, /Verified|confirmed|unresponsive|inactive mock|pixel ripple|✅|⚠️/);
  });
}


test('inspectCrash returns null when no crash is present', async () => {
  const bridge = { executeShell: async () => '' } as unknown as AdbBridge;
  assert.equal(await SubconsciousAnomalyRadar.inspectCrash(bridge, 'sensor', 'com.example.sensor'), null);
});

test('one persistent crash incident is announced once per device instead of on every later contact', async () => {
  let logcatReads = 0;
  const crashBuffer = { text: 'FATAL EXCEPTION: main\nProcess: com.example.repeat, PID: 9\njava.lang.IllegalStateException' };
  const bridge = { executeShell: async () => { logcatReads++; return crashBuffer.text; } } as unknown as AdbBridge;

  const first = await SubconsciousAnomalyRadar.inspectCrash(bridge, 'repeat-device', 'com.example.repeat');
  assert.equal(first?.type, 'APP_CRASH_OR_ANR', 'The first observation of an incident must be announced');
  assert.equal(await SubconsciousAnomalyRadar.inspectCrash(bridge, 'repeat-device', 'com.example.repeat'), null,
    'The same incident must not be announced again on a later contact');

  const otherDevice = await SubconsciousAnomalyRadar.inspectCrash(bridge, 'other-device', 'com.example.repeat');
  assert.equal(otherDevice?.type, 'APP_CRASH_OR_ANR', 'Suppression is per device; another device keeps its own announcement');

  crashBuffer.text = 'FATAL EXCEPTION: main\nProcess: com.example.repeat, PID: 9\njava.lang.NullPointerException';
  const changed = await SubconsciousAnomalyRadar.inspectCrash(bridge, 'repeat-device', 'com.example.repeat');
  assert.equal(changed?.type, 'APP_CRASH_OR_ANR', 'A different incident text must still be announced');
  assert.match(changed!.details, /NullPointerException/);
  assert.equal(logcatReads, 4, 'Each observation still reads the device crash buffer; only the announcement is suppressed');
});

test('package-scoped crash evidence remains available without an action policy', async () => {
  const bridge = { executeShell: async () => 'FATAL EXCEPTION: main\nProcess: com.example.sensor, PID: 123\njava.lang.RuntimeException' } as unknown as AdbBridge;
  const observation = await SubconsciousAnomalyRadar.inspectCrash(bridge, 'sensor-crash', 'com.example.sensor');
  assert.equal(observation?.type, 'APP_CRASH_OR_ANR');
  assert.match(observation!.details, /FATAL EXCEPTION/);
  assert.equal('suggestedAction' in observation!, false);
});

test('crash alert states its own log timestamp instead of implying the latest contact', () => {
  const alert = formatRadarAlert({
    type: 'APP_CRASH_OR_ANR',
    summary: 'Application Fatal Crash or ANR detected in Android OS telemetry!',
    details: '11-16 11:34:59.808 26997 26997 E AndroidRuntime: FATAL EXCEPTION: main',
  });
  assert.match(alert, /Details: 11-16 11:34:59\.808/);
  assert.match(alert, /its own log timestamp, not the latest contact/);
  assert.match(alert, /Correlation with the contact just dispatched: NOT_MEASURED/,
    'A crash carried in from an earlier session must not read as the answer to this contact');
  assert.doesNotMatch(alert, /Verified|confirmed/);
});

for (const scenario of ['already_hidden', 'dismissed', 'still_open', 'pre-read-error', 'post-read-error', 'missing-evidence', 'dispatch-error'] as const) {
  test(`keyboard dismissal reports measured outcomes (${scenario})`, async () => {
    let reads = 0;
    let backCommands = 0;
    const bridge = {
      resolveActiveSerial: async () => 'dismiss-device',
      getResolution: async () => ({ width: 1000, height: 1200 }),
      invalidateHierarchyCache: () => {},
      executeShell: async (_serial: string, command: string) => {
        if (command === 'input keyevent 4') {
          backCommands++;
          if (scenario === 'dispatch-error') throw new Error('Dispatch failed');
          return '';
        }
        if (command.includes('dumpsys input_method')) return 'unsupported';
        reads++;
        if (scenario === 'pre-read-error' || (scenario === 'post-read-error' && reads > 1)) throw new Error('Probe failed');
        if (scenario === 'missing-evidence') return '';
        return `mInputMethodWindowVisibleHeight=${scenario === 'already_hidden' || (scenario === 'dismissed' && reads > 1) ? 0 : 300}`;
      },
      getKeyboardState: AdbBridge.prototype.getKeyboardState,
      dismissKeyboard: AdbBridge.prototype.dismissKeyboard,
    } as unknown as AdbBridge;
    const result = await bridge.dismissKeyboard('dismiss-device');
    const unknown = scenario.endsWith('error') || scenario === 'missing-evidence';
    assert.equal(result.status, unknown ? 'unknown' : scenario);
    assert.equal(backCommands, ['already_hidden', 'pre-read-error', 'missing-evidence'].includes(scenario) ? 0 : 1);
    assert.equal(result.backKeyDispatched, backCommands > 0 && scenario !== 'dispatch-error');
    const ctx = {
      bridge: { resolveActiveSerial: async () => 'dismiss-device', dismissKeyboard: async () => result },
      invalidateSettledFreshness: () => {},
    } as unknown as ServerContext;
    const output = await handleTouchTool(ctx, 'devgen_lite_dispatch_gesture', { action: 'dismiss_keyboard' });
    assert.match(JSON.stringify(output), new RegExp(`Keyboard dismissal: ${result.status}`));
    assert.doesNotMatch(JSON.stringify(output), /Full viewport restored|dismissed successfully/);
  });
}

for (const status of ['already_hidden', 'dismissed', 'still_open', 'unknown'] as const) {
  test(`text input preserves keyboard dismissal status (${status})`, async () => {
    const bridge = {
      resolveActiveSerial: async () => 'input-dismiss-device',
      invalidateHierarchyCache: () => {},
      executeShell: async () => '',
      dumpUiHierarchy: async () => '<hierarchy><node class="android.widget.EditText" focused="true" text="hello" bounds="[0,0][100,100]"/></hierarchy>',
      dismissKeyboard: async () => ({ status, backKeyDispatched: status === 'dismissed' || status === 'still_open' }),
    } as unknown as AdbBridge;
    const result = await new TouchEngine(bridge).inputText('hello', { dismissKeyboard: true });
    assert.match(result.details, new RegExp(`Keyboard dismissal: ${status};`));
    assert.equal(result.verificationSnapshot, undefined);
    assert.doesNotMatch(result.details, /\[Keyboard dismissed\]/);
  });
}

for (const dismissKeyboard of [false, true]) {
  test(`input forwards a fresh verification snapshot only without dismissal (${dismissKeyboard})`, async () => {
    const xml = '<hierarchy><node package="com.example.input" class="android.widget.EditText" focused="true" text="hello" bounds="[0,0][100,100]"/></hierarchy>';
    const bridge = {
      resolveActiveSerial: async () => 'snapshot-device',
      invalidateHierarchyCache: () => {},
      executeShell: async () => '',
      dumpUiHierarchy: async (_serial: string, options: { forceFresh?: boolean }) => {
        assert.equal(options.forceFresh, true);
        return xml;
      },
      dismissKeyboard: async () => { throw new Error('Dismissal unknown'); },
    } as unknown as AdbBridge;
    const engine = new TouchEngine(bridge);
    let observations = 0;
    const ctx = {
      bridge,
      touchEngine: engine,
      resolveTargetPackage: () => 'com.example.input',
      readInteractionSource: async () => ({ xml: 'before-input' }),
      invalidateSettledFreshness: () => {},
      observeContactOutcome: async (_serial: string, options: { baselineXml?: string; initialSnapshot?: { serial: string; xml: string; timestamp: number; redacted?: boolean } }) => {
        observations++;
        assert.equal(options.baselineXml, 'before-input');
        if (dismissKeyboard) {
          assert.equal(options.initialSnapshot, undefined);
        } else {
          assert.equal(options.initialSnapshot?.redacted, true);
          assert.match(options.initialSnapshot?.xml ?? '', /text="\[REDACTED\]"/);
          assert.doesNotMatch(options.initialSnapshot?.xml ?? '', /hello/);
          assert.equal(options.initialSnapshot?.serial, 'snapshot-device');
          assert.ok(Date.now() - options.initialSnapshot!.timestamp < 750);
        }
        return { settleNote: '', driftAlert: '', anomaly: null };
      },
    } as unknown as ServerContext;
    await handleTouchTool(ctx, 'devgen_input_text', { text: 'hello', dismissKeyboard });
    assert.equal(observations, 1);
  });
}

for (const scenario of ['changed', 'unchanged', 'stale', 'future', 'foreign', 'invalid-time', 'invalid-xml', 'moving', 'no-baseline'] as const) {
  test(`settling reuses only eligible snapshots and preserves change evidence (${scenario})`, async () => {
    const bridge = new AdbBridge();
    const before = '<hierarchy><node text="before"/></hierarchy>';
    const after = scenario === 'unchanged' ? before : '<hierarchy><node text="after"/></hierarchy>';
    let dumps = 0;
    bridge.dumpUiHierarchy = async (_serial, options) => {
      assert.equal(options?.forceFresh, true);
      dumps++;
      return scenario === 'moving' ? '<hierarchy><node text="later"/></hierarchy>' : after;
    };
    const timestamp = scenario === 'stale' ? Date.now() - 1000
      : scenario === 'future' ? Date.now() + 10000
      : scenario === 'invalid-time' ? NaN : Date.now();
    const result = await bridge.waitForScreenSettled('snapshot-device', scenario === 'no-baseline' ? undefined : before, 1500, {
      serial: scenario === 'foreign' ? 'other-device' : 'snapshot-device',
      xml: scenario === 'invalid-xml' ? '' : after,
      timestamp,
    });
    const rejected = ['stale', 'future', 'foreign', 'invalid-time', 'invalid-xml'].includes(scenario);
    assert.equal(dumps, rejected || scenario === 'moving' ? 2 : 1);
    assert.equal(result.settled, true);
    assert.equal(result.transitionOccurred, scenario !== 'unchanged' && scenario !== 'no-baseline');
    assert.equal(result.settledXml, scenario === 'moving'
      ? '<hierarchy><node text="later"/></hierarchy>' : after);
  });
}

for (const scenario of ['helper-success', 'helper-no-marker', 'helper-error'] as const) {
  test(`pinch exposes its actual dispatch mode (${scenario})`, async () => {
    const serial = `pinch-mode-${scenario}`;
    const commands: string[] = [];
    const bridge = {
      resolveActiveSerial: async () => serial,
      getResolution: async () => ({ width: 1000, height: 1200 }),
      invalidateHierarchyCache: () => {},
      executeShell: async (_serial: string, command: string) => {
        commands.push(command);
        if (command.startsWith('sha256sum ')) {
          return 'ecef011d7a31be8c27326b043163b0ab1707eb93cea9b5e34c3710a8f9650a3a  /data/local/tmp/devgen-lite-pinch.dex';
        }
        if (command.includes('app_process')) {
          if (scenario === 'helper-error') throw new Error('Helper unavailable');
          return scenario === 'helper-success' ? 'DEVGEN_PINCH_OK' : '';
        }
        return '';
      },
    } as unknown as AdbBridge;
    const engine = new TouchEngine(bridge);
    const result = await engine.pinch('out');
    const mode = scenario === 'helper-success' ? 'dual_pointer_helper' : 'parallel_swipe_fallback';
    assert.equal(result.dispatchMode, mode);
    assert.equal(commands.some(command => command.includes('& wait')), scenario !== 'helper-success');
    assert.match(result.details, scenario === 'helper-success' ? /Dual-Pointer MotionEvent/ : /Parallel Swipe Fallback/);

    const ctx = {
      bridge,
      resolveTargetPackage: () => undefined,
      touchEngine: { pinch: async () => result },
      checkInteractionHealth: async () => '\nDEVICE OBSERVATION: test health context',
    } as unknown as ServerContext;
    const output = await handleTouchTool(ctx, 'devgen_pinch', { direction: 'out' });
    const text = JSON.stringify(output);
    assert.match(text, new RegExp(`Dispatch Mode: ${mode}`));
    assert.match(text, /intended zoom outcome are unverified/);
    assert.doesNotMatch(text, /Dynamics: Concurrent dual-pointer gesture/);
    assert.match(text, /DEVICE OBSERVATION: test health context/);
  });
}

for (const gesture of ['tap', 'hold', 'swipe', 'curve', 'flick', 'pinch'] as const) {
  test(`touch physics dispatches ${gesture} without keyboard interlocks or corner relocation`, async () => {
    const commands: string[] = [];
    let keyboardReads = 0;
    const bridge = {
      resolveActiveSerial: async () => 'sensor-touch',
      getResolution: async () => ({ width: 1000, height: 1200 }),
      getKeyboardState: async () => {
        keyboardReads++;
        return { isKeyboardOpen: true, keyboardHeight: 600, occludedY: 600 };
      },
      getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
      invalidateHierarchyCache: () => {},
      executeShell: async (_serial: string, command: string) => { commands.push(command); return ''; },
    } as unknown as AdbBridge;
    const engine = new TouchEngine(bridge);
    if (gesture === 'tap' || gesture === 'hold') {
      const result = gesture === 'tap' ? await engine.tap(2, 1198) : await engine.pressAndHold(2, 1198);
      const point = result.target as { x: number; y: number };
      assert.ok(point.x < 10 && point.y > 1190, JSON.stringify(point));
    } else if (gesture === 'swipe') await engine.swipe(100, 1100, 200, 1000);
    else if (gesture === 'curve') await engine.swipeCurve(100, 1100, 200, 1000);
    else if (gesture === 'flick') await engine.flick('up', { startY: 1100 });
    else await engine.pinch('in', { centerY: 1100 });
    assert.ok(commands.some(command => command.includes('input ') || command.includes('DevGenPinch')));
    assert.equal(keyboardReads, 0);
  });
}

test('touch coordinate validation still rejects malformed input', async () => {
  const bridge = {
    resolveActiveSerial: async () => 'sensor-validation',
    getResolution: async () => ({ width: 1000, height: 1200 }),
  } as unknown as AdbBridge;
  await assert.rejects(new TouchEngine(bridge).tap(NaN, 10));
});

test('protocol scripts require a successful fresh build before testing compiled entrypoints', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.equal(manifest.scripts['test:protocol'], 'npm run build && npm run test:protocol:unit');
  assert.equal(manifest.scripts['test:protocol:unit'], 'tsx --test src/testing/test-mcp-safety.ts');
  assert.equal(manifest.scripts['test-mcp'], 'npm run build && tsx src/testing/test-mcp.ts');
  assert.match(manifest.scripts['test:all'], /(?:^|&&\s*)npm run test:protocol(?:\s*&&|$)/);
  for (const suite of ['test:context', 'test:visual', 'test:protocol:unit']) {
    assert.ok(manifest.scripts['check'].includes(`npm run ${suite}`),
      `npm run check must run ${suite} instead of leaving it to a manual run`);
  }
  assert.equal(manifest.scripts['prepublishOnly'], 'npm run check');
});

test('diagnostic arguments retain only reviewed numeric and boolean metadata', () => {
  assert.deepEqual(FrictionLogger.sanitizeArgs({
    text: 'secret', inputText: 'secret', password: 'secret', token: 123456,
    steps: [{ text: 'nested-secret' }], unknown: true, x: 42, durationMs: 65,
    settle: false, radius: Infinity, timeoutMs: 'secret', serial: 'secret',
  }), { x: 42, durationMs: 65, settle: false });
  assert.equal(FrictionLogger.sanitizeArgs({ text: 'secret' }), undefined);
  assert.equal(FrictionLogger.sanitizeArgs(undefined), undefined);
});

test('slow tool threshold sits above a measured settled-read cost', () => {
  const override = Number(process.env.DEVGEN_SLOW_TOOL_MS?.trim());
  if (Number.isFinite(override) && override > 0) return; // An explicit operator override is deliberate.
  assert.ok(FrictionLogger.SLOW_TOOL_THRESHOLD_MS >= 5000,
    'The spike threshold must leave room above the 2.6-3.9s a settled inspection measured over wireless ADB');
});

test('diagnostic errors redact raw, escaped, encoded and nested request strings', () => {
  const secret = "private value's বাংলা\nnext";
  const encoded = Buffer.from(secret).toString('base64');
  const escaped = secret.replace(/ /g, '%s').replace(/'/g, "'\\''");
  const message = `Failure: ${secret} | ${encoded} | ${escaped} | ${JSON.stringify(secret)} | nested-secret`;
  const sanitized = FrictionLogger.sanitizeError(message, { text: secret, steps: [{ text: 'nested-secret' }] });
  assert.doesNotMatch(sanitized, /private|nested-secret|বাংলা/);
  assert.ok(!sanitized.includes(encoded));
  assert.match(sanitized, /Failure: \[REDACTED\]/);
  assert.equal(FrictionLogger.sanitizeError('device offline', {}), 'device offline');
});

test('sensitive ADB failures omit command payload and process output', async () => {
  const bridge = new AdbBridge({ adbPath: process.execPath });
  await assert.rejects(bridge.exec(['-e', "console.error('payload-secret'); process.exit(7)"], 5000, true), {
    message: 'ADB command failed [sensitive payload omitted] (code 7)',
  });
});

test('sensitive ADB timeouts omit command payload', async () => {
  const bridge = new AdbBridge({ adbPath: process.execPath });
  await assert.rejects(bridge.exec(['-e', "setTimeout(() => console.log('payload-secret'), 10000)"], 100, true), {
    message: 'ADB command timed out after 100ms [sensitive payload omitted]',
  });
});

test('non-sensitive ADB failures preserve diagnostic output', async () => {
  const bridge = new AdbBridge({ adbPath: process.execPath });
  await assert.rejects(bridge.exec(['-e', "console.error('device offline'); process.exit(1)"], 5000), /device offline/);
});

test('MCP input failures redact payloads in both response and persistent journal', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-log-redaction-'));
  FrictionLogger.setBaseDir(root);
  const server = new Server({ name: 'redaction-test', version: '1.0.0' }, { capabilities: { tools: {}, prompts: {} } });
  const client = new Client({ name: 'redaction-client', version: '1.0.0' });
  t.after(async () => {
    await client.close(); await server.close();
    FrictionLogger.setBaseDir(path.resolve('.devgen', 'logs'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const application = Object.create(DevGenLiteMcpServer.prototype) as { registerHandlers(): void };
  Object.assign(application, {
    server,
    bridge: { resolveActiveSerial: async () => 'mock-device' },
    resolveTargetPackage: () => undefined,
    readInteractionSource: async () => undefined,
    invalidateSettledFreshness: () => {},
    touchEngine: { inputText: async (text: string) => { throw new Error(`Input failed: ${text}`); } },
  });
  application.registerHandlers();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport); await client.connect(clientTransport);
  const result = await client.callTool({ name: 'devgen_input_text', arguments: { text: 'private-password', dismissKeyboard: false } });
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /private-password/);
  assert.match(JSON.stringify(result), /REDACTED/);
  const journal = fs.readFileSync(path.join(root, 'friction.jsonl'), 'utf8');
  assert.doesNotMatch(journal, /private-password/);
  assert.deepEqual(JSON.parse(journal).argsSummary, { dismissKeyboard: false });
});

for (const scenario of ['missing-resolution', 'missing-ime-height', 'valid-boundary', 'closed']) {
  test(`devgen_lite_inspect_screen reports keyboard geometry without fabricated boundaries (${scenario})`, async (t) => {
    const serial = 'mock-keyboard-device';
    const calls: string[] = [];
    const bridge = {
      resolveActiveSerial: async (requested?: string) => {
        assert.equal(requested, serial);
        calls.push('resolve');
        return serial;
      },
      getResolution: async (requested: string) => {
        assert.equal(requested, serial);
        calls.push('resolution');
        return scenario === 'missing-resolution' ? undefined : { width: 1000, height: 1200 };
      },
      executeShell: async (requested: string, command: string) => {
        assert.equal(requested, serial);
        calls.push(command);
        if (command === "dumpsys input_method | grep -E 'mInputShown'") {
          assert.equal(scenario, 'missing-ime-height');
          return 'mInputShown=true';
        }
        assert.equal(command, "dumpsys window | grep -E 'mInputMethodWindowVisibleHeight|mPackageName.*inputmethod|mCurrentFocus'");
        return scenario === 'missing-ime-height' ? '' : `mInputMethodWindowVisibleHeight=${scenario === 'closed' ? 0 : 300}`;
      },
      readScreenContext: async (requested: string) => {
        assert.equal(requested, serial);
        calls.push('hierarchy');
        return {
          xml: '<hierarchy><node package="com.example.keyboard" class="android.view.View" bounds="[0,0][1000,1200]"/></hierarchy>',
          treePackage: 'com.example.keyboard', foregroundPackage: 'com.example.keyboard',
          foregroundActivity: 'Main', consistent: true,
        };
      },
      getKeyboardState(requested: string) {
        return AdbBridge.prototype.getKeyboardState.call(this as unknown as AdbBridge, requested);
      },
    };
    const server = new Server({ name: 'keyboard-output-test', version: '1.0.0' }, { capabilities: { tools: {}, prompts: {} } });
    const client = new Client({ name: 'keyboard-output-client', version: '1.0.0' });
    t.after(async () => { await client.close(); await server.close(); });
    // Bypass hardware/storage construction, but register the real production request handlers.
    const application = Object.create(DevGenLiteMcpServer.prototype) as {
      registerHandlers(): void;
    };
    Object.assign(application, {
      server, bridge,
    });
    application.registerHandlers();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({ name: 'devgen_lite_inspect_screen', arguments: { serial } });
    assert.notEqual(result.isError, true);
    assert.ok(Array.isArray(result.content));
    const text = result.content.map(item => item.type === 'text' ? item.text : '').join('\n');
    assert.doesNotMatch(text, /Y[= ≥]+(?:null|undefined|NaN)|1800/);
    if (scenario.startsWith('missing')) {
      assert.match(text, /occlusion boundary is unavailable/);
      assert.doesNotMatch(text, /are (?:currently )?occluded|covering screen below|Y=|Y ≥/);
    } else if (scenario === 'valid-boundary') {
      assert.match(text, /900/);
      assert.match(text, /300px/);
      assert.match(text, /individual element occlusion is not verified/);
    } else {
      assert.doesNotMatch(text, /Active Keyboard:|occluded|Occlusion Boundary:/);
    }
    assert.equal(calls.filter(call => call === 'hierarchy').length, 1);
    assert.equal(calls.filter(call => call === 'resolution').length, 1);
    assert.equal(calls.filter(call => call.startsWith('dumpsys')).length, scenario === 'missing-ime-height' ? 2 : 1);
  });
}

test('smoke plans and observation allowlist match registered input schemas', async (t) => {
  const server = new Server({ name: 'smoke-schema-test', version: '1' }, { capabilities: { tools: {}, prompts: {} } });
  const client = new Client({ name: 'smoke-schema-client', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  const application = Object.create(DevGenLiteMcpServer.prototype) as { registerHandlers(): void };
  Object.assign(application, { server });
  application.registerHandlers();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  const tools = new Map((await client.listTools()).tools.map(tool => [tool.name, tool]));
  for (const name of OBSERVATION_TOOLS) {
    assert.ok(tools.has(name), `Unregistered observation tool: ${name}`);
    assert.doesNotThrow(() => assertTestRequestAllowed('tools/call', { name }, false, false));
  }
  for (const request of [...OBSERVATION_SMOKE_REQUESTS, ...INTERACTION_SMOKE_REQUESTS]) {
    const tool = tools.get(request.name);
    assert.ok(tool, `Unregistered smoke tool: ${request.name}`);
    const args = { ...request.arguments, serial: 'smoke-device' };
    assert.equal(new AjvJsonSchemaValidator().getValidator(tool.inputSchema)(args).valid, true,
      `Invalid smoke arguments: ${request.name}`);
    const properties = tool.inputSchema.properties ?? {};
    for (const key of Object.keys(args)) {
      assert.ok(key in properties, `Undocumented smoke argument: ${request.name}.${key}`);
    }
  }
  for (const request of OBSERVATION_SMOKE_REQUESTS) {
    assert.doesNotThrow(() => assertTestRequestAllowed('tools/call', request, false, false));
  }
  for (const request of INTERACTION_SMOKE_REQUESTS) {
    assert.throws(() => assertTestRequestAllowed('tools/call', request, false, false));
    assert.doesNotThrow(() => assertTestRequestAllowed('tools/call', request, false, true));
  }
});

test('all registered tools declare additionalProperties: false and reject unknown arguments', async (t) => {
  const server = new Server({ name: 'schema-guard-test', version: '1' }, { capabilities: { tools: {}, prompts: {} } });
  const client = new Client({ name: 'schema-guard-client', version: '1' });
  t.after(async () => { await client.close(); await server.close(); });
  const application = Object.create(DevGenLiteMcpServer.prototype) as { registerHandlers(): void };
  Object.assign(application, { server });
  application.registerHandlers();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  await client.connect(ct);
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 7);
  for (const tool of tools) {
    assert.equal((tool.inputSchema as Record<string, unknown>).additionalProperties, false,
      `${tool.name} must declare additionalProperties: false`);
  }
  const result = await client.callTool({
    name: 'devgen_lite_extract_motion_physics',
    arguments: { samplingWindowMs: 500 },
  });
  assert.equal(result.isError, true);
  const textContent = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
  assert.match(textContent, /Invalid argument "samplingWindowMs"/);
});

test('package preview excludes compiled tests and preserves runtime assets', async () => {
  const repository = fileURLToPath(new URL('../../', import.meta.url));
  const command = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const args = process.platform === 'win32'
    ? ['/d', '/s', '/c', 'npm pack --dry-run --ignore-scripts --json']
    : ['pack', '--dry-run', '--ignore-scripts', '--json'];
  const { stdout } = await promisify(execFile)(command, args, {
    cwd: repository, timeout: 30000, maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, npm_config_update_notifier: 'false' },
  });
  const parsed = JSON.parse(stdout) as Record<string, { files: Array<{ path: string }> }>;
  const packages = Object.values(parsed);
  assert.equal(packages.length, 1);
  const files = packages[0].files.map(file => file.path);
  for (const required of ['package.json', 'README.md', 'LICENSE', 'instructions.md', 'dist/mcp/index.js', 'dist/mcp/server.js']) {
    assert.ok(files.includes(required), `Missing runtime asset: ${required}`);
  }
  assert.ok(!files.some(file => file.startsWith('dist/testing/')));
  assert.ok(!files.some(file => /(^|\/)(\.devgen|\.env|scratch|node_modules)(\/|$)/.test(file)));
  for (const file of files.filter(entry => entry.startsWith('dist/') && entry.endsWith('.js'))) {
    const source = path.join(repository, 'src', file.slice('dist/'.length).replace(/\.js$/, '.ts'));
    assert.ok(fs.existsSync(source),
      `Packaged build output has no source: ${file}. Clear dist before building so purged modules cannot ship.`);
  }
});

test('no-touch request boundary rejects touch, dismiss, and unreviewed tools', () => {
  for (const name of [
    'devgen_quick_tap', 'devgen_dispatch_gesture',
    'devgen_bootstrap_topology',
    'devgen_navigate_to', 'unreviewed_tool',
  ]) {
    assert.throws(() => assertTestRequestAllowed('tools/call', { name }, false, false), /No-touch test refuses/);
  }
  assert.throws(() => assertTestRequestAllowed('tools/call', {}, false, false));
  assert.doesNotThrow(() => assertTestRequestAllowed('tools/call', { name: 'devgen_lite_inspect_screen' }, false, false));
  assert.doesNotThrow(() => assertTestRequestAllowed('tools/call', { name: 'devgen_lite_dispatch_gesture' }, false, true));
});

test('protocol-only policy rejects every tool call even with interactions enabled', () => {
  for (const name of ['devgen_quick_tap', 'devgen_dump_hierarchy']) {
    assert.throws(() => assertTestRequestAllowed('tools/call', { name }, true, true), /must not invoke device tools/);
  }
  for (const method of ['initialize', 'tools/list']) {
    assert.doesNotThrow(() => assertTestRequestAllowed(method, {}, true, false));
  }
});

test('real stdio handshake and tool catalogue work without ADB or device tool calls', { timeout: 20000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-protocol-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL(
    import.meta.url.endsWith('.ts') ? '../../dist/testing/test-mcp.js' : './test-mcp.js',
    import.meta.url
  ));
  const repository = fileURLToPath(new URL('../../', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [entry, '--protocol-only', '--interactions'], {
    cwd: root,
    env: {
      ...process.env,
      ADB_PATH: path.join(root, 'nonexistent-adb'),
      DEVGEN_TEST_INTERACTIONS: '1',
    },
    timeout: 15000,
    maxBuffer: 2 * 1024 * 1024,
  });
  const manifest = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
    version: string;
  };
  assert.equal(MCP_SERVER_VERSION, manifest.version, 'MCP_SERVER_VERSION must match package.json.');
  assert.equal(MCP_SERVER_VERSION, '1.0.1', 'MCP server version must report 1.0.1.');
  assert.match(stdout, new RegExp(`Handshake \\(devgen-lite-mcp-server@${manifest.version.replaceAll('.', '\\.')}\\)`));
  assert.match(stdout, /Protocol-only verification passed/);
  assert.match(stdout, /No tools\/call requests were sent/);
  assert.ok(fs.existsSync(path.join(repository, 'dist', 'mcp', 'index.js')));
  assert.deepEqual(fs.readdirSync(root), [], 'Stateless bridge leaves zero filesystem footprint on startup');
});

test('serializeForDevice enforces FIFO concurrency per serial and runs distinct serials in parallel', async () => {
  const server = Object.create(DevGenLiteMcpServer.prototype) as DevGenLiteMcpServer;
  const executionLog: string[] = [];

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // 1. Same serial: FIFO ordering
  const p1 = server.serializeForDevice('device-fifo', async () => {
    executionLog.push('dev1:task1:start');
    await sleep(40);
    executionLog.push('dev1:task1:end');
    return 'result1';
  });

  const p2 = server.serializeForDevice('device-fifo', async () => {
    executionLog.push('dev1:task2:start');
    await sleep(10);
    executionLog.push('dev1:task2:end');
    return 'result2';
  });

  // 2. Different serial: runs concurrently without waiting for device-fifo
  const p3 = server.serializeForDevice('device-other', async () => {
    executionLog.push('dev2:task1:start');
    await sleep(15);
    executionLog.push('dev2:task1:end');
    return 'result3';
  });

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1, 'result1');
  assert.equal(r2, 'result2');
  assert.equal(r3, 'result3');

  // FIFO check: task1 must finish before task2 starts on device-fifo
  const dev1Task1EndIdx = executionLog.indexOf('dev1:task1:end');
  const dev1Task2StartIdx = executionLog.indexOf('dev1:task2:start');
  assert.ok(dev1Task1EndIdx < dev1Task2StartIdx, 'Task 1 must complete before Task 2 starts on the same device');

  // Concurrent check: dev2:task1 must finish before dev1:task1 finishes (since 15ms < 40ms)
  const dev2Task1EndIdx = executionLog.indexOf('dev2:task1:end');
  assert.ok(dev2Task1EndIdx < dev1Task1EndIdx, 'Distinct device serials must execute concurrently without blocking');

  // 3. Fault isolation: error in first task does not abort subsequent queued tasks
  let taskRunAfterFailure = false;
  const failingTask = server.serializeForDevice('device-fault', async () => {
    throw new Error('Hardware glitch');
  });
  const subsequentTask = server.serializeForDevice('device-fault', async () => {
    taskRunAfterFailure = true;
    return 'recovered';
  });

  await assert.rejects(failingTask, /Hardware glitch/);
  const recoveredResult = await subsequentTask;
  assert.equal(recoveredResult, 'recovered');
  assert.equal(taskRunAfterFailure, true);

  // 4. Memory cleanup check: idle device queues are deleted once settled
  await sleep(10);
  assert.equal(server.getDeviceQueues().get('device-fifo'), undefined, 'Idle device queues must be cleaned up from memory');
  assert.equal(server.getDeviceQueues().get('device-other'), undefined, 'Idle device queues must be cleaned up from memory');
  assert.equal(server.getDeviceQueues().get('device-fault'), undefined, 'Idle device queues must be cleaned up from memory');
});

test('DexDeployer enforces SHA-256 verification, chmod 444, strict size fallback, path validation, and cache isolation', async () => {
  const rawContent = 'test-dex-payload-content';
  const payload = Buffer.from(rawContent, 'utf8').toString('base64');
  const expectedSize = Buffer.from(rawContent, 'utf8').length;
  const expectedSha256 = crypto.createHash('sha256').update(rawContent, 'utf8').digest('hex');
  const remotePath = '/data/local/tmp/test.dex';

  // 1. Invalid deployment paths rejected before any shell command
  for (const bad of ['/tmp/evil.dex', '/data/local/tmp/a;id.dex', '/data/local/tmp/../x.dex', '/data/local/tmp/test.jar']) {
    assert.throws(() => new DexDeployer({ remotePath: bad, base64: payload }), /Invalid DEX deployment path/);
  }

  // 2. Correct SHA-256 match (case-insensitive uppercase hex) with read-only chmod 444 deployment
  {
    const deployer = new DexDeployer({ remotePath, base64: payload });
    const cmds: string[] = [];
    let deployed = false;
    const bridge = {
      executeShell: async (_serial: string, cmd: string) => {
        cmds.push(cmd);
        if (cmd.startsWith('sha256sum ')) {
          return deployed ? `${expectedSha256.toUpperCase()}  ${remotePath}` : '';
        }
        if (cmd.startsWith('command -v sha256sum')) return '/system/bin/sha256sum';
        if (cmd.startsWith('rm -f ') && cmd.includes('base64 -d')) {
          deployed = true;
          return '';
        }
        return '';
      },
    } as unknown as AdbBridge;
    await deployer.ensureDeployed(bridge, 'device-sha-ok');
    assert.equal(deployer.getVerificationMode('device-sha-ok'), 'sha256');
    assert.equal(deployer.getVerificationMode('device-other'), undefined, 'per-device isolation');
    const writeCmd = cmds.find((c) => c.includes('base64 -d'));
    assert.ok(writeCmd?.startsWith(`rm -f ${remotePath} && `), 'must unlink existing read-only file first');
    assert.ok(writeCmd?.endsWith(`chmod 444 ${remotePath}`), 'must deploy with read-only chmod 444');

    // Cached second call does not hit device again
    const beforeCached = cmds.length;
    await deployer.ensureDeployed(bridge, 'device-sha-ok');
    assert.equal(cmds.length, beforeCached);
  }

  // 3. Equal-size corrupted DEX fails SHA-256 check, triggers redeploy, and cleans up on persistent mismatch (no base64 in error)
  {
    const deployer = new DexDeployer({ remotePath, base64: payload });
    const badHash = '0'.repeat(64);
    const cmds: string[] = [];
    const bridge = {
      executeShell: async (_serial: string, cmd: string) => {
        cmds.push(cmd);
        if (cmd.startsWith('sha256sum ')) return `${badHash}  ${remotePath}`;
        return '';
      },
    } as unknown as AdbBridge;
    await assert.rejects(
      deployer.ensureDeployed(bridge, 'device-corrupt'),
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        return /sha256_mismatch/.test(msg) && !msg.includes(payload) && !msg.includes('device-corrupt');
      }
    );
    assert.equal(deployer.getVerificationMode('device-corrupt'), undefined, 'failed deploy must not cache');
    assert.ok(cmds.some((c) => c === `rm -f ${remotePath}`), 'failed post-verify must remove corrupt file');
  }

  // 4. Malformed sha256sum output rejected when sha256sum tool exists (does not silently fall back)
  for (const badOut of [
    `${expectedSha256}  /data/local/tmp/other.dex`,
    `${expectedSha256.slice(0, 32)}  ${remotePath}`,
    `prefix ${expectedSha256}  ${remotePath}`,
  ]) {
    const deployer = new DexDeployer({ remotePath, base64: payload });
    const bridge = {
      executeShell: async (_serial: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) return badOut;
        if (cmd.startsWith('command -v sha256sum')) return '/system/bin/sha256sum';
        return '';
      },
    } as unknown as AdbBridge;
    await assert.rejects(deployer.ensureDeployed(bridge, 'device-malformed-sha'), /sha256_missing_or_malformed/);
  }

  // 5. Missing sha256sum uses strict wc -c fallback, discloses mode, and never leaks raw serial to stderr
  {
    const deployer = new DexDeployer({ remotePath, base64: payload });
    const rawSerial = 'RAW_FALLBACK_SERIAL_77';
    const stderrLines: string[] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => { stderrLines.push(args.map(String).join(' ')); };
    try {
      const bridge = {
        executeShell: async (_serial: string, cmd: string) => {
          if (cmd.startsWith('sha256sum ')) throw new Error('sha256sum: not found');
          if (cmd.startsWith('command -v sha256sum')) return '';
          if (cmd.startsWith('wc -c < ')) return `${expectedSize}\n`;
          return '';
        },
      } as unknown as AdbBridge;
      await deployer.ensureDeployed(bridge, rawSerial);
      assert.equal(deployer.getVerificationMode(rawSerial), 'size_fallback');
      assert.ok(stderrLines.some((l) => l.includes('not cryptographic integrity')));
      assert.ok(!stderrLines.join('\n').includes(rawSerial));
    } finally {
      console.error = origErr;
    }
  }

  // 6. Malformed wc -c / ls -l style output rejected in size fallback
  for (const badSizeOut of [`-rw-r--r-- 1 root root ${expectedSize} 2026-01-01 00:00 test.dex`, `${expectedSize} bytes`, '999']) {
    const deployer = new DexDeployer({ remotePath, base64: payload });
    const bridge = {
      executeShell: async (_serial: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) throw new Error('sha256sum: not found');
        if (cmd.startsWith('command -v sha256sum')) return '';
        if (cmd.startsWith('wc -c < ')) return badSizeOut;
        return '';
      },
    } as unknown as AdbBridge;
    await assert.rejects(
      deployer.ensureDeployed(bridge, 'device-bad-size'),
      /size_malformed|size_mismatch/
    );
  }

  // 7. Read-only redeployment recovers cleanly when existing DEX fails SHA-256
  {
    const deployer = new DexDeployer({ remotePath, base64: payload });
    let phase: 'stale' | 'fresh' = 'stale';
    const bridge = {
      executeShell: async (_serial: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) {
          return `${phase === 'stale' ? 'f'.repeat(64) : expectedSha256}  ${remotePath}`;
        }
        if (cmd.startsWith('rm -f ') && cmd.includes('base64 -d') && cmd.includes('chmod 444')) {
          phase = 'fresh';
          return '';
        }
        return '';
      },
    } as unknown as AdbBridge;
    await deployer.ensureDeployed(bridge, 'device-redeploy');
    assert.equal(phase, 'fresh');
    assert.equal(deployer.getVerificationMode('device-redeploy'), 'sha256');
  }

  // 8. Cache invalidation helper detects missing/corrupt DEX execution errors
  assert.equal(DexDeployer.isMissingOrCorruptDexError('java.lang.ClassNotFoundException: devgen.DevGenClip'), true);
  assert.equal(DexDeployer.isMissingOrCorruptDexError('Failed to open dex file'), true);
  assert.equal(DexDeployer.isMissingOrCorruptDexError('DEVGEN_CLIP_OK'), false);
});

test('P0 regression: text input never leaks expected or actual sentinels in serialized MCP responses, snapshots, or friction.jsonl', async (t) => {
  const EXPECTED = 'SENSITIVE_EXPECTED_OTP_839271';
  const ACTUAL = 'SENSITIVE_ACTUAL_MESSAGE_927184';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-p0-privacy-'));
  FrictionLogger.setBaseDir(root);
  t.after(() => {
    FrictionLogger.setBaseDir(path.resolve('.devgen', 'logs'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const makeMcpHarness = async (options: {
    xml: string;
    executeShell?: (serial: string, cmd: string) => Promise<string>;
    postXml?: string;
    packageName?: string;
  }) => {
    const pkg = options.packageName ?? 'com.example.otp';
    const server = new Server({ name: 'p0-privacy-test', version: '1.0.0' }, { capabilities: { tools: {}, prompts: {} } });
    const client = new Client({ name: 'p0-privacy-client', version: '1.0.0' });
    const bridge = {
      resolveActiveSerial: async () => 'mock-p0-serial',
      invalidateHierarchyCache: () => {},
      executeShell: options.executeShell ?? (async () => ''),
      dumpUiHierarchy: async () => options.xml,
      dismissKeyboard: async () => ({ status: 'dismissed' as const, backKeyDispatched: true }),
      readScreenContext: async () => ({
        xml: options.postXml ?? options.xml,
        treePackage: pkg,
        foregroundPackage: pkg,
        foregroundActivity: 'MainActivity',
        consistent: true,
        settled: true,
        settleLatencyMs: 20,
        settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' as const,
      }),
      getFocusedApp: async () => ({ packageName: pkg, activityName: 'MainActivity' }),
    } as unknown as AdbBridge;
    const touchEngine = new TouchEngine(bridge);
    const application = Object.create(DevGenLiteMcpServer.prototype) as { registerHandlers(): void };
    Object.assign(application, {
      server,
      bridge,
      touchEngine,
    });
    application.registerHandlers();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return {
      client,
      touchEngine,
      close: async () => {
        await client.close();
        await server.close();
      },
    };
  };

  const assertNoSentinels = (serialized: string, label: string) => {
    assert.ok(!serialized.includes(EXPECTED), `${label} must not contain expected sentinel`);
    assert.ok(!serialized.includes(ACTUAL), `${label} must not contain actual sentinel`);
  };

  // 1. Successful text input (normal verification) + 6. safe diagnostic metadata + 7. post-input nextElementsSummary
  {
    const xml = `<hierarchy><node package="com.example.otp" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]"><node package="com.example.otp" class="android.widget.EditText" focused="true" resource-id="com.example.otp:id/otp_input" text="${EXPECTED}" content-desc="${EXPECTED}" bounds="[0,0][200,80]"/><node package="com.example.otp" class="android.widget.Button" clickable="true" text="Verify" bounds="[0,100][200,180]"/></node></hierarchy>`;
    const h = await makeMcpHarness({ xml, postXml: xml });
    try {
      const res = await h.client.callTool({
        name: 'devgen_lite_dispatch_gesture',
        arguments: { action: 'text', text: EXPECTED, targetPackage: 'com.example.otp', dismissKeyboard: false, verifyDelivery: true },
      });
      const serialized = JSON.stringify(res);
      assert.equal(res.isError, undefined);
      assertNoSentinels(serialized, 'successful input MCP response');
      assert.match(serialized, /EXACT_MATCH/);
      assert.match(serialized, /"characterCount":29/);
      assert.match(serialized, /"dispatchMethod":"typed"/);
      assert.match(serialized, /"verificationPerformed":true/);
      assert.match(serialized, /Verify/);
    } finally {
      await h.close();
    }
  }

  // 2, 3, 4, 5. Verification mismatch must not expose expected OR actual sentinel in MCP error OR friction.jsonl
  {
    const mismatchXml = `<hierarchy><node package="com.example.otp" class="android.widget.EditText" focused="true" text="${ACTUAL}" bounds="[0,0][200,80]"/></hierarchy>`;
    const h = await makeMcpHarness({ xml: mismatchXml });
    try {
      const res = await h.client.callTool({
        name: 'devgen_lite_dispatch_gesture',
        arguments: { action: 'text', text: EXPECTED, targetPackage: 'com.example.otp', dismissKeyboard: false },
      });
      const serialized = JSON.stringify(res);
      assert.equal(res.isError, true);
      assertNoSentinels(serialized, 'mismatch MCP error response');
      assert.match(serialized, /Input verification failed: Focused field content did not match\./);
      const journal = fs.readFileSync(path.join(root, 'friction.jsonl'), 'utf8');
      assertNoSentinels(journal, 'friction.jsonl after mismatch');
      assert.match(journal, /Focused field content did not match\./);
    } finally {
      await h.close();
    }
  }

  // 2b. Empty focused field mismatch
  {
    const emptyXml = '<hierarchy><node package="com.example.otp" class="android.widget.EditText" focused="true" text="" bounds="[0,0][200,80]"/></hierarchy>';
    const h = await makeMcpHarness({ xml: emptyXml });
    try {
      const res = await h.client.callTool({
        name: 'devgen_lite_dispatch_gesture',
        arguments: { action: 'text', text: EXPECTED, targetPackage: 'com.example.otp', dismissKeyboard: false },
      });
      const serialized = JSON.stringify(res);
      assert.equal(res.isError, true);
      assertNoSentinels(serialized, 'empty-field MCP error response');
      assert.match(serialized, /Input verification failed: Focused field was empty\./);
    } finally {
      await h.close();
    }
  }

  // 7. Direct verificationSnapshot redaction & redacted waitForScreenSettled convergence
  {
    const actualXml = `<hierarchy><node package="com.example.otp" class="android.widget.EditText" focused="true" text="${ACTUAL}" content-desc="${ACTUAL}" bounds="[0,0][200,80]"/></hierarchy>`;
    const bridge = {
      resolveActiveSerial: async () => 'snap-serial',
      invalidateHierarchyCache: () => {},
      executeShell: async () => '',
      dumpUiHierarchy: async () => actualXml,
    } as unknown as AdbBridge;
    const directRes = await new TouchEngine(bridge).inputText(ACTUAL, {
      dismissKeyboard: false,
      packageName: 'com.example.otp',
    });
    assertNoSentinels(JSON.stringify(directRes), 'direct TouchEngine.inputText result');
    assert.equal(directRes.verificationSnapshot?.redacted, true);
    assert.match(directRes.verificationSnapshot?.xml ?? '', /text="\[REDACTED\]"/);
    assert.deepEqual(directRes.target, { length: ACTUAL.length, method: 'typed' });

    const settleBridge = new AdbBridge();
    let reads = 0;
    settleBridge.dumpUiHierarchy = async () => { reads++; return actualXml; };
    const settled = await settleBridge.waitForScreenSettled(
      'snap-serial',
      '<hierarchy><node package="com.example.otp" class="android.widget.EditText" focused="true" text="" bounds="[0,0][200,80]"/></hierarchy>',
      500,
      directRes.verificationSnapshot
    );
    assert.equal(settled.settled, true);
    assert.equal(settled.transitionOccurred, true);
    assert.equal(settled.settleEvidence, 'CONSECUTIVE_DUMPS_AGREED');
    assert.equal(reads, 1);
  }

  // 8. Unicode & multiline behavior (promoted clean-room clipboard success + failure without leaking sentinel)
  {
    const unicodePayload = `বাংলা ${EXPECTED}\nline2`;
    const xml = `<hierarchy><node package="com.example.otp" class="android.widget.EditText" focused="true" text="${unicodePayload.replace(/\n/g, '&#10;')}" bounds="[0,0][200,80]"/></hierarchy>`;
    ClipboardHelper.clearDeploymentCache('mock-p0-serial');
    let clipboardOk = true;
    const origSetStdin = ClipboardHelper.setClipboardWithStdin;
    const origClearDetail = ClipboardHelper.clearClipboardWithDetail;
    ClipboardHelper.setClipboardWithStdin = async () => clipboardOk;
    ClipboardHelper.clearClipboardWithDetail = async () => ({ status: 'CLEARED' });
    try {
      const okHarness = await makeMcpHarness({ xml });
      try {
        const okRes = await okHarness.client.callTool({
          name: 'devgen_lite_dispatch_gesture',
          arguments: { action: 'text', text: unicodePayload, targetPackage: 'com.example.otp', dismissKeyboard: false },
        });
        const serialized = JSON.stringify(okRes);
        assert.equal(okRes.isError, undefined, serialized);
        assertNoSentinels(serialized, 'unicode clipboard success response');
        assert.match(serialized, /"dispatchMethod":"clipboard"/);
        assert.match(serialized, /"clipboardCleanup":"CLEARED"/);
        assert.match(serialized, /EXACT_MATCH/);
      } finally {
        await okHarness.close();
      }

      clipboardOk = false;
      const failHarness = await makeMcpHarness({ xml });
      try {
        const failRes = await failHarness.client.callTool({
          name: 'devgen_lite_dispatch_gesture',
          arguments: { action: 'text', text: unicodePayload, targetPackage: 'com.example.otp', dismissKeyboard: false },
        });
        const serialized = JSON.stringify(failRes);
        assert.equal(failRes.isError, true);
        assertNoSentinels(serialized, 'unicode clipboard failure response');
        assert.match(serialized, /AMBIGUOUS_SET/);
      } finally {
        await failHarness.close();
      }
    } finally {
      ClipboardHelper.setClipboardWithStdin = origSetStdin;
      ClipboardHelper.clearClipboardWithDetail = origClearDetail;
    }
  }

  // 9. Password-field verification stays safely unverifiable and leak-free
  {
    const pwXml = `<hierarchy><node package="com.example.otp" class="android.widget.EditText" focused="true" password="true" text="${ACTUAL}" bounds="[0,0][200,80]"/></hierarchy>`;
    const h = await makeMcpHarness({ xml: pwXml });
    try {
      const res = await h.client.callTool({
        name: 'devgen_lite_dispatch_gesture',
        arguments: { action: 'text', text: EXPECTED, targetPackage: 'com.example.otp', dismissKeyboard: false },
      });
      const serialized = JSON.stringify(res);
      assert.equal(res.isError, undefined);
      assertNoSentinels(serialized, 'password field MCP response');
      assert.match(serialized, /MASKED_UNVERIFIABLE/);
    } finally {
      await h.close();
    }
  }

  // 10. Fast-path (verifyDelivery: false) never leaks sentinels
  {
    const fastXml = `<hierarchy><node package="com.example.otp" class="android.widget.EditText" focused="true" text="${ACTUAL}" bounds="[0,0][200,80]"/></hierarchy>`;
    const h = await makeMcpHarness({ xml: fastXml, postXml: fastXml });
    try {
      const res = await h.client.callTool({
        name: 'devgen_lite_dispatch_gesture',
        arguments: { action: 'text', text: EXPECTED, targetPackage: 'com.example.otp', verifyDelivery: false, dismissKeyboard: false },
      });
      const serialized = JSON.stringify(res);
      assert.equal(res.isError, undefined);
      assertNoSentinels(serialized, 'fast-path MCP response');
      assert.match(serialized, /"verificationPerformed":false/);
      assert.match(serialized, /FAST_PATH_DISPATCHED/);
    } finally {
      await h.close();
    }
  }

  // Final check across entire friction.jsonl file
  const finalJournal = fs.readFileSync(path.join(root, 'friction.jsonl'), 'utf8');
  assertNoSentinels(finalJournal, 'entire friction.jsonl');
});

test('P1 privacy: friction logs pseudonymize device serials and omit package/crash details by default', async (t) => {
  const RAW_SERIAL = 'RAW_DEVICE_SERIAL_XYZ987';
  const OTHER_SERIAL = 'RAW_DEVICE_SERIAL_OTHER';
  const PKG = 'com.private.banking.app';
  const CRASH_DETAIL = `FATAL EXCEPTION: main\nProcess: ${PKG}, PID: 1234\njava.lang.IllegalStateException: crash`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-p1-privacy-'));
  const prevEnv = process.env.DEVGEN_FRICTION_LOG_PACKAGES;
  delete process.env.DEVGEN_FRICTION_LOG_PACKAGES;
  FrictionLogger.setBaseDir(root);
  t.after(() => {
    if (prevEnv === undefined) delete process.env.DEVGEN_FRICTION_LOG_PACKAGES;
    else process.env.DEVGEN_FRICTION_LOG_PACKAGES = prevEnv;
    FrictionLogger.setBaseDir(path.resolve('.devgen', 'logs'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Stable hashing & idempotency
  const hashA1 = FrictionLogger.pseudonymizeSerial(RAW_SERIAL);
  const hashA2 = FrictionLogger.pseudonymizeSerial(RAW_SERIAL);
  const hashB = FrictionLogger.pseudonymizeSerial(OTHER_SERIAL);
  assert.ok(hashA1 && /^device:[0-9a-f]{12}$/.test(hashA1));
  assert.equal(hashA1, hashA2);
  assert.notEqual(hashA1, hashB);
  assert.equal(FrictionLogger.pseudonymizeSerial(hashA1), hashA1);
  assert.ok(!hashA1.includes(RAW_SERIAL));

  // Default: raw serial hashed, targetPackage & APP_CRASH details omitted
  FrictionLogger.record({
    timestamp: new Date().toISOString(),
    toolName: 'gesture_crash_watchdog',
    errorMessage: 'Application Fatal Crash or ANR detected in Android OS telemetry!',
    type: 'APP_CRASH',
    targetPackage: PKG,
    serial: RAW_SERIAL,
    details: CRASH_DETAIL,
  });

  const defaultLine = fs.readFileSync(path.join(root, 'friction.jsonl'), 'utf8').trim();
  assert.ok(!defaultLine.includes(RAW_SERIAL), 'raw serial must not be persisted');
  assert.ok(!defaultLine.includes(PKG), 'targetPackage must not be persisted by default');
  assert.ok(!defaultLine.includes('FATAL EXCEPTION'), 'APP_CRASH details must not be persisted by default');
  const parsedDefault = JSON.parse(defaultLine) as Record<string, unknown>;
  assert.equal(parsedDefault.serial, hashA1);
  assert.equal(parsedDefault.targetPackage, undefined);
  assert.equal(parsedDefault.details, undefined);

  // Opt-in: DEVGEN_FRICTION_LOG_PACKAGES=1 allows package + crash details, while serial stays hashed
  process.env.DEVGEN_FRICTION_LOG_PACKAGES = '1';
  FrictionLogger.record({
    timestamp: new Date().toISOString(),
    toolName: 'gesture_crash_watchdog',
    errorMessage: 'Application Fatal Crash or ANR detected in Android OS telemetry!',
    type: 'APP_CRASH',
    targetPackage: PKG,
    serial: RAW_SERIAL,
    details: CRASH_DETAIL,
  });
  const lines = fs.readFileSync(path.join(root, 'friction.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  const parsedOptIn = JSON.parse(lines[1]) as Record<string, unknown>;
  assert.equal(parsedOptIn.serial, hashA1);
  assert.equal(parsedOptIn.targetPackage, PKG);
  assert.equal(parsedOptIn.details, CRASH_DETAIL);

  // Crash radar stderr must not log raw serial on failure
  const stderrLines: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => { stderrLines.push(args.map(String).join(' ')); };
  try {
    const failingBridge = {
      executeShell: async () => { throw new Error('logcat unavailable'); },
    } as unknown as AdbBridge;
    const alert = await SubconsciousAnomalyRadar.inspectCrash(failingBridge, RAW_SERIAL, PKG);
    assert.equal(alert, null);
  } finally {
    console.error = origConsoleError;
  }
  const combinedStderr = stderrLines.join('\n');
  assert.ok(!combinedStderr.includes(RAW_SERIAL), 'crash radar stderr must not contain raw serial');
  assert.ok(combinedStderr.includes(hashA1), 'crash radar stderr should include pseudonymized device tag');
});

test('P2 privacy: MCP crash alerts suppress raw logcat excerpts and sentinels by default while keeping safe structured diagnostics', async (t) => {
  const TOKEN = 'PRIVATE_TOKEN_CRASH_839271';
  const USER_TEXT = 'PRIVATE_USER_TEXT_927184';
  const FILE_PATH = 'PRIVATE_FILE_PATH_731902';
  const PKG = 'com.example.crashp2';
  const RAW_SERIAL = 'SERIAL_P2_CRASH_001';
  const javaCrash = [
    `11-16 11:34:59.808 26997 26997 E AndroidRuntime: FATAL EXCEPTION: main`,
    `11-16 11:34:59.808 26997 26997 E AndroidRuntime: Process: ${PKG}, PID: 26997`,
    `11-16 11:34:59.808 26997 26997 E AndroidRuntime: java.lang.IllegalStateException: Auth failed token=${TOKEN} input=${USER_TEXT} path=/data/user/0/${FILE_PATH}/session.db`,
    `11-16 11:34:59.808 26997 26997 E AndroidRuntime: \tat com.example.crashp2.MainActivity.onCreate(MainActivity.kt:42)`,
    `11-16 11:34:59.808 26997 26997 E AndroidRuntime: \tat com.example.crashp2.BadFrame.load(/data/${FILE_PATH}/bad.kt:9)`,
    `11-16 11:34:59.808 26997 26997 E AndroidRuntime: \tat android.app.Activity.performCreate(Activity.java:8595)`,
    `11-16 11:34:59.808 26997 26997 E AndroidRuntime: Caused by: java.io.IOException: cannot open ${FILE_PATH}`,
  ].join('\n');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-p2-privacy-'));
  const prevRaw = process.env.DEVGEN_INCLUDE_RAW_CRASH_EXCERPT;
  const prevPkg = process.env.DEVGEN_FRICTION_LOG_PACKAGES;
  delete process.env.DEVGEN_INCLUDE_RAW_CRASH_EXCERPT;
  delete process.env.DEVGEN_FRICTION_LOG_PACKAGES;
  FrictionLogger.setBaseDir(root);
  const stderrLines: string[] = [];
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => { stderrLines.push(args.map(String).join(' ')); };

  t.after(() => {
    console.error = origConsoleError;
    if (prevRaw === undefined) delete process.env.DEVGEN_INCLUDE_RAW_CRASH_EXCERPT;
    else process.env.DEVGEN_INCLUDE_RAW_CRASH_EXCERPT = prevRaw;
    if (prevPkg === undefined) delete process.env.DEVGEN_FRICTION_LOG_PACKAGES;
    else process.env.DEVGEN_FRICTION_LOG_PACKAGES = prevPkg;
    FrictionLogger.setBaseDir(path.resolve('.devgen', 'logs'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const assertNoCrashSentinels = (text: string, label: string) => {
    assert.ok(!text.includes(TOKEN), `${label} must not contain token sentinel`);
    assert.ok(!text.includes(USER_TEXT), `${label} must not contain user-text sentinel`);
    assert.ok(!text.includes(FILE_PATH), `${label} must not contain file-path sentinel`);
    assert.ok(!text.includes(RAW_SERIAL), `${label} must not contain raw serial`);
  };

  // 1. Actual serialized MCP response via tap (checkInteractionHealth / observeContactOutcome)
  const server = new Server({ name: 'p2-privacy-test', version: '1.0.0' }, { capabilities: { tools: {}, prompts: {} } });
  const client = new Client({ name: 'p2-privacy-client', version: '1.0.0' });
  const xml = `<hierarchy><node package="${PKG}" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]"/></hierarchy>`;
  const bridge = {
    resolveActiveSerial: async () => RAW_SERIAL,
    invalidateHierarchyCache: () => {},
    getResolution: async () => ({ width: 1080, height: 1920 }),
    executeShell: async (_serial: string, cmd: string) => (cmd.includes('logcat -d -b crash') ? javaCrash : ''),
    readScreenContext: async () => ({
      xml,
      treePackage: PKG,
      foregroundPackage: PKG,
      foregroundActivity: 'MainActivity',
      consistent: true,
      settled: true,
      settleLatencyMs: 10,
      settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' as const,
    }),
    getFocusedApp: async () => ({ packageName: PKG, activityName: 'MainActivity' }),
  } as unknown as AdbBridge;
  const application = Object.create(DevGenLiteMcpServer.prototype) as { registerHandlers(): void };
  Object.assign(application, { server, bridge, touchEngine: new TouchEngine(bridge) });
  application.registerHandlers();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const res = await client.callTool({
      name: 'devgen_lite_dispatch_gesture',
      arguments: { action: 'tap', x: 100, y: 100, targetPackage: PKG, settle: false },
    });
    const serialized = JSON.stringify(res);
    assert.equal(res.isError, undefined);
    assertNoCrashSentinels(serialized, 'default MCP crash alert response');
    assert.match(serialized, /APP_CRASH_OR_ANR/);
    assert.match(serialized, /Incident ID: crash:[0-9a-f]{12}/);
    assert.match(serialized, /JAVA_CRASH/);
    assert.match(serialized, /11-16 11:34:59\.808/);
    assert.match(serialized, /java\.lang\.IllegalStateException/);
    assert.match(serialized, /MainActivity\.onCreate\(MainActivity\.kt:42\)/);
    assert.match(serialized, /Message: \[REDACTED by default\]/);
    assert.doesNotMatch(serialized, /BadFrame/);
  } finally {
    await client.close();
    await server.close();
  }

  // 2. friction.jsonl must not contain sentinels even when DEVGEN_FRICTION_LOG_PACKAGES=1
  const journalDefault = fs.readFileSync(path.join(root, 'friction.jsonl'), 'utf8');
  assertNoCrashSentinels(journalDefault, 'friction.jsonl default');
  assertNoCrashSentinels(stderrLines.join('\n'), 'stderr default');

  process.env.DEVGEN_FRICTION_LOG_PACKAGES = '1';
  const alertWithPkgLog = await SubconsciousAnomalyRadar.inspectCrash(
    { executeShell: async () => `${javaCrash}\n` } as unknown as AdbBridge,
    'serial-p2-pkg-optin',
    PKG
  );
  assert.ok(alertWithPkgLog);
  assert.equal(alertWithPkgLog.diagnostic?.rawExcerptIncluded, false);
  assertNoCrashSentinels(JSON.stringify(alertWithPkgLog), 'inspectCrash with package logging only');

  // 3. ANR and native crash classification stay safe and leak-free
  const anrLog = `11-16 12:00:01.123 100 100 E ActivityManager: ANR in ${PKG} (${PKG}/.MainActivity)\nReason: ${USER_TEXT} ${TOKEN} /data/${FILE_PATH}`;
  const anrAlert = await SubconsciousAnomalyRadar.inspectCrash(
    { executeShell: async () => anrLog } as unknown as AdbBridge,
    'serial-p2-anr',
    PKG
  );
  assert.equal(anrAlert?.diagnostic?.classification, 'ANR');
  assert.equal(anrAlert?.diagnostic?.exceptionType, 'ANR');
  assertNoCrashSentinels(JSON.stringify(anrAlert), 'ANR alert default');

  const nativeLog = `11-16 12:01:02.456 200 200 F libc: Fatal signal 11 (SIGSEGV), code 1, fault addr 0x0 in tid 200 (${PKG})\n#00 pc 0x1234 /data/${FILE_PATH}/${TOKEN}`;
  const nativeAlert = await SubconsciousAnomalyRadar.inspectCrash(
    { executeShell: async () => nativeLog } as unknown as AdbBridge,
    'serial-p2-native',
    PKG
  );
  assert.equal(nativeAlert?.diagnostic?.classification, 'NATIVE_CRASH');
  assert.match(nativeAlert?.diagnostic?.exceptionType ?? '', /SIGSEGV/);
  assertNoCrashSentinels(JSON.stringify(nativeAlert), 'native crash alert default');

  // 4. Explicit local opt-in DEVGEN_INCLUDE_RAW_CRASH_EXCERPT=1 works only when enabled
  process.env.DEVGEN_INCLUDE_RAW_CRASH_EXCERPT = '1';
  const rawOptInAlert = await SubconsciousAnomalyRadar.inspectCrash(
    { executeShell: async () => javaCrash } as unknown as AdbBridge,
    'serial-p2-raw-optin',
    PKG
  );
  assert.equal(rawOptInAlert?.diagnostic?.rawExcerptIncluded, true);
  assert.equal(rawOptInAlert?.diagnostic?.messageRedacted, false);
  assert.match(rawOptInAlert?.details ?? '', /\[Raw local excerpt — DEVGEN_INCLUDE_RAW_CRASH_EXCERPT=1\]/);
  assert.ok(rawOptInAlert?.details.includes(TOKEN));
});

test('Phase 4 review: redactInputFieldText handles quoted >, single quotes, escaped entities, Unicode, and multiline values', () => {
  const cases = [
    {
      name: 'literal > inside double-quoted attribute',
      xml: '<hierarchy><node class="android.widget.EditText" text="a > SECRET_GT" bounds="[0,0][100,50]"/><node class="android.widget.Button" text="OK" bounds="[0,60][100,100]"/></hierarchy>',
      forbidden: 'SECRET_GT',
      preserved: 'text="OK"',
    },
    {
      name: 'single-quoted text and matching content-desc',
      xml: "<hierarchy><node class='android.widget.EditText' text='SECRET_SQ' content-desc='SECRET_SQ' bounds='[0,0][100,50]'/></hierarchy>",
      forbidden: 'SECRET_SQ',
      preserved: "text='[REDACTED]'",
    },
    {
      name: 'XML-escaped entities',
      xml: '<hierarchy><node class="android.widget.EditText" text="SECRET&quot;&gt;&amp;VAL" bounds="[0,0][100,50]"/></hierarchy>',
      forbidden: 'SECRET',
      preserved: 'text="[REDACTED]"',
    },
    {
      name: 'Unicode and multiline text',
      xml: '<hierarchy><node class="android.widget.EditText" text="বাংলা 🔒 SECRET_UNI\nline2" bounds="[0,0][100,50]"/></hierarchy>',
      forbidden: 'SECRET_UNI',
      preserved: 'text="[REDACTED]"',
    },
  ];
  for (const c of cases) {
    const out = UiNodeFinder.redactInputFieldText(c.xml);
    assert.ok(!out.includes(c.forbidden), `${c.name}: must redact ${c.forbidden}`);
    assert.ok(out.includes(c.preserved), `${c.name}: must preserve ${c.preserved}`);
  }
});

test('Phase 1 privacy: centralized redaction protects password and editable fields across inspect, wait, touch, errors, and temp cleanup', async (t) => {
  const PW_TEXT = 'PHASE1_PW_SECRET_441209';
  const PW_DESC = 'PHASE1_PW_DESC_559301';
  const EDIT_TEXT = 'PHASE1_EDIT_SECRET_882104';
  const PKG = 'com.example.phase1';
  const screenXml = [
    '<hierarchy>',
    `<node package="${PKG}" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]">`,
    `<node package="${PKG}" text="Account Header" class="android.widget.TextView" bounds="[0,0][1080,100]"/>`,
    `<node text="${PW_TEXT}" content-desc="${PW_DESC}" password="true" resource-id="${PKG}:id/pw_field" class="android.widget.EditText" package="${PKG}" bounds="[0,120][1080,220]"/>`,
    `<node class='android.widget.EditText' package='${PKG}' resource-id='${PKG}:id/email_input' text='${EDIT_TEXT}...' content-desc='${EDIT_TEXT}...' bounds='[0,240][1080,340]'/>`,
    `<node package="${PKG}" class="android.widget.Button" clickable="true" text="Submit" resource-id="${PKG}:id/btn_submit" bounds="[0,400][1080,500]"/>`,
    '</node></hierarchy>',
  ].join('');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-phase1-privacy-'));
  FrictionLogger.setBaseDir(root);
  t.after(() => {
    FrictionLogger.setBaseDir(path.resolve('.devgen', 'logs'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const assertNoSecrets = (text: string, label: string) => {
    assert.ok(!text.includes(PW_TEXT), `${label} must not contain password text sentinel`);
    assert.ok(!text.includes(PW_DESC), `${label} must not contain password desc sentinel`);
    assert.ok(!text.includes(EDIT_TEXT), `${label} must not contain editable field sentinel`);
  };

  // Password content-desc is redacted even when it differs from password text
  const redactedXml = UiNodeFinder.redactInputFieldText(screenXml);
  assertNoSecrets(redactedXml, 'redactInputFieldText');
  assert.ok(redactedXml.includes('Account Header'));
  assert.ok(redactedXml.includes('Submit'));

  // Run real MCP tools over InMemoryTransport
  const server = new Server({ name: 'phase1-privacy-test', version: '1.0.0' }, { capabilities: { tools: {}, prompts: {} } });
  const client = new Client({ name: 'phase1-privacy-client', version: '1.0.0' });
  const bridge = {
    resolveActiveSerial: async () => 'phase1-serial',
    invalidateHierarchyCache: () => {},
    getResolution: async () => ({ width: 1080, height: 1920 }),
    getDisplayRefreshRateInfo: async () => ({ rate: 60, isFallback: false }),
    getKeyboardState: async () => ({ isKeyboardOpen: false, keyboardHeight: 0, occludedY: 1920 }),
    executeShell: async () => '',
    dumpUiHierarchy: async () => screenXml,
    waitForScreenSettled: async () => ({
      settledXml: screenXml,
      settleLatencyMs: 25,
      transitionOccurred: true,
      settled: true,
      settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' as const,
    }),
    readScreenContext: async () => ({
      xml: screenXml,
      treePackage: PKG,
      foregroundPackage: PKG,
      foregroundActivity: 'LoginActivity',
      consistent: true,
      settled: true,
      settleLatencyMs: 15,
      settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' as const,
      hierarchyCapturedAt: Date.now(),
    }),
    getFocusedApp: async () => ({ packageName: PKG, activityName: 'LoginActivity' }),
  } as unknown as AdbBridge;
  const application = Object.create(DevGenLiteMcpServer.prototype) as { registerHandlers(): void };
  Object.assign(application, { server, bridge, touchEngine: new TouchEngine(bridge) });
  application.registerHandlers();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    // 1. devgen_lite_inspect_screen
    const insp = await client.callTool({ name: 'devgen_lite_inspect_screen', arguments: { targetPackage: PKG, fresh: true } });
    const inspJson = JSON.stringify(insp);
    assertNoSecrets(inspJson, 'devgen_lite_inspect_screen');
    assert.ok(inspJson.includes('Account Header'));
    assert.ok(inspJson.includes('Submit'));
    assert.ok(inspJson.includes('pw_field'));
    assert.ok(inspJson.includes('email_input'));

    // 2. devgen_lite_wait_for_change (empty -> filled screen delta)
    bridge.dumpUiHierarchy = async () => `<hierarchy><node package="${PKG}" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]"/></hierarchy>`;
    const wait = await client.callTool({ name: 'devgen_lite_wait_for_change', arguments: { maxWaitMs: 200 } });
    assertNoSecrets(JSON.stringify(wait), 'devgen_lite_wait_for_change');
    bridge.dumpUiHierarchy = async () => screenXml;

    // 3. tap, swipe, flick nextElementsSummary
    const tap = await client.callTool({ name: 'devgen_lite_dispatch_gesture', arguments: { action: 'tap', x: 100, y: 450, targetPackage: PKG } });
    assertNoSecrets(JSON.stringify(tap), 'tap response');
    const swipe = await client.callTool({ name: 'devgen_lite_dispatch_gesture', arguments: { action: 'swipe', x1: 100, y1: 1200, x2: 100, y2: 400, targetPackage: PKG } });
    assertNoSecrets(JSON.stringify(swipe), 'swipe response');
    const flick = await client.callTool({ name: 'devgen_lite_dispatch_gesture', arguments: { action: 'scroll_up', targetPackage: PKG } });
    assertNoSecrets(JSON.stringify(flick), 'flick response');

    // 4. element-not-found error (getScreenSummary) -> MCP error AND friction.jsonl
    const notFound = await client.callTool({ name: 'devgen_lite_dispatch_gesture', arguments: { action: 'tap', targetLabel: 'DoesNotExist', targetPackage: PKG } });
    assert.equal(notFound.isError, true);
    assertNoSecrets(JSON.stringify(notFound), 'element-not-found error');
    const journal = fs.readFileSync(path.join(root, 'friction.jsonl'), 'utf8');
    assertNoSecrets(journal, 'friction.jsonl after element-not-found');
  } finally {
    await client.close();
    await server.close();
  }

  // 5. Fallback temp XML cleanup on Attempt 1 success, Attempt 2 failure, and zero rm on fast path
  {
    const origDump = InspectHelper.dumpHierarchy;
    try {
      // Attempt 1 success
      InspectHelper.dumpHierarchy = async () => undefined;
      const cmds1: string[] = [];
      const b1 = new AdbBridge();
      b1.executeShell = async (_s, cmd) => {
        cmds1.push(cmd);
        return cmd.includes('uiautomator dump --compressed') ? '<hierarchy><node text="ok"/></hierarchy>' : '';
      };
      const xml1 = await b1.dumpUiHierarchy('clean-dev-1', { forceFresh: true });
      assert.match(xml1, /<hierarchy/);
      const dump1Match = /uiautomator dump --compressed (\/data\/local\/tmp\/devgen_dump_clean-dev-1_[0-9a-f]{32}\.xml)/.exec(cmds1[0] ?? '');
      assert.ok(dump1Match, 'Attempt 1 must use a per-invocation 32-hex temp dump path');
      assert.ok(cmds1.some((c) => c === `rm -f ${dump1Match[1]}`), 'Attempt 1 success must clean up its exact temp XML');

      // Attempt 1 + Attempt 2 failure
      const cmds2: string[] = [];
      const b2 = new AdbBridge();
      b2.executeShell = async (_s, cmd) => {
        cmds2.push(cmd);
        if (cmd.includes('uiautomator dump')) throw new Error('dump failed');
        return '';
      };
      await assert.rejects(b2.dumpUiHierarchy('clean-dev-2', { forceFresh: true }), /dump failed/);
      const dump2MatchA = /uiautomator dump --compressed (\/data\/local\/tmp\/devgen_dump_clean-dev-2_[0-9a-f]{32}\.xml)/.exec(cmds2[0] ?? '');
      const dump2MatchB = /uiautomator dump (\/data\/local\/tmp\/devgen_dump_clean-dev-2_[0-9a-f]{32}\.xml)/.exec(cmds2[1] ?? '');
      assert.ok(dump2MatchA && dump2MatchB, 'Stage 1 and Stage 2 must each use a 32-hex temp dump path');
      assert.notEqual(dump2MatchA[1], dump2MatchB[1], 'Stage 1 and Stage 2 must use distinct temp dump paths');
      assert.ok(cmds2.some((c) => c === `rm -f ${dump2MatchA[1]} ${dump2MatchB[1]}`), 'Attempt 2 failure must clean up both exact temp XML paths');

      // Fast path success does NOT invoke rm -f
      InspectHelper.dumpHierarchy = async () => '<hierarchy><node text="fast"/></hierarchy>';
      const cmds3: string[] = [];
      const b3 = new AdbBridge();
      b3.executeShell = async (_s, cmd) => { cmds3.push(cmd); return ''; };
      const xml3 = await b3.dumpUiHierarchy('clean-dev-3', { forceFresh: true });
      assert.match(xml3, /fast/);
      assert.equal(cmds3.length, 0, 'Fast path must not emit temp cleanup command');
    } finally {
      InspectHelper.dumpHierarchy = origDump;
    }
  }
});

test('Nested child label redaction: findContainedLabel skips editable, password, and focused input children', async (t) => {
  const EDIT_SECRET = 'NESTED_EDIT_SENTINEL_701428';
  const PW_TEXT_SECRET = 'NESTED_PW_TEXT_SENTINEL_812539';
  const PW_DESC_SECRET = 'NESTED_PW_DESC_SENTINEL_923640';
  const EDIT_DESC_SECRET = 'NESTED_EDIT_DESC_SENTINEL_634751';
  const PKG = 'com.example.nested';

  const xml = [
    '<hierarchy>',
    `<node package="${PKG}" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]">`,
    // 1. Clickable parent containing a filled EditText (small height triggers smallTargetWarnings if leaked)
    `<node package="${PKG}" class="android.view.ViewGroup" clickable="true" bounds="[0,10][600,70]">`,
    `<node package="${PKG}" class="android.widget.EditText" resource-id="${PKG}:id/nested_edit" text="${EDIT_SECRET}..." content-desc="${EDIT_DESC_SECRET}" bounds="[10,15][500,65]"/>`,
    `</node>`,
    // 2. Clickable parent containing a password="true" node with non-empty text
    `<node package="${PKG}" class="android.view.ViewGroup" clickable="true" bounds="[0,90][600,150]">`,
    `<node package="${PKG}" class="android.widget.EditText" password="true" resource-id="${PKG}:id/nested_pw" text="${PW_TEXT_SECRET}" bounds="[10,95][500,145]"/>`,
    `</node>`,
    // 3. Clickable parent containing a password="true" node with sensitive content-desc only
    `<node package="${PKG}" class="android.view.ViewGroup" clickable="true" bounds="[0,170][600,230]">`,
    `<node package="${PKG}" class="android.view.View" password="true" content-desc="${PW_DESC_SECRET}" bounds="[10,175][500,225]"/>`,
    `</node>`,
    // 4. Clickable parent containing a normal static TextView (must remain visible)
    `<node package="${PKG}" class="android.view.ViewGroup" clickable="true" bounds="[0,250][600,350]">`,
    `<node package="${PKG}" class="android.widget.TextView" text="Continue" bounds="[10,260][300,340]"/>`,
    `</node>`,
    // 5. Nested clickable + editable child alongside a safe static label
    `<node package="${PKG}" class="android.view.ViewGroup" clickable="true" bounds="[0,370][600,490]">`,
    `<node package="${PKG}" class="android.view.ViewGroup" clickable="true" bounds="[10,380][590,480]">`,
    `<node package="${PKG}" class="android.widget.EditText" text="${EDIT_SECRET}" bounds="[20,390][400,430]"/>`,
    `<node package="${PKG}" class="android.widget.TextView" text="Filter Label" bounds="[20,440][400,475]"/>`,
    `</node>`,
    `</node>`,
    // 6. Clickable parent with useful resourceId suffix preserved
    `<node package="${PKG}" class="android.view.ViewGroup" clickable="true" resource-id="${PKG}:id/card_row" bounds="[0,510][600,610]">`,
    `<node package="${PKG}" class="android.widget.EditText" text="${EDIT_SECRET}" bounds="[10,520][400,590]"/>`,
    `</node>`,
    '</node></hierarchy>',
  ].join('');

  const assertNoNestedSecrets = (text: string, label: string) => {
    for (const s of [EDIT_SECRET, PW_TEXT_SECRET, PW_DESC_SECRET, EDIT_DESC_SECRET]) {
      assert.ok(!text.includes(s), `${label} must not contain ${s}`);
    }
  };

  // Compact inspection check: neither parent labels nor inputs[] may expose ANY sensitive child text or desc
  const compact = UiNodeFinder.getCompactInspection(xml, PKG);
  assertNoNestedSecrets(JSON.stringify(compact), 'getCompactInspection');
  assert.ok(compact.clickables.some((c) => c.label === 'Continue'));
  assert.ok(compact.clickables.some((c) => c.label === 'Filter Label'));
  assert.ok(compact.clickables.some((c) => c.resourceIdSuffix === 'card_row'));
  assert.ok(compact.inputs.some((i) => i.resourceIdSuffix === 'nested_edit'));
  assert.ok(compact.inputs.some((i) => i.resourceIdSuffix === 'nested_pw' && i.password === true));

  // Element selection by safe static label and coordinates remains intact
  const selected = UiNodeFinder.resolveTapTarget(xml, { packageName: PKG }, 'Continue');
  assert.ok(selected);
  assert.deepEqual(selected.center, { x: 155, y: 300 });

  // MCP inspect_screen + wait_for_change + element-not-found error + friction.jsonl
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-nested-privacy-'));
  FrictionLogger.setBaseDir(root);
  const server = new Server({ name: 'nested-privacy-test', version: '1.0.0' }, { capabilities: { tools: {}, prompts: {} } });
  const client = new Client({ name: 'nested-privacy-client', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await server.close();
    FrictionLogger.setBaseDir(path.resolve('.devgen', 'logs'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const bridge = {
    resolveActiveSerial: async () => 'nested-serial',
    invalidateHierarchyCache: () => {},
    getResolution: async () => ({ width: 1080, height: 1920 }),
    getKeyboardState: async () => ({ isKeyboardOpen: false, keyboardHeight: 0, occludedY: 1920 }),
    executeShell: async () => '',
    dumpUiHierarchy: async () => `<hierarchy><node package="${PKG}" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]"/></hierarchy>`,
    waitForScreenSettled: async () => ({
      settledXml: xml,
      settleLatencyMs: 12,
      transitionOccurred: true,
      settled: true,
      settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' as const,
    }),
    readScreenContext: async () => ({
      xml,
      treePackage: PKG,
      foregroundPackage: PKG,
      foregroundActivity: 'NestedActivity',
      consistent: true,
      settled: true,
      settleLatencyMs: 10,
      settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' as const,
      hierarchyCapturedAt: Date.now(),
    }),
    getFocusedApp: async () => ({ packageName: PKG, activityName: 'NestedActivity' }),
  } as unknown as AdbBridge;
  const application = Object.create(DevGenLiteMcpServer.prototype) as { registerHandlers(): void };
  Object.assign(application, { server, bridge, touchEngine: new TouchEngine(bridge) });
  application.registerHandlers();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const insp = await client.callTool({ name: 'devgen_lite_inspect_screen', arguments: { targetPackage: PKG, fresh: true } });
  const inspJson = JSON.stringify(insp);
  assertNoNestedSecrets(inspJson, 'devgen_lite_inspect_screen');
  assert.ok(inspJson.includes('Continue'));
  assert.ok(inspJson.includes('Filter Label'));
  assert.ok(inspJson.includes('card_row'));

  const wait = await client.callTool({ name: 'devgen_lite_wait_for_change', arguments: { maxWaitMs: 200 } });
  assertNoNestedSecrets(JSON.stringify(wait), 'devgen_lite_wait_for_change');

  const notFound = await client.callTool({ name: 'devgen_lite_dispatch_gesture', arguments: { action: 'tap', targetLabel: 'MissingTarget', targetPackage: PKG } });
  assert.equal(notFound.isError, true);
  assertNoNestedSecrets(JSON.stringify(notFound), 'element-not-found error');
  assertNoNestedSecrets(fs.readFileSync(path.join(root, 'friction.jsonl'), 'utf8'), 'friction.jsonl');
});

test('Distinct content-desc suppression on EditText, focused Compose/WebView View, and nested clickable parent', async (t) => {
  const SECRET = 'USER_SECRET';
  const SECRET_VARIANT = 'USER_SECRET_VARIANT';
  const PKG = 'com.example.descprivacy';

  const xml = [
    '<hierarchy>',
    `<node package="${PKG}" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]">`,
    // a. EditText with distinct text and content-desc, plus resource-id fallback
    `<node package="${PKG}" class="android.widget.EditText" resource-id="${PKG}:id/search_box" text="${SECRET}" content-desc="${SECRET_VARIANT}" bounds="[0,100][1000,200]"/>`,
    // b. Focused Compose/WebView View with distinct text and content-desc, clickable + resource-id
    `<node package="${PKG}" class="android.view.View" focused="true" clickable="true" resource-id="${PKG}:id/compose_input" text="${SECRET}" content-desc="${SECRET_VARIANT}" bounds="[0,240][1000,340]"/>`,
    // c. Nested clickable parent wrapping EditText with distinct text/desc (no resource-id)
    `<node package="${PKG}" class="android.view.ViewGroup" clickable="true" bounds="[0,380][1000,480]">`,
    `<node package="${PKG}" class="android.widget.EditText" text="${SECRET}" content-desc="${SECRET_VARIANT}" bounds="[10,390][900,470]"/>`,
    `</node>`,
    // Ordinary static label remains visible
    `<node package="${PKG}" class="android.widget.Button" clickable="true" text="Save" bounds="[0,520][400,620]"/>`,
    '</node></hierarchy>',
  ].join('');

  const assertAbsent = (text: string, label: string) => {
    assert.ok(!text.includes(SECRET), `${label} must not contain ${SECRET}`);
    assert.ok(!text.includes(SECRET_VARIANT), `${label} must not contain ${SECRET_VARIANT}`);
  };

  // Direct helper checks
  assertAbsent(UiNodeFinder.redactInputFieldText(xml), 'redactInputFieldText');
  const compact = UiNodeFinder.getCompactInspection(xml, PKG);
  assertAbsent(JSON.stringify(compact), 'getCompactInspection');
  assert.ok(compact.inputs.some((i) => i.label === 'search_box' && i.resourceIdSuffix === 'search_box'));
  assert.ok(compact.inputs.some((i) => i.label === 'Text Field'));
  assert.ok(compact.clickables.some((c) => c.label === 'compose_input' && c.resourceIdSuffix === 'compose_input'));
  assert.ok(compact.clickables.some((c) => c.label === 'Save'));

  const screenSummary = UiNodeFinder.getScreenSummary(xml, 10, PKG);
  assertAbsent(screenSummary, 'getScreenSummary');
  assert.ok(screenSummary.includes('search_box'));
  assert.ok(screenSummary.includes('compose_input'));
  assert.ok(screenSummary.includes('Save'));

  for (const node of UiNodeFinder.parseNodes(xml, PKG)) {
    assertAbsent(UiNodeFinder.getSafeDisplayLabel(node), 'getSafeDisplayLabel');
  }

  // Full MCP pipeline + error + friction.jsonl
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-desc-privacy-'));
  FrictionLogger.setBaseDir(root);
  const server = new Server({ name: 'desc-privacy-test', version: '1.0.0' }, { capabilities: { tools: {}, prompts: {} } });
  const client = new Client({ name: 'desc-privacy-client', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await server.close();
    FrictionLogger.setBaseDir(path.resolve('.devgen', 'logs'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const bridge = {
    resolveActiveSerial: async () => 'desc-serial',
    invalidateHierarchyCache: () => {},
    getResolution: async () => ({ width: 1080, height: 1920 }),
    getKeyboardState: async () => ({ isKeyboardOpen: false, keyboardHeight: 0, occludedY: 1920 }),
    executeShell: async () => '',
    dumpUiHierarchy: async () => `<hierarchy><node package="${PKG}" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]"/></hierarchy>`,
    waitForScreenSettled: async () => ({
      settledXml: xml,
      settleLatencyMs: 12,
      transitionOccurred: true,
      settled: true,
      settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' as const,
    }),
    readScreenContext: async () => ({
      xml,
      treePackage: PKG,
      foregroundPackage: PKG,
      foregroundActivity: 'DescActivity',
      consistent: true,
      settled: true,
      settleLatencyMs: 10,
      settleEvidence: 'CONSECUTIVE_DUMPS_AGREED' as const,
      hierarchyCapturedAt: Date.now(),
    }),
    getFocusedApp: async () => ({ packageName: PKG, activityName: 'DescActivity' }),
  } as unknown as AdbBridge;
  const application = Object.create(DevGenLiteMcpServer.prototype) as { registerHandlers(): void };
  Object.assign(application, { server, bridge, touchEngine: new TouchEngine(bridge) });
  application.registerHandlers();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const insp = await client.callTool({ name: 'devgen_lite_inspect_screen', arguments: { targetPackage: PKG, fresh: true } });
  const inspJson = JSON.stringify(insp);
  assertAbsent(inspJson, 'devgen_lite_inspect_screen');
  assert.ok(inspJson.includes('search_box'));
  assert.ok(inspJson.includes('compose_input'));
  assert.ok(inspJson.includes('Save'));

  const wait = await client.callTool({ name: 'devgen_lite_wait_for_change', arguments: { maxWaitMs: 200 } });
  assertAbsent(JSON.stringify(wait), 'devgen_lite_wait_for_change');

  const notFound = await client.callTool({ name: 'devgen_lite_dispatch_gesture', arguments: { action: 'tap', targetLabel: 'MissingButton', targetPackage: PKG } });
  assert.equal(notFound.isError, true);
  assertAbsent(JSON.stringify(notFound), 'element-not-found error');
  assertAbsent(fs.readFileSync(path.join(root, 'friction.jsonl'), 'utf8'), 'friction.jsonl');
});

test('Phase 1: exact success tokens, 64 KiB UTF-8 clipboard limit, and typed non-swallowed errors', async (t) => {
  const CLIP_SHA256 = '9e2edecee32ec680b32fc437db083f04a2d450c689eed0d9d629e141b898fe40';
  const PINCH_SHA256 = 'ecef011d7a31be8c27326b043163b0ab1707eb93cea9b5e34c3710a8f9650a3a';
  const SENTINEL = 'SYNTHETIC_CLIP_SECRET_948271';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-phase1-'));
  const prevLogDir = process.env.DEVGEN_FRICTION_LOG_DIR;
  FrictionLogger.setBaseDir(root);
  t.after(() => {
    if (prevLogDir === undefined) delete process.env.DEVGEN_FRICTION_LOG_DIR;
    else process.env.DEVGEN_FRICTION_LOG_DIR = prevLogDir;
    FrictionLogger.setBaseDir(path.join(os.tmpdir(), 'devgen-friction-reset'));
    fs.rmSync(root, { recursive: true, force: true });
    ClipboardHelper.clearDeploymentCache();
    PinchHelper.clearDeploymentCache();
  });

  // 1. Exact trimmed-line output validation helper & ClipboardHelper / PinchHelper behavior
  for (const ok of [
    'DEVGEN_CLIP_OK',
    '  DEVGEN_CLIP_OK  \r\n',
    'WARN: art notice\nDEVGEN_CLIP_OK\n',
    'DevGenClip: initialized\nDEVGEN_CLIP_OK',
    'DevGenPinch: ready\nDEVGEN_CLIP_OK',
  ]) {
    assert.equal(DexDeployer.hasExactOutputLine(ok, 'DEVGEN_CLIP_OK'), true, ok);
  }
  assert.equal(DexDeployer.hasExactOutputLine('DevGenPinch: ready\nDEVGEN_PINCH_OK', 'DEVGEN_PINCH_OK'), true);
  for (const bad of [
    '',
    'NOT_DEVGEN_CLIP_OK',
    'DEVGEN_CLIP_OK_EXTRA',
    'PREFIX DEVGEN_CLIP_OK',
    'DEVGEN_CLIP_OK SUFFIX',
    'DEVGEN_CLIP_ERROR: failed\nDEVGEN_CLIP_OK',
    'DEVGEN_CLIP_ERR:UNSUPPORTED_SIGNATURE\nDEVGEN_CLIP_OK',
    'DEVGEN_CLIP_OK\nDevGenClip: setPrimaryClip method not found on IClipboard',
    'Usage: DevGenClip <b64>\nDEVGEN_CLIP_OK',
    'java.lang.SecurityException: denied\nDEVGEN_CLIP_OK',
    'java.lang.IllegalArgumentException\nDEVGEN_CLIP_OK',
    'com.example.BinderException\nDEVGEN_CLIP_OK',
    'Caused by: something bad\nDEVGEN_CLIP_OK',
    'AndroidRuntime: FATAL EXCEPTION\nDEVGEN_CLIP_OK',
    'Exception in thread "main"\nDEVGEN_CLIP_OK',
    'Segmentation fault\nDEVGEN_CLIP_OK',
    'Aborted (core dumped)\nDEVGEN_CLIP_OK',
    'Killed\nDEVGEN_CLIP_OK',
    'FAILED: binder rejected\nDEVGEN_CLIP_OK',
    '  at devgen.DevGenClip.main(DevGenClip.java:55)\nDEVGEN_CLIP_OK',
  ]) {
    assert.equal(DexDeployer.hasExactOutputLine(bad, 'DEVGEN_CLIP_OK'), false, bad);
  }

  // End-to-end mocked ClipboardHelper token checks
  {
    const serial = 'phase1-clip-tokens';
    let helperOut = 'DEVGEN_CLIP_OK';
    const bridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) return `${CLIP_SHA256}  /data/local/tmp/devgen-lite-clip.dex`;
        if (cmd.includes('app_process')) return helperOut;
        return '';
      },
    } as unknown as AdbBridge;
    assert.equal(await ClipboardHelper.setClipboard(bridge, 'বাংলা', serial), true);
    helperOut = '  DEVGEN_CLIP_OK  \r\n';
    assert.equal(await ClipboardHelper.setClipboard(bridge, 'বাংলা', serial), true);
    helperOut = 'WARNING: debug\nDEVGEN_CLIP_OK\n';
    assert.equal(await ClipboardHelper.setClipboard(bridge, 'বাংলা', serial), true);
    for (const badOut of ['NOT_DEVGEN_CLIP_OK', 'DEVGEN_CLIP_OK_EXTRA', 'DEVGEN_CLIP_OK extra', 'prefix DEVGEN_CLIP_OK']) {
      helperOut = badOut;
      assert.equal(await ClipboardHelper.setClipboard(bridge, 'বাংলা', serial), false, badOut);
    }

    // Output with helper error marker + DEVGEN_CLIP_OK must throw HELPER_REPORTED_ERROR without leaking sentinel
    for (const errOut of [
      `DEVGEN_CLIP_ERROR: ${SENTINEL}\nDEVGEN_CLIP_OK`,
      `java.lang.IllegalArgumentException: ${SENTINEL}\nDEVGEN_CLIP_OK`,
      `  at devgen.DevGenClip.main(DevGenClip.java:55)\nDEVGEN_CLIP_OK`,
    ]) {
      helperOut = errOut;
      await assert.rejects(
        ClipboardHelper.setClipboard(bridge, 'বাংলা', serial),
        (err: unknown) => {
          assert.ok(err instanceof ClipboardHelperError);
          assert.equal(err.code, 'HELPER_REPORTED_ERROR');
          assert.equal('cause' in err, false);
          assert.equal(util.inspect(err).includes(SENTINEL), false);
          return true;
        }
      );
    }

    // Missing/corrupt DEX output must throw DEX_MISSING_OR_CORRUPT and invalidate cache for next call
    const cacheSerial = 'phase1-clip-cache-invalidation';
    ClipboardHelper.clearDeploymentCache(cacheSerial);
    let shaChecks = 0;
    let deployCalls = 0;
    let phase: 'first' | 'recovered' = 'first';
    const cacheBridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) {
          shaChecks++;
          if (phase === 'first') return `${CLIP_SHA256}  /data/local/tmp/devgen-lite-clip.dex`;
          return deployCalls > 0 ? `${CLIP_SHA256}  /data/local/tmp/devgen-lite-clip.dex` : '';
        }
        if (cmd.startsWith('command -v sha256sum')) return '/system/bin/sha256sum';
        if (cmd.includes('base64 -d')) {
          deployCalls++;
          return '';
        }
        if (cmd.includes('app_process')) {
          return phase === 'first'
            ? `java.lang.ClassNotFoundException: devgen.DevGenClip ${SENTINEL}`
            : 'DEVGEN_CLIP_OK';
        }
        return '';
      },
    } as unknown as AdbBridge;
    await assert.rejects(
      ClipboardHelper.setClipboard(cacheBridge, 'বাংলা', cacheSerial),
      (err: unknown) => {
        assert.ok(err instanceof ClipboardHelperError);
        assert.equal(err.code, 'DEX_MISSING_OR_CORRUPT');
        assert.equal('cause' in err, false);
        assert.equal(util.inspect(err).includes(SENTINEL), false);
        return true;
      }
    );
    assert.equal(shaChecks, 1);
    assert.equal(deployCalls, 0);

    phase = 'recovered';
    assert.equal(await ClipboardHelper.setClipboard(cacheBridge, 'বাংলা', cacheSerial), true);
    assert.ok(shaChecks >= 2, 'subsequent call after DEX_MISSING_OR_CORRUPT must re-verify deployment');
    assert.equal(deployCalls, 1, 'subsequent call after DEX_MISSING_OR_CORRUPT must redeploy missing DEX');
  }

  // End-to-end mocked PinchHelper token checks & TouchEngine fallback on error-marker rejection
  {
    const serial = 'phase1-pinch-tokens';
    let helperOut = 'DEVGEN_PINCH_OK';
    const commands: string[] = [];
    const bridge = {
      resolveActiveSerial: async () => serial,
      getResolution: async () => ({ width: 1000, height: 1200 }),
      invalidateHierarchyCache: () => {},
      executeShell: async (_s: string, cmd: string) => {
        commands.push(cmd);
        if (cmd.startsWith('sha256sum ')) return `${PINCH_SHA256}  /data/local/tmp/devgen-lite-pinch.dex`;
        if (cmd.includes('app_process')) return helperOut;
        return '';
      },
    } as unknown as AdbBridge;
    assert.equal(
      await PinchHelper.pinch(bridge, serial, { x: 100, y: 100 }, { x: 50, y: 50 }, { x: 200, y: 200 }, { x: 250, y: 250 }, 300),
      true
    );
    for (const badOut of ['NOT_DEVGEN_PINCH_OK', 'DEVGEN_PINCH_OK_EXTRA', 'DEVGEN_PINCH_ERROR: failed\nDEVGEN_PINCH_OK']) {
      helperOut = badOut;
      assert.equal(
        await PinchHelper.pinch(bridge, serial, { x: 100, y: 100 }, { x: 50, y: 50 }, { x: 200, y: 200 }, { x: 250, y: 250 }, 300),
        false,
        badOut
      );
    }

    // PinchHelper error-marker rejection triggers TouchEngine.pinch parallel_swipe_fallback
    commands.length = 0;
    helperOut = 'DEVGEN_PINCH_ERROR: rejected\nDEVGEN_PINCH_OK';
    const engine = new TouchEngine(bridge);
    const pinchRes = await engine.pinch('out', {}, serial);
    assert.equal(pinchRes.dispatchMode, 'parallel_swipe_fallback');
    assert.equal(commands.some((cmd) => cmd.includes('& wait')), true);
  }

  // 2. Strict 64 KiB UTF-8 payload cap: exact boundary allowed, +1 byte and multi-byte Unicode rejected pre-deploy
  {
    let shellCalls = 0;
    const bridge = {
      executeShell: async (_s: string, cmd: string) => {
        shellCalls++;
        if (cmd.startsWith('sha256sum ')) return `${CLIP_SHA256}  /data/local/tmp/devgen-lite-clip.dex`;
        if (cmd.includes('app_process')) return 'DEVGEN_CLIP_OK';
        return '';
      },
    } as unknown as AdbBridge;

    const exactAscii = 'a'.repeat(MAX_CLIPBOARD_BYTES);
    assert.equal(Buffer.byteLength(exactAscii, 'utf8'), MAX_CLIPBOARD_BYTES);
    assert.equal(await ClipboardHelper.setClipboard(bridge, exactAscii, 'phase1-size-ok'), true);
    assert.ok(shellCalls >= 2);

    shellCalls = 0;
    const overAscii = `${SENTINEL}${'a'.repeat(MAX_CLIPBOARD_BYTES - SENTINEL.length + 1)}`;
    assert.equal(Buffer.byteLength(overAscii, 'utf8'), MAX_CLIPBOARD_BYTES + 1);
    await assert.rejects(
      ClipboardHelper.setClipboard(bridge, overAscii, 'phase1-size-over'),
      (err: unknown) => {
        assert.ok(err instanceof ClipboardHelperError);
        assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
        assert.match(err.message, /65537 bytes > 65536 bytes/);
        assert.equal(err.message.includes(SENTINEL), false);
        return true;
      }
    );
    assert.equal(shellCalls, 0, 'oversized ASCII payload must fail before deploy or spawn');

    // Bengali 'ক' is 3 UTF-8 bytes; 21,846 chars = 65,538 bytes despite length < 65,536
    const bengaliBody = 'ক'.repeat(21_846);
    assert.ok(bengaliBody.length < MAX_CLIPBOARD_BYTES);
    assert.ok(Buffer.byteLength(bengaliBody, 'utf8') > MAX_CLIPBOARD_BYTES);
    await assert.rejects(
      ClipboardHelper.setClipboard(bridge, bengaliBody, 'phase1-unicode-over'),
      (err: unknown) => {
        assert.ok(err instanceof ClipboardHelperError);
        assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
        assert.match(err.message, new RegExp(`${Buffer.byteLength(bengaliBody, 'utf8')} bytes > ${MAX_CLIPBOARD_BYTES} bytes`));
        assert.equal(err.message.includes('ক'), false);
        return true;
      }
    );
    assert.equal(shellCalls, 0, 'oversized Unicode payload must fail before deploy or spawn');

    // Unpaired UTF-16 surrogates encode to 3-byte U+FFFD in UTF-8 and must not bypass the 64 KiB cap
    const surrogates = '\uD800'.repeat(21_846);
    assert.equal(surrogates.length, 21_846);
    assert.equal(Buffer.byteLength(surrogates, 'utf8'), 65_538);
    await assert.rejects(
      ClipboardHelper.setClipboard(bridge, surrogates, 'phase1-surrogate-over'),
      (err: unknown) => {
        assert.ok(err instanceof ClipboardHelperError);
        assert.equal(err.code, 'PAYLOAD_TOO_LARGE');
        assert.match(err.message, /65538 bytes > 65536 bytes/);
        return true;
      }
    );
    assert.equal(shellCalls, 0, 'oversized surrogate payload must fail before deploy or spawn');
  }

  // 3. DEX integrity failure is NOT swallowed by TouchEngine / MCP, and leaks no sentinel
  {
    const badHash = '0'.repeat(64);
    const serial = 'phase1-dex-integrity';
    ClipboardHelper.clearDeploymentCache(serial);
    const bridge = {
      resolveActiveSerial: async () => serial,
      invalidateHierarchyCache: () => {},
      executeShell: async (_s: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) return `${badHash}  /data/local/tmp/devgen-lite-clip.dex`;
        if (cmd.startsWith('command -v sha256sum')) return '/system/bin/sha256sum';
        return '';
      },
      dumpUiHierarchy: async () => '<hierarchy><node package="com.example.app" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]"/></hierarchy>',
      readScreenContext: async () => ({
        xml: '<hierarchy><node package="com.example.app" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]"/></hierarchy>',
        treePackage: 'com.example.app',
        foregroundPackage: 'com.example.app',
        foregroundActivity: 'MainActivity',
        consistent: true,
        settled: false,
        settleLatencyMs: 5,
        settleEvidence: 'UNCONFIRMED' as const,
        hierarchyCapturedAt: Date.now(),
      }),
      getResolution: async () => ({ width: 1080, height: 1920 }),
      getKeyboardState: async () => ({ isKeyboardOpen: false, keyboardHeight: 0, occludedY: 1920 }),
      getFocusedApp: async () => ({ packageName: 'com.example.app', activityName: 'MainActivity' }),
    } as unknown as AdbBridge;

    const unicodeSecret = `বাংলা ${SENTINEL}`;
    const engine = new TouchEngine(bridge);
    await assert.rejects(
      engine.inputText(unicodeSecret, { serial, verifyDelivery: false, dismissKeyboard: false, useCleanRoomClipboard: false }),
      (err: unknown) => {
        assert.ok(err instanceof ClipboardHelperError);
        assert.equal(err.code, 'DEX_INTEGRITY_FAILED');
        assert.equal('cause' in err, false);
        assert.match(err.message, /sha256_mismatch/);
        assert.doesNotMatch(err.message, /could not set device clipboard/i);
        assert.equal(util.inspect(err).includes(SENTINEL), false);
        return true;
      }
    );

    // Direct DexDeployer throws typed DexDeploymentError with code & reason
    const rawDeployer = new DexDeployer({
      remotePath: '/data/local/tmp/devgen-lite-clip.dex',
      base64: Buffer.from('test-dex', 'utf8').toString('base64'),
    });
    await assert.rejects(
      rawDeployer.ensureDeployed(bridge, 'phase1-direct-deployer'),
      (err: unknown) => {
        assert.ok(err instanceof DexDeploymentError);
        assert.equal(err.code, 'DEX_INTEGRITY_FAILED');
        assert.equal(err.reason, 'sha256_mismatch');
        assert.equal('cause' in err, false);
        return true;
      }
    );

    const server = new Server({ name: 'test', version: '1.0.0' }, { capabilities: { tools: {}, prompts: {} } });
    const client = new Client({ name: 'client', version: '1.0.0' });
    const app = Object.create(DevGenLiteMcpServer.prototype) as { registerHandlers(): void };
    Object.assign(app, { server, bridge, touchEngine: engine });
    app.registerHandlers();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
    try {
      const res = await client.callTool({
        name: 'devgen_lite_dispatch_gesture',
        arguments: { action: 'text', text: unicodeSecret, targetPackage: 'com.example.app', verifyDelivery: false, dismissKeyboard: false },
      });
      const serialized = JSON.stringify(res);
      assert.equal(res.isError, true);
      assert.match(serialized, /CLIPBOARD_HELPER_FAILED/);
      assert.match(serialized, /Clean-room clipboard helper failed before paste; no paste was dispatched\./);
      assert.equal(serialized.includes(SENTINEL), false);
      const friction = fs.readFileSync(path.join(root, 'friction.jsonl'), 'utf8');
      assert.equal(friction.includes(SENTINEL), false);
      assert.equal(friction.includes(Buffer.from(unicodeSecret, 'utf8').toString('base64')), false);
    } finally {
      await client.close();
      await server.close();
    }
  }

  // 4. Unexpected deployment & execution errors are sanitized into typed content-free ClipboardHelperError
  {
    const deploySerial = 'phase1-deploy-err';
    ClipboardHelper.clearDeploymentCache(deploySerial);
    const deployErrBridge = {
      executeShell: async () => {
        throw new Error(`raw deploy error containing ${SENTINEL}`);
      },
    } as unknown as AdbBridge;
    await assert.rejects(
      ClipboardHelper.setClipboard(deployErrBridge, 'বাংলা', deploySerial),
      (err: unknown) => {
        assert.ok(err instanceof ClipboardHelperError);
        assert.equal(err.code, 'DEX_DEPLOYMENT_FAILED');
        assert.equal(err.message, 'Failed to deploy clipboard helper DEX to device.');
        assert.equal('cause' in err, false);
        assert.equal(util.inspect(err).includes(SENTINEL), false);
        return true;
      }
    );

    const execSerial = 'phase1-exec-err';
    ClipboardHelper.clearDeploymentCache(execSerial);
    let execError = new Error(`raw exec failure leaking ${SENTINEL}`);
    const execErrBridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) return `${CLIP_SHA256}  /data/local/tmp/devgen-lite-clip.dex`;
        if (cmd.includes('app_process')) throw execError;
        return '';
      },
    } as unknown as AdbBridge;

    await assert.rejects(
      ClipboardHelper.setClipboard(execErrBridge, `বাংলা ${SENTINEL}`, execSerial),
      (err: unknown) => {
        assert.ok(err instanceof ClipboardHelperError);
        assert.equal(err.code, 'HELPER_EXECUTION_FAILED');
        assert.equal(err.message, 'Clipboard helper execution failed.');
        assert.equal('cause' in err, false);
        assert.equal(util.inspect(err).includes(SENTINEL), false);
        return true;
      }
    );

    execError = new Error('ADB command timed out after 15000ms [sensitive payload omitted]');
    await assert.rejects(
      ClipboardHelper.setClipboard(execErrBridge, `বাংলা ${SENTINEL}`, execSerial),
      (err: unknown) => {
        assert.ok(err instanceof ClipboardHelperError);
        assert.equal(err.code, 'HELPER_EXECUTION_FAILED');
        assert.equal(err.message, 'ADB command timed out after 15000ms [sensitive payload omitted]');
        return true;
      }
    );
  }
});

test('Phase 2: clean-room DevGenClip contract, stdin transport, nonce-guarded cleanup, and manifest verification', async (t) => {
  const LEGACY_CLIP_SHA256 = '9e2edecee32ec680b32fc437db083f04a2d450c689eed0d9d629e141b898fe40';
  const LEGACY_CLIP_REMOTE_PATH = '/data/local/tmp/devgen-lite-clip.dex';
  const SENTINEL = 'SYNTHETIC_PHASE2_SECRET_731942';
  const execFileAsync = promisify(execFile);
  t.after(() => {
    ClipboardHelper.clearDeploymentCache();
  });

  const makeSyntheticDex = (tag: string, version = '038', totalBytes = 128): CleanRoomDexArtifact => {
    const buf = Buffer.alloc(totalBytes, 0x41);
    Buffer.from(`dex\n${version}\0`, 'ascii').copy(buf, 0);
    Buffer.from(tag, 'utf8').copy(buf, 8);
    return {
      base64: buf.toString('base64'),
      expectedSha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  };

  // Test-only loader that evaluates the real clipboard-helper.ts source inside os.tmpdir()
  // with synthetic allowlist digests, keeping zero test-only exports in shipped production code.
  const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const clipboardSourcePath = path.join(srcRoot, 'touch', 'clipboard-helper.ts');
  const adbBridgeUrl = pathToFileURL(path.join(srcRoot, 'device', 'adb-bridge.ts')).href;
  const dexDeployerUrl = pathToFileURL(path.join(srcRoot, 'touch', 'dex-deployer.ts')).href;
  const cleanRoomDexUrl = pathToFileURL(path.join(srcRoot, 'touch', 'clean-room-clip-dex.ts')).href;
  const ALLOWLIST_DECL_REGEX = /const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string\[\] = Object\.freeze\(\[[\s\S]*?\]\);/g;
  type ClipboardModule = typeof import('../touch/clipboard-helper.js');

  const loadCleanRoomModuleForTest = async (trustedDigests: readonly string[]): Promise<ClipboardModule> => {
    const raw = fs.readFileSync(clipboardSourcePath, 'utf8');
    assert.equal((raw.match(ALLOWLIST_DECL_REGEX) ?? []).length, 1, 'expected exactly one TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST declaration');
    assert.equal(raw.split("'../device/adb-bridge.js'").length - 1, 1, 'expected exactly one adb-bridge import');
    assert.equal(raw.split("'./dex-deployer.js'").length - 1, 1, 'expected exactly one dex-deployer import');
    assert.equal(raw.split("'./clean-room-clip-dex.js'").length - 1, 1, 'expected exactly one clean-room-clip-dex import');

    const patched = raw
      .replace(ALLOWLIST_DECL_REGEX, `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze(${JSON.stringify(trustedDigests)});`)
      .replace("'../device/adb-bridge.js'", JSON.stringify(adbBridgeUrl))
      .replace("'./dex-deployer.js'", JSON.stringify(dexDeployerUrl))
      .replace("'./clean-room-clip-dex.js'", JSON.stringify(cleanRoomDexUrl));

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-clip-test-'));
    t.after(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });
    const tempFile = path.join(tempDir, 'clipboard-helper.ts');
    fs.writeFileSync(tempFile, patched, 'utf8');
    return (await import(pathToFileURL(tempFile).href)) as ClipboardModule;
  };

  const cleanRoomPathOf = (sha256: string) => `/data/local/tmp/devgen-lite-clip-cleanroom-${sha256}.dex`;
  const dexV1 = makeSyntheticDex('clean-room-v1');
  const dexV2 = makeSyntheticDex('clean-room-v2');
  const pathV1 = cleanRoomPathOf(dexV1.expectedSha256);
  const pathV2 = cleanRoomPathOf(dexV2.expectedSha256);
  assert.equal(path.posix.basename(pathV1).length, 95);
  assert.equal(pathV1.length, 111);
  assert.notEqual(dexV1.expectedSha256, dexV2.expectedSha256);

  const testMod = await loadCleanRoomModuleForTest([dexV1.expectedSha256, dexV2.expectedSha256]);
  t.after(() => {
    testMod.ClipboardHelper.clearDeploymentCache();
  });
  const isModError = (err: unknown, code: string) =>
    err instanceof testMod.ClipboardHelperError && err.code === code;

  // 1. Nonce format & uniqueness
  const nonceA = ClipboardHelper.generateNonce();
  const nonceB = ClipboardHelper.generateNonce();
  assert.match(nonceA, /^[0-9a-f]{32}$/);
  assert.notEqual(nonceA, nonceB);
  assert.equal(ClipboardHelper.isValidNonce(nonceA), true);
  for (const badNonce of ['', 'abc', nonceA.toUpperCase(), `${nonceA}0`, 'g'.repeat(32)]) {
    assert.equal(ClipboardHelper.isValidNonce(badNonce), false, badNonce);
  }

  // 2. Every structured clean-room error token maps to its exact typed error code without leaking content
  const tokenCases: Array<[string, string]> = [
    ['DEVGEN_CLIP_ERR:INVALID_ARGS', 'INVALID_ARGS'],
    ['DEVGEN_CLIP_ERR:PAYLOAD_TOO_LARGE', 'PAYLOAD_TOO_LARGE'],
    ['DEVGEN_CLIP_ERR:INVALID_BASE64', 'INVALID_BASE64'],
    ['DEVGEN_CLIP_ERR:UNSUPPORTED_SET_SIGNATURE', 'UNSUPPORTED_SET_SIGNATURE'],
    ['DEVGEN_CLIP_ERR:SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'],
    ['DEVGEN_CLIP_ERR:INVOKE_FAILED:SecurityException', 'INVOKE_FAILED'],
  ];
  for (const [token, expectedCode] of tokenCases) {
    const parsed = ClipboardHelper.parseStructuredError(`WARN: notice\n${token}\n`);
    assert.ok(parsed instanceof ClipboardHelperError, token);
    assert.equal(parsed.code, expectedCode, token);
    assert.equal('cause' in parsed, false, token);
    assert.equal(util.inspect(parsed).includes(SENTINEL), false, token);
  }
  assert.equal(ClipboardHelper.parseStructuredError('DEVGEN_CLIP_OK'), undefined);

  // 3. Clear status parser distinguishes CLEARED / SKIPPED_CHANGED / UNSUPPORTED / FAILED
  assert.equal(ClipboardHelper.parseClearStatus('DEVGEN_CLIP_CLEAR_OK'), 'CLEARED');
  assert.equal(ClipboardHelper.parseClearStatus('DEVGEN_CLIP_CLEAR_SKIPPED_CHANGED'), 'SKIPPED_CHANGED');
  assert.equal(ClipboardHelper.parseClearStatus('DEVGEN_CLIP_CLEAR_UNSUPPORTED'), 'UNSUPPORTED');
  assert.equal(ClipboardHelper.parseClearStatus('DEVGEN_CLIP_ERR:SERVICE_UNAVAILABLE'), 'FAILED');
  assert.equal(ClipboardHelper.parseClearStatus('java.lang.SecurityException\nDEVGEN_CLIP_CLEAR_OK'), 'FAILED');
  assert.equal(ClipboardHelper.parseClearStatus('DEVGEN_CLIP_CLEAR_OK\nDEVGEN_CLIP_CLEAR_SKIPPED_CHANGED'), 'FAILED');
  assert.equal(ClipboardHelper.parseClearStatus('DEVGEN_CLIP_CLEAR_OK\nDEVGEN_CLIP_CLEAR_OK'), 'FAILED');
  assert.equal(ClipboardHelper.parseClearStatus('UNKNOWN_OUTPUT'), 'FAILED');

  // 4. Production trust anchor & preflight validation (ZERO ADB calls, NO legacy fallback)
  {
    let adbCalls = 0;
    let resolveCalls = 0;
    let invalidateCalls = 0;
    const zeroCallBridge = {
      resolveActiveSerial: async () => {
        resolveCalls++;
        return 'never-called';
      },
      invalidateHierarchyCache: () => {
        invalidateCalls++;
      },
      executeShell: async () => {
        adbCalls++;
        throw new Error('ADB must not be called');
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async () => {
        adbCalls++;
        throw new Error('ADB stdin must not be called');
      },
    } as unknown as AdbBridge;

    // Public production API rejects an unallowlisted clean-room DEX because allowlist pins only the promoted DEX 038 digest
    await assert.rejects(
      ClipboardHelper.setClipboardWithStdin(zeroCallBridge, `বাংলা ${SENTINEL}`, 'zero-serial', nonceA, dexV1),
      (err: unknown) => err instanceof ClipboardHelperError && err.code === 'DEX_INTEGRITY_FAILED'
    );
    await assert.rejects(
      ClipboardHelper.clearClipboard(zeroCallBridge, 'zero-serial', nonceA, dexV1),
      (err: unknown) => err instanceof ClipboardHelperError && err.code === 'DEX_INTEGRITY_FAILED'
    );

    // An empty allowlist module still fails closed with CLEAN_ROOM_DEX_UNAVAILABLE
    const emptyAllowlistMod = await loadCleanRoomModuleForTest([]);
    await assert.rejects(
      emptyAllowlistMod.ClipboardHelper.setClipboardWithStdin(zeroCallBridge, `বাংলা ${SENTINEL}`, 'zero-serial', nonceA),
      (err: unknown) => err instanceof emptyAllowlistMod.ClipboardHelperError && err.code === 'CLEAN_ROOM_DEX_UNAVAILABLE'
    );

    // TouchEngine.inputText runs preflight BEFORE ensureSerial() and invalidateHierarchyCache()
    const engine = new TouchEngine(zeroCallBridge);
    await assert.rejects(
      engine.inputText(`বাংলা ${SENTINEL}`, {
        verifyDelivery: false,
        dismissKeyboard: false,
        useCleanRoomClipboard: true,
        cleanRoomDex: dexV1,
      }),
      (err: unknown) => err instanceof TextInputError && err.code === 'CLIPBOARD_HELPER_FAILED'
    );
    assert.equal(resolveCalls, 0);
    assert.equal(invalidateCalls, 0);
    assert.equal(adbCalls, 0);

    // Pure ASCII direct-text path stays unaffected even if useCleanRoomClipboard is true without cleanRoomDex
    const asciiCommands: string[] = [];
    const asciiBridge = {
      resolveActiveSerial: async () => 'ascii-serial',
      invalidateHierarchyCache: () => {},
      executeShell: async (_s: string, cmd: string) => {
        asciiCommands.push(cmd);
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async () => {
        throw new Error('ASCII path must not invoke shell -T stdin');
      },
    } as unknown as AdbBridge;
    const asciiRes = await new TouchEngine(asciiBridge).inputText('hello', {
      verifyDelivery: false,
      dismissKeyboard: false,
      useCleanRoomClipboard: true,
    });
    assert.equal(asciiRes.success, true);
    assert.ok(asciiCommands.some((c) => c.startsWith("input text 'hello'")));
  }

    // The active target is the authority: MCP callers need no per-call opt-in.
  const originalTargetCheck = ClipboardHelper.isCleanRoomTargetActive;
  t.after(() => {
    ClipboardHelper.isCleanRoomTargetActive = originalTargetCheck;
  });
  // Legacy selector + no per-call flag must retain the legacy clipboard path.
  ClipboardHelper.isCleanRoomTargetActive = () => false;
  {
    const originalLegacySet = ClipboardHelper.setClipboard;
    const originalStdinSet = ClipboardHelper.setClipboardWithStdin;
    let legacySetCalls = 0;
    let stdinSetCalls = 0;
    const commands: string[] = [];
    ClipboardHelper.setClipboard = async () => { legacySetCalls++; return true; };
    ClipboardHelper.setClipboardWithStdin = async () => { stdinSetCalls++; return true; };
    const bridge = {
      resolveActiveSerial: async () => 'legacy-route-serial',
      invalidateHierarchyCache: () => {},
      executeShell: async (_serial: string, command: string) => {
        commands.push(command);
        return '';
      },
    } as unknown as AdbBridge;
    try {
      const result = await new TouchEngine(bridge).inputText('বাংলা legacy-default', {
        verifyDelivery: false,
        dismissKeyboard: false,
        clearClipboardAfterPaste: false,
      });
      assert.equal(result.success, true);
      assert.equal(legacySetCalls, 1);
      assert.equal(stdinSetCalls, 0);
      assert.ok(commands.includes('input keyevent 279'));
    } finally {
      ClipboardHelper.setClipboard = originalLegacySet;
      ClipboardHelper.setClipboardWithStdin = originalStdinSet;
    }
  }

  // An explicit false remains a caller opt-out even when the production selector is active.
  ClipboardHelper.isCleanRoomTargetActive = () => true;
  {
    const originalLegacySet = ClipboardHelper.setClipboard;
    const originalStdinSet = ClipboardHelper.setClipboardWithStdin;
    let legacySetCalls = 0;
    let stdinSetCalls = 0;
    ClipboardHelper.setClipboard = async () => { legacySetCalls++; return true; };
    ClipboardHelper.setClipboardWithStdin = async () => { stdinSetCalls++; return true; };
    const bridge = {
      resolveActiveSerial: async () => 'legacy-optout-serial',
      invalidateHierarchyCache: () => {},
      executeShell: async () => '',
    } as unknown as AdbBridge;
    try {
      const result = await new TouchEngine(bridge).inputText('বাংলা explicit-optout', {
        verifyDelivery: false,
        dismissKeyboard: false,
        useCleanRoomClipboard: false,
        clearClipboardAfterPaste: false,
      });
      assert.equal(result.success, true);
      assert.equal(legacySetCalls, 1);
      assert.equal(stdinSetCalls, 0);
    } finally {
      ClipboardHelper.setClipboard = originalLegacySet;
      ClipboardHelper.setClipboardWithStdin = originalStdinSet;
    }
  }

  ClipboardHelper.isCleanRoomTargetActive = () => true;
  {
    const originalValidate = ClipboardHelper.validateCleanRoomArtifact;
    const originalSet = ClipboardHelper.setClipboardWithStdin;
    const originalClear = ClipboardHelper.clearClipboardWithDetail;
    const commands: string[] = [];
    let setCalls = 0;
    ClipboardHelper.validateCleanRoomArtifact = () => {};
    ClipboardHelper.setClipboardWithStdin = async (_bridge, payload, _serial, nonce, artifact) => {
      setCalls++;
      assert.equal(payload, 'বাংলা auto-route');
      assert.equal(ClipboardHelper.isValidNonce(nonce), true);
      assert.equal(artifact, undefined);
      return true;
    };
    ClipboardHelper.clearClipboardWithDetail = async () => ({ status: 'CLEARED' });
    const bridge = {
      resolveActiveSerial: async () => 'routing-serial',
      invalidateHierarchyCache: () => {},
      executeShell: async (_serial: string, command: string) => {
        commands.push(command);
        return '';
      },
      dumpUiHierarchy: async () => {
        throw new Error('verification must be disabled in this routing test');
      },
    } as unknown as AdbBridge;
    try {
      const result = await new TouchEngine(bridge).inputText('বাংলা auto-route', {
        verifyDelivery: false,
        dismissKeyboard: false,
        clearClipboardAfterPaste: false,
      });
      assert.equal(result.success, true);
      assert.equal(setCalls, 1);
      assert.ok(commands.includes('input keyevent 279'));
      assert.equal(commands.some((command) => command.startsWith('input text ')), false);
    } finally {
      ClipboardHelper.validateCleanRoomArtifact = originalValidate;
      ClipboardHelper.setClipboardWithStdin = originalSet;
      ClipboardHelper.clearClipboardWithDetail = originalClear;
    }
  }

// 5. Validation checks reject untrusted, legacy, oversized, malformed/non-canonical Base64, bad magic (0 ADB calls)
  {
    const legacySource = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'touch', 'clipboard-helper.ts'), 'utf8');
    const legacyMatch = /const DEVGEN_LITE_CLIP_DEX_BASE64 =\s*\r?\n\s*'([^']+)'/.exec(legacySource);
    assert.ok(legacyMatch);
    const legacyB64 = legacyMatch[1];

    const untrustedDex = makeSyntheticDex('untrusted-dex');
    const legacyMod = await loadCleanRoomModuleForTest([LEGACY_CLIP_SHA256, dexV1.expectedSha256]);
    const oversizedDex = makeSyntheticDex('oversized', '038', MAX_CLEAN_ROOM_CLIP_DEX_BYTES + 1);
    const oversizedB64Dex = makeSyntheticDex('oversized-b64', '038', MAX_CLEAN_ROOM_CLIP_DEX_BYTES + 3);
    const oversizedMod = await loadCleanRoomModuleForTest([oversizedDex.expectedSha256, oversizedB64Dex.expectedSha256]);
    assert.equal(oversizedDex.base64.length, MAX_CLEAN_ROOM_CLIP_DEX_BASE64_BYTES);
    assert.ok(oversizedB64Dex.base64.length > MAX_CLEAN_ROOM_CLIP_DEX_BASE64_BYTES);

    const nonDexBuf = Buffer.from('not-a-dex-payload');
    const nonDexSha = crypto.createHash('sha256').update(nonDexBuf).digest('hex');
    const nonDexMod = await loadCleanRoomModuleForTest([nonDexSha]);

    const invalidCases: Array<[() => unknown, string]> = [
      [() => testMod.ClipboardHelper.validateCleanRoomArtifact(untrustedDex), 'untrusted digest'],
      [() => legacyMod.ClipboardHelper.validateCleanRoomArtifact({ base64: legacyB64, expectedSha256: LEGACY_CLIP_SHA256 }), 'legacy expectedSha256'],
      [() => legacyMod.ClipboardHelper.validateCleanRoomArtifact({ base64: legacyB64, expectedSha256: dexV1.expectedSha256 }), 'legacy bytes with clean-room sha'],
      [() => testMod.ClipboardHelper.validateCleanRoomArtifact({ base64: dexV1.base64, expectedSha256: dexV1.expectedSha256.toUpperCase() }), 'uppercase sha256'],
      [() => testMod.ClipboardHelper.validateCleanRoomArtifact({ base64: dexV1.base64, expectedSha256: dexV1.expectedSha256.slice(0, 32) }), 'short sha256'],
      [() => oversizedMod.ClipboardHelper.validateCleanRoomArtifact(oversizedDex), 'oversized decoded DEX bytes'],
      [() => oversizedMod.ClipboardHelper.validateCleanRoomArtifact(oversizedB64Dex), 'oversized Base64 payload'],
      [() => testMod.ClipboardHelper.validateCleanRoomArtifact({ base64: '', expectedSha256: dexV1.expectedSha256 }), 'empty base64'],
      [() => testMod.ClipboardHelper.validateCleanRoomArtifact({ base64: `${dexV1.base64}\n`, expectedSha256: dexV1.expectedSha256 }), 'newline in base64'],
      [() => testMod.ClipboardHelper.validateCleanRoomArtifact({ base64: ` ${dexV1.base64}`, expectedSha256: dexV1.expectedSha256 }), 'leading space in base64'],
      [() => testMod.ClipboardHelper.validateCleanRoomArtifact({ base64: dexV1.base64.replace(/=+$/, ''), expectedSha256: dexV1.expectedSha256 }), 'unpadded base64'],
      [() => testMod.ClipboardHelper.validateCleanRoomArtifact({ base64: dexV1.base64.replace(/[A-Za-z0-9]/, '_'), expectedSha256: dexV1.expectedSha256 }), 'url-safe base64'],
      [() => testMod.ClipboardHelper.validateCleanRoomArtifact({ base64: 'AB==', expectedSha256: dexV1.expectedSha256 }), 'non-canonical trailing pad bits'],
      [() => nonDexMod.ClipboardHelper.validateCleanRoomArtifact({ base64: nonDexBuf.toString('base64'), expectedSha256: nonDexSha }), 'invalid DEX magic header'],
      [() => testMod.ClipboardHelper.validateCleanRoomArtifact({ base64: dexV2.base64, expectedSha256: dexV1.expectedSha256 }), 'digest mismatch'],
    ];

    for (const [fn, label] of invalidCases) {
      assert.throws(
        fn,
        (err: unknown) => err instanceof Error && err.name === 'ClipboardHelperError' && (err as { code?: string }).code === 'DEX_INTEGRITY_FAILED',
        `expected DEX_INTEGRITY_FAILED for ${label}`
      );
    }
  }

  // 6. Stdin transport uses artifact-specific immutable path, keeps Base64 out of argv, never touches legacy path
  {
    const serial = 'phase2-stdin-serial';
    const seenShellCmds: string[] = [];
    const seenStdinCmds: string[] = [];
    let lastStdin = '';
    const bridge = {
      executeShell: async (_s: string, cmd: string) => {
        seenShellCmds.push(cmd);
        assert.equal(cmd.includes(LEGACY_CLIP_REMOTE_PATH), false, 'clean-room must never touch legacy path');
        if (cmd === `sha256sum ${pathV1} 2>/dev/null`) return `${dexV1.expectedSha256}  ${pathV1}`;
        if (cmd === 'command -v sha256sum 2>/dev/null') return '/system/bin/sha256sum';
        if (cmd.includes(`CLASSPATH=${pathV1} app_process /data/local/tmp devgen.DevGenClip clear `)) {
          return 'DEVGEN_CLIP_CLEAR_SKIPPED_CHANGED';
        }
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string, stdinData: Buffer | string) => {
        if (cmd.includes(`CLASSPATH=${pathV1} app_process /data/local/tmp devgen.DevGenClip clear `)) {
          seenShellCmds.push(cmd);
          return { stdout: 'DEVGEN_CLIP_CLEAR_SKIPPED_CHANGED', stderr: '', exitCode: 0 };
        }
        seenStdinCmds.push(cmd);
        lastStdin = typeof stdinData === 'string' ? stdinData : stdinData.toString('utf8');
        return { stdout: 'DEVGEN_CLIP_OK', stderr: '', exitCode: 0 };
      },
    } as unknown as AdbBridge;

    // Invalid nonce rejected before deploy/spawn
    await assert.rejects(
      testMod.ClipboardHelper.setClipboardWithStdin(bridge, `বাংলা ${SENTINEL}`, serial, 'bad-nonce', dexV1),
      (err: unknown) => isModError(err, 'INVALID_ARGS')
    );
    assert.equal(seenShellCmds.length, 0);
    assert.equal(seenStdinCmds.length, 0);

    // Multi-script payload: Bengali + emoji (4-byte UTF-8) + CJK
    const multiScript = `বাংলা 😀 漢字 ${SENTINEL}`;
    const expectedB64 = Buffer.from(multiScript, 'utf8').toString('base64');
    assert.equal(await testMod.ClipboardHelper.setClipboardWithStdin(bridge, multiScript, serial, nonceA, dexV1), true);
    assert.equal(seenStdinCmds.length, 1);
    assert.equal(lastStdin, expectedB64);
    assert.equal(seenStdinCmds[0], `CLASSPATH=${pathV1} app_process /data/local/tmp devgen.DevGenClip set ${nonceA}`);
    assert.equal(seenStdinCmds[0].includes(expectedB64), false, 'Base64 payload must never appear in argv');
    assert.equal(seenStdinCmds[0].includes(SENTINEL), false, 'sentinel must never appear in argv');

    // Nonce-guarded clear invokes exact same artifact path and preserves clip on SKIPPED_CHANGED
    assert.equal(await testMod.ClipboardHelper.clearClipboard(bridge, serial, nonceA, dexV1), 'SKIPPED_CHANGED');
    assert.ok(seenShellCmds.includes(`CLASSPATH=${pathV1} app_process /data/local/tmp devgen.DevGenClip clear ${nonceA}`));

    // Boundary check: emoji 4-byte UTF-8 overflow rejected pre-spawn
    const emojiOver = '😀'.repeat(16_385); // 65,540 bytes > 65,536 bytes
    assert.ok(emojiOver.length < MAX_CLIPBOARD_BYTES);
    assert.ok(Buffer.byteLength(emojiOver, 'utf8') > MAX_CLIPBOARD_BYTES);
    await assert.rejects(
      testMod.ClipboardHelper.setClipboardWithStdin(bridge, emojiOver, serial, nonceA, dexV1),
      (err: unknown) => isModError(err, 'PAYLOAD_TOO_LARGE')
    );
    assert.equal(seenStdinCmds.length, 1);

    // Mixed DEVGEN_CLIP_ERR + DEVGEN_CLIP_OK preserves structured error
    const mixedBridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === `sha256sum ${pathV1} 2>/dev/null`) return `${dexV1.expectedSha256}  ${pathV1}`;
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async () => ({
        stdout: 'DEVGEN_CLIP_ERR:INVALID_BASE64\nDEVGEN_CLIP_OK',
        stderr: '',
        exitCode: 2,
      }),
    } as unknown as AdbBridge;
    await assert.rejects(
      testMod.ClipboardHelper.setClipboardWithStdin(mixedBridge, `বাংলা ${SENTINEL}`, 'phase2-mixed-err', nonceA, dexV1),
      (err: unknown) => isModError(err, 'INVALID_BASE64') && !(err instanceof Error && 'cause' in err)
    );
  }

  // 7. Concurrent calls with different clean-room artifact versions never collide or touch legacy
  {
    const serial = 'phase2-concurrent-serial';
    const present = new Set<string>();
    const invocations: string[] = [];
    let releaseV1!: () => void;
    const v1Gate = new Promise<void>((resolve) => { releaseV1 = resolve; });

    const concurrentBridge = {
      executeShell: async (_s: string, cmd: string) => {
        assert.equal(cmd.includes(LEGACY_CLIP_REMOTE_PATH), false);
        if (cmd === `sha256sum ${pathV1} 2>/dev/null`) {
          await v1Gate;
          return present.has(pathV1) ? `${dexV1.expectedSha256}  ${pathV1}` : '';
        }
        if (cmd === `sha256sum ${pathV2} 2>/dev/null`) {
          return present.has(pathV2) ? `${dexV2.expectedSha256}  ${pathV2}` : '';
        }
        if (cmd === 'command -v sha256sum 2>/dev/null') return '/system/bin/sha256sum';
        if (cmd.includes(`> ${pathV1}`)) { present.add(pathV1); return ''; }
        if (cmd.includes(`> ${pathV2}`)) { present.add(pathV2); return ''; }
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string) => {
        invocations.push(cmd);
        return { stdout: 'DEVGEN_CLIP_OK', stderr: '', exitCode: 0 };
      },
    } as unknown as AdbBridge;

    const p1 = testMod.ClipboardHelper.setClipboardWithStdin(concurrentBridge, 'বাংলা-1', serial, nonceA, dexV1);
    const p2 = testMod.ClipboardHelper.setClipboardWithStdin(concurrentBridge, 'বাংলা-2', serial, nonceB, dexV2);
    // v2 completes independently while v1 is still waiting on its sha256sum gate
    assert.equal(await p2, true);
    releaseV1();
    assert.equal(await p1, true);

    assert.equal(present.has(pathV1), true);
    assert.equal(present.has(pathV2), true);
    assert.ok(invocations.includes(`CLASSPATH=${pathV1} app_process /data/local/tmp devgen.DevGenClip set ${nonceA}`));
    assert.ok(invocations.includes(`CLASSPATH=${pathV2} app_process /data/local/tmp devgen.DevGenClip set ${nonceB}`));
  }

  // 8. Strict remote SHA-256 verification: NO size-only fallback when sha256sum is unavailable
  {
    const serial = 'phase2-no-sha256sum';
    let wcCalled = false;
    let uploadCalled = false;
    let appProcessCalled = false;
    const noShaBridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) return '';
        if (cmd === 'command -v sha256sum 2>/dev/null') return '';
        if (cmd.startsWith('wc -c')) { wcCalled = true; return String(Buffer.from(dexV1.base64, 'base64').length); }
        if (cmd.includes('base64 -d')) { uploadCalled = true; return ''; }
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async () => { appProcessCalled = true; return { stdout: 'DEVGEN_CLIP_OK', stderr: '', exitCode: 0 }; },
    } as unknown as AdbBridge;

    await assert.rejects(
      testMod.ClipboardHelper.setClipboardWithStdin(noShaBridge, `বাংলা ${SENTINEL}`, serial, nonceA, dexV1),
      (err: unknown) => isModError(err, 'DEX_INTEGRITY_FAILED') && err instanceof Error && err.message.includes('sha256_unavailable')
    );
    assert.equal(wcCalled, false, 'clean-room must never fall back to wc -c size check');
    assert.equal(uploadCalled, false, 'clean-room must not upload bytes when sha256sum is unavailable');
    assert.equal(appProcessCalled, false, 'app_process must never execute without SHA-256 verification');

    // Post-deploy digest mismatch deletes unverified file and aborts before app_process
    const mismatchSerial = 'phase2-post-mismatch';
    let uploaded = false;
    let removed = false;
    let invoked = false;
    const mismatchBridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === `sha256sum ${pathV2} 2>/dev/null`) {
          return uploaded ? `${'0'.repeat(64)}  ${pathV2}` : '';
        }
        if (cmd === 'command -v sha256sum 2>/dev/null') return '/system/bin/sha256sum';
        if (cmd.includes(`base64 -d > ${pathV2}`)) { uploaded = true; return ''; }
        if (cmd === `rm -f ${pathV2}`) { removed = true; return ''; }
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async () => { invoked = true; return { stdout: 'DEVGEN_CLIP_OK', stderr: '', exitCode: 0 }; },
    } as unknown as AdbBridge;

    await assert.rejects(
      testMod.ClipboardHelper.setClipboardWithStdin(mismatchBridge, `বাংলা ${SENTINEL}`, mismatchSerial, nonceA, dexV2),
      (err: unknown) => isModError(err, 'DEX_INTEGRITY_FAILED') && err instanceof Error && err.message.includes('sha256_mismatch')
    );
    assert.equal(uploaded, true);
    assert.equal(removed, true, 'unverified clean-room DEX must be deleted on mismatch');
    assert.equal(invoked, false, 'app_process must not run on post-deploy mismatch');

    // Direct DexDeployer strict single-line sha256sum parsing matrix (requireSha256: true vs legacy false)
    const strictDexDeployer = new DexDeployer({ remotePath: pathV1, base64: dexV1.base64, requireSha256: true });
    const legacySizeDeployer = new DexDeployer({ remotePath: LEGACY_CLIP_REMOTE_PATH, base64: dexV1.base64, requireSha256: false });

    const strictCases: Array<[string, string]> = [
      ['', 'sha256_missing_or_malformed'],
      [`${dexV1.expectedSha256}  ${pathV1}\n${dexV1.expectedSha256}  ${pathV1}`, 'sha256_missing_or_malformed'],
      [`${dexV1.expectedSha256}  ${pathV1}\nWARNING: trailing diagnostic`, 'sha256_missing_or_malformed'],
      [`${dexV1.expectedSha256}  ${pathV1} extra`, 'sha256_missing_or_malformed'],
      [`not-a-hex-digest  ${pathV1}`, 'sha256_missing_or_malformed'],
      [`${dexV1.expectedSha256.slice(0, 63)}  ${pathV1}`, 'sha256_missing_or_malformed'],
      [`${dexV1.expectedSha256}  /data/local/tmp/other.dex`, 'sha256_missing_or_malformed'],
      [`${dexV2.expectedSha256}  ${pathV1}`, 'sha256_mismatch'],
    ];
    for (const [shaOutput, expectedReason] of strictCases) {
      let wrote = false;
      let deleted = false;
      const caseBridge = {
        executeShell: async (_s: string, cmd: string) => {
          if (cmd === `sha256sum ${pathV1} 2>/dev/null`) return shaOutput;
          if (cmd === 'command -v sha256sum 2>/dev/null') return '/system/bin/sha256sum';
          if (cmd.includes(`base64 -d > ${pathV1}`)) { wrote = true; return ''; }
          if (cmd === `rm -f ${pathV1}`) { deleted = true; return ''; }
          return '';
        },
      } as unknown as AdbBridge;
      await assert.rejects(
        strictDexDeployer.ensureDeployed(caseBridge, `strict-${expectedReason}-${shaOutput.length}`),
        (err: unknown) => err instanceof DexDeploymentError && err.code === 'DEX_INTEGRITY_FAILED' && err.reason === expectedReason,
        `expected ${expectedReason} for output ${JSON.stringify(shaOutput)}`
      );
      assert.equal(wrote, true);
      assert.equal(deleted, true);
    }

    // Valid single line with optional blank surrounding lines succeeds
    const validBridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === `sha256sum ${pathV1} 2>/dev/null`) return `\n${dexV1.expectedSha256}  ${pathV1}\r\n`;
        return '';
      },
    } as unknown as AdbBridge;
    await strictDexDeployer.ensureDeployed(validBridge, 'strict-valid-single-line');
    assert.equal(strictDexDeployer.getVerificationMode('strict-valid-single-line'), 'sha256');

    // Legacy deployer (requireSha256: false) preserves first-line parsing behavior
    const legacyMultiLineBridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === `sha256sum ${LEGACY_CLIP_REMOTE_PATH} 2>/dev/null`) {
          return `${dexV1.expectedSha256}  ${LEGACY_CLIP_REMOTE_PATH}\nlegacy trailing note`;
        }
        return '';
      },
    } as unknown as AdbBridge;
    await legacySizeDeployer.ensureDeployed(legacyMultiLineBridge, 'legacy-multiline-ok');
    assert.equal(legacySizeDeployer.getVerificationMode('legacy-multiline-ok'), 'sha256');
  }

  // 9. Scoped cache invalidation & legacy path remains completely unchanged
  {
    const serial = 'phase2-scoped-cache';
    let legacyProbes = 0;
    let v1Probes = 0;
    let v2Probes = 0;
    let failV1Next = false;
    const scopedBridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === `sha256sum ${LEGACY_CLIP_REMOTE_PATH} 2>/dev/null`) {
          legacyProbes++;
          return `${LEGACY_CLIP_SHA256}  ${LEGACY_CLIP_REMOTE_PATH}`;
        }
        if (cmd.startsWith(`CLASSPATH=${LEGACY_CLIP_REMOTE_PATH} app_process`)) return 'DEVGEN_CLIP_OK';
        if (cmd === `sha256sum ${pathV1} 2>/dev/null`) { v1Probes++; return `${dexV1.expectedSha256}  ${pathV1}`; }
        if (cmd === `sha256sum ${pathV2} 2>/dev/null`) { v2Probes++; return `${dexV2.expectedSha256}  ${pathV2}`; }
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string) => {
        if (failV1Next && cmd.includes(pathV1)) {
          failV1Next = false;
          return { stdout: 'java.lang.ClassNotFoundException: devgen.DevGenClip', stderr: '', exitCode: 1 };
        }
        return { stdout: 'DEVGEN_CLIP_OK', stderr: '', exitCode: 0 };
      },
    } as unknown as AdbBridge;

    // Warm legacy, v1, and v2 caches (using the same module instance so clearDeploymentCache scope is verified)
    assert.equal(await testMod.ClipboardHelper.setClipboard(scopedBridge, 'বাংলা', serial), true);
    assert.equal(await testMod.ClipboardHelper.setClipboardWithStdin(scopedBridge, 'বাংলা-1', serial, nonceA, dexV1), true);
    assert.equal(await testMod.ClipboardHelper.setClipboardWithStdin(scopedBridge, 'বাংলা-2', serial, nonceB, dexV2), true);
    assert.deepEqual([legacyProbes, v1Probes, v2Probes], [1, 1, 1]);

    // Missing/corrupt DEX error on v1 evicts ONLY v1
    failV1Next = true;
    await assert.rejects(
      testMod.ClipboardHelper.setClipboardWithStdin(scopedBridge, 'বাংলা-1', serial, nonceA, dexV1),
      (err: unknown) => isModError(err, 'DEX_MISSING_OR_CORRUPT')
    );
    assert.equal(await testMod.ClipboardHelper.setClipboard(scopedBridge, 'বাংলা', serial), true);
    assert.equal(await testMod.ClipboardHelper.setClipboardWithStdin(scopedBridge, 'বাংলা-2', serial, nonceB, dexV2), true);
    assert.equal(await testMod.ClipboardHelper.setClipboardWithStdin(scopedBridge, 'বাংলা-1', serial, nonceA, dexV1), true);
    assert.deepEqual([legacyProbes, v1Probes, v2Probes], [1, 2, 1]);

    // clearDeploymentCache(serial) clears legacy + all clean-room entries
    testMod.ClipboardHelper.clearDeploymentCache(serial);
    assert.equal(await testMod.ClipboardHelper.setClipboard(scopedBridge, 'বাংলা', serial), true);
    assert.equal(await testMod.ClipboardHelper.setClipboardWithStdin(scopedBridge, 'বাংলা-2', serial, nonceB, dexV2), true);
    assert.deepEqual([legacyProbes, v1Probes, v2Probes], [2, 2, 2]);
  }

  // 10. TouchEngine clean-room lifecycle & MCP structured payload (without leaking sentinels)
  {
    const serial = 'phase2-lifecycle-serial';
    const bridge = {
      resolveActiveSerial: async () => serial,
      invalidateHierarchyCache: () => {},
      executeShell: async () => '',
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async () => ({ stdout: 'DEVGEN_CLIP_OK', stderr: '', exitCode: 0 }),
    } as unknown as AdbBridge;
    const origValidate = ClipboardHelper.validateCleanRoomArtifact;
    const origSetStdin = ClipboardHelper.setClipboardWithStdin;
    const origClearDetail = ClipboardHelper.clearClipboardWithDetail;
    const passedArtifacts: Array<CleanRoomDexArtifact | undefined> = [];
    let clearResult: 'CLEARED' | 'SKIPPED_CHANGED' | 'UNSUPPORTED' | 'UNCONFIRMED' | 'FAILED' = 'SKIPPED_CHANGED';
    let pasteShouldFail = false;

    const engineBridge = {
      ...bridge,
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === 'input keyevent 279' && pasteShouldFail) {
          throw new Error('ADB command failed [sensitive payload omitted] (code 1)');
        }
        return '';
      },
    } as unknown as AdbBridge;

    ClipboardHelper.validateCleanRoomArtifact = () => {};
    ClipboardHelper.setClipboardWithStdin = async (_b, _t, _s, _n, art) => {
      passedArtifacts.push(art);
      return true;
    };
    ClipboardHelper.clearClipboardWithDetail = async (_b, _s, _n, art) => {
      passedArtifacts.push(art);
      return { status: clearResult };
    };
    try {
      const mutableOpts = { base64: dexV1.base64, expectedSha256: dexV1.expectedSha256 };
      const engine = new TouchEngine(engineBridge);
      const resSkipped = await engine.inputText(`বাংলা ${SENTINEL}`, {
        serial,
        verifyDelivery: false,
        dismissKeyboard: false,
        useCleanRoomClipboard: true,
        cleanRoomDex: mutableOpts,
        clipboardCleanupDelayMs: 0,
      });
      // Snapshot protection: mutate caller object after invocation
      assert.equal(passedArtifacts.length, 2);
      assert.equal(passedArtifacts[0]?.expectedSha256, dexV1.expectedSha256);
      assert.equal(passedArtifacts[1]?.expectedSha256, dexV1.expectedSha256);
      assert.notEqual(passedArtifacts[0], mutableOpts);
      assert.equal(resSkipped.success, true);
      assert.equal(resSkipped.pasteVerification, 'FAST_PATH_NOT_VERIFIED');
      assert.equal(resSkipped.clipboardCleanup, 'SKIPPED_CHANGED');
      assert.equal(JSON.stringify(resSkipped).includes(SENTINEL), false);

      clearResult = 'FAILED';
      const resFailed = await engine.inputText(`বাংলা ${SENTINEL}`, {
        serial,
        verifyDelivery: false,
        dismissKeyboard: false,
        useCleanRoomClipboard: true,
        cleanRoomDex: dexV1,
        clipboardCleanupDelayMs: 0,
      });
      assert.equal(resFailed.success, true);
      assert.equal(resFailed.clipboardCleanup, 'FAILED');
      assert.match(resFailed.details, /Clipboard cleanup: FAILED/);

      // Structured MCP response payload includes clipboardCleanup and pasteVerification independently of success
      const mcpCtx = {
        bridge,
        resolveTargetPackage: () => undefined,
        invalidateSettledFreshness: () => {},
        readInteractionSource: async () => undefined,
        touchEngine: { inputText: async () => resSkipped },
        checkInteractionHealth: async () => undefined,
        observeContactOutcome: async () => ({ status: 'UNAVAILABLE' as const }),
      } as unknown as ServerContext;
      const mcpRes = await handleTouchTool(mcpCtx, 'devgen_lite_input_text', {
        text: `বাংলা ${SENTINEL}`,
        verifyDelivery: false,
        settle: false,
        dismissKeyboard: false,
      });
      assert.equal(mcpRes?.structuredContent?.success, true);
      assert.equal(mcpRes?.structuredContent?.pasteVerification, 'FAST_PATH_NOT_VERIFIED');
      assert.equal(mcpRes?.structuredContent?.clipboardCleanup, 'SKIPPED_CHANGED');
      assert.equal(JSON.stringify(mcpRes).includes(SENTINEL), false);

      // Paste failure still triggers nonce-guarded cleanup and preserves TextInputError diagnostics
      pasteShouldFail = true;
      clearResult = 'CLEARED';
      await assert.rejects(
        engine.inputText(`বাংলা ${SENTINEL}`, {
          serial,
          verifyDelivery: false,
          dismissKeyboard: false,
          useCleanRoomClipboard: true,
          cleanRoomDex: dexV1,
          clipboardCleanupDelayMs: 0,
        }),
        (err: unknown) => {
          assert.ok(err instanceof TextInputError);
          assert.equal(err.code, 'PASTE_FAILED');
          assert.equal(err.clipboardCleanup, 'CLEARED');
          assert.match(err.message, /ADB command failed \[sensitive payload omitted\] \(code 1\)/);
          assert.match(err.message, /\[Clipboard cleanup: CLEARED\]/);
          assert.equal(err.message.includes(SENTINEL), false);
          return true;
        }
      );
    } finally {
      ClipboardHelper.validateCleanRoomArtifact = origValidate;
      ClipboardHelper.setClipboardWithStdin = origSetStdin;
      ClipboardHelper.clearClipboardWithDetail = origClearDetail;
    }
  }

  // 11. Real AdbBridge.executeShellWithStdin failure & redaction (using Node stub, no ADB/device)
  {
    const stubBridge = new AdbBridge({ adbPath: process.execPath, defaultTimeoutMs: 2000 });
    const fakeSerial = 'phase2-node-stub';
    // Stub only the features capability probe so executeShellWithStdin reaches the real subprocess path
    stubBridge.exec = async () => 'stat_v2\nshell_v2\n';
    await assert.rejects(
      stubBridge.executeShellWithStdin(fakeSerial, 'unused-cmd', Buffer.from(`secret-${SENTINEL}`), 2000, true),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /^ADB command failed \[sensitive payload omitted\]/);
        assert.equal(err.message.includes(SENTINEL), false);
        assert.equal(err.message.includes(fakeSerial), false);
        return true;
      }
    );
  }

  // 11b. Non-zero exit structured error parsing, missing success token, stderr marker, and shell_v2 unavailability
  {
    const serial = 'phase5b-structured-serial';
    const cases: Array<{
      result: { stdout: string; stderr: string; exitCode: number | null };
      expectedCode: string;
      check?: (err: Error) => boolean;
    }> = [
      { result: { stdout: 'DEVGEN_CLIP_ERR:INVALID_BASE64\n', stderr: `raw-${SENTINEL}`, exitCode: 2 }, expectedCode: 'INVALID_BASE64' },
      { result: { stdout: 'DEVGEN_CLIP_ERR:PAYLOAD_TOO_LARGE\n', stderr: '', exitCode: 2 }, expectedCode: 'PAYLOAD_TOO_LARGE' },
      { result: { stdout: 'DEVGEN_CLIP_ERR:UNSUPPORTED_SET_SIGNATURE\n', stderr: '', exitCode: 3 }, expectedCode: 'UNSUPPORTED_SET_SIGNATURE' },
      { result: { stdout: 'DEVGEN_CLIP_ERR:SERVICE_UNAVAILABLE\n', stderr: '', exitCode: 4 }, expectedCode: 'SERVICE_UNAVAILABLE' },
      { result: { stdout: 'DEVGEN_CLIP_ERR:INVOKE_FAILED:SecurityException\n', stderr: '', exitCode: 5 }, expectedCode: 'INVOKE_FAILED' },
      {
        result: { stdout: '', stderr: `unrecognized-${SENTINEL}`, exitCode: 1 },
        expectedCode: 'HELPER_EXECUTION_FAILED',
        check: (err) => err.message === 'ADB command failed [sensitive payload omitted] (code 1)' && !err.message.includes(SENTINEL),
      },
      {
        result: { stdout: 'DEVGEN_CLIP_OK', stderr: `java.lang.SecurityException: ${SENTINEL}`, exitCode: 0 },
        expectedCode: 'HELPER_REPORTED_ERROR',
        check: (err) => !err.message.includes(SENTINEL),
      },
    ];
    for (const tc of cases) {
      const errBridge = {
        executeShell: async (_s: string, cmd: string) => {
          if (cmd === `sha256sum ${pathV1} 2>/dev/null`) return `${dexV1.expectedSha256}  ${pathV1}`;
          return '';
        },
        getSdkVersion: async () => 34,
        executeShellWithStdinResult: async () => tc.result,
      } as unknown as AdbBridge;
      await assert.rejects(
        testMod.ClipboardHelper.setClipboardWithStdin(errBridge, `বাংলা ${SENTINEL}`, `${serial}-${tc.expectedCode}`, nonceA, dexV1),
        (err: unknown) =>
          isModError(err, tc.expectedCode) &&
          err instanceof Error &&
          !err.message.includes(SENTINEL) &&
          (tc.check ? tc.check(err) : true)
      );
    }

    // exitCode 0 with missing DEVGEN_CLIP_OK returns false (never assumes success)
    const missingTokenBridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === `sha256sum ${pathV1} 2>/dev/null`) return `${dexV1.expectedSha256}  ${pathV1}`;
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    } as unknown as AdbBridge;
    assert.equal(
      await testMod.ClipboardHelper.setClipboardWithStdin(missingTokenBridge, 'বাংলা', 'phase5b-missing-ok', nonceA, dexV1),
      false
    );

    // shell_v2 unavailable fails closed with clean content-free message
    const noV2Bridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === `sha256sum ${pathV1} 2>/dev/null`) return `${dexV1.expectedSha256}  ${pathV1}`;
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async () => {
        throw new Error(SHELL_V2_UNAVAILABLE_MESSAGE);
      },
    } as unknown as AdbBridge;
    await assert.rejects(
      testMod.ClipboardHelper.setClipboardWithStdin(noV2Bridge, `বাংলা ${SENTINEL}`, 'phase5b-no-v2', nonceA, dexV1),
      (err: unknown) => isModError(err, 'HELPER_EXECUTION_FAILED') && err instanceof Error && err.message === SHELL_V2_UNAVAILABLE_MESSAGE
    );
  }

  // 12. DEX manifest script passes & build.mjs rejects missing --out argument
  {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const { stdout } = await execFileAsync(process.execPath, [path.join(repoRoot, 'scripts', 'verify-dex.mjs')]);
    assert.match(stdout, /DEX manifest verified: DevGenClip \[cleanRoom\]/);
    assert.match(stdout, /a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231/);
    assert.match(stdout, /Production target consistency verified: activeTarget=cleanRoom \(allowlistEmpty=false\)/);

    await assert.rejects(
      execFileAsync(process.execPath, [path.join(repoRoot, 'android-helpers', 'build.mjs'), '--out']),
      /Missing output file path after --out/
    );
    await assert.rejects(
      execFileAsync(process.execPath, [path.join(repoRoot, 'android-helpers', 'build.mjs'), '--out', '--check-reproducible']),
      /Missing output file path after --out/
    );
  }
});

test('Phase 5B: ADB shell_v2 capability gate, shell -T args, binary stdin/EOF, stream separation, EPIPE, timeout, and overflow', async () => {
  const sentinel = 'PHASE5B_SECRET_SENTINEL_9f3c';

  // 1. Exact shell_v2 capability token parsing
  assert.equal(parseShellV2Feature('shell_v2'), true);
  assert.equal(parseShellV2Feature('stat_v2\nshell_v2\ncmd\n'), true);
  assert.equal(parseShellV2Feature('stat_v2,shell_v2,cmd'), true);
  assert.equal(parseShellV2Feature('stat_v2 cmd abb'), false);
  assert.equal(parseShellV2Feature('not_shell_v2'), false);
  assert.equal(parseShellV2Feature('shell_v2_beta'), false);
  assert.equal(parseShellV2Feature(''), false);

  // 2. Argument construction uses `shell -T` (never `exec-in` or `-x`)
  const args = buildShellV2StdinArgs('SER-123', 'CLASSPATH=/data/local/tmp/x.dex app_process /data/local/tmp devgen.DevGenClip set abc');
  assert.deepEqual(args, [
    '-s',
    'SER-123',
    'shell',
    '-T',
    'CLASSPATH=/data/local/tmp/x.dex app_process /data/local/tmp devgen.DevGenClip set abc',
  ]);
  assert.equal(args.includes('exec-in'), false);
  assert.equal(args.includes('-x'), false);

  // 3. Capability caching & fail-closed behavior without spawning
  {
    let featureCalls = 0;
    const bridge = new AdbBridge({ adbPath: '/nonexistent-adb-binary', defaultTimeoutMs: 1000 });
    bridge.exec = async (execArgs: string[]) => {
      featureCalls++;
      assert.deepEqual(execArgs, ['-s', 'serial-no-v2', 'features']);
      return 'stat_v2\ncmd\n';
    };
    assert.equal(await bridge.supportsShellV2('serial-no-v2'), false);
    assert.equal(await bridge.supportsShellV2('serial-no-v2'), false);
    assert.equal(featureCalls, 1, 'shell_v2 result should be cached per serial');

    await assert.rejects(
      bridge.executeShellWithStdinResult('serial-no-v2', `cmd-${sentinel}`, `payload-${sentinel}`, 1000, true),
      (err: unknown) => err instanceof Error && err.message === SHELL_V2_UNAVAILABLE_MESSAGE && !err.message.includes(sentinel)
    );

    // Transient feature probe error is not cached as false
    let probeAttempt = 0;
    const transientBridge = new AdbBridge({ adbPath: '/nonexistent-adb-binary', defaultTimeoutMs: 1000 });
    transientBridge.exec = async () => {
      probeAttempt++;
      if (probeAttempt === 1) throw new Error('temporary transport glitch');
      return 'shell_v2\n';
    };
    await assert.rejects(transientBridge.supportsShellV2('serial-flaky'), /temporary transport glitch/);
    assert.equal(await transientBridge.supportsShellV2('serial-flaky'), true);
    assert.equal(probeAttempt, 2);
  }

  // 4. Binary-safe stdin, explicit EOF, separate stdout/stderr, and non-zero exit preservation
  {
    const binaryPayload = Buffer.from([0x00, 0x01, 0x0d, 0x0a, 0x7f, 0xfe, 0xff]);
    const script = [
      'const chunks = [];',
      'process.stdin.on("data", (c) => chunks.push(c));',
      'process.stdin.on("end", () => {',
      '  const buf = Buffer.concat(chunks);',
      '  process.stdout.write(buf.toString("hex") + "\\nDEVGEN_CLIP_ERR:INVALID_BASE64\\n");',
      '  process.stderr.write("STDERR_CHANNEL_ONLY\\n");',
      '  process.exit(2);',
      '});',
    ].join('');
    const result = await executeShellV2Process(process.execPath, ['-e', script], binaryPayload, {
      timeoutMs: 3000,
      sensitive: true,
    });
    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout, `${binaryPayload.toString('hex')}\nDEVGEN_CLIP_ERR:INVALID_BASE64`);
    assert.equal(result.stderr, 'STDERR_CHANNEL_ONLY');
  }

  // 5. EPIPE resilience when child exits immediately before consuming large stdin
  {
    const largePayload = Buffer.alloc(256 * 1024, 0x41);
    const script = 'process.stdout.write("DEVGEN_CLIP_ERR:INVALID_ARGS\\n"); process.exit(2);';
    const result = await executeShellV2Process(process.execPath, ['-e', script], largePayload, {
      timeoutMs: 3000,
      sensitive: true,
    });
    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout, 'DEVGEN_CLIP_ERR:INVALID_ARGS');
  }

  // 6. Timeout termination & sensitive redaction
  {
    const script = 'setInterval(() => {}, 1000);';
    await assert.rejects(
      executeShellV2Process(process.execPath, ['-e', script], `secret-${sentinel}`, {
        timeoutMs: 200,
        sensitive: true,
      }),
      (err: unknown) =>
        err instanceof Error &&
        /^ADB command timed out after 200ms \[sensitive payload omitted\]$/.test(err.message) &&
        !err.message.includes(sentinel)
    );
  }

  // 7. Stdout and stderr overflow enforcement & sensitive redaction
  for (const streamName of ['stdout', 'stderr'] as const) {
    const script = `process.${streamName}.write("x".repeat(4096) + "${sentinel}"); setInterval(() => {}, 1000);`;
    await assert.rejects(
      executeShellV2Process(process.execPath, ['-e', script], `secret-${sentinel}`, {
        timeoutMs: 3000,
        maxBytes: 1024,
        sensitive: true,
      }),
      (err: unknown) =>
        err instanceof Error &&
        err.message === 'ADB command failed [sensitive payload omitted]' &&
        !err.message.includes(sentinel)
    );
  }
});

test('PR-B: verification-first cleanup order, 1x 250ms retry, strict normalization, UNCONFIRMED/UNSUPPORTED clear, and TextInputError MCP card', async (t) => {
  const originalTargetCheck = ClipboardHelper.isCleanRoomTargetActive;
  ClipboardHelper.isCleanRoomTargetActive = () => true;
  t.after(() => { ClipboardHelper.isCleanRoomTargetActive = originalTargetCheck; });
  const sentinel = 'PRB_SECRET_SENTINEL_7a1e';
  const serial = 'prb-serial';
  const fakeDex: CleanRoomDexArtifact = {
    base64: Buffer.from('dex\n038\0prb-fake-dex', 'ascii').toString('base64'),
    expectedSha256: crypto.createHash('sha256').update(Buffer.from('dex\n038\0prb-fake-dex', 'ascii')).digest('hex'),
  };
  const nonce = ClipboardHelper.generateNonce();
  const remotePath = `/data/local/tmp/devgen-lite-clip-cleanroom-${fakeDex.expectedSha256}.dex`;

  const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const clipboardSourcePath = path.join(srcRoot, 'touch', 'clipboard-helper.ts');
  const adbBridgeUrl = pathToFileURL(path.join(srcRoot, 'device', 'adb-bridge.ts')).href;
  const dexDeployerUrl = pathToFileURL(path.join(srcRoot, 'touch', 'dex-deployer.ts')).href;
  const cleanRoomDexUrl = pathToFileURL(path.join(srcRoot, 'touch', 'clean-room-clip-dex.ts')).href;
  const allowlistDeclRegex = /const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string\[\] = Object\.freeze\(\[[\s\S]*?\]\);/;
  const patched = fs.readFileSync(clipboardSourcePath, 'utf8')
    .replace(allowlistDeclRegex, `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze(${JSON.stringify([fakeDex.expectedSha256])});`)
    .replace("'../device/adb-bridge.js'", JSON.stringify(adbBridgeUrl))
    .replace("'./dex-deployer.js'", JSON.stringify(dexDeployerUrl))
    .replace("'./clean-room-clip-dex.js'", JSON.stringify(cleanRoomDexUrl));
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-prb-clip-test-'));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const tempFile = path.join(tempDir, 'clipboard-helper.ts');
  fs.writeFileSync(tempFile, patched, 'utf8');
  const testMod = (await import(pathToFileURL(tempFile).href)) as typeof import('../touch/clipboard-helper.js');
  t.after(() => testMod.ClipboardHelper.clearDeploymentCache());

  // 1. Verification-first ordering + 1x 250ms empty-field retry + VERIFIED_EXACT
  {
    const events: string[] = [];
    let dumpCount = 0;
    const origValidate = ClipboardHelper.validateCleanRoomArtifact;
    const origSet = ClipboardHelper.setClipboardWithStdin;
    const origClearDetail = ClipboardHelper.clearClipboardWithDetail;
    const bridge = {
      resolveActiveSerial: async () => serial,
      invalidateHierarchyCache: () => {},
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === 'input keyevent 279') events.push('paste');
        return '';
      },
      dumpUiHierarchy: async () => {
        dumpCount++;
        events.push(`verify_${dumpCount}`);
        const text = dumpCount === 1 ? '' : 'বাংলা-ok';
        return `<hierarchy><node package="com.example" class="android.widget.EditText" focused="true" text="${text}" bounds="[0,0][100,100]"/></hierarchy>`;
      },
    } as unknown as AdbBridge;
    ClipboardHelper.validateCleanRoomArtifact = () => {};
    ClipboardHelper.setClipboardWithStdin = async () => { events.push('set'); return true; };
    ClipboardHelper.clearClipboardWithDetail = async () => { events.push('clear'); return { status: 'CLEARED' }; };
    try {
      const res = await new TouchEngine(bridge).inputText('বাংলা-ok', {
        serial,
        verifyDelivery: true,
        dismissKeyboard: false,
        useCleanRoomClipboard: true,
        cleanRoomDex: fakeDex,
      });
      assert.deepEqual(events, ['set', 'paste', 'verify_1', 'verify_2', 'clear']);
      assert.equal(res.pasteVerification, 'VERIFIED_EXACT');
      assert.equal(res.clipboardCleanup, 'CLEARED');
      assert.deepEqual(res.clipboardCleanupDetail, { status: 'CLEARED' });

      // 2. Strict full-field normalization: trimmed matches VERIFIED_NORMALIZED, substring throws MISMATCHED after cleanup
      dumpCount = 0;
      bridge.dumpUiHierarchy = async () =>
        `<hierarchy><node package="com.example" class="android.widget.EditText" focused="true" text="  বাংলা-ok  " bounds="[0,0][100,100]"/></hierarchy>`;
      const normRes = await new TouchEngine(bridge).inputText('বাংলা-ok', {
        serial,
        verifyDelivery: true,
        dismissKeyboard: false,
        useCleanRoomClipboard: true,
        cleanRoomDex: fakeDex,
      });
      assert.equal(normRes.pasteVerification, 'VERIFIED_NORMALIZED');

      // Substring-only must FAIL with MISMATCHED and preserve cleanup detail on TextInputError
      events.length = 0;
      bridge.dumpUiHierarchy = async () => {
        events.push('verify_sub');
        return `<hierarchy><node package="com.example" class="android.widget.EditText" focused="true" text="prefix বাংলা-ok suffix" bounds="[0,0][100,100]"/></hierarchy>`;
      };
      let capturedErr: unknown;
      try {
        await new TouchEngine(bridge).inputText('বাংলা-ok', {
          serial,
          verifyDelivery: true,
          dismissKeyboard: false,
          useCleanRoomClipboard: true,
          cleanRoomDex: fakeDex,
        });
      } catch (err) {
        capturedErr = err;
      }
      assert.ok(capturedErr instanceof TextInputError);
      assert.equal(capturedErr.code, 'INPUT_VERIFICATION_FAILED');
      assert.equal(capturedErr.pasteVerification, 'MISMATCHED');
      assert.equal(capturedErr.clipboardCleanup, 'CLEARED');
      assert.deepEqual(events, ['set', 'paste', 'verify_sub', 'clear']);

      // MCP handler returns structured error card with preserved diagnostics
      const mcpCtx = {
        bridge,
        resolveTargetPackage: () => undefined,
        invalidateSettledFreshness: () => {},
        readInteractionSource: async () => undefined,
        touchEngine: { inputText: async () => { throw capturedErr; } },
      } as unknown as ServerContext;
      const errCard = await handleTouchTool(mcpCtx, 'devgen_lite_input_text', {
        text: `বাংলা-${sentinel}`,
        verifyDelivery: true,
        settle: false,
        dismissKeyboard: false,
      });
      assert.equal(errCard?.isError, true);
      assert.equal(errCard?.structuredContent?.success, false);
      assert.equal(errCard?.structuredContent?.pasteVerification, 'MISMATCHED');
      assert.equal(errCard?.structuredContent?.clipboardCleanup, 'CLEARED');
      assert.equal(JSON.stringify(errCard).includes(sentinel), false);
    } finally {
      ClipboardHelper.validateCleanRoomArtifact = origValidate;
      ClipboardHelper.setClipboardWithStdin = origSet;
      ClipboardHelper.clearClipboardWithDetail = origClearDetail;
    }
  }

  // 3. clearClipboardWithDetail: UNSUPPORTED (no shell_v2), UNCONFIRMED (timeout / null exit), FAILED (structured error)
  {
    const makeClearBridge = (
      behavior: (cmd: string) => Promise<{ stdout: string; stderr: string; exitCode: number | null }>
    ) => ({
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === `sha256sum ${remotePath} 2>/dev/null`) return `${fakeDex.expectedSha256}  ${remotePath}`;
        if (cmd === 'command -v sha256sum 2>/dev/null') return '/system/bin/sha256sum';
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string) => behavior(cmd),
    }) as unknown as AdbBridge;

    const noV2 = makeClearBridge(async () => { throw new Error(SHELL_V2_UNAVAILABLE_MESSAGE); });
    assert.deepEqual(
      await testMod.ClipboardHelper.clearClipboardWithDetail(noV2, 'prb-c-nov2', nonce, fakeDex),
      { status: 'UNSUPPORTED', reason: 'SHELL_V2_UNAVAILABLE' }
    );

    const timedOut = makeClearBridge(async () => { throw new Error('ADB command timed out after 15000ms [sensitive payload omitted]'); });
    assert.deepEqual(
      await testMod.ClipboardHelper.clearClipboardWithDetail(timedOut, 'prb-c-to', nonce, fakeDex),
      { status: 'UNCONFIRMED', reason: 'TIMEOUT' }
    );

    const invokeErr = makeClearBridge(async () => ({ stdout: 'DEVGEN_CLIP_ERR:INVOKE_FAILED:SecurityException\n', stderr: '', exitCode: 5 }));
    assert.deepEqual(
      await testMod.ClipboardHelper.clearClipboardWithDetail(invokeErr, 'prb-c-inv', nonce, fakeDex),
      { status: 'FAILED', reason: 'INVOKE_FAILED', exceptionClass: 'SecurityException' }
    );

    const nullExit = makeClearBridge(async () => ({ stdout: '', stderr: '', exitCode: null }));
    assert.deepEqual(
      await testMod.ClipboardHelper.clearClipboardWithDetail(nullExit, 'prb-c-null', nonce, fakeDex),
      { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' }
    );

    // 4. recoverAfterAmbiguousSet: never reports confirmed CLEARED when remote SET state is ambiguous
    const psHeader = 'UID        PID  PPID C STIME TTY          TIME CMD';
    const psActive = makeClearBridge(async (cmd) =>
      cmd === 'ps -ef'
        ? { stdout: `${psHeader}\nshell      123     1 0 12:00 ?        00:00:00 app_process /data/local/tmp devgen.DevGenClip set ${nonce}`, stderr: '', exitCode: 0 }
        : { stdout: 'DEVGEN_CLIP_CLEAR_OK', stderr: '', exitCode: 0 }
    );
    assert.deepEqual(
      await testMod.ClipboardHelper.recoverAfterAmbiguousSet(psActive, 'prb-r-active', nonce, fakeDex),
      { status: 'UNCONFIRMED', reason: 'REMOTE_SET_MAY_BE_ACTIVE' }
    );

    const psClearOk = makeClearBridge(async (cmd) =>
      cmd === 'ps -ef'
        ? { stdout: `${psHeader}\nshell       99     1 0 12:00 ?        00:00:00 /system/bin/sh`, stderr: '', exitCode: 0 }
        : { stdout: 'DEVGEN_CLIP_CLEAR_OK', stderr: '', exitCode: 0 }
    );
    assert.deepEqual(
      await testMod.ClipboardHelper.recoverAfterAmbiguousSet(psClearOk, 'prb-r-ok', nonce, fakeDex),
      { status: 'UNCONFIRMED', reason: 'BEST_EFFORT_CLEAR_OK_REMOTE_SET_AMBIGUOUS' }
    );

    const psSkipped = makeClearBridge(async (cmd) =>
      cmd === 'ps -ef'
        ? { stdout: `${psHeader}\nshell       99     1 0 12:00 ?        00:00:00 /system/bin/sh`, stderr: '', exitCode: 0 }
        : { stdout: 'DEVGEN_CLIP_CLEAR_SKIPPED_CHANGED', stderr: '', exitCode: 0 }
    );
    assert.deepEqual(
      await testMod.ClipboardHelper.recoverAfterAmbiguousSet(psSkipped, 'prb-r-skip', nonce, fakeDex),
      { status: 'UNCONFIRMED', reason: 'EMPTY_OR_REPLACED_AFTER_AMBIGUOUS_SET' }
    );

    const psBadFormat = makeClearBridge(async () => ({ stdout: 'unrecognized output', stderr: '', exitCode: 0 }));
    assert.deepEqual(
      await testMod.ClipboardHelper.recoverAfterAmbiguousSet(psBadFormat, 'prb-r-bad', nonce, fakeDex),
      { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' }
    );
  }
});

test('PR-B deadline: 1500ms total verification wall-clock cap, retry gating, late-read rejection, and cleanup', async (t) => {
  const originalTargetCheck = ClipboardHelper.isCleanRoomTargetActive;
  ClipboardHelper.isCleanRoomTargetActive = () => true;
  t.after(() => { ClipboardHelper.isCleanRoomTargetActive = originalTargetCheck; });
  const serial = 'prb-deadline-serial';
  const payload = 'বাংলা-deadline-test';
  const fakeDex: CleanRoomDexArtifact = {
    base64: Buffer.from('dex\n038\0prb-deadline-dex', 'ascii').toString('base64'),
    expectedSha256: crypto.createHash('sha256').update(Buffer.from('dex\n038\0prb-deadline-dex', 'ascii')).digest('hex'),
  };
  const emptyXml = '<hierarchy><node package="com.example" class="android.widget.EditText" focused="true" text="" bounds="[0,0][100,100]"/></hierarchy>';
  const matchXml = `<hierarchy><node package="com.example" class="android.widget.EditText" focused="true" text="${payload}" bounds="[0,0][100,100]"/></hierarchy>`;

  const origValidate = ClipboardHelper.validateCleanRoomArtifact;
  const origSet = ClipboardHelper.setClipboardWithStdin;
  const origClearDetail = ClipboardHelper.clearClipboardWithDetail;
  const realDateNow = Date.now;

  t.after(() => {
    Date.now = realDateNow;
    ClipboardHelper.validateCleanRoomArtifact = origValidate;
    ClipboardHelper.setClipboardWithStdin = origSet;
    ClipboardHelper.clearClipboardWithDetail = origClearDetail;
  });

  const makeHarness = (events: string[], dumpImpl: () => Promise<string>) => {
    ClipboardHelper.validateCleanRoomArtifact = () => {};
    ClipboardHelper.setClipboardWithStdin = async () => { events.push('set'); return true; };
    ClipboardHelper.clearClipboardWithDetail = async () => { events.push('clear'); return { status: 'CLEARED' }; };
    return {
      resolveActiveSerial: async () => serial,
      invalidateHierarchyCache: () => {},
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === 'input keyevent 279') events.push('paste');
        return '';
      },
      dumpUiHierarchy: dumpImpl,
    } as unknown as AdbBridge;
  };

  // 1. First hierarchy read consumes most of the deadline (1300ms elapsed; 200ms <= 250ms left)
  //    and exact boundary (1250ms elapsed; 250ms left = 0ms for second read).
  for (const elapsed of [1300, 1250]) {
    const events: string[] = [];
    let dumpCount = 0;
    let clockOffset = 0;
    const base = realDateNow();
    Date.now = () => base + clockOffset;
    const bridge = makeHarness(events, async () => {
      dumpCount++;
      events.push(`verify_${dumpCount}`);
      clockOffset += elapsed;
      return emptyXml;
    });
    const res = await new TouchEngine(bridge).inputText(payload, {
      serial,
      verifyDelivery: true,
      dismissKeyboard: false,
      useCleanRoomClipboard: true,
      cleanRoomDex: fakeDex,
    });
    Date.now = realDateNow;
    assert.equal(dumpCount, 1, `no retry should start when ${1500 - elapsed}ms remains`);
    assert.equal(res.pasteVerification, 'UNVERIFIABLE');
    assert.equal(res.clipboardCleanup, 'CLEARED');
    assert.deepEqual(events, ['set', 'paste', 'verify_1', 'clear']);
    assert.match(res.details, /insufficient verification budget/i);
    assert.equal(res.details.includes(payload), false);
  }

  // 2a. First hierarchy read exceeds the deadline and returns matching XML -> must NOT report VERIFIED_EXACT.
  {
    const events: string[] = [];
    let dumpCount = 0;
    let clockOffset = 0;
    const base = realDateNow();
    Date.now = () => base + clockOffset;
    const bridge = makeHarness(events, async () => {
      dumpCount++;
      events.push(`verify_${dumpCount}`);
      clockOffset += 1600;
      return matchXml;
    });
    const res = await new TouchEngine(bridge).inputText(payload, {
      serial,
      verifyDelivery: true,
      dismissKeyboard: false,
      useCleanRoomClipboard: true,
      cleanRoomDex: fakeDex,
    });
    Date.now = realDateNow;
    assert.equal(dumpCount, 1);
    assert.equal(res.pasteVerification, 'UNVERIFIABLE');
    assert.equal(res.verificationSnapshot, undefined);
    assert.equal(res.clipboardCleanup, 'CLEARED');
    assert.deepEqual(events, ['set', 'paste', 'verify_1', 'clear']);
    assert.match(res.details, /verification deadline exceeded/i);
    assert.equal(res.details.includes(payload), false);
  }

  // 2b. Real wall-clock timeout: hanging first hierarchy read is bounded by the 1500ms deadline.
  {
    const events: string[] = [];
    let dumpCount = 0;
    let resolveDeferred: ((xml: string) => void) | undefined;
    let settledBeforeReturn = false;
    const bridge = makeHarness(events, () => {
      dumpCount++;
      events.push(`verify_${dumpCount}`);
      return new Promise<string>((resolve) => {
        resolveDeferred = (xml) => {
          settledBeforeReturn = true;
          resolve(xml);
        };
      });
    });
    t.after(() => resolveDeferred?.(matchXml));
    const started = realDateNow();
    const res = await new TouchEngine(bridge).inputText(payload, {
      serial,
      verifyDelivery: true,
      dismissKeyboard: false,
      useCleanRoomClipboard: true,
      cleanRoomDex: fakeDex,
    });
    const wallElapsed = realDateNow() - started;
    assert.equal(settledBeforeReturn, false, 'inputText must not wait for hanging hierarchy read');
    assert.ok(wallElapsed >= 1400, `expected deadline wait near 1500ms, got ${wallElapsed}ms`);
    assert.equal(dumpCount, 1);
    assert.equal(res.pasteVerification, 'UNVERIFIABLE');
    assert.equal(res.verificationSnapshot, undefined);
    assert.equal(res.clipboardCleanup, 'CLEARED');
    assert.deepEqual(events, ['set', 'paste', 'verify_1', 'clear']);
    resolveDeferred?.(matchXml);
  }

  // 3a. Retry delay and second read remain within total 1500ms budget -> VERIFIED_EXACT + cleanup.
  {
    const events: string[] = [];
    let dumpCount = 0;
    const started = realDateNow();
    const bridge = makeHarness(events, async () => {
      dumpCount++;
      events.push(`verify_${dumpCount}`);
      return dumpCount === 1 ? emptyXml : matchXml;
    });
    const res = await new TouchEngine(bridge).inputText(payload, {
      serial,
      verifyDelivery: true,
      dismissKeyboard: false,
      useCleanRoomClipboard: true,
      cleanRoomDex: fakeDex,
    });
    const wallElapsed = realDateNow() - started;
    assert.ok(wallElapsed < 1500, `retry + second read exceeded 1500ms budget (${wallElapsed}ms)`);
    assert.equal(dumpCount, 2);
    assert.equal(res.pasteVerification, 'VERIFIED_EXACT');
    assert.equal(res.clipboardCleanup, 'CLEARED');
    assert.deepEqual(events, ['set', 'paste', 'verify_1', 'verify_2', 'clear']);
  }

  // 3b. Retry starts within budget, second read exceeds remaining budget -> bounded UNVERIFIABLE + cleanup.
  {
    const events: string[] = [];
    let dumpCount = 0;
    let clockOffset = 0;
    const realStart = realDateNow();
    let resolveSecond: ((xml: string) => void) | undefined;
    Date.now = () => realDateNow() + clockOffset;
    const bridge = makeHarness(events, () => {
      dumpCount++;
      events.push(`verify_${dumpCount}`);
      if (dumpCount === 1) {
        clockOffset += 1150;
        return Promise.resolve(emptyXml);
      }
      return new Promise<string>((resolve) => {
        resolveSecond = resolve;
      });
    });
    t.after(() => resolveSecond?.(matchXml));
    const res = await new TouchEngine(bridge).inputText(payload, {
      serial,
      verifyDelivery: true,
      dismissKeyboard: false,
      useCleanRoomClipboard: true,
      cleanRoomDex: fakeDex,
    });
    const wallElapsed = realDateNow() - realStart;
    Date.now = realDateNow;
    assert.equal(dumpCount, 2);
    assert.ok(wallElapsed < 1000, `second read must use remaining budget only, got ${wallElapsed}ms`);
    assert.equal(res.pasteVerification, 'UNVERIFIABLE');
    assert.equal(res.clipboardCleanup, 'CLEARED');
    assert.deepEqual(events, ['set', 'paste', 'verify_1', 'verify_2', 'clear']);
    assert.match(res.details, /verification deadline exceeded/i);
    resolveSecond?.(matchXml);
  }

  // 4. Timer overshoot crosses deadline during retry sleep -> second read NEVER starts.
  {
    const events: string[] = [];
    let dumpCount = 0;
    let clockOffset = 0;
    let verifyReadsSeen = 0;
    Date.now = () => {
      const now = realDateNow() + clockOffset;
      return now;
    };
    const bridge = makeHarness(events, async () => {
      dumpCount++;
      verifyReadsSeen++;
      events.push(`verify_${dumpCount}`);
      // First read leaves ~300ms (allows entering 250ms retry), then clock advances past deadline before loop checks again.
      clockOffset += 1200;
      setTimeout(() => {
        clockOffset += 200;
      }, 50);
      return emptyXml;
    });
    const res = await new TouchEngine(bridge).inputText(payload, {
      serial,
      verifyDelivery: true,
      dismissKeyboard: false,
      useCleanRoomClipboard: true,
      cleanRoomDex: fakeDex,
    });
    Date.now = realDateNow;
    assert.equal(verifyReadsSeen, 1, 'second read must not start after deadline overshoot');
    assert.equal(dumpCount, 1);
    assert.equal(res.pasteVerification, 'UNVERIFIABLE');
    assert.equal(res.clipboardCleanup, 'CLEARED');
    assert.deepEqual(events, ['set', 'paste', 'verify_1', 'clear']);
    assert.match(res.details, /verification deadline exceeded/i);
  }
});

test('PR-B cancellation: AbortSignal cancels underlying ADB process, blocks fallback dumps, cleans temp files, and rejects late results', async (t) => {
  const originalTargetCheck = ClipboardHelper.isCleanRoomTargetActive;
  ClipboardHelper.isCleanRoomTargetActive = () => true;
  t.after(() => { ClipboardHelper.isCleanRoomTargetActive = originalTargetCheck; });
  const origDump = InspectHelper.dumpHierarchy;
  const origValidate = ClipboardHelper.validateCleanRoomArtifact;
  const origSet = ClipboardHelper.setClipboardWithStdin;
  const origClearDetail = ClipboardHelper.clearClipboardWithDetail;
  const realDateNow = Date.now;

  t.after(() => {
    Date.now = realDateNow;
    InspectHelper.dumpHierarchy = origDump;
    InspectHelper.clearDeploymentCache();
    ClipboardHelper.validateCleanRoomArtifact = origValidate;
    ClipboardHelper.setClipboardWithStdin = origSet;
    ClipboardHelper.clearClipboardWithDetail = origClearDetail;
  });

  // 1. Real subprocess cancellation via AdbBridge.exec()
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-prb-abort-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const startedFile = path.join(dir, 'started');
    const finishedFile = path.join(dir, 'finished');
    const scriptFile = path.join(dir, 'hang.mjs');
    fs.writeFileSync(
      scriptFile,
      `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(startedFile)}, String(process.pid)); setTimeout(() => { fs.writeFileSync(${JSON.stringify(finishedFile)}, 'done'); console.log('<hierarchy/>'); }, 10000);`,
      'utf8'
    );
    const bridge = new AdbBridge({ adbPath: process.execPath, defaultTimeoutMs: 15000 });
    const controller = new AbortController();
    const waitStarted = Date.now();
    const execPromise = bridge.exec([scriptFile], 15000, false, controller.signal);
    const startedTimer = setInterval(() => {
      if (fs.existsSync(startedFile)) {
        clearInterval(startedTimer);
        controller.abort(createAbortError('cancelled by test'));
      }
    }, 15);
    t.after(() => clearInterval(startedTimer));

    let captured: unknown;
    try {
      await execPromise;
    } catch (err) {
      captured = err;
    } finally {
      clearInterval(startedTimer);
    }
    const elapsed = Date.now() - waitStarted;
    assert.ok(isAbortError(captured), `expected AbortError, got ${String(captured)}`);
    assert.ok(fs.existsSync(startedFile), 'subprocess should have started before abort');
    assert.ok(elapsed < 2000, `abort should terminate subprocess promptly, took ${elapsed}ms`);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(fs.existsSync(finishedFile), false, 'aborted subprocess must not run to completion');
    const pid = Number(fs.readFileSync(startedFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `aborted child PID ${pid} must not still be alive`);
    }
  }

  // 2. Stage 0 fast-path abort prevents InspectHelper retries, prevents uiautomator fallback, and emits zero rm -f
  {
    const serial = 'prb-cancel-s0';
    InspectHelper.clearDeploymentCache(serial);
    const b = new AdbBridge();
    const commands: string[] = [];
    const controller = new AbortController();
    let inspectAttempts = 0;
    const inspectSha = 'a79147b2a7a71a95951d09f1950af429fdb7ee4041d2b31b89bded80a2886453';
    b.executeShell = async (_s, cmd, _timeoutMs, _sensitive, signal) => {
      commands.push(cmd);
      if (cmd.startsWith('sha256sum /data/local/tmp/devgen-lite-inspect.dex')) {
        return `${inspectSha}  /data/local/tmp/devgen-lite-inspect.dex`;
      }
      if (cmd.includes('devgen.DevGenInspect')) {
        inspectAttempts++;
        return new Promise<string>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(createAbortError('inspect aborted')), { once: true });
          setTimeout(() => controller.abort(createAbortError('deadline hit')), 25);
        });
      }
      return '';
    };
    let snapshotCalled = false;
    await assert.rejects(
      b.dumpUiHierarchy(serial, {
        forceFresh: true,
        signal: controller.signal,
        deadlineAt: Date.now() + 1500,
        onSnapshot: () => { snapshotCalled = true; },
      }),
      (err: unknown) => isAbortError(err)
    );
    assert.equal(inspectAttempts, 1, 'aborted InspectHelper must not retry');
    assert.equal(commands.some((c) => c.includes('uiautomator dump')), false, 'must not fall back to uiautomator after abort');
    assert.equal(commands.some((c) => c.startsWith('rm -f ')), false, 'must not emit rm -f when fallback never started');
    assert.equal(snapshotCalled, false);
  }

  // 3. Stage 1 fallback abort stops Stage 2 fallback and still cleans up temp dump file with no expired signal
  {
    const serial = 'prb-cancel-s1';
    InspectHelper.dumpHierarchy = async () => undefined;
    const b = new AdbBridge();
    const commands: Array<{ cmd: string; hasSignal: boolean; timeoutMs?: number }> = [];
    const controller = new AbortController();
    let stage1Aborted = false;
    let snapshotCalled = false;
    b.executeShell = async (_s, cmd, timeoutMs, _sensitive, signal) => {
      commands.push({ cmd, hasSignal: Boolean(signal), timeoutMs });
      if (cmd.includes('uiautomator dump --compressed')) {
        return new Promise<string>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            stage1Aborted = true;
            reject(createAbortError('stage1 aborted'));
          }, { once: true });
          setTimeout(() => controller.abort(createAbortError('stage1 deadline')), 25);
        });
      }
      return '';
    };
    await assert.rejects(
      b.dumpUiHierarchy(serial, {
        forceFresh: true,
        signal: controller.signal,
        deadlineAt: Date.now() + 1500,
        onSnapshot: () => { snapshotCalled = true; },
      }),
      (err: unknown) => isAbortError(err)
    );
    assert.equal(stage1Aborted, true, 'Stage 1 underlying operation must receive abort');
    assert.equal(
      commands.some((c) => c.cmd.includes('uiautomator dump ') && !c.cmd.includes('--compressed')),
      false,
      'Stage 2 fallback dump must not start after abort'
    );
    const stage1DumpCmd = commands.find((c) => c.cmd.includes('uiautomator dump --compressed'))?.cmd ?? '';
    const stage1DumpMatch = /uiautomator dump --compressed (\/data\/local\/tmp\/devgen_dump_prb-cancel-s1_[0-9a-f]{32}\.xml)/.exec(stage1DumpCmd);
    assert.ok(stage1DumpMatch, 'Stage 1 must use a per-invocation 32-hex temp dump path');
    const cleanup = commands.find((c) => c.cmd === `rm -f ${stage1DumpMatch[1]}`);
    assert.ok(cleanup, 'temp dump file cleanup must run for the exact invocation path even after abort');
    assert.equal(cleanup.hasSignal, false, 'cleanup rm -f must not receive the expired AbortSignal');
    assert.equal(cleanup.timeoutMs, 2000, 'cleanup rm -f must be bounded');
    assert.equal(snapshotCalled, false);
  }

  // 4. End-to-end TouchEngine.inputText() cancels underlying AdbBridge operation, blocks Stage 2, cleans temp file & clipboard
  {
    const serial = 'prb-cancel-e2e';
    const payload = 'বাংলা-cancel-test';
    const fakeDex: CleanRoomDexArtifact = {
      base64: Buffer.from('dex\n038\0prb-cancel-dex', 'ascii').toString('base64'),
      expectedSha256: crypto.createHash('sha256').update(Buffer.from('dex\n038\0prb-cancel-dex', 'ascii')).digest('hex'),
    };
    const matchXml = `<hierarchy><node package="com.example" class="android.widget.EditText" focused="true" text="${payload}" bounds="[0,0][100,100]"/></hierarchy>`;
    const events: string[] = [];
    const commands: Array<{ cmd: string; hasSignal: boolean }> = [];
    let stage1SignalAborted = false;
    let resolveLateStage1: ((xml: string) => void) | undefined;
    InspectHelper.dumpHierarchy = async () => undefined;
    ClipboardHelper.validateCleanRoomArtifact = () => {};
    ClipboardHelper.setClipboardWithStdin = async () => { events.push('set'); return true; };
    ClipboardHelper.clearClipboardWithDetail = async () => { events.push('clear'); return { status: 'CLEARED' }; };

    const b = new AdbBridge();
    b.resolveActiveSerial = async () => serial;
    b.invalidateHierarchyCache = () => {};
    b.executeShell = async (_s, cmd, _timeoutMs, _sensitive, signal) => {
      if (cmd === 'input keyevent 279') {
        events.push('paste');
        return '';
      }
      commands.push({ cmd, hasSignal: Boolean(signal) });
      if (cmd.includes('uiautomator dump --compressed')) {
        events.push('stage1_start');
        return new Promise<string>((resolve) => {
          resolveLateStage1 = resolve;
          signal?.addEventListener('abort', () => {
            stage1SignalAborted = true;
            events.push('stage1_aborted');
            // Even if late XML resolves after abort, neither cache nor TouchEngine may treat it as verified.
            resolve(matchXml);
          }, { once: true });
        });
      }
      if (new RegExp(`^rm -f /data/local/tmp/devgen_dump_${serial}_[0-9a-f]{32}\\.xml$`).test(cmd)) {
        events.push('temp_rm');
      }
      return '';
    };

    const res = await new TouchEngine(b).inputText(payload, {
      serial,
      verifyDelivery: true,
      dismissKeyboard: false,
      useCleanRoomClipboard: true,
      cleanRoomDex: fakeDex,
    });
    resolveLateStage1?.(matchXml);
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(stage1SignalAborted, true, 'TouchEngine deadline must abort the underlying AdbBridge operation');
    assert.equal(res.pasteVerification, 'UNVERIFIABLE');
    assert.equal(res.verificationSnapshot, undefined);
    assert.equal(res.clipboardCleanup, 'CLEARED');
    assert.equal(
      commands.some((c) => c.cmd.includes('uiautomator dump ') && !c.cmd.includes('--compressed')),
      false,
      'Stage 2 fallback must not start after cancellation'
    );
    assert.ok(events.includes('temp_rm'), 'temp dump XML cleanup must run');
    assert.equal(events[events.length - 1], 'clear', 'authorized clipboard cleanup must still run');
    assert.equal(commands.find((c) => c.cmd.startsWith('rm -f '))?.hasSignal, false);

    // Verify late Stage 1 XML did not poison AdbBridge's hierarchy cache
    InspectHelper.dumpHierarchy = async () => undefined;
    b.executeShell = async () => '<hierarchy><node text="fresh"/></hierarchy>';
    const freshXml = await b.dumpUiHierarchy(serial, { forceFresh: false });
    assert.match(freshXml, /fresh/, 'late aborted result must not populate hierarchy cache');
  }

  // 5. Late Stage 0 result arriving after deadlineAt cannot update cache or onSnapshot
  {
    const serial = 'prb-cancel-late';
    const b = new AdbBridge();
    let clockOffset = 0;
    const base = realDateNow();
    Date.now = () => base + clockOffset;
    InspectHelper.dumpHierarchy = async () => {
      clockOffset += 1600;
      return '<hierarchy><node text="late-stale"/></hierarchy>';
    };
    let snapshotCalled = false;
    await assert.rejects(
      b.dumpUiHierarchy(serial, {
        forceFresh: true,
        deadlineAt: base + 1500,
        onSnapshot: () => { snapshotCalled = true; },
      }),
      (err: unknown) => isAbortError(err)
    );
    Date.now = realDateNow;
    assert.equal(snapshotCalled, false, 'late hierarchy result must not trigger onSnapshot');
    InspectHelper.dumpHierarchy = async () => '<hierarchy><node text="clean-next"/></hierarchy>';
    const nextXml = await b.dumpUiHierarchy(serial, { forceFresh: false });
    assert.match(nextXml, /clean-next/, 'late hierarchy result must not poison cache');
  }
});

test('PR-B Stage 0 DEX deployer cancellation: abort verification/deploy, lock safety, no false cache, and no fallback', async (t) => {
  const rawPayload = Buffer.from('dex\n035\0stage0-cancel-test', 'ascii');
  const payloadB64 = rawPayload.toString('base64');
  const payloadSha = crypto.createHash('sha256').update(rawPayload).digest('hex');
  const remotePath = '/data/local/tmp/devgen-stage0-cancel-test.dex';

  t.after(() => {
    InspectHelper.clearDeploymentCache();
  });

  // 1. Cancellation during remote DEX verification (sha256sum): aborts active subprocess, stops fallback/deploy, no cache
  {
    const deployer = new DexDeployer({ remotePath, base64: payloadB64 });
    const serial = 'dex-cancel-verify';
    const commands: string[] = [];
    const controller = new AbortController();
    let shaAborted = false;
    let resolveLateSha: ((out: string) => void) | undefined;
    const bridge = {
      executeShell: async (_s: string, cmd: string, _timeoutMs?: number, _sensitive?: boolean, signal?: AbortSignal) => {
        commands.push(cmd);
        if (cmd.startsWith(`sha256sum ${remotePath}`)) {
          return new Promise<string>((resolve) => {
            resolveLateSha = resolve;
            signal?.addEventListener('abort', () => {
              shaAborted = true;
              // Even if late valid sha256sum output resolves after abort, cache must NOT be marked verified.
              resolve(`${payloadSha}  ${remotePath}`);
            }, { once: true });
            setTimeout(() => controller.abort(createAbortError('verify aborted')), 25);
          });
        }
        return '';
      },
    } as unknown as AdbBridge;

    await assert.rejects(
      deployer.ensureDeployed(bridge, serial, { signal: controller.signal, deadlineAt: Date.now() + 1500 }),
      (err: unknown) => isAbortError(err)
    );
    resolveLateSha?.(`${payloadSha}  ${remotePath}`);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(shaAborted, true, 'sha256sum subprocess must receive abort signal');
    assert.deepEqual(commands, [`sha256sum ${remotePath} 2>/dev/null`], 'no follow-up command may start after abort');
    assert.equal(deployer.getVerificationMode(serial), undefined, 'aborted verification must not populate cache');

    // Subsequent call must actually re-verify (proves deployedSerials was not poisoned)
    let secondShaCalls = 0;
    const retryBridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd.startsWith(`sha256sum ${remotePath}`)) {
          secondShaCalls++;
          return `${payloadSha}  ${remotePath}`;
        }
        return '';
      },
    } as unknown as AdbBridge;
    await deployer.ensureDeployed(retryBridge, serial);
    assert.equal(secondShaCalls, 1);
    assert.equal(deployer.getVerificationMode(serial), 'sha256');
  }

  // 2. Cancellation during DEX deployment (base64 -d): aborts deploy, no post-check, no rm -f, no false cache
  {
    const deployer = new DexDeployer({ remotePath, base64: payloadB64 });
    const serial = 'dex-cancel-deploy';
    const commands: string[] = [];
    const controller = new AbortController();
    let deployAborted = false;
    const bridge = {
      executeShell: async (_s: string, cmd: string, _timeoutMs?: number, _sensitive?: boolean, signal?: AbortSignal) => {
        commands.push(cmd);
        if (cmd.startsWith(`sha256sum ${remotePath}`)) return '';
        if (cmd === 'command -v sha256sum 2>/dev/null') return '/system/bin/sha256sum';
        if (cmd.includes('base64 -d')) {
          return new Promise<string>((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              deployAborted = true;
              reject(createAbortError('deploy aborted'));
            }, { once: true });
            setTimeout(() => controller.abort(createAbortError('deploy deadline')), 25);
          });
        }
        return '';
      },
    } as unknown as AdbBridge;

    await assert.rejects(
      deployer.ensureDeployed(bridge, serial, { signal: controller.signal, deadlineAt: Date.now() + 1500 }),
      (err: unknown) => isAbortError(err)
    );
    assert.equal(deployAborted, true, 'active deploy command must receive abort signal');
    assert.equal(commands.filter((c) => c.startsWith(`sha256sum ${remotePath}`)).length, 1, 'post-deploy verification must not start');
    assert.equal(commands.some((c) => c === `rm -f ${remotePath}`), false, 'no extra cleanup command after abort');
    assert.equal(deployer.getVerificationMode(serial), undefined, 'aborted deploy must not populate cache');
  }

  // 3a. Concurrent callers: aborting starter caller must NOT cancel an independent waiting caller
  {
    const deployer = new DexDeployer({ remotePath, base64: payloadB64 });
    const serial = 'dex-lock-safe-a';
    const c1 = new AbortController();
    let sharedSignalAborted = false;
    let verifyCalls = 0;
    let releaseVerify: (() => void) | undefined;
    const bridge = {
      executeShell: async (_s: string, cmd: string, _timeoutMs?: number, _sensitive?: boolean, signal?: AbortSignal) => {
        if (cmd.startsWith(`sha256sum ${remotePath}`)) {
          verifyCalls++;
          signal?.addEventListener('abort', () => { sharedSignalAborted = true; }, { once: true });
          await new Promise<void>((resolve) => { releaseVerify = resolve; });
          return `${payloadSha}  ${remotePath}`;
        }
        return '';
      },
    } as unknown as AdbBridge;

    const p1 = deployer.ensureDeployed(bridge, serial, { signal: c1.signal, deadlineAt: Date.now() + 5000 });
    const p2 = deployer.ensureDeployed(bridge, serial);
    c1.abort(createAbortError('caller 1 cancelled'));

    await assert.rejects(p1, (err: unknown) => isAbortError(err));
    assert.equal(sharedSignalAborted, false, 'shared deployment must stay alive while caller 2 is waiting');
    releaseVerify?.();
    await p2;
    assert.equal(verifyCalls, 1, 'concurrent callers must share a single deployment');
    assert.equal(deployer.getVerificationMode(serial), 'sha256');
  }

  // 3b. Concurrent callers: expiring secondary caller must NOT cancel an independent starter caller
  {
    const deployer = new DexDeployer({ remotePath, base64: payloadB64 });
    const serial = 'dex-lock-safe-b';
    let sharedSignalAborted = false;
    let releaseVerify: (() => void) | undefined;
    const bridge = {
      executeShell: async (_s: string, cmd: string, _timeoutMs?: number, _sensitive?: boolean, signal?: AbortSignal) => {
        if (cmd.startsWith(`sha256sum ${remotePath}`)) {
          signal?.addEventListener('abort', () => { sharedSignalAborted = true; }, { once: true });
          await new Promise<void>((resolve) => { releaseVerify = resolve; });
          return `${payloadSha}  ${remotePath}`;
        }
        return '';
      },
    } as unknown as AdbBridge;

    const p1 = deployer.ensureDeployed(bridge, serial);
    const p2 = deployer.ensureDeployed(bridge, serial, { deadlineAt: Date.now() + 30 });
    await assert.rejects(p2, (err: unknown) => isAbortError(err));
    assert.equal(sharedSignalAborted, false, 'expiring secondary caller must not abort starter caller');
    releaseVerify?.();
    await p1;
    assert.equal(deployer.getVerificationMode(serial), 'sha256');
  }

  // 3c. New caller arriving while an aborted deployment is still unwinding succeeds without cache loss
  {
    const deployer = new DexDeployer({ remotePath, base64: payloadB64 });
    const serial = 'dex-lock-unwind';
    const c1 = new AbortController();
    let callNum = 0;
    let releaseAborted: (() => void) | undefined;
    const bridge = {
      executeShell: async (_s: string, cmd: string, _timeoutMs?: number, _sensitive?: boolean, signal?: AbortSignal) => {
        if (cmd.startsWith(`sha256sum ${remotePath}`)) {
          callNum++;
          if (callNum === 1) {
            return new Promise<string>((resolve) => {
              releaseAborted = () => resolve('');
              signal?.addEventListener('abort', () => {
                // Delay unwinding until caller 3 finishes
              }, { once: true });
            });
          }
          return `${payloadSha}  ${remotePath}`;
        }
        return '';
      },
    } as unknown as AdbBridge;

    const p1 = deployer.ensureDeployed(bridge, serial, { signal: c1.signal });
    c1.abort(createAbortError('caller 1 aborted'));
    await assert.rejects(p1, (err: unknown) => isAbortError(err));

    // Caller 3 starts and finishes while call 1 is still unwinding
    await deployer.ensureDeployed(bridge, serial);
    assert.equal(deployer.getVerificationMode(serial), 'sha256');

    // Now let call 1 unwind; it must NOT clear caller 3's verified cache
    releaseAborted?.();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(deployer.getVerificationMode(serial), 'sha256', 'unwinding aborted deployment must not clear newer cache');
  }

  // 4. End-to-end Stage 0 AdbBridge.dumpUiHierarchy() -> InspectHelper -> DexDeployer cancellation (no fallback)
  {
    const serial = 'stage0-e2e-cancel';
    InspectHelper.clearDeploymentCache(serial);
    const b = new AdbBridge();
    const commands: string[] = [];
    const controller = new AbortController();
    let shaAborted = false;
    let snapshotCalled = false;
    b.executeShell = async (_s, cmd, _timeoutMs, _sensitive, signal) => {
      commands.push(cmd);
      if (cmd.startsWith('sha256sum /data/local/tmp/devgen-lite-inspect.dex')) {
        return new Promise<string>((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            shaAborted = true;
            reject(createAbortError('stage0 sha256sum aborted'));
          }, { once: true });
          setTimeout(() => controller.abort(createAbortError('stage0 deadline')), 25);
        });
      }
      return '';
    };

    await assert.rejects(
      b.dumpUiHierarchy(serial, {
        forceFresh: true,
        signal: controller.signal,
        deadlineAt: Date.now() + 1500,
        onSnapshot: () => { snapshotCalled = true; },
      }),
      (err: unknown) => isAbortError(err)
    );
    assert.equal(shaAborted, true, 'DexDeployer sha256sum inside Stage 0 must receive abort signal');
    assert.deepEqual(
      commands,
      ['sha256sum /data/local/tmp/devgen-lite-inspect.dex 2>/dev/null'],
      'no deploy, DevGenInspect, uiautomator, or rm -f command may start after Stage 0 deployment abort'
    );
    assert.equal(snapshotCalled, false);
  }
});

test('Gate 4 Task 1: per-invocation CSPRNG temp dump paths isolate concurrent dumps, abort, timeout, and late remote writes', async (t) => {
  const origDump = InspectHelper.dumpHierarchy;
  t.after(() => {
    InspectHelper.dumpHierarchy = origDump;
  });
  InspectHelper.dumpHierarchy = async () => undefined;

  const dumpPathPattern = (serial: string) =>
    new RegExp(`uiautomator dump(?: --compressed)? (/data/local/tmp/devgen_dump_${serial}_[0-9a-f]{32}\\.xml)`);

  // 1. Concurrent dumps on same serial use distinct paths; aborting A leaves B intact and late write cannot overwrite B
  {
    const serial = 'g4-t1-concurrent';
    const b = new AdbBridge();
    const remoteFiles = new Map<string, string>();
    const rmCalls: Array<{ path: string; hasSignal: boolean; timeoutMs?: number }> = [];
    const seenPaths: string[] = [];
    let releaseB: (() => void) | undefined;
    let lateWriteToA: (() => void) | undefined;
    const ctrlA = new AbortController();

    b.executeShell = async (_s, cmd, timeoutMs, _sensitive, signal) => {
      const m = dumpPathPattern(serial).exec(cmd);
      if (m) {
        const p = m[1];
        seenPaths.push(p);
        if (seenPaths.length === 1) {
          // Invocation A: aborted mid-flight; remote process finishes writing late into A's file only.
          return new Promise<string>((resolve, reject) => {
            lateWriteToA = () => {
              remoteFiles.set(p, '<hierarchy><node text="late-A"/></hierarchy>');
              resolve('<hierarchy><node text="late-A"/></hierarchy>');
            };
            signal?.addEventListener('abort', () => reject(createAbortError('A aborted')), { once: true });
          });
        }
        // Invocation B: completes cleanly with its own file while A is aborted.
        return new Promise<string>((resolve) => {
          releaseB = () => {
            remoteFiles.set(p, '<hierarchy><node text="clean-B"/></hierarchy>');
            resolve(remoteFiles.get(p)!);
          };
        });
      }
      if (cmd.startsWith('rm -f ')) {
        const target = cmd.slice('rm -f '.length);
        assert.equal(target.includes('*'), false, 'cleanup must never use wildcards');
        rmCalls.push({ path: target, hasSignal: Boolean(signal), timeoutMs });
        remoteFiles.delete(target);
        return '';
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const pA = b.dumpUiHierarchy(serial, { forceFresh: true, signal: ctrlA.signal, deadlineAt: Date.now() + 2000 });
    const pB = b.dumpUiHierarchy(serial, { forceFresh: true, deadlineAt: Date.now() + 2000 });
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(seenPaths.length, 2, 'both concurrent invocations should have started');
    const [pathA, pathB] = seenPaths;
    assert.notEqual(pathA, pathB, 'concurrent invocations must use distinct CSPRNG temp paths');

    // Abort A while B is still active; A's cleanup must delete only pathA.
    ctrlA.abort(createAbortError('abort invocation A'));
    await assert.rejects(pA, (err: unknown) => isAbortError(err));
    assert.deepEqual(
      rmCalls.map((c) => c.path),
      [pathA],
      'aborting invocation A must clean up only pathA and never touch pathB'
    );
    assert.equal(rmCalls[0].hasSignal, false, 'cleanup rm -f must not receive expired AbortSignal');
    assert.equal(rmCalls[0].timeoutMs, 2000, 'cleanup rm -f must remain bounded');

    // Complete B; late remote write into A's path must NOT affect B's returned XML or cache.
    releaseB?.();
    const xmlB = await pB;
    assert.match(xmlB, /clean-B/);
    lateWriteToA?.();
    await new Promise((r) => setTimeout(r, 15));

    const cached = await b.dumpUiHierarchy(serial, { forceFresh: false });
    assert.match(cached, /clean-B/, 'late remote write from A must not overwrite B in cache');
    assert.deepEqual(
      rmCalls.map((c) => c.path),
      [pathA, pathB],
      'normal completion of B must remove only exact pathB'
    );
    assert.equal(remoteFiles.has(pathB), false, 'pathB must be removed after B completes');
  }

  // 2. Timeout path attempts bounded cleanup of only its own exact temp file
  {
    const serial = 'g4-t1-timeout';
    const b = new AdbBridge();
    const cmds: Array<{ cmd: string; hasSignal: boolean; timeoutMs?: number }> = [];
    b.executeShell = async (_s, cmd, timeoutMs, _sensitive, signal) => {
      cmds.push({ cmd, hasSignal: Boolean(signal), timeoutMs });
      if (cmd.includes('uiautomator dump --compressed')) {
        throw new Error('ADB command timed out after 1000ms [sensitive payload omitted]');
      }
      if (cmd.includes('uiautomator dump ')) {
        throw new Error('ADB command timed out after 1000ms [sensitive payload omitted]');
      }
      return '';
    };

    await assert.rejects(b.dumpUiHierarchy(serial, { forceFresh: true }), /timed out/);
    const firstDump = dumpPathPattern(serial).exec(cmds[0]?.cmd ?? '');
    const secondDump = dumpPathPattern(serial).exec(cmds[1]?.cmd ?? '');
    assert.ok(firstDump && secondDump, 'timeout attempts must use unique 32-hex dump paths');
    assert.notEqual(firstDump[1], secondDump[1], 'Stage 1 and Stage 2 must use distinct CSPRNG temp paths');
    const rmCmd = cmds.find((c) => c.cmd.startsWith('rm -f '));
    assert.ok(rmCmd, 'timeout path must attempt bounded cleanup');
    assert.equal(rmCmd.cmd, `rm -f ${firstDump[1]} ${secondDump[1]}`, 'timeout cleanup must delete only its exact attempt files');
    assert.equal(rmCmd.hasSignal, false);
    assert.equal(rmCmd.timeoutMs, 2000);
  }

  // 3. Same-invocation race: late Stage 1 write after Stage 2 starts & completes cannot contaminate Stage 2 or cache
  {
    const serial = 'g4-t1-stage1-late';
    const b = new AdbBridge();
    const remoteFiles = new Map<string, string>();
    const rmCmds: Array<{ cmd: string; hasSignal: boolean; timeoutMs?: number }> = [];
    let stage1Path = '';
    let stage2Path = '';
    let lateStage1Write: (() => void) | undefined;

    b.executeShell = async (_s, cmd, timeoutMs, _sensitive, signal) => {
      if (cmd.includes('uiautomator dump --compressed')) {
        const m = dumpPathPattern(serial).exec(cmd);
        assert.ok(m);
        stage1Path = m[1];
        lateStage1Write = () => {
          remoteFiles.set(stage1Path, '<hierarchy><node text="stale-stage1"/></hierarchy>');
        };
        throw new Error('ADB command timed out after 1000ms [sensitive payload omitted]');
      }
      if (cmd.includes('uiautomator dump ')) {
        const m = dumpPathPattern(serial).exec(cmd);
        assert.ok(m);
        stage2Path = m[1];
        assert.notEqual(stage2Path, stage1Path, 'Stage 2 must not reuse Stage 1 temp path');
        // Stage 1 remote process writes stale content into stage1Path WHILE Stage 2 is running.
        lateStage1Write?.();
        remoteFiles.set(stage2Path, '<hierarchy><node text="fresh-stage2"/></hierarchy>');
        return remoteFiles.get(stage2Path)!;
      }
      if (cmd.startsWith('rm -f ')) {
        assert.equal(cmd.includes('*'), false, 'cleanup must never use wildcards');
        rmCmds.push({ cmd, hasSignal: Boolean(signal), timeoutMs });
        for (const p of cmd.slice('rm -f '.length).split(' ')) {
          remoteFiles.delete(p);
        }
        return '';
      }
      throw new Error(`Unexpected command: ${cmd}`);
    };

    const xml = await b.dumpUiHierarchy(serial, { forceFresh: true });
    assert.match(xml, /fresh-stage2/, 'Stage 2 result must not be contaminated by late Stage 1 write');
    assert.equal(rmCmds.length, 1);
    assert.equal(rmCmds[0].cmd, `rm -f ${stage1Path} ${stage2Path}`);
    assert.equal(rmCmds[0].hasSignal, false);
    assert.equal(rmCmds[0].timeoutMs, 2000);
    assert.equal(remoteFiles.size, 0, 'both exact attempt files must be removed');

    // Simulate an even later Stage 1 write after Stage 2 has completed & returned.
    lateStage1Write?.();
    const cached = await b.dumpUiHierarchy(serial, { forceFresh: false });
    assert.match(cached, /fresh-stage2/, 'post-completion late Stage 1 write must not affect cache');
  }
});




test('Gate 4 Task 3: clean-room clipboard failures normalize to safe TextInputError and never paste', async (t) => {
  const originalTarget = ClipboardHelper.isCleanRoomTargetActive;
  const originalValidate = ClipboardHelper.validateCleanRoomArtifact;
  const originalSetStdin = ClipboardHelper.setClipboardWithStdin;
  const originalRecover = ClipboardHelper.recoverAfterAmbiguousSet;
  t.after(() => {
    ClipboardHelper.isCleanRoomTargetActive = originalTarget;
    ClipboardHelper.validateCleanRoomArtifact = originalValidate;
    ClipboardHelper.setClipboardWithStdin = originalSetStdin;
    ClipboardHelper.recoverAfterAmbiguousSet = originalRecover;
  });

  ClipboardHelper.isCleanRoomTargetActive = () => true;
  ClipboardHelper.validateCleanRoomArtifact = () => {};
  const sentinel = 'TASK3_SYNTHETIC_ERROR_SENTINEL';
  const makeBridge = () => {
    const commands: string[] = [];
    let resolveCalls = 0;
    const bridge = {
      resolveActiveSerial: async () => { resolveCalls++; return 'task3-serial'; },
      invalidateHierarchyCache: () => {},
      executeShell: async (_serial: string, command: string) => { commands.push(command); return ''; },
    } as unknown as AdbBridge;
    return { bridge, commands, getResolveCalls: () => resolveCalls };
  };

  // Validation failures are sanitized before serial resolution or any ADB/cache interaction.
  {
    const { bridge, commands, getResolveCalls } = makeBridge();
    ClipboardHelper.validateCleanRoomArtifact = () => {
      throw new ClipboardHelperError('DEX_INTEGRITY_FAILED', `raw validation detail ${sentinel}`);
    };
    await assert.rejects(
      new TouchEngine(bridge).inputText('বাংলা task3-preflight', {
        verifyDelivery: false,
        dismissKeyboard: false,
      }),
      (err: unknown) => {
        assert.ok(err instanceof TextInputError);
        assert.equal(err.code, 'CLIPBOARD_HELPER_FAILED');
        assert.equal(err.message, 'Clean-room clipboard validation failed; no paste was dispatched.');
        assert.equal(util.inspect(err).includes(sentinel), false);
        return true;
      }
    );
    assert.equal(getResolveCalls(), 0);
    assert.deepEqual(commands, []);
  }

  // A typed clean-room helper error other than HELPER_EXECUTION_FAILED is still normalized.
  {
    const { bridge, commands } = makeBridge();
    ClipboardHelper.validateCleanRoomArtifact = () => {};
    ClipboardHelper.setClipboardWithStdin = async () => {
      throw new ClipboardHelperError('INVOKE_FAILED', `raw invoke detail ${sentinel}`);
    };
    await assert.rejects(
      new TouchEngine(bridge).inputText('বাংলা task3-helper-error', {
        verifyDelivery: false,
        dismissKeyboard: false,
      }),
      (err: unknown) => {
        assert.ok(err instanceof TextInputError);
        assert.equal(err.code, 'CLIPBOARD_HELPER_FAILED');
        assert.equal(err.message, 'Clean-room clipboard helper failed before paste; no paste was dispatched.');
        assert.equal(util.inspect(err).includes(sentinel), false);
        return true;
      }
    );
    assert.equal(commands.includes('input keyevent 279'), false);
  }

  // An unconfirmed helper execution error retains the ambiguous-SET recovery lifecycle.
  {
    const { bridge, commands } = makeBridge();
    let recoveryCalls = 0;
    ClipboardHelper.setClipboardWithStdin = async () => {
      throw new ClipboardHelperError('HELPER_EXECUTION_FAILED', 'Clipboard helper execution failed.');
    };
    ClipboardHelper.recoverAfterAmbiguousSet = async () => {
      recoveryCalls++;
      return { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
    };
    await assert.rejects(
      new TouchEngine(bridge).inputText('বাংলা task3-ambiguous', {
        verifyDelivery: false,
        dismissKeyboard: false,
      }),
      (err: unknown) => {
        assert.ok(err instanceof TextInputError);
        assert.equal(err.code, 'AMBIGUOUS_SET');
        assert.equal(err.clipboardCleanup, 'UNCONFIRMED');
        assert.equal(err.clipboardCleanupDetail?.reason, 'AMBIGUOUS_WRITE');
        return true;
      }
    );
    assert.equal(recoveryCalls, 1);
    assert.equal(commands.includes('input keyevent 279'), false);
  }

  // A false/missing success marker is ambiguous too: recover, never paste.
  {
    const { bridge, commands } = makeBridge();
    let recoveryCalls = 0;
    ClipboardHelper.setClipboardWithStdin = async () => false;
    ClipboardHelper.recoverAfterAmbiguousSet = async () => {
      recoveryCalls++;
      return { status: 'UNCONFIRMED', reason: 'AMBIGUOUS_WRITE' };
    };
    await assert.rejects(
      new TouchEngine(bridge).inputText('বাংলা task3-false-result', {
        verifyDelivery: false,
        dismissKeyboard: false,
      }),
      (err: unknown) => err instanceof TextInputError && err.code === 'AMBIGUOUS_SET'
    );
    assert.equal(recoveryCalls, 1);
    assert.equal(commands.includes('input keyevent 279'), false);
  }

  // Explicit shell_v2 unavailability remains distinguishable as UNSUPPORTED.
  {
    const { bridge, commands } = makeBridge();
    ClipboardHelper.setClipboardWithStdin = async () => {
      throw new ClipboardHelperError('HELPER_EXECUTION_FAILED', SHELL_V2_UNAVAILABLE_MESSAGE);
    };
    await assert.rejects(
      new TouchEngine(bridge).inputText('বাংলা task3-shell-v2', {
        verifyDelivery: false,
        dismissKeyboard: false,
      }),
      (err: unknown) => {
        assert.ok(err instanceof TextInputError);
        assert.equal(err.code, 'CLIPBOARD_HELPER_FAILED');
        assert.equal(err.clipboardCleanup, 'UNSUPPORTED');
        assert.equal(err.clipboardCleanupDetail?.reason, 'SHELL_V2_UNAVAILABLE');
        return true;
      }
    );
    assert.equal(commands.includes('input keyevent 279'), false);
  }
});

test('Gate 4 Task 4: bounded recovery timeout budget, clamping, AbortSignal, shell_v2 probe, and standalone/legacy preservation', async (t) => {
  const realDateNow = Date.now;
  const fakeDexBytes = Buffer.from('dex\n038\0g4-task4-fake-dex', 'ascii');
  const fakeDex: CleanRoomDexArtifact = {
    base64: fakeDexBytes.toString('base64'),
    expectedSha256: crypto.createHash('sha256').update(fakeDexBytes).digest('hex'),
  };
  const remotePath = `/data/local/tmp/devgen-lite-clip-cleanroom-${fakeDex.expectedSha256}.dex`;
  const psHeader = 'UID        PID  PPID C STIME TTY          TIME CMD';
  const benignPs = `${psHeader}\nshell       99     1 0 12:00 ?        00:00:00 /system/bin/sh`;

  const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const clipboardSourcePath = path.join(srcRoot, 'touch', 'clipboard-helper.ts');
  const adbBridgeUrl = pathToFileURL(path.join(srcRoot, 'device', 'adb-bridge.ts')).href;
  const dexDeployerUrl = pathToFileURL(path.join(srcRoot, 'touch', 'dex-deployer.ts')).href;
  const cleanRoomDexUrl = pathToFileURL(path.join(srcRoot, 'touch', 'clean-room-clip-dex.ts')).href;
  const allowlistDeclRegex = /const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string\[\] = Object\.freeze\(\[[\s\S]*?\]\);/;
  const patched = fs.readFileSync(clipboardSourcePath, 'utf8')
    .replace(allowlistDeclRegex, `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze(${JSON.stringify([fakeDex.expectedSha256])});`)
    .replace("'../device/adb-bridge.js'", JSON.stringify(adbBridgeUrl))
    .replace("'./dex-deployer.js'", JSON.stringify(dexDeployerUrl))
    .replace("'./clean-room-clip-dex.js'", JSON.stringify(cleanRoomDexUrl));
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-g4-t4-'));
  const tempFile = path.join(tempDir, 'clipboard-helper.ts');
  fs.writeFileSync(tempFile, patched, 'utf8');
  const testMod = (await import(pathToFileURL(tempFile).href)) as typeof import('../touch/clipboard-helper.js');
  const nonce = testMod.ClipboardHelper.generateNonce();
  const spawnedPids: number[] = [];

  t.after(() => {
    Date.now = realDateNow;
    for (const pid of spawnedPids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
    }
    testMod.ClipboardHelper.clearDeploymentCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // 1 & 2. Shared 8s recovery deadline + remaining-budget clamping for ps -ef (<=3s) and clear
  {
    let clockOffset = 0;
    const base = realDateNow();
    Date.now = () => base + clockOffset;
    const seen: Array<{ cmd: string; timeoutMs: number | undefined; hasSignal: boolean }> = [];
    const bridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === `sha256sum ${remotePath} 2>/dev/null`) return `${fakeDex.expectedSha256}  ${remotePath}`;
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string, _stdin: unknown, timeoutMs?: number, _sens?: boolean, signal?: AbortSignal) => {
        seen.push({ cmd, timeoutMs, hasSignal: Boolean(signal) });
        if (cmd === 'ps -ef') {
          clockOffset += 5200;
          return { stdout: benignPs, stderr: '', exitCode: 0 };
        }
        return { stdout: 'DEVGEN_CLIP_CLEAR_OK', stderr: '', exitCode: 0 };
      },
    } as unknown as AdbBridge;

    const detail = await testMod.ClipboardHelper.recoverAfterAmbiguousSet(bridge, 'g4-t4-clamp', nonce, fakeDex);
    Date.now = realDateNow;
    assert.deepEqual(detail, { status: 'UNCONFIRMED', reason: 'BEST_EFFORT_CLEAR_OK_REMOTE_SET_AMBIGUOUS' });
    assert.notEqual(detail.status, 'CLEARED');
    const psCall = seen.find((c) => c.cmd === 'ps -ef');
    const clearCall = seen.find((c) => c.cmd.includes('devgen.DevGenClip clear '));
    assert.equal(psCall?.timeoutMs, 3000, 'ps -ef must be capped at 3000ms');
    assert.ok(clearCall && clearCall.timeoutMs === 2800, `clear must be clamped to 2800ms remaining, got ${clearCall?.timeoutMs}`);
  }

  // 3. Recovery skips clear when < 250ms remains and returns UNCONFIRMED / TIMEOUT
  {
    let clockOffset = 0;
    const base = realDateNow();
    Date.now = () => base + clockOffset;
    let clearCalled = false;
    const bridge = {
      executeShell: async (_s: string, cmd: string) =>
        cmd === `sha256sum ${remotePath} 2>/dev/null` ? `${fakeDex.expectedSha256}  ${remotePath}` : '',
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string) => {
        if (cmd === 'ps -ef') {
          clockOffset += 7800; // 200ms left < 250ms min step
          return { stdout: benignPs, stderr: '', exitCode: 0 };
        }
        clearCalled = true;
        return { stdout: 'DEVGEN_CLIP_CLEAR_OK', stderr: '', exitCode: 0 };
      },
    } as unknown as AdbBridge;

    const detail = await testMod.ClipboardHelper.recoverAfterAmbiguousSet(bridge, 'g4-t4-skip', nonce, fakeDex);
    Date.now = realDateNow;
    assert.equal(clearCalled, false, 'clear must not start when < 250ms remains');
    assert.deepEqual(detail, { status: 'UNCONFIRMED', reason: 'TIMEOUT' });
  }

  // 4. Uncached DEX deployment inside recovery receives the shared deadline and returns UNCONFIRMED / TIMEOUT
  {
    let clockOffset = 0;
    const base = realDateNow();
    Date.now = () => base + clockOffset;
    let shaTimeoutSeen: number | undefined;
    let clearRan = false;
    const bridge = {
      executeShell: async (_s: string, cmd: string, timeoutMs?: number, _sens?: boolean, signal?: AbortSignal) => {
        if (cmd === `sha256sum ${remotePath} 2>/dev/null`) {
          shaTimeoutSeen = timeoutMs;
          // Exhaust budget during deploy verification
          clockOffset += 7000;
          return new Promise<string>((_res, rej) => {
            signal?.addEventListener('abort', () => rej(createAbortError('deadline hit')), { once: true });
          });
        }
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string) => {
        if (cmd === 'ps -ef') {
          clockOffset += 2000;
          return { stdout: benignPs, stderr: '', exitCode: 0 };
        }
        clearRan = true;
        return { stdout: 'DEVGEN_CLIP_CLEAR_OK', stderr: '', exitCode: 0 };
      },
    } as unknown as AdbBridge;

    const detail = await testMod.ClipboardHelper.recoverAfterAmbiguousSet(bridge, 'g4-t4-dex', nonce, fakeDex);
    Date.now = realDateNow;
    assert.ok(shaTimeoutSeen !== undefined && shaTimeoutSeen <= 6000, `expected bounded sha256sum timeout <= 6000ms, got ${shaTimeoutSeen}`);
    assert.equal(clearRan, false, 'clear must not run if deployment hits shared deadline');
    assert.deepEqual(detail, { status: 'UNCONFIRMED', reason: 'TIMEOUT' });
  }

  // 4b. Pre-verified cache entry is NOT invalidated when a caller budget timeout interrupts clear
  {
    const serial = 'g4-t4-cache-keep';
    let shaCalls = 0;
    const bridge = {
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === `sha256sum ${remotePath} 2>/dev/null`) {
          shaCalls++;
          return `${fakeDex.expectedSha256}  ${remotePath}`;
        }
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string) => {
        if (cmd.includes('devgen.DevGenClip set ')) return { stdout: 'DEVGEN_CLIP_OK', stderr: '', exitCode: 0 };
        throw new Error('ADB command timed out after 500ms [sensitive payload omitted]');
      },
    } as unknown as AdbBridge;
    await testMod.ClipboardHelper.setClipboardWithStdin(bridge, 'synthetic', serial, nonce, fakeDex);
    assert.equal(shaCalls, 1);
    const timeoutClear = await testMod.ClipboardHelper.clearClipboardWithDetail(bridge, serial, nonce, fakeDex, {
      deadlineAt: Date.now() + 2000,
    });
    assert.deepEqual(timeoutClear, { status: 'UNCONFIRMED', reason: 'TIMEOUT' });
    // Next call must reuse cached verified deployment (no extra sha256sum)
    await testMod.ClipboardHelper.setClipboardWithStdin(bridge, 'synthetic2', serial, nonce, fakeDex);
    assert.equal(shaCalls, 1, 'timeout must not invalidate a valid DEX cache entry');
  }

  // 5. Shell-v2 capability probe receives a bounded timeout clamped to caller budget
  {
    let execTimeoutSeen: number | undefined;
    const bridge = new AdbBridge({ adbPath: '__DISABLED__', defaultTimeoutMs: 15000 });
    bridge.exec = async (args, timeoutMs) => {
      assert.deepEqual(args, ['-s', 'g4-t4-v2probe', 'features']);
      execTimeoutSeen = timeoutMs;
      return 'stat_v2\ncmd\n';
    };
    await assert.rejects(
      bridge.executeShellWithStdinResult('g4-t4-v2probe', 'ps -ef', Buffer.alloc(0), 1200, true),
      (err: unknown) => err instanceof Error && err.message === SHELL_V2_UNAVAILABLE_MESSAGE
    );
    assert.equal(execTimeoutSeen, 1200, 'supportsShellV2 probe must inherit clamped caller timeout');
  }

  // 6. AbortSignal cancellation terminates real executeShellV2Process child process (no orphan)
  {
    const pidFile = path.join(tempDir, 'g4-t4-v2-abort.pid');
    const script = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const controller = new AbortController();
    const poll = setInterval(() => {
      if (fs.existsSync(pidFile)) {
        clearInterval(poll);
        controller.abort(createAbortError('abort v2'));
      }
    }, 15);
    t.after(() => clearInterval(poll));

    await assert.rejects(
      executeShellV2Process(process.execPath, ['--input-type=module', '-e', script], 'synthetic', {
        timeoutMs: 10000,
        sensitive: true,
        signal: controller.signal,
      }),
      (err: unknown) => isAbortError(err)
    );
    clearInterval(poll);
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    spawnedPids.push(pid);
    let exited = false;
    const waitDeadline = realDateNow() + 2500;
    while (realDateNow() < waitDeadline) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        exited = true;
        break;
      }
    }
    assert.equal(exited, true, `aborted executeShellV2Process child PID ${pid} must exit`);
  }

  // 7 & 8. SET uses independent 8,000ms budget; recovery preserves specific reason when budget not exhausted, TIMEOUT when exhausted
  {
    let setTimeoutSeen: number | undefined;
    let clockOffset = 0;
    const base = realDateNow();
    Date.now = () => base + clockOffset;
    const bridge = {
      executeShell: async (_s: string, cmd: string) =>
        cmd === `sha256sum ${remotePath} 2>/dev/null` ? `${fakeDex.expectedSha256}  ${remotePath}` : '',
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string, _stdin: unknown, timeoutMs?: number) => {
        if (cmd.includes('devgen.DevGenClip set ')) {
          setTimeoutSeen = timeoutMs;
          return { stdout: 'DEVGEN_CLIP_OK', stderr: '', exitCode: 0 };
        }
        if (cmd === 'ps -ef') {
          return { stdout: benignPs, stderr: '', exitCode: 0 };
        }
        // Specific failure while budget still remains -> preserve BEST_EFFORT_CLEAR_FAILED_AFTER_AMBIGUOUS_SET
        return { stdout: 'DEVGEN_CLIP_ERR:INVOKE_FAILED:SecurityException', stderr: '', exitCode: 5 };
      },
    } as unknown as AdbBridge;
    await testMod.ClipboardHelper.setClipboardWithStdin(bridge, 'synthetic', 'g4-t4-set-budget', nonce, fakeDex);
    assert.equal(setTimeoutSeen, 8000, 'SET must use CLEAN_ROOM_SET_TIMEOUT_MS (8000ms)');
    const specific = await testMod.ClipboardHelper.recoverAfterAmbiguousSet(bridge, 'g4-t4-set-budget', nonce, fakeDex);
    assert.deepEqual(specific, {
      status: 'UNCONFIRMED',
      reason: 'BEST_EFFORT_CLEAR_FAILED_AFTER_AMBIGUOUS_SET',
      exceptionClass: 'SecurityException',
    });

    // Clear hits deadline exhaustion -> UNCONFIRMED / TIMEOUT
    bridge.executeShellWithStdinResult = async (_s: string, cmd: string) => {
      if (cmd === 'ps -ef') return { stdout: benignPs, stderr: '', exitCode: 0 };
      clockOffset += 8100;
      throw new Error('ADB command timed out after 8000ms [sensitive payload omitted]');
    };
    const exhausted = await testMod.ClipboardHelper.recoverAfterAmbiguousSet(bridge, 'g4-t4-set-budget', nonce, fakeDex);
    Date.now = realDateNow;
    assert.deepEqual(exhausted, { status: 'UNCONFIRMED', reason: 'TIMEOUT' });
  }

  // 9. Standalone clear retains existing inherited timeout (timeoutMs === undefined -> default 15,000ms)
  {
    let clearTimeoutSeen: number | undefined = 999;
    const bridge = {
      executeShell: async (_s: string, cmd: string) =>
        cmd === `sha256sum ${remotePath} 2>/dev/null` ? `${fakeDex.expectedSha256}  ${remotePath}` : '',
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, _cmd: string, _stdin: unknown, timeoutMs?: number) => {
        clearTimeoutSeen = timeoutMs;
        return { stdout: 'DEVGEN_CLIP_CLEAR_OK', stderr: '', exitCode: 0 };
      },
    } as unknown as AdbBridge;
    const detail = await testMod.ClipboardHelper.clearClipboardWithDetail(bridge, 'g4-t4-standalone', nonce, fakeDex);
    assert.deepEqual(detail, { status: 'CLEARED' });
    assert.equal(clearTimeoutSeen, undefined, 'standalone clear must keep inherited 15,000ms default');
  }

  // 10. Legacy setClipboard() behavior remains unchanged
  {
    let legacyTimeoutSeen: number | undefined = 999;
    let legacyPathUsed = '';
    const bridge = {
      executeShell: async (_s: string, cmd: string, timeoutMs?: number) => {
        if (cmd.startsWith('sha256sum /data/local/tmp/devgen-lite-clip.dex')) {
          return '9e2edecee32ec680b32fc437db083f04a2d450c689eed0d9d629e141b898fe40  /data/local/tmp/devgen-lite-clip.dex';
        }
        legacyPathUsed = cmd;
        legacyTimeoutSeen = timeoutMs;
        return 'DEVGEN_CLIP_OK';
      },
    } as unknown as AdbBridge;
    const ok = await testMod.ClipboardHelper.setClipboard(bridge, 'বাংলা-legacy', 'g4-t4-legacy');
    assert.equal(ok, true);
    assert.match(legacyPathUsed, /^CLASSPATH=\/data\/local\/tmp\/devgen-lite-clip\.dex app_process/);
    assert.equal(legacyTimeoutSeen, undefined, 'legacy setClipboard timeout must stay unchanged');
  }

  // 11. Non-positive timeout edge cases: no subprocess spawned for uncached supportsShellV2 or executeShellWithStdinResult; cached fast path preserved
  {
    const bridge = new AdbBridge({ adbPath: '__DISABLED__', defaultTimeoutMs: 15000 });
    let execCalls = 0;
    bridge.exec = async () => {
      execCalls++;
      return 'shell_v2\n';
    };

    for (const badTimeout of [0, -1, -250]) {
      await assert.rejects(
        bridge.supportsShellV2('g4-t4-nonpos', { timeoutMs: badTimeout }),
        /^Error: ADB command timed out after 0ms \[sensitive payload omitted\]$/
      );
      await assert.rejects(
        bridge.executeShellWithStdinResult('g4-t4-nonpos', 'ps -ef', Buffer.alloc(0), badTimeout, true),
        /^Error: ADB command timed out after 0ms \[sensitive payload omitted\]$/
      );
    }
    assert.equal(execCalls, 0, 'non-positive timeout must not spawn capability probe or shell subprocess');

    // Warm cache with a valid positive timeout, then verify cached fast path still succeeds with timeoutMs: 0
    assert.equal(await bridge.supportsShellV2('g4-t4-nonpos', { timeoutMs: 500 }), true);
    assert.equal(execCalls, 1);
    assert.equal(await bridge.supportsShellV2('g4-t4-nonpos', { timeoutMs: 0 }), true);
    assert.equal(execCalls, 1, 'cached capability fast path must not re-probe even with timeoutMs: 0');

    // Positive timeout > 5000ms still clamps to 5000ms for uncached supportsShellV2
    let clampedSeen: number | undefined;
    bridge.exec = async (_args, timeoutMs) => {
      clampedSeen = timeoutMs;
      return 'shell_v2\n';
    };
    assert.equal(await bridge.supportsShellV2('g4-t4-clamp-max', { timeoutMs: 9000 }), true);
    assert.equal(clampedSeen, 5000, 'positive probe timeout > 5000ms must remain clamped to 5000ms');

    // executeShellWithStdinResult with non-positive timeout rejects before calling supportsShellV2 even when overridden
    let probeCalls = 0;
    const probeGuardBridge = new AdbBridge({ adbPath: '__DISABLED__', defaultTimeoutMs: 15000 });
    probeGuardBridge.supportsShellV2 = async () => {
      probeCalls++;
      return true;
    };
    for (const badTimeout of [0, -50]) {
      await assert.rejects(
        probeGuardBridge.executeShellWithStdinResult('g4-t4-no-probe', 'ps -ef', Buffer.alloc(0), badTimeout, true),
        /^Error: ADB command timed out after 0ms \[sensitive payload omitted\]$/
      );
    }
    assert.equal(probeCalls, 0, 'executeShellWithStdinResult must reject non-positive timeout before invoking supportsShellV2');
  }
});

test('Gate 5 S4: verificationSnapshot redacts unfocused mirrored TextView text without over-redacting unrelated UI', async () => {
  const payload = 'Gate5-বাংলা-ok';
  const nfdPayload = payload.normalize('NFD');
  const legacySha = '9e2edecee32ec680b32fc437db083f04a2d450c689eed0d9d629e141b898fe40';
  const mockLegacyShell = async (_s: string, cmd: string) => {
    if (cmd.startsWith('sha256sum ')) return `${legacySha}  ${cmd.split(/\s+/)[1]}\n`;
    if (cmd.includes('devgen.DevGenClip')) return 'DEVGEN_CLIP_OK\n';
    return '';
  };
  const mirroredXml =
    '<hierarchy>' +
    '<node package="com.example.app" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]">' +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="Account Header" bounds="[0,0][400,60]"/>` +
    `<node package="com.example.app" class="android.widget.EditText" focused="true" text="${payload}" bounds="[0,70][400,150]"/>` +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="${payload}" bounds="[0,160][400,220]"/>` +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="" content-desc="${payload}" bounds="[0,230][400,290]"/>` +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="Prefix ${payload} Suffix" bounds="[0,300][400,360]"/>` +
    `<node package="com.example.app" class="android.widget.Button" focused="false" text="Submit" bounds="[0,370][200,440]"/>` +
    '</node>' +
    '</hierarchy>';

  // 1-2, 6-7. Direct legacy TouchEngine path: S4 repro, content-desc, no unrelated over-redaction, JSON privacy
  const legacyBridge = {
    resolveActiveSerial: async () => 's4-legacy',
    invalidateHierarchyCache: () => {},
    executeShell: mockLegacyShell,
    dumpUiHierarchy: async () => mirroredXml,
  } as unknown as AdbBridge;
  const legacyRes = await new TouchEngine(legacyBridge).inputText(payload, {
    dismissKeyboard: false,
    packageName: 'com.example.app',
    useCleanRoomClipboard: false,
  });
  // Exact-value redaction scrubs both EditText and unfocused mirror TextView (text + content-desc)
  assert.equal(legacyRes.verificationSnapshot?.redacted, true);
  const snapXml = legacyRes.verificationSnapshot?.xml ?? '';
  assert.equal(snapXml.includes('Account Header'), true, 'unrelated header must remain visible');
  assert.equal(snapXml.includes('Submit'), true, 'unrelated button must remain visible');
  assert.equal(snapXml.includes('Prefix [REDACTED] Suffix'), true, 'embedded payload (>= 8 chars) must be redacted while preserving prefix/suffix');
  assert.equal(snapXml.includes(payload), false, 'embedded payload must not leak inside verificationSnapshot');
  assert.equal(/class="android\.widget\.EditText"[^>]*text="\[REDACTED\]"/.test(snapXml), true);
  assert.equal(/text="\[REDACTED\]" bounds="\[0,160\]\[400,220\]"/.test(snapXml), true, 'unfocused TextView mirror text must be redacted');
  assert.equal(/content-desc="\[REDACTED\]" bounds="\[0,230\]\[400,290\]"/.test(snapXml), true, 'unfocused TextView mirror content-desc must be redacted');

  // Pure exact-value check without non-exact fixture node ensures JSON.stringify(directRes) has zero occurrences
  const pureS4Xml =
    '<hierarchy>' +
    '<node package="com.example.app" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]">' +
    '<node package="com.example.app" class="android.widget.TextView" focused="false" text="Account Header" bounds="[0,0][400,60]"/>' +
    `<node package="com.example.app" class="android.widget.EditText" focused="true" text="${payload}" bounds="[0,70][400,150]"/>` +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="${payload}" bounds="[0,160][400,220]"/>` +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="" content-desc="${payload}" bounds="[0,230][400,290]"/>` +
    '<node package="com.example.app" class="android.widget.Button" focused="false" text="Submit" bounds="[0,370][200,440]"/>' +
    '</node>' +
    '</hierarchy>';
  const pureBridge = {
    resolveActiveSerial: async () => 's4-pure',
    invalidateHierarchyCache: () => {},
    executeShell: mockLegacyShell,
    dumpUiHierarchy: async () => pureS4Xml,
  } as unknown as AdbBridge;
  const directRes = await new TouchEngine(pureBridge).inputText(payload, {
    dismissKeyboard: false,
    packageName: 'com.example.app',
    useCleanRoomClipboard: false,
  });
  const serialized = JSON.stringify(directRes);
  assert.equal(serialized.includes(payload), false, 'serialized TouchEngine result must not contain injected payload');
  assert.equal(serialized.includes(nfdPayload), false, 'serialized TouchEngine result must not contain NFD payload');
  assert.equal(directRes.verificationSnapshot?.xml.includes('Account Header'), true);
  assert.equal(directRes.verificationSnapshot?.xml.includes('Submit'), true);

  // 3. XML entities (&amp;, &lt;, decimal, hex) and hyphenated attribute anchoring
  const entityRaw = 'a & b < \u09AC\n2';
  const entityXml =
    '<hierarchy>' +
    '<node package="com.example.app" class="android.widget.TextView" focused="false" text="a &amp; b &lt; &#2476;&#10;2" hint-text="a &amp; b &lt; &#2476;&#10;2" bounds="[0,0][200,60]"/>' +
    '<node package="com.example.app" class="android.widget.TextView" focused="false" text="a &amp; b &lt; &#x9AC;&#10;2" bounds="[0,60][200,120]"/>' +
    '</hierarchy>';
  const entityRedacted = UiNodeFinder.redactInputFieldText(entityXml, '[REDACTED]', [entityRaw]);
  assert.equal((entityRedacted.match(/ text="\[REDACTED\]"/g) ?? []).length, 2, 'both escaped TextView variants must be redacted');
  assert.equal(entityRedacted.includes('hint-text="a &amp; b &lt; &#2476;&#10;2"'), true, 'hyphenated hint-text must not be mis-matched by text=');

  // 4. Unicode NFC/NFD canonical equivalence (including Bengali nukta composition)
  const nfcBengali = '\u09A1\u09BC'; // ড + ় -> NFC U+09DC (ড়)
  const nfdBengali = nfcBengali.normalize('NFD');
  const unicodeXml =
    '<hierarchy>' +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="${nfdBengali}" bounds="[0,0][100,50]"/>` +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="" content-desc="${nfcBengali.normalize('NFC')}" bounds="[0,50][100,100]"/>` +
    '</hierarchy>';
  const unicodeRedacted = UiNodeFinder.redactInputFieldText(unicodeXml, '[REDACTED]', [nfcBengali.normalize('NFC')]);
  assert.equal(unicodeRedacted.includes(nfdBengali), false, 'NFD Bengali mirror must match NFC target');
  assert.equal(unicodeRedacted.includes(nfcBengali.normalize('NFC')), false, 'NFC Bengali content-desc mirror must match NFD/NFC target');

  // 5. Empty and whitespace-only values must not redact unrelated nodes
  const benignXml =
    '<hierarchy>' +
    '<node package="com.example.app" class="android.widget.TextView" focused="false" text="   " content-desc="Keep Me" bounds="[0,0][100,50]"/>' +
    '<node package="com.example.app" class="android.widget.TextView" focused="false" text="Visible" bounds="[0,50][100,100]"/>' +
    '</hierarchy>';
  assert.equal(UiNodeFinder.redactInputFieldText(benignXml, '[REDACTED]', ['', '   ', '\t\n']), benignXml);

  // 8. Settle-comparison consistency: zero spurious transitions & single confirming read
  {
    const settleBridge = new AdbBridge();
    let reads = 0;
    settleBridge.dumpUiHierarchy = async () => {
      reads++;
      return pureS4Xml;
    };
    const unchangedSettled = await settleBridge.waitForScreenSettled(
      's4-pure',
      pureS4Xml,
      500,
      directRes.verificationSnapshot,
      [payload]
    );
    assert.equal(unchangedSettled.settled, true);
    assert.equal(unchangedSettled.transitionOccurred, false, 'consistent exact-value redaction must not report a spurious transition');
    assert.equal(unchangedSettled.settleEvidence, 'BASELINE_MATCHED_IMMEDIATELY');
    assert.equal(reads, 1);

    reads = 0;
    const emptyBaseline =
      '<hierarchy>' +
      '<node package="com.example.app" class="android.widget.TextView" focused="false" text="Account Header" bounds="[0,0][400,60]"/>' +
      '<node package="com.example.app" class="android.widget.EditText" focused="true" text="" bounds="[0,70][400,150]"/>' +
      '<node package="com.example.app" class="android.widget.TextView" focused="false" text="" bounds="[0,160][400,220]"/>' +
      '<node package="com.example.app" class="android.widget.TextView" focused="false" text="" content-desc="" bounds="[0,230][400,290]"/>' +
      '<node package="com.example.app" class="android.widget.Button" focused="false" text="Submit" bounds="[0,370][200,440]"/>' +
      '</hierarchy>';
    const changedSettled = await settleBridge.waitForScreenSettled(
      's4-pure',
      emptyBaseline,
      500,
      directRes.verificationSnapshot,
      [payload]
    );
    assert.equal(changedSettled.settled, true);
    assert.equal(changedSettled.transitionOccurred, true);
    assert.equal(changedSettled.settleEvidence, 'CONSECUTIVE_DUMPS_AGREED');
    assert.equal(reads, 1, 'mirrored TextView screen must converge in 1 confirming read');
  }

  // 9. Promoted clean-room target is active; invalid artifact fails closed before paste
  assert.equal(ClipboardHelper.isCleanRoomTargetActive(), true, 'promoted production target must be cleanRoom');
  await assert.rejects(
    new TouchEngine(pureBridge).inputText(payload, {
      serial: 's4-pure',
      cleanRoomDex: { base64: 'not-valid!!!', expectedSha256: '0'.repeat(64) },
      verifyDelivery: false,
    }),
    (err: unknown) => err instanceof TextInputError && err.code === 'CLIPBOARD_HELPER_FAILED'
  );
});

test('Gate 5 S4: isolated clean-room TouchEngine applies equivalent mirror TextView snapshot redaction', async () => {
  const payload = 'Gate5-বাংলা-cr';
  const expectedSha = 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231';
  const mirrorXml =
    '<hierarchy>' +
    '<node package="com.example.app" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]">' +
    '<node package="com.example.app" class="android.widget.TextView" focused="false" text="Account Header" bounds="[0,0][400,60]"/>' +
    `<node package="com.example.app" class="android.widget.EditText" focused="true" text="${payload}" bounds="[0,70][400,150]"/>` +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="${payload}" bounds="[0,160][400,220]"/>` +
    '<node package="com.example.app" class="android.widget.Button" focused="false" text="Submit" bounds="[0,370][200,440]"/>' +
    '</node>' +
    '</hierarchy>';

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-s4-cr-'));
  try {
    const srcTouch = path.resolve(import.meta.dirname, '../touch');
    const srcDevice = path.resolve(import.meta.dirname, '../device');
    const srcTypes = path.resolve(import.meta.dirname, '../types');
    const adbBridgeUrl = pathToFileURL(path.join(srcDevice, 'adb-bridge.ts')).href;
    const dexDeployerUrl = pathToFileURL(path.join(srcTouch, 'dex-deployer.ts')).href;
    const cleanRoomDexUrl = pathToFileURL(path.join(srcTouch, 'clean-room-clip-dex.ts')).href;
    const gestureMathUrl = pathToFileURL(path.join(srcTouch, 'gesture-math.ts')).href;
    const inputSanitizerUrl = pathToFileURL(path.join(srcTouch, 'input-sanitizer.ts')).href;
    const pinchHelperUrl = pathToFileURL(path.join(srcTouch, 'pinch-helper.ts')).href;
    const uiNodeFinderUrl = pathToFileURL(path.join(srcTouch, 'ui-node-finder.ts')).href;
    const deviceTypesUrl = pathToFileURL(path.join(srcTypes, 'device.ts')).href;
    const gestureTypesUrl = pathToFileURL(path.join(srcTypes, 'gesture.ts')).href;

    const rawClip = fs.readFileSync(path.join(srcTouch, 'clipboard-helper.ts'), 'utf8')
      .replace("'../device/adb-bridge.js'", JSON.stringify(adbBridgeUrl))
      .replace("'./dex-deployer.js'", JSON.stringify(dexDeployerUrl))
      .replace("'./clean-room-clip-dex.js'", JSON.stringify(cleanRoomDexUrl));
    const clipPath = path.join(tempDir, 'clipboard-helper.ts');
    fs.writeFileSync(clipPath, rawClip, 'utf8');
    const clipUrl = pathToFileURL(clipPath).href;

    const rawEngine = fs.readFileSync(path.join(srcTouch, 'touch-engine.ts'), 'utf8')
      .replace("'../device/adb-bridge.js'", JSON.stringify(adbBridgeUrl))
      .replace("'../types/device.js'", JSON.stringify(deviceTypesUrl))
      .replace("'../types/gesture.js'", JSON.stringify(gestureTypesUrl))
      .replace("'./gesture-math.js'", JSON.stringify(gestureMathUrl))
      .replace("'./input-sanitizer.js'", JSON.stringify(inputSanitizerUrl))
      .replace("'./clipboard-helper.js'", JSON.stringify(clipUrl))
      .replace("'./pinch-helper.js'", JSON.stringify(pinchHelperUrl))
      .replace("'./ui-node-finder.js'", JSON.stringify(uiNodeFinderUrl));
    const enginePath = path.join(tempDir, 'touch-engine.ts');
    fs.writeFileSync(enginePath, rawEngine, 'utf8');

    const { TouchEngine: CleanRoomTouchEngine } = (await import(pathToFileURL(enginePath).href)) as typeof import('../touch/touch-engine.js');
    const { ClipboardHelper: CleanRoomClip } = (await import(clipUrl)) as typeof import('../touch/clipboard-helper.js');

    const mockBridge = {
      resolveActiveSerial: async () => 's4-cr-serial',
      invalidateHierarchyCache: () => {},
      dumpUiHierarchy: async () => mirrorXml,
      executeShell: async (_s: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) return `${expectedSha}  ${cmd.split(/\s+/)[1]}\n`;
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string) => {
        if (cmd.includes('devgen.DevGenClip set ')) return { stdout: 'DEVGEN_CLIP_OK\n', stderr: '', exitCode: 0 };
        if (cmd.includes('devgen.DevGenClip clear ')) return { stdout: 'DEVGEN_CLIP_CLEAR_OK\n', stderr: '', exitCode: 0 };
        throw new Error(`unexpected cmd: ${cmd}`);
      },
    } as unknown as AdbBridge;

    assert.equal(CleanRoomClip.isCleanRoomTargetActive(), true);
    const res = await new CleanRoomTouchEngine(mockBridge).inputText(payload, {
      dismissKeyboard: false,
      packageName: 'com.example.app',
      verifyDelivery: true,
      clearClipboardAfterPaste: true,
    });
    CleanRoomClip.clearDeploymentCache();
    assert.equal(res.pasteVerification, 'VERIFIED_EXACT');
    assert.equal(res.clipboardCleanup, 'CLEARED');
    assert.equal(JSON.stringify(res).includes(payload), false, 'clean-room serialized result must not contain payload');
    assert.equal(res.verificationSnapshot?.xml.includes('Account Header'), true);
    assert.equal(res.verificationSnapshot?.xml.includes('Submit'), true);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Gate 5.1 follow-up: targeted embedded-substring redaction covers >= 8 char wrappers without over-redacting short or unrelated text', async () => {
  const payload = 'Syn51-\u09AC\u09BE\u0982\u09B2\u09BE-9a8b7c'; // 18 code points >= 8
  const prefix = 'Title:'; // 6 chars
  const suffix = ' — draft preview (characters counted!)'; // 38 chars
  const wrapperText = `${prefix}${payload}${suffix}`;
  const legacySha = '9e2edecee32ec680b32fc437db083f04a2d450c689eed0d9d629e141b898fe40';
  const wrappedXml =
    '<hierarchy>' +
    '<node package="com.example.app" class="android.widget.FrameLayout" bounds="[0,0][1080,1920]">' +
    '<node package="com.example.app" class="android.widget.TextView" focused="false" text="Account Header" bounds="[0,0][400,60]"/>' +
    `<node package="com.example.app" class="android.widget.EditText" focused="true" text="${payload}" bounds="[0,70][400,150]"/>` +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="${wrapperText}" bounds="[0,160][900,220]"/>` +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="" content-desc="Desc:${payload};tail" bounds="[0,230][900,290]"/>` +
    '<node package="com.example.app" class="android.widget.Button" focused="false" text="Submit" bounds="[0,370][200,440]"/>' +
    '</node>' +
    '</hierarchy>';

  const bridge = {
    resolveActiveSerial: async () => 's51-serial',
    invalidateHierarchyCache: () => {},
    dumpUiHierarchy: async () => wrappedXml,
    executeShell: async (_s: string, cmd: string) => {
      if (cmd.startsWith('sha256sum ')) return `${legacySha}  ${cmd.split(/\s+/)[1]}\n`;
      if (cmd.includes('devgen.DevGenClip')) return 'DEVGEN_CLIP_OK\n';
      return '';
    },
  } as unknown as AdbBridge;

  // 1. Live TouchEngine verificationSnapshot redacts embedded wrapper text & content-desc without leaking payload
  const directRes = await new TouchEngine(bridge).inputText(payload, {
    dismissKeyboard: false,
    packageName: 'com.example.app',
    useCleanRoomClipboard: false,
  });
  const snapXml = directRes.verificationSnapshot?.xml ?? '';
  assert.equal(directRes.verificationSnapshot?.redacted, true);
  assert.equal(JSON.stringify(directRes).includes(payload), false, 'serialized snapshot must contain zero occurrences of embedded payload');
  assert.equal(JSON.stringify(directRes).includes(payload.normalize('NFD')), false, 'serialized snapshot must contain zero NFD occurrences');
  assert.equal(snapXml.includes(`${prefix}[REDACTED]${suffix}`), true, 'prefix and suffix must be preserved around [REDACTED]');
  assert.equal(snapXml.includes('content-desc="Desc:[REDACTED];tail"'), true, 'embedded content-desc payload must be redacted');
  assert.equal(snapXml.includes('Account Header'), true);
  assert.equal(snapXml.includes('Submit'), true);

  // 2. Settle-comparison consistency on embedded wrapper screen: zero spurious transition, 1 confirming read
  const settleBridge = new AdbBridge();
  let reads = 0;
  settleBridge.dumpUiHierarchy = async () => {
    reads++;
    return wrappedXml;
  };
  const settled = await settleBridge.waitForScreenSettled(
    's51-serial',
    wrappedXml,
    500,
    directRes.verificationSnapshot,
    [payload]
  );
  assert.equal(settled.settled, true);
  assert.equal(settled.transitionOccurred, false);
  assert.equal(settled.settleEvidence, 'BASELINE_MATCHED_IMMEDIATELY');
  assert.equal(reads, 1);

  // 3. XML entities inside both prefix/suffix and embedded payload preserve valid escaped XML
  const entityPayload = 'a & b < \u09AC\nend'; // >= 8 chars
  const entityXml =
    '<hierarchy>' +
    '<node package="com.example.app" class="android.widget.TextView" focused="false" ' +
    'text="Pre &amp; &quot;q&quot; | a &amp; b &lt; &#2476;&#10;end | Post &gt; a &amp; b &lt; &#x9AC;&#10;end" ' +
    'bounds="[0,0][400,60]"/>' +
    '</hierarchy>';
  const entityOut = UiNodeFinder.redactInputFieldText(entityXml, '[REDACTED]', [entityPayload]);
  assert.equal(
    entityOut.includes('text="Pre &amp; &quot;q&quot; | [REDACTED] | Post &gt; [REDACTED]"'),
    true,
    'both escaped occurrences must be redacted while re-escaping surrounding XML chars safely'
  );

  // 4. Bengali NFC/NFD normalization for embedded substring
  const nfcTarget = 'ab-\u09A1\u09BC-xyz'; // 8 code points after NFC (a,b,-,ড়,-,x,y,z)
  const nfdEmbedded = `Lead ${nfcTarget.normalize('NFD')} Trail`;
  const unicodeXml =
    '<hierarchy>' +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="${nfdEmbedded}" bounds="[0,0][200,50]"/>` +
    '</hierarchy>';
  const unicodeOut = UiNodeFinder.redactInputFieldText(unicodeXml, '[REDACTED]', [nfcTarget.normalize('NFC')]);
  assert.equal(unicodeOut.includes('text="Lead [REDACTED] Trail"'), true);
  assert.equal(unicodeOut.includes(nfcTarget.normalize('NFD')), false);

  // 5. Short values (< 8 code points) remain exact-match only; exact 8 code points triggers embedded redaction
  const shortVal = 'ok-1234'; // 7 chars < 8
  const shortXml =
    '<hierarchy>' +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="${shortVal}" bounds="[0,0][100,40]"/>` +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="Status: ${shortVal} done" bounds="[0,40][200,80]"/>` +
    '</hierarchy>';
  const shortOut = UiNodeFinder.redactInputFieldText(shortXml, '[REDACTED]', [shortVal]);
  assert.equal(shortOut.includes('text="[REDACTED]" bounds="[0,0][100,40]"'), true, 'exact short match remains redacted');
  assert.equal(shortOut.includes(`text="Status: ${shortVal} done"`), true, 'embedded short value (< 8 chars) must NOT be redacted');

  const boundaryVal = '12345678'; // 8 chars === MIN_EMBEDDED_REDACT_LENGTH
  const boundaryXml =
    '<hierarchy>' +
    `<node package="com.example.app" class="android.widget.TextView" focused="false" text="Code: ${boundaryVal}!" bounds="[0,0][200,40]"/>` +
    '</hierarchy>';
  const boundaryOut = UiNodeFinder.redactInputFieldText(boundaryXml, '[REDACTED]', [boundaryVal]);
  assert.equal(boundaryOut.includes('text="Code: [REDACTED]!"'), true, '8-char boundary value must redact embedded substring');

  // 6. Unrelated labels stay byte-for-byte untouched and promoted clean-room target stays active
  const unrelatedXml =
    '<hierarchy><node package="com.example.app" class="android.widget.TextView" focused="false" text="Keep &amp; Preserve" bounds="[0,0][200,40]"/></hierarchy>';
  assert.equal(UiNodeFinder.redactInputFieldText(unrelatedXml, '[REDACTED]', [payload]), unrelatedXml);
  assert.equal(ClipboardHelper.isCleanRoomTargetActive(), true);
});

test('Production promotion: default cleanRoom routing pins exact DEX 038 and fails closed without shell_v2 (no legacy fallback)', async () => {
  assert.equal(ClipboardHelper.isCleanRoomTargetActive(), true);
  const expectedCleanSha = 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231';
  const expectedCleanPath = `/data/local/tmp/devgen-lite-clip-cleanroom-${expectedCleanSha}.dex`;

  // 1. Default production path routes to clean-room DEX 038 and cleans up with nonce
  let setCmd = '';
  let clearCmd = '';
  let legacyCalls = 0;
  const origLegacySet = ClipboardHelper.setClipboard;
  ClipboardHelper.setClipboard = async () => { legacyCalls++; return true; };
  try {
    const cleanBridge = {
      resolveActiveSerial: async () => 'promo-clean-ok',
      invalidateHierarchyCache: () => {},
      executeShell: async (_s: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) return `${expectedCleanSha}  ${expectedCleanPath}\n`;
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async (_s: string, cmd: string) => {
        if (cmd.includes('devgen.DevGenClip set ')) {
          setCmd = cmd;
          return { stdout: 'DEVGEN_CLIP_OK\n', stderr: '', exitCode: 0 };
        }
        if (cmd.includes('devgen.DevGenClip clear ')) {
          clearCmd = cmd;
          return { stdout: 'DEVGEN_CLIP_CLEAR_OK\n', stderr: '', exitCode: 0 };
        }
        throw new Error(`unexpected cmd: ${cmd}`);
      },
    } as unknown as AdbBridge;
    const okRes = await new TouchEngine(cleanBridge).inputText('Promo-বাংলা-ok', {
      verifyDelivery: false,
      dismissKeyboard: false,
    });
    assert.equal(okRes.success, true);
    assert.equal(okRes.clipboardCleanup, 'CLEARED');
    assert.ok(setCmd.includes(`CLASSPATH=${expectedCleanPath}`));
    assert.ok(clearCmd.includes(`CLASSPATH=${expectedCleanPath}`));
    assert.equal(legacyCalls, 0, 'promoted default must not call legacy setClipboard');

    // 2. Missing shell_v2 fails closed with SHELL_V2_UNAVAILABLE, zero paste, and zero legacy fallback
    let pasteDispatched = false;
    const noV2Bridge = {
      resolveActiveSerial: async () => 'promo-no-v2',
      invalidateHierarchyCache: () => {},
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === 'input keyevent 279') pasteDispatched = true;
        if (cmd.startsWith('sha256sum ')) return `${expectedCleanSha}  ${expectedCleanPath}\n`;
        return '';
      },
      getSdkVersion: async () => 34,
      executeShellWithStdinResult: async () => {
        throw new Error(SHELL_V2_UNAVAILABLE_MESSAGE);
      },
    } as unknown as AdbBridge;
    await assert.rejects(
      new TouchEngine(noV2Bridge).inputText('Promo-বাংলা-nov2', { verifyDelivery: false, dismissKeyboard: false }),
      (err: unknown) =>
        err instanceof TextInputError &&
        err.code === 'CLIPBOARD_HELPER_FAILED' &&
        err.clipboardCleanup === 'UNSUPPORTED' &&
        err.clipboardCleanupDetail?.reason === 'SHELL_V2_UNAVAILABLE'
    );
    assert.equal(pasteDispatched, false, 'missing shell_v2 must never dispatch paste');
    assert.equal(legacyCalls, 0, 'missing shell_v2 must never silently fall back to legacyEmbedded');

    // 3. Mismatched artifact digest is rejected before ADB interaction
    const untouchedBridge = {
      resolveActiveSerial: async () => { throw new Error('must not resolve serial'); },
      invalidateHierarchyCache: () => {},
    } as unknown as AdbBridge;
    await assert.rejects(
      new TouchEngine(untouchedBridge).inputText('Promo-বাংলা-bad', {
        cleanRoomDex: { base64: Buffer.from('dex\n038\0tampered').toString('base64'), expectedSha256: '0'.repeat(64) },
        verifyDelivery: false,
      }),
      (err: unknown) => err instanceof TextInputError && err.code === 'CLIPBOARD_HELPER_FAILED'
    );
  } finally {
    ClipboardHelper.setClipboard = origLegacySet;
    ClipboardHelper.clearDeploymentCache();
  }
});

test('PR #27 support boundary: clean-room enforces Android 14 (API 34) fail-closed before DEX deploy or clipboard mutation', async () => {
  const expectedCleanSha = 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231';
  const expectedCleanPath = `/data/local/tmp/devgen-lite-clip-cleanroom-${expectedCleanSha}.dex`;
  const origLegacySet = ClipboardHelper.setClipboard;
  let legacyCalls = 0;
  ClipboardHelper.setClipboard = async () => { legacyCalls++; return true; };

  try {
    // 1. API 34 + shell_v2: eligible (succeeds and clears)
    const api34Bridge = {
      resolveActiveSerial: async () => 'sdk-34-ok',
      invalidateHierarchyCache: () => {},
      getSdkVersion: async () => 34,
      executeShell: async (_s: string, cmd: string) => {
        if (cmd.startsWith('sha256sum ')) return `${expectedCleanSha}  ${expectedCleanPath}\n`;
        return '';
      },
      executeShellWithStdinResult: async (_s: string, cmd: string) => {
        if (cmd.includes('devgen.DevGenClip set ')) return { stdout: 'DEVGEN_CLIP_OK\n', stderr: '', exitCode: 0 };
        if (cmd.includes('devgen.DevGenClip clear ')) return { stdout: 'DEVGEN_CLIP_CLEAR_OK\n', stderr: '', exitCode: 0 };
        throw new Error(`unexpected cmd: ${cmd}`);
      },
    } as unknown as AdbBridge;
    const okRes = await new TouchEngine(api34Bridge).inputText('Boundary-বাংলা-34', {
      verifyDelivery: false,
      dismissKeyboard: false,
    });
    assert.equal(okRes.success, true);
    assert.equal(okRes.clipboardCleanup, 'CLEARED');

    // 2. API 34 without shell_v2: fails closed with SHELL_V2_UNAVAILABLE (not UNSUPPORTED_API_LEVEL)
    let noV2Paste = 0;
    const api34NoV2 = {
      resolveActiveSerial: async () => 'sdk-34-nov2',
      invalidateHierarchyCache: () => {},
      getSdkVersion: async () => 34,
      executeShell: async (_s: string, cmd: string) => {
        if (cmd === 'input keyevent 279') noV2Paste++;
        if (cmd.startsWith('sha256sum ')) return `${expectedCleanSha}  ${expectedCleanPath}\n`;
        return '';
      },
      executeShellWithStdinResult: async () => {
        throw new Error(SHELL_V2_UNAVAILABLE_MESSAGE);
      },
    } as unknown as AdbBridge;
    await assert.rejects(
      new TouchEngine(api34NoV2).inputText('Boundary-বাংলা-nov2', { verifyDelivery: false, dismissKeyboard: false }),
      (err: unknown) =>
        err instanceof TextInputError &&
        err.code === 'CLIPBOARD_HELPER_FAILED' &&
        err.clipboardCleanup === 'UNSUPPORTED' &&
        err.clipboardCleanupDetail?.reason === 'SHELL_V2_UNAVAILABLE'
    );
    assert.equal(noV2Paste, 0);

    // 3-5. API < 34, API > 34, and unknown API level: fail closed BEFORE DEX deploy, clipboard write, or paste
    const rejectedCases: Array<{ label: string; sdk: number | undefined }> = [
      { label: 'api-26', sdk: 26 },
      { label: 'api-33', sdk: 33 },
      { label: 'api-35', sdk: 35 },
      { label: 'api-36', sdk: 36 },
      { label: 'api-unknown', sdk: undefined },
    ];
    for (const tc of rejectedCases) {
      let deployOrPasteCalls = 0;
      let stdinCalls = 0;
      const rejectedBridge = {
        resolveActiveSerial: async () => tc.label,
        invalidateHierarchyCache: () => {},
        getSdkVersion: async () => tc.sdk,
        executeShell: async () => { deployOrPasteCalls++; throw new Error('must not deploy DEX or paste'); },
        executeShellWithStdinResult: async () => { stdinCalls++; throw new Error('must not invoke clipboard helper'); },
      } as unknown as AdbBridge;

      await assert.rejects(
        new TouchEngine(rejectedBridge).inputText('Boundary-বাংলা-reject', {
          verifyDelivery: false,
          dismissKeyboard: false,
        }),
        (err: unknown) =>
          err instanceof TextInputError &&
          err.code === 'CLIPBOARD_HELPER_FAILED' &&
          err.clipboardCleanup === 'UNSUPPORTED' &&
          err.clipboardCleanupDetail?.reason === 'UNSUPPORTED_API_LEVEL' &&
          !err.message.includes('Boundary-বাংলা-reject'),
        `expected ${tc.label} to fail closed with UNSUPPORTED_API_LEVEL`
      );
      const clearDetail = await ClipboardHelper.clearClipboardWithDetail(
        rejectedBridge,
        tc.label,
        ClipboardHelper.generateNonce()
      );
      assert.deepEqual(clearDetail, { status: 'UNSUPPORTED', reason: 'UNSUPPORTED_API_LEVEL' });
      assert.equal(deployOrPasteCalls, 0, `${tc.label}: zero DEX deploy or paste events allowed`);
      assert.equal(stdinCalls, 0, `${tc.label}: zero clipboard stdin writes allowed`);
    }
    assert.equal(legacyCalls, 0, 'unsupported API levels must never silently fall back to legacyEmbedded');

    // 5b. Internal programmatic explicit opt-out (useCleanRoomClipboard: false) remains available
    //     without API 34 gating; unreachable from MCP because tool schemas reject unknown properties.
    for (const optOutSdk of [33, undefined] as const) {
      let optOutLegacyCalls = 0;
      ClipboardHelper.setClipboard = async () => { optOutLegacyCalls++; return true; };
      const optOutBridge = {
        resolveActiveSerial: async () => `optout-${optOutSdk ?? 'unknown'}`,
        invalidateHierarchyCache: () => {},
        getSdkVersion: async () => optOutSdk,
        executeShell: async () => '',
        executeShellWithStdinResult: async () => { throw new Error('opt-out must not use clean-room stdin'); },
      } as unknown as AdbBridge;
      const optOutRes = await new TouchEngine(optOutBridge).inputText('OptOut-বাংলা-legacy', {
        verifyDelivery: false,
        dismissKeyboard: false,
        useCleanRoomClipboard: false,
      });
      assert.equal(optOutRes.success, true);
      assert.equal(optOutLegacyCalls, 1, `explicit programmatic opt-out must route to legacy for SDK=${optOutSdk}`);
    }
    ClipboardHelper.setClipboard = async () => { legacyCalls++; return true; };

    // 6. AdbBridge.getSdkVersion() strict parsing, caching valid positive int only, non-positive timeout guard
    const probeBridge = new AdbBridge({ adbPath: '__DISABLED__', defaultTimeoutMs: 5000 });
    let calls = 0;
    const responses = ['', 'unknown', '0', '-5', '34\n'];
    probeBridge.executeShell = async (_s, cmd) => {
      assert.equal(cmd, 'getprop ro.build.version.sdk');
      return responses[calls++] ?? '34\n';
    };
    assert.equal(await probeBridge.getSdkVersion('sdk-parse'), undefined);
    assert.equal(await probeBridge.getSdkVersion('sdk-parse'), undefined);
    assert.equal(await probeBridge.getSdkVersion('sdk-parse'), undefined);
    assert.equal(await probeBridge.getSdkVersion('sdk-parse'), undefined);
    assert.equal(await probeBridge.getSdkVersion('sdk-parse'), 34);
    assert.equal(calls, 5, 'invalid/empty API outputs must not be cached');
    assert.equal(await probeBridge.getSdkVersion('sdk-parse'), 34);
    assert.equal(calls, 5, 'valid positive API integer must be cached');
    assert.equal(await probeBridge.getSdkVersion('sdk-parse', { timeoutMs: 0 }), 34, 'cached fast path skips timeout probe');
    await assert.rejects(
      probeBridge.getSdkVersion('sdk-uncached-zero', { timeoutMs: 0 }),
      /^Error: ADB command timed out after 0ms \[sensitive payload omitted\]$/
    );
    assert.equal(calls, 5, 'non-positive timeout must reject before spawning getprop probe');
  } finally {
    ClipboardHelper.setClipboard = origLegacySet;
    ClipboardHelper.clearDeploymentCache();
  }
});
