// Browser header decoder on the Pages report. Same profile code as the action (src/profiles.ts),
// bundled to dist/decoder.js. Runs entirely in the page; nothing is sent anywhere.
import { analyzeResponse, headerGetter, PROFILES, type Severity } from './profiles.ts';

const PRESETS: Record<string, string> = {
  'nginx HIT with Set-Cookie': 'HTTP/1.1 200 OK\nCache-Control: no-cache, must-revalidate, max-age=0, no-store, private\nSet-Cookie: wp_woocommerce_session_0f1e=redacted; path=/; HttpOnly\nX-FastCGI-Cache: HIT',
  'Cloudflare in front of nginx': 'HTTP/2 200\ncf-cache-status: DYNAMIC\ncf-ray: 8f00000000000000-LHR\nx-fastcgi-cache: HIT\nvary: Accept-Encoding',
  'LiteSpeed private hit': 'HTTP/1.1 200 OK\nx-litespeed-cache: hit,private\ncache-control: private, max-age=0',
  'Varnish HIT': 'HTTP/1.1 200 OK\nX-Varnish: 32770 3\nAge: 41\nVia: 1.1 varnish (Varnish/7.5)\nVary: Accept-Encoding, Cookie',
  'Fastly with shielding': 'HTTP/2 200\nx-served-by: cache-iad-kiad7000001-IAD, cache-lhr-egll1980028-LHR\nx-cache: MISS, HIT\nx-cache-hits: 0, 3',
};

const LABEL: Record<Severity, string> = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', info: 'Note' };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function render(raw: string): string {
  if (!raw.trim()) return '<p class="dec-empty">Paste headers or pick an example; the decoded layers and findings appear here.</p>';
  if (!raw.split(/\r?\n/).some((l) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+:\s?/.test(l.trim())))
    return '<p class="dec-error" role="alert">No header lines found. Paste lines such as <code>x-fastcgi-cache: HIT</code>, one per line, for example from <code>curl -sI https://staging.example.test/shop/</code>.</p>';
  const a = analyzeResponse(headerGetter(raw));
  const label = (id: string) => PROFILES.find((p) => p.id === id)?.label ?? id;
  const verdict = a.layers.length
    ? `<p class="dec-verdict"><strong>${a.cached ? 'Served from a shared cache' : 'Not served from a shared cache'}</strong> · ${a.layers.length} layer${a.layers.length > 1 ? 's' : ''} answered</p>`
    : '<p class="dec-verdict"><strong>No cache layer recognised</strong></p>';
  const layers = a.layers.length
    ? `<div class="tbl"><table class="dec-layers"><caption class="vh">Cache layers found in the headers</caption><thead><tr><th scope="col">Layer</th><th scope="col">Header</th><th scope="col">Value</th><th scope="col">Status</th></tr></thead><tbody>${a.layers
        .map((l) => `<tr><td>${esc(label(l.profile))}</td><td><code>${esc(l.header)}</code></td><td><code>${esc(l.raw)}</code></td><td><code>${l.status}</code></td></tr>`)
        .join('')}</tbody></table></div>`
    : '';
  const findings = a.findings.length
    ? `<ul class="dec-findings">${a.findings.map((f) => `<li class="sev-${f.severity}"><span class="sev">${LABEL[f.severity]}</span> ${esc(f.text)}</li>`).join('')}</ul>`
    : '<p class="dec-ok">No problems in this response on its own. Leaks between shoppers only show across requests: that is what the action checks.</p>';
  return verdict + layers + findings;
}

const input = document.getElementById('dec-input') as HTMLTextAreaElement | null;
const out = document.getElementById('dec-output');
const presets = document.getElementById('dec-presets');
if (input && out && presets) {
  const update = () => (out.innerHTML = render(input.value));
  presets.innerHTML = Object.keys(PRESETS)
    .map((k) => `<button type="button" class="btn" data-preset="${esc(k)}">${esc(k)}</button>`)
    .join('');
  presets.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button[data-preset]');
    if (!b) return;
    input.value = PRESETS[b.getAttribute('data-preset')!];
    update();
  });
  input.addEventListener('input', update);
  document.getElementById('dec-clear')?.addEventListener('click', () => {
    input.value = '';
    update();
    input.focus();
  });
  update();
  document.documentElement.classList.add('dec-ready');
}
