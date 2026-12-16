#!/usr/bin/env node
// CI guard for the expected-failure runs: every listed check id must have at least one failing result.
//   node scripts/assert-failures.mjs report.json <check-id> [<check-id> ...]
import { readFileSync } from 'node:fs';

const [file, ...ids] = process.argv.slice(2);
if (!file || !ids.length) {
  console.error('usage: assert-failures.mjs <report.json> <check-id>...');
  process.exit(2);
}
const report = JSON.parse(readFileSync(file, 'utf8'));
const failing = new Set(report.results.filter((r) => r.status === 'fail').map((r) => r.id));
const missing = ids.filter((id) => !failing.has(id));
for (const r of report.results.filter((x) => x.status === 'fail')) console.log(`FAIL ${r.severity.padEnd(8)} ${r.id.padEnd(36)} ${r.detail}`);
if (missing.length) {
  console.error(`Expected these checks to fail, but they did not: ${missing.join(', ')}`);
  process.exit(1);
}
console.log(`All ${ids.length} expected failure types present (${report.failed} failed checks in total).`);
