/**
 * Lightweight zero-dependency privacy and secret scanner for DevGen Lite.
 *
 * Scans tracked/source files (excluding node_modules, dist, .git, and .devgen) for
 * high-confidence credential patterns, private connection strings, internal IDE paths,
 * and non-placeholder local home-directory paths. Never prints matched secret values.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const EXCLUDED_PREFIXES = ['node_modules/', 'dist/', '.git/', '.devgen/'];
const SELF_FILE = 'scripts/check-privacy.mjs';

const RULES = [
  {
    id: 'CLOUD_OR_API_TOKEN',
    regex: /\b(?:AIza[0-9A-Za-z\-_]{30,}|ghp_[0-9A-Za-z]{20,}|gho_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,}|sk-[0-9A-Za-z]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,})\b/,
  },
  {
    id: 'PRIVATE_KEY_HEADER',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/,
  },
  {
    id: 'SECRET_CONNECTION_STRING',
    regex: /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqp):\/\/[^\s"'`]+/i,
  },
  {
    id: 'WEBHOOK_URL',
    regex: /\bhttps?:\/\/(?:hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks)\/[^\s"'`]+/i,
  },
  {
    id: 'WINDOWS_USER_PATH',
    // Allow generic placeholders such as C:\Users\<username>\...
    regex: /[A-Za-z]:\\Users\\(?!<[^>]+>|username\b|user\b|example\b)[A-Za-z0-9._-]+/i,
  },
  {
    id: 'UNIX_HOME_PATH',
    // Allow generic placeholders such as /Users/<username>/... or /home/runner/... (GitHub Actions)
    regex: /(?:\/Users\/|\/home\/)(?!<[^>]+>|username\b|user\b|example\b|runner\b)[A-Za-z0-9._-]+\//,
  },
  {
    id: 'INTERNAL_IDE_PATH',
    regex: /\.gemini\/antigravity\b/i,
  },
];

function collectFiles() {
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      encoding: 'utf8',
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((rel) => rel && rel !== SELF_FILE && !EXCLUDED_PREFIXES.some((p) => rel.startsWith(p)))
      .filter((rel) => fs.existsSync(rel) && fs.statSync(rel).isFile());
  } catch {
    // Fallback if run outside a git repository
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        const rel = path.relative(process.cwd(), full).replace(/\\/g, '/');
        if (EXCLUDED_PREFIXES.some((p) => rel.startsWith(p) || rel + '/' === p)) continue;
        if (entry.isDirectory()) walk(full);
        else if (rel !== SELF_FILE) files.push(rel);
      }
    };
    walk(process.cwd());
    return files;
  }
}

const findings = [];
for (const file of collectFiles()) {
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of RULES) {
      if (rule.regex.test(line)) {
        findings.push(`${file}:${i + 1} [${rule.id}]`);
      }
    }
  }
}

if (findings.length > 0) {
  console.error('Privacy / secret scan failed (matched values intentionally redacted):');
  for (const finding of findings) {
    console.error(`  - ${finding}`);
  }
  process.exit(1);
}

console.log(`Privacy / secret scan passed (${collectFiles().length} files checked, 0 findings).`);
