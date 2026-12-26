import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'android-helpers', 'dex-manifest.json');
const CANONICAL_BASE64_REGEX = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const DEX_MAGIC_REGEX = /^dex\n\d{3}\0$/;
const ALLOWLIST_REGEX = /const\s+TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST(?:\s*:[^=]+)?\s*=\s*Object\.freeze\(\s*\[([^\]]*)\]\s*\)/;
const ACTIVE_TARGET_CONST_REGEX = /const\s+ACTIVE_CLIP_TARGET(?:\s*:[^=]+)?\s*=\s*'([^']+)'/;

function extractAndVerifyDexPayload({ rootDir, name, label, tsWrapper, base64Constant, expected, allowSkipIfMissing }) {
  if (!expected || !expected.sha256 || !expected.byteSize || !expected.dexVersion) {
    throw new Error(`Manifest target "${label}" for ${name} is incomplete.`);
  }

  const wrapperPath = path.join(rootDir, tsWrapper);
  if (!fs.existsSync(wrapperPath)) {
    if (allowSkipIfMissing) {
      console.log(`DEX manifest skipped: ${name} [${label}] (wrapper payload unavailable)`);
      return { name, target: label, status: 'skipped_unavailable' };
    }
    throw new Error(`Missing wrapper file for ${name} (${label}): ${tsWrapper}`);
  }

  const source = fs.readFileSync(wrapperPath, 'utf8');
  const regex = new RegExp(`const\\s+${base64Constant}\\s*=\\s*\\r?\\n?\\s*'([^']*)'`);
  const match = regex.exec(source);
  if (!match) {
    throw new Error(`Could not locate ${base64Constant} in ${tsWrapper}`);
  }

  const b64 = match[1];
  if (b64.length === 0 || !CANONICAL_BASE64_REGEX.test(b64)) {
    throw new Error(`Invalid or non-canonical Base64 payload for ${name} (${label}).`);
  }

  const bytes = Buffer.from(b64, 'base64');
  if (bytes.toString('base64') !== b64) {
    throw new Error(`Non-canonical Base64 padding bits in ${name} (${label}).`);
  }

  const magic = bytes.subarray(0, 8).toString('ascii');
  if (bytes.length < 8 || !DEX_MAGIC_REGEX.test(magic)) {
    throw new Error(`Invalid DEX magic in ${name} (${label}): ${JSON.stringify(magic)}`);
  }

  const dexVersion = magic.slice(4, 7);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  if (sha256 !== expected.sha256 || bytes.length !== expected.byteSize || dexVersion !== expected.dexVersion) {
    throw new Error(
      `DEX manifest mismatch for ${name} (${label}): ` +
      `got version=${dexVersion} bytes=${bytes.length} sha256=${sha256}, ` +
      `expected version=${expected.dexVersion} bytes=${expected.byteSize} sha256=${expected.sha256}`
    );
  }

  console.log(
    `DEX manifest verified: ${name} [${label}] (DEX ${dexVersion}, ${bytes.length} B, sha256=${sha256})`
  );
  return { name, target: label, status: 'verified', dexVersion, byteSize: bytes.length, sha256 };
}

/**
 * Verifies that DevGenClip's manifest `activeTarget` agrees with the static production
 * configuration in `src/touch/clipboard-helper.ts` (allowlist & legacy dispatch).
 */
export function verifyProductionTargetConsistency(rootDir, manifest) {
  const clip = manifest.helpers?.DevGenClip;
  if (!clip) {
    throw new Error('dex-manifest.json is missing helpers.DevGenClip.');
  }
  const wrapperPath = path.join(rootDir, clip.tsWrapper);
  if (!fs.existsSync(wrapperPath)) {
    throw new Error(`Missing production wrapper for target consistency check: ${clip.tsWrapper}`);
  }
  const source = fs.readFileSync(wrapperPath, 'utf8');
  const allowlistMatch = ALLOWLIST_REGEX.exec(source);
  if (!allowlistMatch) {
    throw new Error(`Could not locate frozen TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST in ${clip.tsWrapper}.`);
  }
  const allowlistBody = allowlistMatch[1].trim();
  const isAllowlistEmpty = allowlistBody.length === 0;
  const activeTargetConstMatch = ACTIVE_TARGET_CONST_REGEX.exec(source);
  if (activeTargetConstMatch && activeTargetConstMatch[1] !== clip.activeTarget) {
    throw new Error(
      `Production target mismatch: ACTIVE_CLIP_TARGET is "${activeTargetConstMatch[1]}" but manifest activeTarget is "${clip.activeTarget}".`
    );
  }
  const usesLegacySetClipboard = /static\s+async\s+setClipboard[\s\S]*?ensureDeployerSafe\(legacyDeployer/.test(source);

  if (clip.activeTarget === 'legacyEmbedded') {
    if (!isAllowlistEmpty) {
      throw new Error(
        'Production target mismatch: manifest activeTarget is "legacyEmbedded" but TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST is non-empty.'
      );
    }
    if (!usesLegacySetClipboard) {
      throw new Error(
        'Production target mismatch: manifest activeTarget is "legacyEmbedded" but ClipboardHelper.setClipboard does not use legacyDeployer.'
      );
    }
    return { activeTarget: 'legacyEmbedded', allowlistEmpty: true };
  }

  if (clip.activeTarget === 'cleanRoom') {
    if (isAllowlistEmpty) {
      throw new Error(
        'Production target mismatch: manifest activeTarget is "cleanRoom" but TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST is empty.'
      );
    }
    return { activeTarget: 'cleanRoom', allowlistEmpty: false };
  }

  throw new Error(`Unsupported manifest activeTarget for DevGenClip: ${JSON.stringify(clip.activeTarget)}`);
}

/**
 * Verifies embedded helper DEX Base64 payloads against android-helpers/dex-manifest.json
 * without requiring a local JDK or Android SDK.
 * - Verifies every helper's active target (skipping only absent `pinned_legacy_no_source` payloads).
 * - Independently verifies `cleanRoom` whenever it declares `tsWrapper` and `base64Constant`,
 *   ensuring it differs from `legacyEmbedded`.
 * - Verifies manifest `activeTarget` matches production configuration in `clipboard-helper.ts`.
 */
export function verifyEmbeddedDexManifest(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const manifestPath = options.manifestPath ?? MANIFEST_PATH;
  const checkConsistency = options.checkConsistency ?? true;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entries = Object.entries(manifest.helpers ?? {});
  if (entries.length === 0) {
    throw new Error('dex-manifest.json declares no helpers.');
  }

  const results = [];
  for (const [name, helper] of entries) {
    const activeLabel = helper.activeTarget === 'cleanRoom' ? 'cleanRoom' : 'legacyEmbedded';
    const active = activeLabel === 'cleanRoom' ? helper.cleanRoom : helper.legacyEmbedded;
    const activeResult = extractAndVerifyDexPayload({
      rootDir,
      name,
      label: activeLabel,
      tsWrapper: active?.tsWrapper ?? helper.tsWrapper,
      base64Constant: active?.base64Constant ?? helper.base64Constant,
      expected: active,
      allowSkipIfMissing: active?.status === 'pinned_legacy_no_source',
    });
    results.push(activeResult);

    // Independently verify inactive packaged clean-room payload whenever declared
    if (helper.cleanRoom?.tsWrapper && helper.cleanRoom?.base64Constant && activeLabel !== 'cleanRoom') {
      const cleanResult = extractAndVerifyDexPayload({
        rootDir,
        name,
        label: 'cleanRoom',
        tsWrapper: helper.cleanRoom.tsWrapper,
        base64Constant: helper.cleanRoom.base64Constant,
        expected: helper.cleanRoom,
        allowSkipIfMissing: false,
      });
      if (helper.legacyEmbedded?.sha256 && cleanResult.sha256 === helper.legacyEmbedded.sha256) {
        throw new Error(`Clean-room DEX payload for ${name} must not equal the legacyEmbedded payload.`);
      }
      results.push(cleanResult);
    }
  }

  if (checkConsistency) {
    const consistency = verifyProductionTargetConsistency(rootDir, manifest);
    console.log(
      `Production target consistency verified: activeTarget=${consistency.activeTarget} (allowlistEmpty=${consistency.allowlistEmpty})`
    );
  }

  return results;
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  verifyEmbeddedDexManifest();
}
