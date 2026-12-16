#!/usr/bin/env node
/**
 * Production dependency audit gate (§5.12).
 *
 * Runs `npm audit --omit=dev --audit-level=high --json` and fails on ANY high or critical
 * production dependency vulnerability except the single documented install-time-only transitive
 * (`tar` <= 8.0.1 under `@mapbox/node-pre-gyp` / `@confluentinc/kafka-javascript`), because:
 *   1. `tar@8` removed the stream `tar.extract()` API used by `@mapbox/node-pre-gyp@2.0.3`,
 *      breaking `npm ci` binary extraction in Linux containers if overridden to `tar@8`.
 *   2. Neither `tar` nor `@mapbox/node-pre-gyp` is imported at runtime, and every production
 *      Dockerfile removes them before copying `node_modules` into the distroless runtime stage.
 */

import { spawnSync } from 'node:child_process';

const INSTALL_TIME_ONLY_ALLOWLIST = new Set([
  'tar',
  '@mapbox/node-pre-gyp',
  '@confluentinc/kafka-javascript',
]);

const res = spawnSync(
  process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['audit', '--omit=dev', '--audit-level=high', '--json'],
  { encoding: 'utf8', shell: process.platform === 'win32' },
);

if (!res.stdout) {
  console.error('ERROR: npm audit produced no output', res.stderr);
  process.exit(1);
}

const report = JSON.parse(res.stdout);
if (report.error) {
  console.error('ERROR: npm audit failed:', report.error);
  process.exit(1);
}

const blocking = [];
const allowed = [];

for (const [pkg, vuln] of Object.entries(report.vulnerabilities ?? {})) {
  if (vuln.severity !== 'high' && vuln.severity !== 'critical') continue;
  const viaNames = (vuln.via ?? []).map((v) => (typeof v === 'string' ? v : v.name));
  const onlyTarChain =
    INSTALL_TIME_ONLY_ALLOWLIST.has(pkg) &&
    viaNames.every((name) => INSTALL_TIME_ONLY_ALLOWLIST.has(name));
  if (onlyTarChain) {
    allowed.push(`${pkg} (${vuln.severity}, install-time only)`);
  } else {
    blocking.push(`${pkg} (${vuln.severity}): via ${viaNames.join(', ')}`);
  }
}

if (allowed.length > 0) {
  console.log(
    `Allowed documented install-time-only advisories (stripped from runtime images): ${allowed.join('; ')}`,
  );
}

if (blocking.length > 0) {
  console.error('Blocking HIGH/CRITICAL production dependency vulnerabilities found:');
  for (const item of blocking) console.error(`  - ${item}`);
  process.exit(1);
}

console.log('Production dependency audit gate passed (0 blocking high/critical vulnerabilities).');
