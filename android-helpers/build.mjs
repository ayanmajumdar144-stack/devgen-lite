import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const MANIFEST_PATH = path.join(ROOT, 'android-helpers', 'dex-manifest.json');
const JAVA_SOURCE = path.join(ROOT, 'android-helpers', 'src', 'devgen', 'DevGenClip.java');

function resolveSdkRoot() {
  const envSdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT;
  if (envSdk && fs.existsSync(envSdk)) return envSdk;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const winSdk = path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk');
    if (fs.existsSync(winSdk)) return winSdk;
  }
  throw new Error('Android SDK not found. Set ANDROID_HOME or ANDROID_SDK_ROOT.');
}

function collectClassFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectClassFiles(full));
    } else if (entry.name.endsWith('.class')) {
      results.push(full);
    }
  }
  return results.sort();
}

function runD8(d8Path, args) {
  if (process.platform === 'win32' && d8Path.endsWith('.bat')) {
    execFileSync('cmd.exe', ['/c', d8Path, ...args], { stdio: 'inherit' });
    return;
  }
  execFileSync(d8Path, args, { stdio: 'inherit' });
}

function compileOnce(manifest, outRoot) {
  const sdkRoot = resolveSdkRoot();
  const buildToolsDir = path.join(sdkRoot, 'build-tools', manifest.toolchain.buildTools);
  const androidJar = path.join(sdkRoot, 'platforms', manifest.toolchain.compileSdk, 'android.jar');
  const d8Name = process.platform === 'win32' ? 'd8.bat' : 'd8';
  const d8Path = path.join(buildToolsDir, d8Name);
  const javac = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'javac.exe' : 'javac') : 'javac';

  if (!fs.existsSync(androidJar)) throw new Error(`Missing compileSdk jar: ${androidJar}`);
  if (!fs.existsSync(d8Path)) throw new Error(`Missing d8 binary: ${d8Path}`);

  const versionProbe = spawnSync(javac, ['-version'], { encoding: 'utf8' });
  const versionOut = `${versionProbe.stdout ?? ''}${versionProbe.stderr ?? ''}`.trim();
  const versionMatch = /\bjavac\s+(\d+)(?:\.\d+)*/.exec(versionOut);
  const actualMajor = versionMatch ? Number(versionMatch[1]) : NaN;
  if (actualMajor !== manifest.toolchain.jdkMajor) {
    throw new Error(
      `JDK version mismatch: manifest requires JDK ${manifest.toolchain.jdkMajor} (${manifest.toolchain.jdkDistribution}), ` +
      `but "${javac}" reported "${versionOut || 'unknown'}". Set JAVA_HOME to JDK ${manifest.toolchain.jdkMajor}.`
    );
  }

  const classesDir = path.join(outRoot, 'classes');
  const dexDir = path.join(outRoot, 'dex');
  fs.mkdirSync(classesDir, { recursive: true });
  fs.mkdirSync(dexDir, { recursive: true });

  execFileSync(
    javac,
    [...manifest.toolchain.javacFlags, '-cp', androidJar, '-d', classesDir, JAVA_SOURCE],
    { stdio: 'inherit' }
  );

  const classFiles = collectClassFiles(classesDir);
  if (classFiles.length === 0) throw new Error('javac produced no .class files.');

  runD8(d8Path, [...manifest.toolchain.d8Flags, '--lib', androidJar, '--output', dexDir, ...classFiles]);

  const dexPath = path.join(dexDir, 'classes.dex');
  if (!fs.existsSync(dexPath)) throw new Error('d8 did not produce classes.dex.');

  const bytes = fs.readFileSync(dexPath);
  const magic = bytes.subarray(0, 8).toString('ascii');
  if (!/^dex\n\d{3}\0$/.test(magic)) {
    throw new Error(`Invalid DEX magic header: ${JSON.stringify(magic)}`);
  }
  const dexVersion = magic.slice(4, 7);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  return { dexPath, bytes, dexVersion, sha256, byteSize: bytes.length };
}

/**
 * Verifies a compiled clean-room DEX against expected manifest fields whenever both
 * expected `sha256` and `byteSize` are populated, regardless of `cleanRoom.status`.
 */
export function verifyCleanRoomManifest(build, expected) {
  if (!expected || expected.sha256 == null || expected.byteSize == null) {
    return { checked: false, reason: 'missing_expected_manifest_values' };
  }
  if (
    typeof expected.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(expected.sha256) ||
    !Number.isInteger(expected.byteSize) ||
    expected.byteSize <= 0
  ) {
    throw new Error(
      `Invalid clean-room DEX manifest values: sha256=${JSON.stringify(expected.sha256)}, byteSize=${JSON.stringify(expected.byteSize)}.`
    );
  }
  if (build.sha256 !== expected.sha256 || build.byteSize !== expected.byteSize) {
    throw new Error(
      `DEX manifest mismatch: built ${build.sha256} (${build.byteSize} B), expected ${expected.sha256} (${expected.byteSize} B).`
    );
  }
  if (expected.dexVersion !== undefined && build.dexVersion !== expected.dexVersion) {
    throw new Error(
      `DEX manifest version mismatch: built DEX ${build.dexVersion}, expected DEX ${expected.dexVersion}.`
    );
  }
  return { checked: true };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const checkReproducible = args.has('--check-reproducible');
  const outputFlagIdx = process.argv.indexOf('--out');
  let outCopyPath;
  if (outputFlagIdx !== -1) {
    const candidate = process.argv[outputFlagIdx + 1];
    if (!candidate || candidate.startsWith('--')) {
      throw new Error('Missing output file path after --out.');
    }
    outCopyPath = candidate;
  }

  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const workA = fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-clip-build-a-'));
  const workB = checkReproducible ? fs.mkdtempSync(path.join(os.tmpdir(), 'devgen-clip-build-b-')) : undefined;

  try {
    const buildA = compileOnce(manifest, workA);
    console.log(JSON.stringify({
      build: 'A',
      dexVersion: buildA.dexVersion,
      byteSize: buildA.byteSize,
      sha256: buildA.sha256,
    }));

    if (checkReproducible && workB) {
      const buildB = compileOnce(manifest, workB);
      console.log(JSON.stringify({
        build: 'B',
        dexVersion: buildB.dexVersion,
        byteSize: buildB.byteSize,
        sha256: buildB.sha256,
      }));
      if (buildA.sha256 !== buildB.sha256 || buildA.byteSize !== buildB.byteSize) {
        throw new Error('Non-reproducible DEX build: Build A and Build B digests differ.');
      }
      console.log('Reproducibility check passed: Build A and Build B are byte-for-byte identical.');
    }

    const manifestCheck = verifyCleanRoomManifest(buildA, manifest.helpers.DevGenClip.cleanRoom);
    if (manifestCheck.checked) {
      console.log('Manifest verification passed.');
    } else {
      console.log(`Manifest verification skipped: ${manifestCheck.reason}.`);
    }

    if (outCopyPath) {
      fs.mkdirSync(path.dirname(path.resolve(outCopyPath)), { recursive: true });
      fs.copyFileSync(buildA.dexPath, path.resolve(outCopyPath));
    }
  } finally {
    fs.rmSync(workA, { recursive: true, force: true });
    if (workB) fs.rmSync(workB, { recursive: true, force: true });
  }
}

const isMainModule =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMainModule) {
  main();
}
