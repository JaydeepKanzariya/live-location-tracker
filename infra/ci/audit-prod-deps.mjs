#!/usr/bin/env node
/**
 * Production dependency audit gate (§5.12, S5).
 *
 * Runs `npm audit --omit=dev --audit-level=high --json` and fails on ANY high or critical
 * production dependency vulnerability except an explicit, review-dated set of GHSA IDs on
 * `tar` (install-time-only transitive under `@mapbox/node-pre-gyp` / `@confluentinc/kafka-javascript`):
 *   1. `tar@8` removed the stream `tar.extract()` API used by `@mapbox/node-pre-gyp@2.0.3`,
 *      breaking `npm ci` binary extraction in Linux containers if overridden to `tar@8`.
 *   2. Neither `tar` nor `@mapbox/node-pre-gyp` is imported at runtime, and every production
 *      Dockerfile removes them before copying `node_modules` into the distroless runtime stage.
 *   3. Any direct advisory on `@confluentinc/kafka-javascript`, any new `tar` GHSA, or an
 *      expired review-by date fails this gate immediately.
 */

import { spawnSync } from 'node:child_process';

const ALLOWLIST_REVIEW_BY = '2027-03-31';

const ALLOWED_TAR_GHSAS = new Set([
  'GHSA-25mm-r35j-6hgm',
  'GHSA-mhqm-9wj8-w7r4',
  'GHSA-jmj2-9c5q-vw73',
  'GHSA-hqgx-p3r3-2cfg',
  'GHSA-gvrf-jx37-rjv5',
  'GHSA-6wwr-g865-f46r',
  'GHSA-4pf9-5fpx-xmr6',
  'GHSA-3wwj-8j6r-q339',
  'GHSA-98v3-7xjr-fg83',
  'GHSA-wpwg-r92p-fjjh',
  'GHSA-rgjp-p5j7-w36x',
  'GHSA-qv2w-fc3h-pm27',
  'GHSA-mpg7-vg3p-wc3m',
  'GHSA-ffhw-4r4q-5cwv',
  'GHSA-7c32-79xj-j3jp',
  'GHSA-72fp-85cc-g945',
  'GHSA-xm6h-2993-3ch9',
  'GHSA-9hmx-4f52-v64x',
  'GHSA-9239-v992-p74f',
  'GHSA-5qxq-cgm8-6j7r',
  'GHSA-343g-5v7x-x325',
]);

const INSTALL_TIME_TAR_WRAPPERS = new Set([
  '@mapbox/node-pre-gyp',
  '@confluentinc/kafka-javascript',
]);

if (Date.now() > Date.parse(`${ALLOWLIST_REVIEW_BY}T23:59:59Z`)) {
  console.error(
    `ERROR: install-time tar GHSA allowlist expired on ${ALLOWLIST_REVIEW_BY}; re-evaluate @confluentinc/kafka-javascript / @mapbox/node-pre-gyp.`,
  );
  process.exit(1);
}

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

  const viaList = vuln.via ?? [];
  for (const entry of viaList) {
    if (typeof entry === 'string') {
      // Transitive wrapper reference: only allowed if this package is a known install-time
      // wrapper whose chain terminates solely in `tar`.
      if (
        INSTALL_TIME_TAR_WRAPPERS.has(pkg) &&
        (entry === 'tar' || entry === '@mapbox/node-pre-gyp')
      ) {
        allowed.push(`${pkg} (transitive via ${entry}, install-time only)`);
      } else {
        blocking.push(`${pkg} (${vuln.severity}): transitive via ${entry}`);
      }
      continue;
    }

    if (entry.severity !== 'high' && entry.severity !== 'critical') continue;
    const ghsaId = /GHSA-[a-z0-9-]+/i.exec(entry.url ?? '')?.[0] ?? null;
    if (pkg === 'tar' && ghsaId && ALLOWED_TAR_GHSAS.has(ghsaId)) {
      allowed.push(`tar:${ghsaId}`);
    } else {
      blocking.push(
        `${pkg} (${entry.severity}): ${ghsaId ?? entry.source ?? 'unknown'} — ${entry.title ?? 'no title'}`,
      );
    }
  }
}

if (allowed.length > 0) {
  console.log(
    `Allowed ${allowed.length} documented install-time-only tar entries (review by ${ALLOWLIST_REVIEW_BY}; stripped from runtime images).`,
  );
}

if (blocking.length > 0) {
  console.error('Blocking HIGH/CRITICAL production dependency vulnerabilities found:');
  for (const item of blocking) console.error(`  - ${item}`);
  process.exit(1);
}

console.log('Production dependency audit gate passed (0 blocking high/critical vulnerabilities).');
