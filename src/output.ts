// Report renderers: job summary Markdown, JUnit XML, SARIF 2.1.0. Pure functions of the Report.
import type { CheckResult, Report, Status } from './check.ts';
import type { Severity } from './profiles.ts';

const LABEL: Record<Status, string> = { pass: 'PASS', fail: 'FAIL', warn: 'WARN', skip: 'SKIP' };
const RANK: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const seq = (r: CheckResult) => r.observations.map((o) => (o.decision === 'HIT' ? 'H' : '·')).join('');

export function toMarkdown(r: Report): string {
  const problems = r.results.filter((x) => x.status === 'fail' || x.status === 'warn').sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const rows = r.results.map(
    (x) => `| ${LABEL[x.status]} | ${x.severity} | ${x.journey} | \`${cell(x.path)}\` | ${cell(x.name)} | \`${seq(x)}\` | ${cell(x.detail)} |`,
  );
  return [
    `### woo-cache-check ${r.version}: ${r.ok ? 'PASS' : 'FAIL'} (${r.passed} passed, ${r.failed} failed, ${r.warned} warning${r.warned === 1 ? '' : 's'}${r.skipped ? `, ${r.skipped} skipped` : ''})`,
    '',
    `Target \`${r.target}\` · cache layers seen: ${r.layers.length ? r.layers.map((l) => `\`${l}\``).join(', ') : 'none (no known cache header)'}`,
    '',
    ...(problems.length
      ? ['**Findings, most severe first**', '', ...problems.map((x) => `- **${LABEL[x.status]} ${x.severity}** ${cell(x.name)}: ${cell(x.detail)}`), '']
      : ['No failures or warnings.', '']),
    '<details><summary>All checks</summary>',
    '',
    '| Result | Severity | Journey | Path | Check | Requests | Detail |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '`Requests`: one character per request in order, `H` = served from a shared cache, `·` = not.',
    '',
    '</details>',
    '',
    'Cookie, Set-Cookie, Authorization and session header values are redacted.',
  ].join('\n');
}

const xml = (s: string) => s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);

/** One testsuite per journey, one testcase per check. Warnings pass, with the detail in system-out. */
export function toJUnit(r: Report): string {
  const journeys = [...new Set(r.results.map((x) => x.journey))];
  const suites = journeys.map((j) => {
    const rs = r.results.filter((x) => x.journey === j);
    const cases = rs.map((x) => {
      const inner =
        x.status === 'fail'
          ? `<failure message="${xml(x.detail)}" type="${x.severity}">${xml(`${x.expected}\n${x.observations.map((o) => `#${o.n} ${o.status} ${o.decision} ${o.cache}`).join('\n')}`)}</failure>`
          : x.status === 'skip'
            ? `<skipped message="${xml(x.detail)}"/>`
            : `<system-out>${xml(`${LABEL[x.status]}: ${x.detail}`)}</system-out>`;
      return `    <testcase classname="woo-cache-check.${xml(j)}" name="${xml(x.name)}">${inner}</testcase>`;
    });
    return `  <testsuite name="${xml(j)}" tests="${rs.length}" failures="${rs.filter((x) => x.status === 'fail').length}" skipped="${rs.filter((x) => x.status === 'skip').length}" timestamp="${r.generatedAt}">\n${cases.join('\n')}\n  </testsuite>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="woo-cache-check ${xml(r.target)}" tests="${r.results.length}" failures="${r.failed}" skipped="${r.skipped}">\n${suites.join('\n')}\n</testsuites>\n`;
}

const SECURITY_SEVERITY: Record<Severity, string> = { critical: '9.5', high: '7.5', medium: '5.0', low: '3.0', info: '0.0' };
const RULE_HELP: Record<string, string> = {
  'catalog-hit': 'Anonymous catalog pages should be served from the page cache after one warm-up request.',
  vary: 'Vary: Cookie or Vary: * on cached HTML fragments the cache or makes it uncacheable.',
  'utm-cache-key': 'Campaign parameters (utm_*) should be removed from the cache key so campaign links reuse the cached page.',
  'cart-session-separation': 'Cart pages are per shopper and must never be served from a shared cache.',
  'cart-fragments-session-separation': 'wc-ajax=get_refreshed_fragments returns the mini cart of the current shopper and must bypass the cache.',
  'store-api-session-separation': 'The Store API cart endpoint returns the current shopper\'s cart and must bypass the cache.',
  'session-cookie-replay': 'A cache that stores Set-Cookie hands one shopper\'s session cookie to the next shopper.',
  'logged-in-account-bypass': 'Logged-in requests (wordpress_logged_in_ cookie) must bypass the shared cache.',
  'logged-in-content-leak': 'An anonymous visitor must never receive a page rendered for a logged-in user.',
  'logged-in-catalog-bypass': 'Logged-in users must not get the shared anonymous copy of catalog pages.',
  'bypass-route': 'Cart, checkout and account routes must bypass the cache, with or without a session cookie.',
  'set-cookie-on-cached-response': 'A response served from a shared cache must never carry Set-Cookie.',
};

/**
 * SARIF 2.1.0 for GitHub code scanning. These are runtime findings with no source line, so every result
 * points at the workflow file that ran the check (GITHUB_WORKFLOW_REF), or at action.yml when unknown.
 */
export function toSarif(r: Report, workflowPath = '.github/workflows'): object {
  const findings = r.results.filter((x) => x.status === 'fail' || x.status === 'warn');
  const ids = [...new Set(r.results.map((x) => x.id))];
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'woo-cache-check',
            version: r.version,
            informationUri: 'https://github.com/iammehedi1/woo-cache-check',
            rules: ids.map((id) => {
              const worst = r.results.filter((x) => x.id === id).sort((a, b) => RANK[a.severity] - RANK[b.severity])[0];
              return {
                id,
                name: id.replace(/(^|-)(\w)/g, (_, __, ch: string) => ch.toUpperCase()),
                shortDescription: { text: RULE_HELP[id] ?? id },
                helpUri: `https://github.com/iammehedi1/woo-cache-check#checks`,
                properties: { tags: ['cache', 'woocommerce', 'security'], 'security-severity': SECURITY_SEVERITY[worst.severity] },
              };
            }),
          },
        },
        results: findings.map((x) => ({
          ruleId: x.id,
          level: x.status === 'fail' ? 'error' : 'warning',
          message: { text: `${x.name} on ${r.target}${x.path}: ${x.detail}` },
          locations: [{ physicalLocation: { artifactLocation: { uri: workflowPath }, region: { startLine: 1 } } }],
          partialFingerprints: { checkPath: `${x.id}:${x.name}` },
          properties: { severity: x.severity, target: r.target },
        })),
      },
    ],
  };
}
