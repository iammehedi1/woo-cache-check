#!/usr/bin/env node
// Builds the static verification report (GitHub Pages) from the files CI jobs upload.
//   node scripts/build-report.mjs --in reports --out site
// Expected in --in (any may be missing; the page shows an empty state for it):
//   woo-correct.json woo-leaky.json woo-stack.json correct.conf leaky.conf   (real WooCommerce job)
//   sim-pass.json sim-fail.json refused.json published-v1.json              (simulation job)
//   *.junit.xml *.sarif                                                       (linked as downloads)
// Every number on the page is read from these files. Nothing is typed by hand.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (n) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const inDir = arg('in') ?? 'reports';
const out = arg('out') ?? 'site';
const file = (name) => join(inDir, name);
const json = (name) => (existsSync(file(name)) ? JSON.parse(readFileSync(file(name), 'utf8')) : null);
const text = (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : null);

const woo = { correct: json('woo-correct.json'), leaky: json('woo-leaky.json'), stack: json('woo-stack.json') };
const sim = { pass: json('sim-pass.json'), fail: json('sim-fail.json'), refused: json('refused.json'), published: json('published-v1.json') };
const conf = { correct: text('correct.conf'), leaky: text('leaky.conf') };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const env = process.env;
const sha = env.GITHUB_SHA || execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
const repo = env.GITHUB_REPOSITORY || 'iammehedi1/woo-cache-check';
const serverRaw = env.GITHUB_SERVER_URL || 'https://github.com';
const server = /^https?:\/\//i.test(serverRaw) ? serverRaw : 'https://github.com';
const repoUrl = `${server}/${repo}`;
const runUrl = env.GITHUB_RUN_ID ? `${repoUrl}/actions/runs/${env.GITHUB_RUN_ID}` : null;
const built = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const utc = (iso) => esc(String(iso).replace('T', ' ').replace(/(\.\d+)?Z$/, ' UTC'));
const version = (woo.correct ?? sim.pass ?? {}).version ?? '';

// Marks: state is a shape, not only a colour. One 2px stroke, 16px box.
const MARK = {
  pass: '<path d="M3.5 8.5l3 3 6-7"/>',
  fail: '<path d="M4 4l8 8M12 4l-8 8"/>',
  warn: '<path d="M8 2.5l6 11H2z"/><path d="M8 7v3"/><path d="M8 12v.01"/>',
  skip: '<path d="M4 8h8"/>',
};
const WORD = { pass: 'Pass', fail: 'Fail', warn: 'Warning', skip: 'Skipped' };
const mark = (s) => `<svg class="mk mk-${s}" viewBox="0 0 16 16" aria-hidden="true" focusable="false">${MARK[s]}</svg>`;
const status = (r) => r.status ?? (r.pass ? 'pass' : 'fail');
const result = (s) => `<span class="res res-${s}">${mark(s)}${WORD[s]}</span>`;

// Highlighter: the quoted value that proves a failure ("Fictional Mug", a cookie name) gets marked.
const highlight = (s) => esc(s).replace(/&quot;([^&]{1,80})&quot;/g, '<mark>&quot;$1&quot;</mark>').replace(/\b(wp_woocommerce_session_\w*|wordpress_logged_in_\w*)\b/g, '<mark>$1</mark>');

const strip = (obs) =>
  `<ol class="strip" aria-label="Requests in order">${obs
    .map(
      (o) =>
        `<li class="fr ${o.decision === 'HIT' ? 'fr-hit' : 'fr-miss'}" title="#${o.n} HTTP ${o.status}: ${esc(o.cache ?? o.decision)}"><span class="vh">Request ${o.n}: ${o.decision === 'HIT' ? 'served from cache' : 'not from cache'}, HTTP ${o.status}${o.cache ? `, ${esc(o.cache)}` : ''}. </span></li>`,
    )
    .join('')}</ol>`;

const JOURNEYS = [
  ['catalog', 'Anonymous catalog', 'Repeated anonymous requests: the last must be served from cache. utm_* values should reuse the cached entry (warning only).'],
  ['session-separation', 'Shopper separation', 'Two fictional shoppers add different products. Cart page, cart fragments and Store API must show each one only their own item; a third shopper repeating A’s add-to-cart URL must get a new session.'],
  ['logged-in', 'Logged-in customer', 'A fictional customer logs in. Account and catalog must bypass cache for them, and an anonymous visitor afterwards must never get their page.'],
  ['bypass', 'Bypass routes', 'Cart, checkout and account, anonymous and with a cart cookie: no request may be served from cache.'],
  ['headers', 'Response headers', 'Every response of the run: none served from cache may carry Set-Cookie. Vary on cached pages (warning only).'],
];

function sheet(report, id) {
  return JOURNEYS.map(([key, name, about]) => {
    const rs = report.results.filter((r) => r.journey === key);
    if (!rs.length) return '';
    const bad = rs.filter((r) => status(r) === 'fail').length;
    const warn = rs.filter((r) => status(r) === 'warn').length;
    const skip = rs.filter((r) => status(r) === 'skip').length;
    const pass = rs.filter((r) => status(r) === 'pass').length;
    const extra = `${warn ? `, ${warn} warning${warn === 1 ? '' : 's'}` : ''}${skip ? `, ${skip} skipped` : ''}`;
    return `<h4 id="${id}-${key}">${name} <span class="count">${bad ? `${bad} of ${rs.length} failed${extra}` : `${pass} of ${rs.length} passed${extra}`}</span></h4>
<p class="about">${about}</p>
<div class="tbl" role="region" aria-label="${esc(name)} checks" tabindex="0"><table>
<thead><tr><th scope="col">Result</th><th scope="col">Check</th><th scope="col">Path</th><th scope="col">Requests</th><th scope="col">Observed</th></tr></thead>
<tbody>${rs
      .map(
        (r) => `<tr class="row-${status(r)}">
<td data-label="Result">${result(status(r))}${r.severity && status(r) !== 'pass' ? `<span class="sev sev-${r.severity}">${esc(r.severity)}</span>` : ''}</td>
<th scope="row" data-label="Check">${esc(r.name)}<span class="exp">Expected: ${esc(r.expected)}</span></th>
<td data-label="Path"><code>${esc(r.path)}</code></td>
<td data-label="Requests">${r.observations?.length ? strip(r.observations) : '<span class="muted">none</span>'}</td>
<td data-label="Observed">${status(r) === 'pass' ? esc(r.detail) : highlight(r.detail)}</td></tr>`,
      )
      .join('\n')}</tbody></table></div>`;
  }).join('\n');
}

const counts = (r) => {
  const c = { pass: 0, fail: 0, warn: 0, skip: 0, critical: 0 };
  for (const x of r.results) {
    c[status(x)]++;
    if (status(x) === 'fail' && x.severity === 'critical') c.critical++;
  }
  return c;
};

function placard(report, { title, origin, expect }) {
  if (!report) return `<div class="placard placard-missing"><h3>${title}</h3><p class="empty">No report from CI for this run, so there is nothing to show.</p></div>`;
  const c = counts(report);
  const ok = report.ok;
  const asExpected = ok === (expect === 'pass');
  return `<div class="placard placard-${ok ? 'pass' : 'fail'}">
<h3>${title}</h3>
<p class="addr"><code>${esc(origin ?? report.target)}</code></p>
<p class="stamp">${mark(ok ? 'pass' : 'fail')}<span>${ok ? 'Pass' : 'Fail'}</span></p>
<dl class="tally">
<div><dt>Checks</dt><dd class="num">${report.results.length}</dd></div>
<div><dt>Failed</dt><dd class="num">${c.fail}</dd></div>
<div><dt>Critical</dt><dd class="num">${c.critical}</dd></div>
<div><dt>Warnings</dt><dd class="num">${c.warn}</dd></div>
</dl>
<p class="expect">${asExpected ? `${mark('pass')}As required: CI fails if this run does not ${expect === 'pass' ? 'pass' : 'fail'}.` : `${mark('fail')}Not as required: this run should ${expect}.`}</p>
</div>`;
}

// "What the shoppers received": the critical failures of the leaky run, in journey order.
function leaks(report) {
  if (!report) return '<p class="empty">The leaky-config report is missing from this build.</p>';
  const crit = report.results.filter((r) => status(r) === 'fail' && r.severity === 'critical');
  if (!crit.length) return '<p class="empty">The leaky config produced no critical failures in this run. That would be a regression: CI requires them.</p>';
  return `<ol class="leaks">${crit
    .map((r) => `<li><h3>${esc(r.name)}</h3><p>${highlight(r.detail)}</p><div class="where"><code>${esc(r.path)}</code> ${r.observations?.length ? strip(r.observations) : ''}</div></li>`)
    .join('')}</ol>`;
}

// nginx configs with the lines that decide the outcome marked.
const KEY_LINE = /fastcgi_(cache_key|ignore_headers|no_cache|cache_bypass|cache_valid)|set \$skip_cache|if \(\$correct_skip|~\^\/\(cart|wordpress_logged_in_|utm_/;
const confBlock = (name, body) =>
  body
    ? `<figure class="conf"><figcaption><code>lab/nginx/${name}</code></figcaption><pre class="code" tabindex="0" aria-label="lab/nginx/${name}"><code>${body
        .trimEnd()
        .split('\n')
        .map((l) => (KEY_LINE.test(l) && !l.trim().startsWith('#') ? `<mark class="ln">${esc(l)}</mark>` : `<span class="ln${l.trim().startsWith('#') ? ' cm' : ''}">${esc(l)}</span>`))
        .join('\n')}</code></pre></figure>`
    : `<p class="empty">${name} was not supplied to this build.</p>`;

const st = woo.stack;
const verdictOk = woo.correct?.ok === true && woo.leaky?.ok === false && sim.pass?.ok === true && sim.fail?.ok === false;
const verdict = verdictOk
  ? `On real WooCommerce ${esc(st?.woocommerce ?? '')} behind nginx fastcgi_cache, the action passed the correct config and failed the leaky one with ${counts(woo.leaky).critical} critical findings.`
  : !woo.correct || !woo.leaky
    ? 'Incomplete: a real WooCommerce report is missing from this build. See the sections below for what is present.'
    : 'Not verified: the results do not match what CI requires. See the sections below.';

const downloads = existsSync(inDir)
  ? readdirSync(inDir)
      .filter((f) => /\.(json|xml|sarif|conf)$/.test(f))
      .sort()
  : [];

const field = (label, value) => `<div class="fld"><dt>${label}</dt><dd>${value}</dd></div>`;

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>woo-cache-check: cache inspection report${version ? ` (v${esc(version)})` : ''}</title>
<meta name="description" content="woo-cache-check run against real WooCommerce behind nginx fastcgi_cache: a correct config that passes and a leaky one that fails. Built by CI from commit ${esc(sha.slice(0, 7))}.">
<meta name="theme-color" content="#0d4f47">
<link rel="preload" href="fonts/public-sans-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="styles.css">
<script src="decoder.js" defer></script>
</head>
<body>
<a class="skip" href="#main">Skip to report</a>
<header class="mast">
<div class="wrap mast-in">
<a class="brand" href="${esc(repoUrl)}">woo-cache-check</a>
<nav aria-label="Project">
<a href="${esc(repoUrl)}#quick-start">Use the action</a>
<a href="${esc(repoUrl)}/releases">Releases</a>
<a href="${esc(repoUrl)}">Source</a>
</nav>
</div>
</header>
<div class="wrap layout">
<nav class="toc" aria-label="On this page">
<p class="toc-h" id="toc-h">On this page</p>
<ol aria-labelledby="toc-h">
<li><a href="#result">Result</a></li>
<li><a href="#leaks">What leaked</a></li>
<li><a href="#config">The config difference</a></li>
<li><a href="#sheets">All checks</a></li>
<li><a href="#decoder">Header decoder</a></li>
<li><a href="#simulation">Simulation runs</a></li>
<li><a href="#method">Method and evidence</a></li>
</ol>
</nav>
<main id="main" tabindex="-1">
<header class="head">
<h1>Cache inspection report</h1>
<p class="lede">${verdict}</p>
<dl class="form">
${field('Tested commit', `<a href="${esc(repoUrl)}/commit/${esc(sha)}"><code>${esc(sha.slice(0, 12))}</code></a>`)}
${field('CI run', runUrl ? `<a href="${esc(runUrl)}">Run ${esc(env.GITHUB_RUN_NUMBER ?? env.GITHUB_RUN_ID)}</a>` : 'Local build')}
${field('Built', `<time class="num" datetime="${esc(built)}">${utc(built)}</time>`)}
${field('Action', version ? `<code>v${esc(version)}</code>` : '<span class="muted">unknown</span>')}
${field('WordPress', st ? `<code>${esc(st.wordpress)}</code>` : '<span class="muted">not supplied</span>')}
${field('WooCommerce', st ? `<code>${esc(st.woocommerce)}</code>` : '<span class="muted">not supplied</span>')}
${field('PHP-FPM', st ? `<code>${esc(st.php)}</code>` : '<span class="muted">not supplied</span>')}
${field('nginx / MariaDB', st ? `<code>${esc(st.nginx)}</code> / <code>${esc(st.mariadb)}</code>` : '<span class="muted">not supplied</span>')}
</dl>
<p class="note">Real WooCommerce, real nginx: both ran in Docker on a GitHub Actions runner for this commit. Store, products and customer are fictional. No payment runs; checkout is only viewed.</p>
</header>

<section id="result" aria-labelledby="result-h">
<h2 id="result-h">Result</h2>
<p>One WordPress install, two nginx server blocks in front of the same PHP-FPM pool. The only difference is the cache configuration.</p>
<div class="placards">
${placard(woo.correct, { title: 'Correct config', origin: st?.correct, expect: 'pass' })}
${placard(woo.leaky, { title: 'Leaky config (expected failure)', origin: st?.leaky, expect: 'fail' })}
</div>
</section>

<section id="leaks" aria-labelledby="leaks-h">
<h2 id="leaks-h">What the shoppers received on the leaky config</h2>
<p>The critical findings, in the order the checks ran. Each one is a real response from WooCommerce${st ? ` ${esc(st.woocommerce)}` : ''} that nginx stored and handed to the wrong visitor. Cookie values are never printed; only cookie names are.</p>
${leaks(woo.leaky)}
</section>

<section id="config" aria-labelledby="config-h">
<h2 id="config-h">The config difference</h2>
<p>Marked lines decide the outcome. The leaky block stores responses that set cookies (<code>fastcgi_ignore_headers Set-Cookie</code>), ignores WooCommerce's <code>no-cache</code> headers, and has no skip rules, so cart, account, <code>wc-ajax</code> and Store API responses are shared by URL.</p>
<div class="confs">
${confBlock('correct.conf', conf.correct)}
${confBlock('leaky.conf', conf.leaky)}
</div>
</section>

<section id="sheets" aria-labelledby="sheets-h">
<h2 id="sheets-h">All checks</h2>
<p>Each square is one request, in order: a filled square <span class="fr fr-hit fr-inline" aria-hidden="true"></span> was served from a shared cache, a hollow one <span class="fr fr-miss fr-inline" aria-hidden="true"></span> was not. Hover a square to see the cache header it returned; screen readers get the same detail as text.</p>
<details class="run" open>
<summary><h3>Leaky config</h3>${woo.leaky ? `<span class="count">${counts(woo.leaky).fail} failed, ${counts(woo.leaky).warn} warning${counts(woo.leaky).warn === 1 ? '' : 's'} of ${woo.leaky.results.length}</span>` : ''}</summary>
${woo.leaky ? sheet(woo.leaky, 'leaky') : '<p class="empty">Report missing.</p>'}
</details>
<details class="run">
<summary><h3>Correct config</h3>${woo.correct ? `<span class="count">${counts(woo.correct).pass} of ${woo.correct.results.length} passed</span>` : ''}</summary>
${woo.correct ? sheet(woo.correct, 'correct') : '<p class="empty">Report missing.</p>'}
</details>
</section>

<section id="decoder" aria-labelledby="decoder-h">
<h2 id="decoder-h">Header decoder</h2>
<p>Paste the response headers of one request to see which cache layers answered and what is wrong with the response on its own. This runs the action's own profile code (Cloudflare, nginx, Varnish, LiteSpeed, Fastly, generic) in your browser; nothing is sent anywhere.</p>
<div class="decoder">
<label for="dec-input">Response headers</label>
<textarea id="dec-input" rows="7" spellcheck="false" autocomplete="off" placeholder="x-fastcgi-cache: HIT&#10;set-cookie: ..."></textarea>
<div class="dec-actions"><div id="dec-presets" class="presets" aria-label="Examples"></div><button type="button" class="btn btn-quiet" id="dec-clear">Clear</button></div>
<div id="dec-output" class="dec-output" aria-live="polite"><noscript><p class="dec-error">The decoder needs JavaScript. The rest of this report does not.</p></noscript></div>
</div>
</section>

<section id="simulation" aria-labelledby="simulation-h">
<h2 id="simulation-h">Simulation runs</h2>
<p>The unit and action tests also run against <code>fixture/store.mjs</code>, a small seeded Node server that imitates a WooCommerce store with a page cache. <strong>It is a simulation, not WooCommerce.</strong> It gives fast, deterministic coverage of the same checks, including the GET login and the published <code>@v1</code> tag.</p>
<div class="placards">
${placard(sim.pass, { title: 'Simulation, correct mode', expect: 'pass' })}
${placard(sim.fail, { title: 'Simulation, misconfigured mode', expect: 'fail' })}
</div>
<dl class="form form-2">
${field('Published <code>@v1</code> tag', sim.published ? `<code>${sim.published.version ? `v${esc(sim.published.version)}` : 'v1.0.x'}</code> ${result(sim.published.ok ? 'pass' : 'fail')} on the correct simulation` : '<span class="muted">not supplied</span>')}
${field('Refused target', sim.refused ? `<code>${esc(sim.refused.target)}</code> ${result(sim.refused.result === 'refused' ? 'pass' : 'fail')} <code>result=${esc(sim.refused.result)}</code>, no request sent` : '<span class="muted">not supplied</span>')}
</dl>
<details class="run">
<summary><h3>Simulation, misconfigured mode: all checks</h3></summary>
${sim.fail ? sheet(sim.fail, 'simfail') : '<p class="empty">Report missing.</p>'}
</details>
</section>

<section id="method" aria-labelledby="method-h">
<h2 id="method-h">Method and evidence</h2>
<p>Plain HTTP requests, one cookie jar per fictional shopper, redirects followed by hand so every hop is checked against the host allowlist. A response counts as served from cache when any cache layer reports <code>HIT</code>, <code>STALE</code>, <code>UPDATING</code> or <code>REVALIDATED</code>. Layers read in these runs:</p>
<pre class="code" tabindex="0" aria-label="Cache layers and rules"><code>${esc([...new Set([...(woo.correct?.layers ?? []), ...(sim.pass?.layers ?? [])])].join('\n') || 'none recorded')}</code></pre>
<p>Cookie, Set-Cookie, Authorization and session header values are replaced with <code>[redacted]</code> before the report is written, and every cookie value and the login password are scrubbed from all output text. CI also greps the evidence for the customer password and fails if it is there.</p>
<h3>Raw evidence from this run</h3>
${downloads.length ? `<ul class="files">${downloads.map((f) => `<li><a href="evidence/${esc(f)}" download><code>${esc(f)}</code></a> <span class="num muted">${(statSync(file(f)).size / 1024).toFixed(1)} KB</span></li>`).join('')}</ul>` : '<p class="empty">No evidence files were supplied to this build.</p>'}
<h3>Reproduce</h3>
<pre class="code" tabindex="0" aria-label="Reproduce locally"><code>npm ci
npm run build
npx playwright test          # simulation, CLI, parsers, this page
bash lab/setup.sh            # real WooCommerce lab: needs Docker (CI runs it)</code></pre>
</section>
</main>
</div>
<footer class="foot">
<div class="wrap"><p>Built from commit <a href="${esc(repoUrl)}/commit/${esc(sha)}"><code>${esc(sha.slice(0, 12))}</code></a>${runUrl ? ` in <a href="${esc(runUrl)}">CI run ${esc(env.GITHUB_RUN_NUMBER ?? env.GITHUB_RUN_ID)}</a>` : ''}. MIT licensed. Fonts: Public Sans and JetBrains Mono, <a href="fonts/OFL.txt">SIL Open Font License</a>.</p></div>
</footer>
</body>
</html>
`;

mkdirSync(join(out, 'evidence'), { recursive: true });
writeFileSync(join(out, 'index.html'), html);
cpSync(join(root, 'report/styles.css'), join(out, 'styles.css'));
cpSync(join(root, 'report/fonts'), join(out, 'fonts'), { recursive: true });
cpSync(join(root, 'dist/decoder.js'), join(out, 'decoder.js'));
for (const f of downloads) cpSync(file(f), join(out, 'evidence', f));
writeFileSync(join(out, '.nojekyll'), '');
console.log(`Report written to ${out}/index.html: ${verdict.replace(/<[^>]+>/g, '')}`);
