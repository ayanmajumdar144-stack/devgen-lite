import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyCleanRoomManifest } from '../android-helpers/build.mjs';
import { verifyEmbeddedDexManifest } from './verify-dex.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'android-helpers', 'dex-manifest.json');

test('verifyCleanRoomManifest passes for matching sha256, byteSize, and dexVersion while status is ci_reproducible_pending_device_validation', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const cleanRoom = manifest.helpers.DevGenClip.cleanRoom;
  assert.equal(cleanRoom.status, 'ci_reproducible_pending_device_validation');

  const result = verifyCleanRoomManifest(
    {
      dexVersion: cleanRoom.dexVersion,
      byteSize: cleanRoom.byteSize,
      sha256: cleanRoom.sha256,
    },
    cleanRoom
  );
  assert.deepEqual(result, { checked: true });
});

test('verifyCleanRoomManifest fails on modified DEX sha256 while status is ci_reproducible_pending_device_validation', () => {
  const expected = {
    status: 'ci_reproducible_pending_device_validation',
    dexVersion: '038',
    byteSize: 8556,
    sha256: 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
  };
  const modifiedSha = '0'.repeat(64);
  assert.throws(
    () => verifyCleanRoomManifest({ dexVersion: '038', byteSize: 8556, sha256: modifiedSha }, expected),
    /DEX manifest mismatch/
  );
});

test('verifyCleanRoomManifest fails on incorrect byteSize while status is ci_reproducible_pending_device_validation', () => {
  const expected = {
    status: 'ci_reproducible_pending_device_validation',
    dexVersion: '038',
    byteSize: 8556,
    sha256: 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
  };
  assert.throws(
    () => verifyCleanRoomManifest({ dexVersion: '038', byteSize: 8557, sha256: expected.sha256 }, expected),
    /DEX manifest mismatch/
  );
});

test('verifyCleanRoomManifest fails on dexVersion mismatch and malformed expected values', () => {
  const expected = {
    status: 'ci_reproducible_pending_device_validation',
    dexVersion: '038',
    byteSize: 8556,
    sha256: 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
  };
  assert.throws(
    () => verifyCleanRoomManifest({ dexVersion: '039', byteSize: 8556, sha256: expected.sha256 }, expected),
    /DEX manifest version mismatch/
  );
  assert.throws(
    () => verifyCleanRoomManifest(
      { dexVersion: '038', byteSize: 8556, sha256: expected.sha256 },
      { status: 'ci_reproducible_pending_device_validation', sha256: 'not-a-sha', byteSize: 8556 }
    ),
    /Invalid clean-room DEX manifest values/
  );
  assert.throws(
    () => verifyCleanRoomManifest(
      { dexVersion: '038', byteSize: 8556, sha256: expected.sha256 },
      { status: 'ci_reproducible_pending_device_validation', sha256: expected.sha256, byteSize: 0 }
    ),
    /Invalid clean-room DEX manifest values/
  );
});

test('verifyCleanRoomManifest skips only when expected sha256 or byteSize is absent', () => {
  const build = {
    dexVersion: '038',
    byteSize: 8556,
    sha256: 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
  };
  assert.deepEqual(
    verifyCleanRoomManifest(build, { status: 'pending_ci_reproducibility_build' }),
    { checked: false, reason: 'missing_expected_manifest_values' }
  );
  assert.deepEqual(
    verifyCleanRoomManifest(build, { status: 'pending', sha256: build.sha256 }),
    { checked: false, reason: 'missing_expected_manifest_values' }
  );
});

test('verifyEmbeddedDexManifest validates DevGenClip, DevGenInspect, and DevGenPinch legacy fingerprints', () => {
  const results = verifyEmbeddedDexManifest();
  const byName = new Map(results.map((entry) => [entry.name, entry]));
  assert.deepEqual(byName.get('DevGenClip'), {
    name: 'DevGenClip',
    status: 'verified',
    dexVersion: '035',
    byteSize: 2948,
    sha256: '9e2edecee32ec680b32fc437db083f04a2d450c689eed0d9d629e141b898fe40',
  });
  assert.deepEqual(byName.get('DevGenInspect'), {
    name: 'DevGenInspect',
    status: 'verified',
    dexVersion: '035',
    byteSize: 5832,
    sha256: 'a79147b2a7a71a95951d09f1950af429fdb7ee4041d2b31b89bded80a2886453',
  });
  assert.deepEqual(byName.get('DevGenPinch'), {
    name: 'DevGenPinch',
    status: 'verified',
    dexVersion: '035',
    byteSize: 4268,
    sha256: 'ecef011d7a31be8c27326b043163b0ab1707eb93cea9b5e34c3710a8f9650a3a',
  });

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.helpers.DevGenClip.activeTarget, 'legacyEmbedded');
  assert.equal(manifest.helpers.DevGenInspect.legacyEmbedded.status, 'pinned_legacy_no_source');
  assert.equal(manifest.helpers.DevGenInspect.legacyEmbedded.sourceAvailable, false);
  assert.equal(manifest.helpers.DevGenInspect.legacyEmbedded.usesHiddenApiExemptions, true);
  assert.equal(manifest.helpers.DevGenPinch.legacyEmbedded.status, 'pinned_legacy_no_source');
  assert.equal(manifest.helpers.DevGenPinch.legacyEmbedded.sourceAvailable, false);
  assert.equal(manifest.helpers.DevGenPinch.legacyEmbedded.usesHiddenApiExemptions, false);
});

test('verifyEmbeddedDexManifest skips unavailable pinned_legacy_no_source payload and rejects tampered payload', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-verify-dex-'));
  try {
    const fakeDex = Buffer.from('dex\n035\0sample-payload', 'ascii');
    const fakeSha = crypto.createHash('sha256').update(fakeDex).digest('hex');
    const manifestPath = path.join(tempRoot, 'dex-manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schemaVersion: 1,
        helpers: {
          MissingLegacy: {
            tsWrapper: 'src/touch/missing-helper.ts',
            base64Constant: 'DEVGEN_LITE_MISSING_DEX_BASE64',
            activeTarget: 'legacyEmbedded',
            legacyEmbedded: {
              status: 'pinned_legacy_no_source',
              dexVersion: '035',
              byteSize: fakeDex.length,
              sha256: fakeSha,
            },
          },
        },
      }),
      'utf8'
    );

    const skipped = verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath });
    assert.deepEqual(skipped, [{ name: 'MissingLegacy', status: 'skipped_unavailable' }]);

    const wrapperPath = path.join(tempRoot, 'src', 'touch', 'missing-helper.ts');
    fs.mkdirSync(path.dirname(wrapperPath), { recursive: true });
    const tamperedB64 = Buffer.from('dex\n035\0tamper-payload', 'ascii').toString('base64');
    fs.writeFileSync(wrapperPath, `const DEVGEN_LITE_MISSING_DEX_BASE64 = '${tamperedB64}';\n`, 'utf8');

    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath }),
      /DEX manifest mismatch for MissingLegacy/
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
