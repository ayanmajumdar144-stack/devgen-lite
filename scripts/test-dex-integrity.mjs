import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyCleanRoomManifest } from '../android-helpers/build.mjs';
import { verifyEmbeddedDexManifest, verifyProductionTargetConsistency } from './verify-dex.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'android-helpers', 'dex-manifest.json');

test('verifyCleanRoomManifest passes for matching sha256, byteSize, and dexVersion while status is promoted_android14_shell_v2_fail_closed', () => {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const cleanRoom = manifest.helpers.DevGenClip.cleanRoom;
  assert.equal(cleanRoom.status, 'promoted_android14_shell_v2_fail_closed');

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

test('verifyEmbeddedDexManifest validates legacy helpers, promoted cleanRoom DEX 038, and production target consistency', () => {
  const results = verifyEmbeddedDexManifest();
  const byKey = new Map(results.map((entry) => [`${entry.name}:${entry.target}`, entry]));
  assert.deepEqual(byKey.get('DevGenClip:cleanRoom'), {
    name: 'DevGenClip',
    target: 'cleanRoom',
    status: 'verified',
    dexVersion: '038',
    byteSize: 8556,
    sha256: 'a421045dd0a8ab2e13f11eb6c31c4bff066e2add5d49b4b25594acbbd41cd231',
  });
  assert.deepEqual(byKey.get('DevGenInspect:legacyEmbedded'), {
    name: 'DevGenInspect',
    target: 'legacyEmbedded',
    status: 'verified',
    dexVersion: '035',
    byteSize: 5832,
    sha256: 'a79147b2a7a71a95951d09f1950af429fdb7ee4041d2b31b89bded80a2886453',
  });
  assert.deepEqual(byKey.get('DevGenPinch:legacyEmbedded'), {
    name: 'DevGenPinch',
    target: 'legacyEmbedded',
    status: 'verified',
    dexVersion: '035',
    byteSize: 4268,
    sha256: 'ecef011d7a31be8c27326b043163b0ab1707eb93cea9b5e34c3710a8f9650a3a',
  });

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  assert.equal(manifest.helpers.DevGenClip.activeTarget, 'cleanRoom');
  assert.equal(manifest.helpers.DevGenClip.cleanRoom.tsWrapper, 'src/touch/clean-room-clip-dex.ts');
  assert.equal(manifest.helpers.DevGenClip.cleanRoom.base64Constant, 'CLEAN_ROOM_CLIP_DEX_BASE64');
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

    const skipped = verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false });
    assert.deepEqual(skipped, [{ name: 'MissingLegacy', target: 'legacyEmbedded', status: 'skipped_unavailable' }]);

    const wrapperPath = path.join(tempRoot, 'src', 'touch', 'missing-helper.ts');
    fs.mkdirSync(path.dirname(wrapperPath), { recursive: true });
    const tamperedB64 = Buffer.from('dex\n035\0tamper-payload', 'ascii').toString('base64');
    fs.writeFileSync(wrapperPath, `const DEVGEN_LITE_MISSING_DEX_BASE64 = '${tamperedB64}';\n`, 'utf8');

    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /DEX manifest mismatch for MissingLegacy/
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('verifyEmbeddedDexManifest rejects missing, corrupted, non-canonical, wrong-version, and legacy-identical clean-room payloads', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-verify-clean-'));
  try {
    const legacyBuf = Buffer.from('dex\n035\0legacy-bytes', 'ascii');
    const legacySha = crypto.createHash('sha256').update(legacyBuf).digest('hex');
    const cleanBuf = Buffer.from('dex\n038\0clean-bytes!', 'ascii');
    const cleanSha = crypto.createHash('sha256').update(cleanBuf).digest('hex');

    const touchDir = path.join(tempRoot, 'src', 'touch');
    fs.mkdirSync(touchDir, { recursive: true });
    fs.writeFileSync(
      path.join(touchDir, 'clipboard-helper.ts'),
      `const DEVGEN_LITE_CLIP_DEX_BASE64 = '${legacyBuf.toString('base64')}';\n`,
      'utf8'
    );
    const manifestPath = path.join(tempRoot, 'dex-manifest.json');
    const writeManifest = (cleanExpected = { dexVersion: '038', byteSize: cleanBuf.length, sha256: cleanSha }) => {
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          schemaVersion: 1,
          helpers: {
            DevGenClip: {
              tsWrapper: 'src/touch/clipboard-helper.ts',
              base64Constant: 'DEVGEN_LITE_CLIP_DEX_BASE64',
              activeTarget: 'legacyEmbedded',
              legacyEmbedded: { dexVersion: '035', byteSize: legacyBuf.length, sha256: legacySha },
              cleanRoom: {
                status: 'ci_reproducible_pending_device_validation',
                tsWrapper: 'src/touch/clean-room-clip-dex.ts',
                base64Constant: 'CLEAN_ROOM_CLIP_DEX_BASE64',
                ...cleanExpected,
              },
            },
          },
        }),
        'utf8'
      );
    };
    const cleanFile = path.join(touchDir, 'clean-room-clip-dex.ts');

    // Missing clean-room file fails closed
    writeManifest();
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /Missing wrapper file for DevGenClip \(cleanRoom\)/
    );

    // Missing constant fails
    fs.writeFileSync(cleanFile, 'export const OTHER = "x";\n', 'utf8');
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /Could not locate CLEAN_ROOM_CLIP_DEX_BASE64/
    );

    // Non-canonical Base64 fails
    fs.writeFileSync(cleanFile, `export const CLEAN_ROOM_CLIP_DEX_BASE64 = 'bad b64!';\n`, 'utf8');
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /Invalid or non-canonical Base64/
    );

    // Invalid magic / wrong version fails
    const badMagic = Buffer.from('notdex00\0body', 'ascii').toString('base64');
    fs.writeFileSync(cleanFile, `export const CLEAN_ROOM_CLIP_DEX_BASE64 = '${badMagic}';\n`, 'utf8');
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /Invalid DEX magic/
    );

    // Truncated / altered payload fails
    const truncated = cleanBuf.subarray(0, cleanBuf.length - 1).toString('base64');
    fs.writeFileSync(cleanFile, `export const CLEAN_ROOM_CLIP_DEX_BASE64 = '${truncated}';\n`, 'utf8');
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /DEX manifest mismatch for DevGenClip \(cleanRoom\)/
    );

    // Clean-room payload identical to legacy fails
    writeManifest({ dexVersion: '035', byteSize: legacyBuf.length, sha256: legacySha });
    fs.writeFileSync(cleanFile, `export const CLEAN_ROOM_CLIP_DEX_BASE64 = '${legacyBuf.toString('base64')}';\n`, 'utf8');
    assert.throws(
      () => verifyEmbeddedDexManifest({ rootDir: tempRoot, manifestPath, checkConsistency: false }),
      /must not equal the legacyEmbedded payload/
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('verifyProductionTargetConsistency rejects drift between manifest activeTarget and production config', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-verify-target-'));
  try {
    const touchDir = path.join(tempRoot, 'src', 'touch');
    fs.mkdirSync(touchDir, { recursive: true });
    const wrapperFile = path.join(touchDir, 'clipboard-helper.ts');
    const makeManifest = (activeTarget) => ({
      helpers: { DevGenClip: { tsWrapper: 'src/touch/clipboard-helper.ts', activeTarget } },
    });

    // legacyEmbedded with empty allowlist + legacyDeployer passes
    fs.writeFileSync(
      wrapperFile,
      `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze([]);\nclass ClipboardHelper { static async setClipboard() { await ensureDeployerSafe(legacyDeployer, b, s); } }\n`,
      'utf8'
    );
    assert.deepEqual(verifyProductionTargetConsistency(tempRoot, makeManifest('legacyEmbedded')), {
      activeTarget: 'legacyEmbedded',
      allowlistEmpty: true,
    });

    // activeTarget=cleanRoom with empty allowlist fails
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, makeManifest('cleanRoom')),
      /activeTarget is "cleanRoom" but TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST is empty/
    );

    // activeTarget=legacyEmbedded with non-empty allowlist fails
    fs.writeFileSync(
      wrapperFile,
      `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze(['${'a'.repeat(64)}']);\nclass ClipboardHelper { static async setClipboard() { await ensureDeployerSafe(legacyDeployer, b, s); } }\n`,
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, makeManifest('legacyEmbedded')),
      /activeTarget is "legacyEmbedded" but TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST is non-empty/
    );

    // activeTarget=legacyEmbedded without legacyDeployer fails
    fs.writeFileSync(
      wrapperFile,
      `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze([]);\nclass ClipboardHelper { static async setClipboard() { return false; } }\n`,
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, makeManifest('legacyEmbedded')),
      /does not use legacyDeployer/
    );

    // ACTIVE_CLIP_TARGET drifting from manifest activeTarget fails
    fs.writeFileSync(
      wrapperFile,
      `const ACTIVE_CLIP_TARGET: 'legacyEmbedded' | 'cleanRoom' = 'cleanRoom';\nconst TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze([]);\nclass ClipboardHelper { static async setClipboard() { await ensureDeployerSafe(legacyDeployer, b, s); } }\n`,
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, makeManifest('legacyEmbedded')),
      /ACTIVE_CLIP_TARGET is "cleanRoom" but manifest activeTarget is "legacyEmbedded"/
    );

    // Clean-room strict policy checks
    const cleanSha = 'b'.repeat(64);
    const legacySha = 'c'.repeat(64);
    const cleanManifest = (activeTarget = 'cleanRoom') => ({
      helpers: {
        DevGenClip: {
          tsWrapper: 'src/touch/clipboard-helper.ts',
          activeTarget,
          legacyEmbedded: { sha256: legacySha },
          cleanRoom: { sha256: cleanSha },
        },
      },
    });
    const deviceDir = path.join(tempRoot, 'src', 'device');
    fs.mkdirSync(deviceDir, { recursive: true });
    const engineFile = path.join(touchDir, 'touch-engine.ts');
    const bridgeFile = path.join(deviceDir, 'adb-bridge.ts');
    const validEngine = [
      'const cleanRoomTargetActive = ClipboardHelper.isCleanRoomTargetActive();',
      'try {',
      '  setOk = await ClipboardHelper.setClipboardWithStdin();',
      '} catch (err) {',
      "  if (err.code === 'UNSUPPORTED_API_LEVEL') { const d = { reason: 'UNSUPPORTED_API_LEVEL' }; throw new TextInputError('CLIPBOARD_HELPER_FAILED', err.message); }",
      "  if (err.message === SHELL_V2_UNAVAILABLE_MESSAGE) { const d = { reason: 'SHELL_V2_UNAVAILABLE' }; throw new TextInputError('CLIPBOARD_HELPER_FAILED', err.message); }",
      '      }',
      '      if (setOk) {}',
    ].join('\n');
    const validBridge =
      'export const CLEAN_ROOM_SUPPORTED_SDK_LEVELS: readonly number[] = Object.freeze([34]);\n' +
      'if (!hasShellV2) { throw new Error(SHELL_V2_UNAVAILABLE_MESSAGE); }\n';
    const writeCleanWrapper = (entries, setBody, clearBody) => {
      const defaultSetBody = 'await assertSupportedCleanRoomSdk(bridge, serial, options); await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions);';
      const defaultClearBody = 'await assertSupportedCleanRoomSdk(bridge, serial, options); await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions);';
      fs.writeFileSync(
        wrapperFile,
        `const ACTIVE_CLIP_TARGET: 'legacyEmbedded' | 'cleanRoom' = 'cleanRoom';\n` +
        `const TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST: readonly string[] = Object.freeze([${entries}]);\n` +
        `async function setClipboardWithStdinWithAllowlist() { ${setBody ?? defaultSetBody} }\n` +
        `async function clearClipboardDetailWithAllowlist() { ${clearBody ?? defaultClearBody} }\n` +
        `class ClipboardHelper { static async setClipboard() { await ensureDeployerSafe(legacyDeployer, b, s); } }\n`,
        'utf8'
      );
    };
    fs.writeFileSync(engineFile, validEngine, 'utf8');
    fs.writeFileSync(bridgeFile, validBridge, 'utf8');

    // Valid promoted cleanRoom config passes
    writeCleanWrapper(`'${cleanSha}'`);
    assert.deepEqual(verifyProductionTargetConsistency(tempRoot, cleanManifest()), {
      activeTarget: 'cleanRoom',
      allowlistEmpty: false,
      allowlistCount: 1,
    });

    // Wrong allowlist hash fails
    writeCleanWrapper(`'${'d'.repeat(64)}'`);
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /must contain exactly/
    );

    // Extra allowlist hash fails
    writeCleanWrapper(`'${cleanSha}', '${'d'.repeat(64)}'`);
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /must contain exactly/
    );

    // Legacy hash in clean-room allowlist fails
    writeCleanWrapper(`'${legacySha}'`);
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /must never contain the legacyEmbedded SHA-256/
    );

    // Non-hex / wildcard entry fails
    writeCleanWrapper(`'*'`);
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /Invalid TRUSTED_CLEAN_ROOM_CLIP_ALLOWLIST entry/
    );

    // Malformed empty allowlist entries fail closed
    for (const malformed of [',', ',,', `'${cleanSha}',,`, `'${cleanSha}', , '${cleanSha}'`, `, '${cleanSha}'`]) {
      writeCleanWrapper(malformed);
      assert.throws(
        () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
        /malformed empty entry/,
        `expected malformed allowlist [${malformed}] to be rejected`
      );
    }

    // Single trailing comma after valid SHA-256 passes
    writeCleanWrapper(`'${cleanSha}',`);
    assert.deepEqual(verifyProductionTargetConsistency(tempRoot, cleanManifest()), {
      activeTarget: 'cleanRoom',
      allowlistEmpty: false,
      allowlistCount: 1,
    });

    // Widened or missing API-level boundary fails
    fs.writeFileSync(
      bridgeFile,
      validBridge.replace('[34]', '[33, 34]'),
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /CLEAN_ROOM_SUPPORTED_SDK_LEVELS/
    );
    fs.writeFileSync(bridgeFile, validBridge, 'utf8');

    // SDK check placed AFTER DEX deployment in SET path fails
    writeCleanWrapper(
      `'${cleanSha}'`,
      'await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions); await assertSupportedCleanRoomSdk(bridge, serial, options);'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /setClipboardWithStdinWithAllowlist\(\) must enforce assertSupportedCleanRoomSdk strictly before ensureDeployerSafe/
    );

    // Missing API-level check in CLEAR path fails
    writeCleanWrapper(
      `'${cleanSha}'`,
      undefined,
      'await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions);'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /clearClipboardDetailWithAllowlist\(\) must enforce assertSupportedCleanRoomSdk strictly before ensureDeployerSafe/
    );

    // API-level check placed AFTER DEX deployment in CLEAR path fails
    writeCleanWrapper(
      `'${cleanSha}'`,
      undefined,
      'await ensureDeployerSafe(targetDeployer, bridge, serial, dexOptions); await assertSupportedCleanRoomSdk(bridge, serial, options);'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /clearClipboardDetailWithAllowlist\(\) must enforce assertSupportedCleanRoomSdk strictly before ensureDeployerSafe/
    );
    writeCleanWrapper(`'${cleanSha}'`);

    // Missing UNSUPPORTED_API_LEVEL handling in TouchEngine fails
    fs.writeFileSync(
      engineFile,
      validEngine.replace("err.code === 'UNSUPPORTED_API_LEVEL'", "false"),
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /UNSUPPORTED_API_LEVEL/
    );

    // Missing isCleanRoomTargetActive routing fails
    writeCleanWrapper(`'${cleanSha}'`);
    fs.writeFileSync(engineFile, validEngine.replace('ClipboardHelper.isCleanRoomTargetActive()', 'true'), 'utf8');
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /isCleanRoomTargetActive/
    );

    // Silent legacy fallback inside clean-room catch fails
    fs.writeFileSync(
      engineFile,
      validEngine.replace(
        "if (err.message === SHELL_V2_UNAVAILABLE_MESSAGE)",
        "ClipboardHelper.setClipboard(b, t, s); if (err.message === SHELL_V2_UNAVAILABLE_MESSAGE)"
      ),
      'utf8'
    );
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /never silently fall back/
    );

    // Missing SHELL_V2_UNAVAILABLE throw in AdbBridge fails
    fs.writeFileSync(engineFile, validEngine, 'utf8');
    fs.writeFileSync(bridgeFile, 'if (!hasShellV2) { return { stdout: "", stderr: "", exitCode: 1 }; }\n', 'utf8');
    assert.throws(
      () => verifyProductionTargetConsistency(tempRoot, cleanManifest()),
      /SHELL_V2_UNAVAILABLE_MESSAGE/
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
