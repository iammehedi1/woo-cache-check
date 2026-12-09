#!/usr/bin/env node
// Builds the static verification report (GitHub Pages) from the JSON reports the action wrote.
//   node scripts/build-report.mjs --pass report-pass.json --fail report-expected-failure.json [--refused refused.json] --out site
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = arg('out') ?? 'site';
const load = (p) => (p && existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null);
const pass = load(arg('pass'));
const fail = load(arg('fail'));
const refused = load(arg('refused'));

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const env = process.env;
const sha = env.GITHUB_SHA || execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
const repo = env.GITHUB_REPOSITORY || 'iammehedi1/woo-cache-check';
const server = env.GITHUB_SERVER_URL || 'https://github.com';
const runUrl = env.GITHUB_RUN_ID ? `${server}/${repo}/actions/runs/${env.GITHUB_RUN_ID}` : null;
const built = new Date().toISOString().replace(/\.\d+Z$/, 'Z');

const JOURNEYS = [
  ['catalog', 'Anonymous catalog', 'Repeated anonymous requests. The last one must match a hit rule, and no cached response may set a cookie.'],
  ['session-separation', 'Session separation', 'Two fictional shoppers add different products. Each cart must show only its own item and never come from cache.'],
  ['logged-in', 'Logged-in journey', 'A fictional user logs in. Account and catalog pages must bypass cache, and an anonymous visitor must never see the account.'],
  ['bypass', 'Bypass routes', 'Cart, checkout and account pages, anonymous and with a cart session. No request may be a HIT.'],
];

const seq = (obs) =>
  `<ol class="seq" aria-label="Per-request decisions">${obs
    .map((o) => `<li class="tok tok-${o.decision.toLowerCase()}"><span class="vh">Request ${o.n}: </span>${o.decision}<span class="vh">, HTTP</span> <span class="st">${o.status}</span></li>`)
    .join('')}</ol>`;

function table(results) {
  return `<div class="tbl"><table>
<thead><tr><th scope="col">Result</th><th scope="col">Check</th><th scope="col">Path</th><th scope="col">Requests</th><th scope="col">Detail</th></tr></thead>
<tbody>${results
    .map(
      (r) => `<tr class="${r.pass ? 'ok' : 'bad'}">
<td data-label="Result"><span class="res res-${r.pass ? 'pass' : 'fail'}">${r.pass ? 'Pass' : 'Fail'}</span></td>
<th scope="row" data-label="Check">${esc(r.name)}<span class="exp">Expected: ${esc(r.expected)}</span></th>
<td data-label="Path"><code>${esc(r.path)}</code></td>
<td data-label="Requests">${seq(r.observations)}</td>
<td data-label="Detail">${esc(r.detail)}</td></tr>`,
    )
    .join('\n')}</tbody></table></div>`;
}

function section(id, title, intro, report, file) {
  if (!report)
    return `<section id="${id}" aria-labelledby="${id}-h"><h2 id="${id}-h">${title}</h2><p class="empty">No report was supplied for this run, so there is nothing to show here. The CI job that produces <code>${file}</code> did not upload it.</p></section>`;
  const groups = JOURNEYS.map(([key, name, about]) => {
    const rs = report.results.filter((r) => r.journey === key);
    if (!rs.length) return '';
    const bad = rs.filter((r) => !r.pass).length;
    return `<h3 id="${id}-${key}">${name} <span class="count">${bad ? `${bad} of ${rs.length} failed` : `${rs.length} of ${rs.length} passed`}</span></h3><p class="about">${about}</p>${table(rs)}`;
  }).join('\n');
  return `<section id="${id}" aria-labelledby="${id}-h">
<h2 id="${id}-h">${title}</h2>
${intro}
<dl class="facts">
<div><dt>Target</dt><dd><code>${esc(report.target)}</code></dd></div>
<div><dt>Result</dt><dd><span class="res res-${report.ok ? 'pass' : 'fail'}">${report.ok ? 'Pass' : 'Fail'}</span> <span class="num">${report.passed} passed, ${report.failed} failed</span></dd></div>
<div><dt>Generated</dt><dd><time class="num" datetime="${esc(report.generatedAt)}">${esc(report.generatedAt.replace('T', ' ').replace(/\.\d+Z$/, ' UTC'))}</time></dd></div>
<div><dt>Raw report</dt><dd><a href="${file}" download>${file}</a></dd></div>
</dl>
${groups}
</section>`;
}

const passOk = pass?.ok === true;
const failOk = fail?.ok === false;
const verdict =
  passOk && failOk
    ? 'Verified: the correct store passed every check and the misconfigured store was caught.'
    : !pass || !fail
      ? 'Incomplete: one of the two fixture reports is missing from this build.'
      : 'Not verified: the fixture results do not match what was expected. See the sections below.';

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>woo-cache-check verification report</title>
<meta name="description" content="Verification report for the woo-cache-check GitHub Action, generated from commit ${sha.slice(0, 7)}.">
<link rel="preload" href="fonts/ibm-plex-sans-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<a class="skip" href="#main">Skip to report</a>
<div class="bar"><div class="wrap"><a class="brand" href="${server}/${repo}">woo-cache-check</a><a href="${server}/${repo}/releases">Releases</a></div></div>
<header class="top">
<div class="wrap">
<h1>Cache verification report</h1>
<p class="lede">${esc(verdict)}</p>
<dl class="meta">
<div><dt>Tested commit</dt><dd><a class="num" href="${server}/${repo}/commit/${sha}"><code>${sha}</code></a></dd></div>
<div><dt>CI run</dt><dd>${runUrl ? `<a href="${runUrl}">Run ${esc(env.GITHUB_RUN_NUMBER ?? env.GITHUB_RUN_ID)} on GitHub Actions</a>` : 'Local build, not from CI'}</dd></div>
<div><dt>Built</dt><dd><time class="num" datetime="${built}">${built.replace('T', ' ').replace('Z', ' UTC')}</time></dd></div>
</dl>
<p class="note"><strong>Simulation.</strong> Both stores are a small seeded Node simulation of a WooCommerce shop with a page cache. They are not WooCommerce. All products, shoppers and sessions are fictional, and no real checkout runs.</p>
</div>
</header>
<nav class="toc wrap" aria-label="On this page">
<ul>
<li><a href="#pass">Correct store</a></li>
<li><a href="#fail">Expected failure</a></li>
<li><a href="#refused">Refused target</a></li>
<li><a href="#method">How this was produced</a></li>
</ul>
</nav>
<main id="main" class="wrap" tabindex="-1">
${section(
  'pass',
  'Correct store: expected to pass',
  `<p>The action ran with <code>uses: ./</code> against the simulation in <code>correct</code> mode. This page is built only after that job, the misconfigured job and the test suite all succeed in ${runUrl ? `<a href="${runUrl}">this CI run</a>` : 'CI'}.</p>`,
  pass,
  'report-pass.json',
)}
${section(
  'fail',
  'Misconfigured store: expected failure',
  `<div class="expected" role="note"><p><strong>Expected failure example.</strong> This store is broken on purpose: it caches <code>/cart/</code>, <code>/checkout/</code> and <code>/my-account/</code> for everyone and replays a session cookie from a cached home page. The red results below are the action doing its job. CI asserts that this step fails with <code>result=fail</code>; if the action ever passed here, the pipeline would go red.</p></div>`,
  fail,
  'report-expected-failure.json',
)}
<section id="refused" aria-labelledby="refused-h">
<h2 id="refused-h">Refused target</h2>
<p>The action only contacts hosts in <code>allowed-hosts</code> (default <code>127.0.0.1</code> and <code>localhost</code>), and checks every redirect hop too. A CI job points it at <code>https://example.com</code> and asserts that it stops before sending any request.</p>
${
  refused
    ? `<dl class="facts"><div><dt>Target</dt><dd><code>${esc(refused.target)}</code></dd></div><div><dt>Step outcome</dt><dd><span class="res res-${refused.outcome === 'failure' ? 'pass' : 'fail'}">${esc(refused.outcome)}</span> ${refused.outcome === 'failure' ? 'as expected' : 'unexpected'}</dd></div><div><dt>Output <code>result</code></dt><dd><code>${esc(refused.result)}</code></dd></div></dl>`
    : '<p class="empty">The refused-target result was not supplied to this build.</p>'
}
</section>
<section id="method" aria-labelledby="method-h">
<h2 id="method-h">How this was produced</h2>
<p>Each run sends plain HTTP GET requests with a separate cookie jar per fictional session. A response counts as a cache HIT when any of these rules matches a response header (case-insensitive):</p>
<pre class="code" tabindex="0"><code>${esc((pass ?? fail)?.rules?.join('\n') ?? 'No rules recorded')}</code></pre>
<p>Values of <code>Cookie</code>, <code>Set-Cookie</code>, <code>Authorization</code> and any session, token or nonce header are replaced with <code>[redacted]</code>. Every cookie value the run received is also scrubbed from the report text before it is written.</p>
<p>Reproduce locally:</p>
<pre class="code" tabindex="0"><code>npm ci
npm run build
npx playwright test</code></pre>
</section>
</main>
<footer class="wrap foot">
<p>Generated from commit <code class="num">${sha.slice(0, 12)}</code>. Source, action and release notes on <a href="${server}/${repo}">GitHub</a>. Fonts: IBM Plex, <a href="fonts/OFL.txt">SIL Open Font License</a>.</p>
</footer>
</body>
</html>
`;

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'index.html'), html);
cpSync(join(root, 'report/styles.css'), join(out, 'styles.css'));
cpSync(join(root, 'report/fonts'), join(out, 'fonts'), { recursive: true });
if (pass) writeFileSync(join(out, 'report-pass.json'), JSON.stringify(pass, null, 2));
if (fail) writeFileSync(join(out, 'report-expected-failure.json'), JSON.stringify(fail, null, 2));
writeFileSync(join(out, '.nojekyll'), '');
console.log(`Report written to ${out}/index.html (${verdict})`);
