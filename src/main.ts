// GitHub Action entry point. No @actions/* dependency: inputs come from INPUT_* env vars,
// outputs and the job summary go to the files GitHub provides.
import { appendFileSync, writeFileSync } from 'node:fs';
import { buildConfig, Checker, RefusedTargetError, toMarkdown } from './check.ts';

const input = (name: string) => process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`];

function setOutput(name: string, value: string) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

// Workflow commands need %, CR and LF escaped.
const esc = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

let checker: Checker | undefined;
try {
  const cfg = buildConfig(input);
  checker = new Checker(cfg);
  const report = await checker.run();
  const scrub = checker.scrub.bind(checker);
  const json = scrub(JSON.stringify(report, null, 2));
  const md = scrub(toMarkdown(report));
  const reportPath = input('report-path')?.trim() || 'woo-cache-check-report.json';
  writeFileSync(reportPath, json + '\n');
  console.log(md);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  setOutput('result', report.ok ? 'pass' : 'fail');
  setOutput('failed', String(report.failed));
  setOutput('report-path', reportPath);
  for (const r of report.results.filter((x) => !x.pass)) console.log(`::error title=${esc(r.name)}::${esc(scrub(r.detail))}`);
  if (!report.ok) process.exitCode = 1;
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  setOutput('result', err instanceof RefusedTargetError ? 'refused' : 'error');
  console.log(`::error title=woo-cache-check::${esc(checker ? checker.scrub(msg) : msg)}`);
  process.exitCode = 1;
}
