#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DevGenLiteMcpServer } from './server.js';

export async function runServer(): Promise<void> {
  const mcp = new DevGenLiteMcpServer();
  await mcp.start();
}

// Guard: Only start the Stdio server when this file is executed directly as the CLI entrypoint.
// Prevents hanging the process when imported by other scripts or diagnostic runners.
const isDirectExecution =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isDirectExecution) {
  runServer().catch((err) => {
    console.error('Fatal MCP Server error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
