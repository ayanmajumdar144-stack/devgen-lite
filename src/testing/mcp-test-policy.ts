/** Test-client policy only; production MCP requests are not intercepted. */
export function assertTestRequestAllowed(
  method: string,
  params: unknown,
  protocolOnly: boolean,
  interactionsEnabled: boolean
): void {
  if (method !== 'tools/call') return;
  if (protocolOnly) throw new Error('Protocol-only tests must not invoke device tools.');
  if (interactionsEnabled) return;
  const name = typeof params === 'object' && params !== null && 'name' in params
    ? params.name : undefined;
  if (typeof name !== 'string' || !OBSERVATION_TOOLS.has(name)) {
    throw new Error(`No-touch test refuses non-allowlisted tool: ${String(name)}`);
  }
}

export const OBSERVATION_TOOLS = new Set([
  'devgen_lite_capture_screen', 'devgen_lite_get_app_telemetry', 'devgen_lite_wait_for_change',
  'devgen_lite_capture_motion_reel', 'devgen_lite_inspect_screen',
]);