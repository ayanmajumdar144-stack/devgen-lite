import { rmSync } from 'node:fs';

/**
 * Clears build output before compiling. tsc never removes the output of a source file that no longer
 * exists, so a purged module would otherwise keep shipping as a stale artefact in the published package.
 */
rmSync(new URL('../dist/', import.meta.url), { recursive: true, force: true });
