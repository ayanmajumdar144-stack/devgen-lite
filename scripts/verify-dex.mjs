import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'android-helpers', 'dex-manifest.json');

/**
 * Verifies embedded helper DEX Base64 payloads against android-helpers/dex-manifest.json
 * without requiring a local JDK or Android SDK.
 */
function verifyEmbeddedDexManifest() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const entries = Object.entries(manifest.helpers ?? {});
  if (entries.length === 0) {
    throw new Error('dex-manifest.json declares no helpers.');
  }

  for (const [name, helper] of entries) {
    const wrapperPath = path.join(ROOT, helper.tsWrapper);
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

    const active = helper.activeTarget === 'cleanRoom' ? helper.cleanRoom : helper.legacyEmbedded;
    if (!active || !active.sha256 || !active.byteSize || !active.dexVersion) {
      throw new Error(`Manifest target "${helper.activeTarget}" for ${name} is incomplete.`);
    }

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
  }
}

verifyEmbeddedDexManifest();
