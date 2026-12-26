import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { assertTestRequestAllowed } from './mcp-test-policy.js';
import { INTERACTION_SMOKE_REQUESTS, OBSERVATION_SMOKE_REQUESTS, type SmokeRequest } from './mcp-smoke-plan.js';

const EXPECTED_TOOLS = [
  'devgen_lite_capture_motion_reel',
  'devgen_lite_capture_screen',
  'devgen_lite_dispatch_gesture',
  'devgen_lite_extract_motion_physics',
  'devgen_lite_get_app_telemetry',
  'devgen_lite_inspect_screen',
  'devgen_lite_wait_for_change',
];

async function main(): Promise<void> {
  const protocolOnly = process.argv.includes('--protocol-only');
  const interactionsEnabled = !protocolOnly &&
    (process.argv.includes('--interactions') || process.env.DEVGEN_LITE_TEST_INTERACTIONS === '1' || process.env.DEVGEN_TEST_INTERACTIONS === '1');
  const requestedPackage = process.argv.slice(2).find(arg => !arg.startsWith('--')) || process.env.DEVGEN_LITE_TEST_APP || process.env.DEVGEN_TEST_APP;
  // The SDK forwards only a fixed allowlist of variables, so the configuration documented in
  // .env.example (ADB_PATH, DEVGEN_FRICTION_LOG_DIR, DEVGEN_SLOW_TOOL_MS) would never reach the
  // server. Forward this process's environment so the harness can exercise documented settings.
  const inheritedEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) inheritedEnv[key] = value;
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL(import.meta.url.endsWith('.ts')
      ? '../../dist/mcp/index.js' : '../mcp/index.js', import.meta.url))],
    stderr: 'inherit',
    env: inheritedEnv,
  });
  const client = new Client({ name: 'devgen-lite-smoke-client', version: '1.0.0' });
  const options = { timeout: 30000 };

  try {
    await client.connect(transport, options);
    const expectedManifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    const serverInfo = client.getServerVersion();
    assert.equal(serverInfo?.name, 'devgen-lite-mcp-server', 'Server handshake name must match.');
    assert.equal(
      serverInfo?.version,
      expectedManifest.version,
      'Server handshake version must match package.json.'
    );
    const tools = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, options);
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    assert.deepEqual(tools.map(tool => tool.name).sort(), [...EXPECTED_TOOLS].sort(),
      'tools/list must match the pinned 7-tool catalogue without duplicates.');
    console.log(`Handshake (${serverInfo.name}@${serverInfo.version}) and exact 7-tool catalogue verified.`);
    if (protocolOnly) {
      console.log('Protocol-only verification passed. No tools/call requests were sent.');
      return;
    }

    async function call(request: SmokeRequest, extra: Record<string, unknown> = {}) {
      const params = { name: request.name, arguments: { ...request.arguments, ...extra } };
      assertTestRequestAllowed('tools/call', params, protocolOnly, interactionsEnabled);
      const result = await client.callTool(params, undefined, options);
      assert.notEqual(result.isError, true, `${request.name} returned a tool error.`);
      assert.ok(Array.isArray(result.content) && result.content.length > 0,
        `${request.name} returned no content.`);
      return result;
    }

    const initial = await call({ name: 'devgen_lite_inspect_screen', arguments: {} });
    const identity = initial.structuredContent as {
      deviceSerial?: string;
      identity?: { consistent?: boolean; packageName?: string; treePackage?: string };
    } | undefined;
    const serial = identity?.deviceSerial;
    const targetPackage = requestedPackage || identity?.identity?.packageName;
    assert.ok(serial && targetPackage, 'Live device and package identity must be available.');

    function assertIdentity(result: typeof initial): void {
      const evidence = result.structuredContent as typeof identity;
      assert.ok(evidence?.identity?.consistent && evidence.identity.packageName === targetPackage &&
        evidence.identity.treePackage === targetPackage && evidence.deviceSerial === serial,
      'Live device/package identity is inconsistent or drifted; stopping the smoke run.');
    }
    assertIdentity(initial);
    console.log(`Mode: ${interactionsEnabled ? 'explicit interactions' : 'no-touch observations; device reads remain in observation mode'}`);
    let completed = 0;
    for (const request of OBSERVATION_SMOKE_REQUESTS) {
      assertIdentity(await call({ name: 'devgen_lite_inspect_screen', arguments: { serial } }));
      const result = await call(request, { serial });
      if (request.name === 'devgen_lite_inspect_screen') assertIdentity(result);
      assertIdentity(await call({ name: 'devgen_lite_inspect_screen', arguments: { serial } }));
      completed++;
      console.log(`Observed response: ${request.name}`);
    }
    if (interactionsEnabled) {
      for (const request of INTERACTION_SMOKE_REQUESTS) {
        assertIdentity(await call({ name: 'devgen_lite_inspect_screen', arguments: { serial } }));
        await call(request, { serial });
        assertIdentity(await call({ name: 'devgen_lite_inspect_screen', arguments: { serial } }));
        completed++;
        console.log(`Dispatched and re-observed identity: ${request.name}`);
      }
    }
    console.log(`Bounded smoke run completed: ${completed} requests. Not full tool coverage or intended-outcome verification.`);
  } finally {
    await client.close();
    await transport.close();
  }
}

main().catch(error => {
  console.error('MCP smoke validation failed:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});