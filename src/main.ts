// GitHub Action entry point. No @actions/* dependency: inputs come from INPUT_* env vars,
// outputs and the job summary go to the files GitHub provides.
import { appendFileSync } from 'node:fs';
import { execute } from './run.ts';

const input = (name: string) => process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`];

function setOutput(name: string, value: string) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

// Workflow commands need %, CR and LF escaped.
const esc = (s: string) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

// "owner/repo/.github/workflows/ci.yml@refs/heads/main" -> ".github/workflows/ci.yml" (SARIF result location).
const workflowPath = process.env.GITHUB_WORKFLOW_REF?.match(/^[^/]+\/[^/]+\/(.+?)@/)?.[1];

const out = await execute(input, workflowPath);
setOutput('result', out.result);
for (const [k, v] of Object.entries(out.files)) setOutput(k, v);
if (out.report) {
  console.log(out.markdown);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, out.markdown + '\n');
  setOutput('failed', String(out.report.failed));
  setOutput('warned', String(out.report.warned));
  setOutput('layers', out.report.layers.join(', '));
  for (const r of out.report.results) {
    if (r.status === 'fail') console.log(`::error title=${esc(r.name)}::${esc(`[${r.severity}] ${r.detail}`)}`);
    if (r.status === 'warn') console.log(`::warning title=${esc(r.name)}::${esc(r.detail)}`);
  }
} else {
  console.log(`::error title=woo-cache-check::${esc(out.error ?? 'unknown error')}`);
}
if (out.result !== 'pass') process.exitCode = 1;
