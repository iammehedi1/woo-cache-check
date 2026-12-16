// Shared by the GitHub Action (main.ts) and the CLI (cli.ts): run, scrub, write report files.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildConfig, Checker, RefusedTargetError, type Report } from './check.ts';
import { toJUnit, toMarkdown, toSarif } from './output.ts';

export type Result = 'pass' | 'fail' | 'refused' | 'error';

export interface Outcome {
  result: Result;
  report?: Report;
  /** Scrubbed JSON and Markdown, ready to print. */
  json?: string;
  markdown?: string;
  error?: string;
  files: Record<string, string>;
}

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

export async function execute(input: (name: string) => string | undefined, workflowPath?: string, defaultReportPath = 'woo-cache-check-report.json'): Promise<Outcome> {
  let checker: Checker | undefined;
  try {
    checker = new Checker(buildConfig(input));
    const report = await checker.run();
    const scrub = checker.scrub.bind(checker);
    const json = scrub(JSON.stringify(report, null, 2));
    const markdown = scrub(toMarkdown(report));
    const files: Record<string, string> = {};
    const reportPath = input('report-path')?.trim() || defaultReportPath;
    if (reportPath) write(reportPath, json + '\n'), (files['report-path'] = reportPath);
    const junit = input('junit-path')?.trim();
    if (junit) write(junit, scrub(toJUnit(report))), (files['junit-path'] = junit);
    const sarif = input('sarif-path')?.trim();
    if (sarif) write(sarif, scrub(JSON.stringify(toSarif(report, workflowPath), null, 2)) + '\n'), (files['sarif-path'] = sarif);
    return { result: report.ok ? 'pass' : 'fail', report: JSON.parse(json), json, markdown, files };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { result: err instanceof RefusedTargetError ? 'refused' : 'error', error: checker ? checker.scrub(msg) : msg, files: {} };
  }
}
