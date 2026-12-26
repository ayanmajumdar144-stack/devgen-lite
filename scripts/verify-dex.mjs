import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'android-helpers', 'dex-manifest.json');

/**
 * Verifies embedded helper DEX Base64 payloads against android-helpers/dex-manifest.json
 * without requiring a local JDK or Android SDK.
 * Legacy no-source helpers are skipped only if their wrapper file is absent; whenever a
 * wrapper payload exists, its DEX version, byte size, and SHA-256 must match exactly.
 */
export function verifyEmbeddedDexManifest(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const manifestPath = options.manifestPath ?? MANIFEST_PATH;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entries = Object.entries(manifest.helpers ?? {});
  if (entries.length === 0) {
    throw new Error('dex-manifest.json declares no helpers.');
  }

  const results = [];
  for (const [name, helper] of entries) {
    const active = helper.activeTarget === 'cleanRoom' ? helper.cleanRoom : helper.legacyEmbedded;
    if (!active || !active.sha256 || !active.byteSize || !active.dexVersion) {
      throw new Error(`Manifest target "${helper.activeTarget}" for ${name} is incomplete.`);
    }

    const wrapperPath = path.join(rootDir, helper.tsWrapper);
    if (!fs.existsSync(wrapperPath)) {
      if (active.status === 'pinned_legacy_no_source') {
        console.log(`DEX manifest skipped: ${name} [${helper.activeTarget}] (wrapper payload unavailable)`);
        results.push({ name, status: 'skipped_unavailable' });
        continue;
      }
      throw new Error(`Missing wrapper file for ${name}: ${helper.tsWrapper}`);
    }

    const source = fs.readFileSync(wrapperPath, 'utf8');
    const regex = new RegExp(`const\\s+${helper.base64Constant}\\s*=\\s*\\r?\\n?\\s*'([^']+)'`);
    const match = regex.exec(source);
    if (!match) {
      throw new Error(`Could not locate ${helper.base64Constant} in ${helper.tsWrapper}`);
    }

    const bytes = Buffer.from(match[1], 'base64');
    const magic = bytes.subarray(0, 8).toString('ascii');
    if (!/^dex\n\d{3}\0$/.test(magic)) {
      throw new Error(`Invalid DEX magic in ${name}: ${JSON.stringify(magic)}`);
    }
    const dexVersion = magic.slice(4, 7);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

    if (sha256 !== active.sha256 || bytes.length !== active.byteSize || dexVersion !== active.dexVersion) {
      throw new Error(
        `DEX manifest mismatch for ${name} (${helper.activeTarget}): ` +
        `got version=${dexVersion} bytes=${bytes.length} sha256=${sha256}, ` +
        `expected version=${active.dexVersion} bytes=${active.byteSize} sha256=${active.sha256}`
      );
    }

    console.log(
      `DEX manifest verified: ${name} [${helper.activeTarget}] (DEX ${dexVersion}, ${bytes.length} B, sha256=${sha256})`
    );
    results.push({ name, status: 'verified', dexVersion, byteSize: bytes.length, sha256 });
  }
  return results;
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  verifyEmbeddedDexManifest();
}
