#!/usr/bin/env node
// SIMULATION ONLY. A tiny seeded "WooCommerce-like" store with a built-in page cache.
// It is not WooCommerce and runs no PHP. Products, shoppers and sessions are fictional.
//
//   node fixture/store.mjs --mode correct       --port 10510
//   node fixture/store.mjs --mode misconfigured --port 10511
//
// correct:       caches anonymous catalog pages only; bypasses cart, checkout, account and any
//                request carrying a WooCommerce session or logged-in cookie (like a sane page cache).
// misconfigured: caches every 200 response keyed by URL only (ignores cookies, caches /cart/),
//                and the home page starts a session for everyone, so the cookie gets cached and replayed.
import http from 'node:http';
import { randomBytes } from 'node:crypto';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
};
const mode = arg('mode', 'correct');
const port = Number(arg('port', '10510'));
if (!['correct', 'misconfigured'].includes(mode)) throw new Error('--mode must be correct or misconfigured');

const PRODUCTS = {
  101: { slug: 'fictional-mug', name: 'Fictional Mug', price: '12.00' },
  202: { slug: 'fictional-tote', name: 'Fictional Tote', price: '18.00' },
};
const carts = new Map(); // session id -> product ids
const users = new Map(); // logged-in token -> fictional username
const issued = []; // every cookie value handed out, exposed at /__sim/issued so tests can prove none leak into reports
const cache = new Map(); // cache key -> { status, headers, body, at }

const token = () => randomBytes(12).toString('hex');
const issue = (v) => (issued.push(v), v);

function parseCookies(req) {
  return Object.fromEntries(
    (req.headers.cookie || '')
      .split(';')
      .map((p) => p.trim().split('='))
      .filter(([k, v]) => k && v),
  );
}

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title} | Fictional Store (simulation)</title></head>
<body><p><strong>Simulation:</strong> seeded WooCommerce-like store for woo-cache-check tests (${mode} mode). Not WooCommerce.</p>
<nav><a href="/">Home</a> <a href="/shop/">Shop</a> <a href="/cart/">Cart</a> <a href="/checkout/">Checkout</a> <a href="/my-account/">My account</a></nav>
<main><h1>${title}</h1>${body}</main></body></html>`;

const productList = () =>
  '<ul>' + Object.entries(PRODUCTS).map(([id, p]) => `<li><a href="/product/${p.slug}/">${p.name}</a> $${p.price} <a href="/?add-to-cart=${id}">Add to cart</a></li>`).join('') + '</ul>';

const NO_STORE = 'no-store, no-cache, must-revalidate, max-age=0, private';

function render(url, c) {
  const sid = c.wp_woocommerce_session_sim;
  const user = users.get(c.wordpress_logged_in_sim);
  const items = (carts.get(sid) || []).map((id) => PRODUCTS[id].name);
  const p = url.pathname;
  const priv = mode === 'correct' ? NO_STORE : 'public, max-age=600';
  if (p === '/') {
    const headers = { 'cache-control': 'public, max-age=600' };
    // Misconfiguration: a plugin starts a WooCommerce session for every visitor on the home page.
    if (mode === 'misconfigured' && !sid) headers['set-cookie'] = [`wp_woocommerce_session_sim=${issue(token())}; Path=/; HttpOnly`];
    return { status: 200, headers, body: page('Fictional Store', productList()) };
  }
  if (p === '/shop/') return { status: 200, headers: { 'cache-control': 'public, max-age=600' }, body: page('Shop', productList()) };
  const prod = Object.values(PRODUCTS).find((x) => p === `/product/${x.slug}/`);
  if (prod) return { status: 200, headers: { 'cache-control': 'public, max-age=600' }, body: page(prod.name, `<p>$${prod.price}</p>`) };
  if (p === '/cart/')
    return { status: 200, headers: { 'cache-control': priv }, body: page('Cart', items.length ? `<ul>${items.map((n) => `<li>${n}</li>`).join('')}</ul>` : '<p>Your cart is empty.</p>') };
  if (p === '/checkout/')
    return { status: 200, headers: { 'cache-control': priv }, body: page('Checkout', `<p>${items.length} item(s). No payment is taken in this simulation.</p>`) };
  if (p === '/my-account/')
    return { status: 200, headers: { 'cache-control': priv }, body: page('My account', user ? `<p>Hello ${user}</p>` : '<p>Please log in.</p>') };
  // Lets tests prove a redirect to a non-allowlisted host is refused.
  if (p === '/redirect-out/') return { status: 302, headers: { location: 'http://example.invalid/' }, body: '' };
  return { status: 404, headers: { 'cache-control': 'no-store' }, body: page('Not found', '') };
}

function send(res, { status, headers, body }, extra) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers, ...extra });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://store.invalid');
  const c = parseCookies(req);

  if (url.pathname === '/healthz') return send(res, { status: 200, headers: { 'cache-control': 'no-store' }, body: 'ok' });
  if (url.pathname === '/__sim/issued') return send(res, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(issued) });

  // Actions are never cached.
  const add = url.searchParams.get('add-to-cart');
  if (add && PRODUCTS[add]) {
    const sid = c.wp_woocommerce_session_sim || issue(token());
    carts.set(sid, [...(carts.get(sid) || []), Number(add)]);
    return send(res, {
      status: 302,
      headers: { location: '/cart/', 'cache-control': NO_STORE, 'set-cookie': [`wp_woocommerce_session_sim=${sid}; Path=/; HttpOnly`, 'woocommerce_items_in_cart=1; Path=/'] },
      body: '',
    });
  }
  const login = url.searchParams.get('sim-login');
  if (login) {
    const t = issue(token());
    users.set(t, login.replace(/[^a-z0-9-]/gi, '').slice(0, 32));
    return send(res, { status: 302, headers: { location: '/my-account/', 'cache-control': NO_STORE, 'set-cookie': [`wordpress_logged_in_sim=${t}; Path=/; HttpOnly`] }, body: '' });
  }

  const key = url.pathname + url.search;
  const bypassPath = /^\/(cart|checkout|my-account)\//.test(url.pathname);
  const hasSession = Object.keys(c).some((k) => /^(wp_woocommerce_session_|woocommerce_items_in_cart|wordpress_logged_in_)/.test(k));
  const cacheable = req.method === 'GET' && (mode === 'misconfigured' || (!bypassPath && !hasSession));

  const hit = cacheable && cache.get(key);
  if (hit) return send(res, hit, { 'x-cache': 'HIT', age: String(Math.max(1, Math.floor((Date.now() - hit.at) / 1000))) });

  const out = render(url, c);
  if (cacheable && out.status === 200) cache.set(key, { ...out, at: Date.now() });
  send(res, out, { 'x-cache': cacheable ? 'MISS' : 'BYPASS' });
});

server.listen(port, '127.0.0.1', () => console.log(`[simulation] fictional store (${mode}) on http://127.0.0.1:${port}`));
