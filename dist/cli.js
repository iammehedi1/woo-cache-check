#!/usr/bin/env node

// src/run.ts
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// src/profiles.ts
var SERVED_FROM_CACHE = /* @__PURE__ */ new Set(["HIT", "STALE", "UPDATING", "REVALIDATED"]);
var upstreamStatus = (v) => {
  const s = v.trim().toUpperCase();
  return ["HIT", "STALE", "UPDATING", "REVALIDATED", "MISS", "EXPIRED", "BYPASS"].find((x) => x === s) ?? "UNKNOWN";
};
var NGINX_HEADERS = ["x-fastcgi-cache", "x-nginx-cache", "x-proxy-cache", "x-cache-status", "x-cache-enabled-status", "x-srcache-fetch-status"];
var PROFILES = [
  {
    id: "cloudflare",
    label: "Cloudflare (cf-cache-status)",
    headers: ["cf-cache-status"],
    read(get) {
      const raw = get("cf-cache-status");
      if (raw === null) return null;
      const s = raw.trim().toUpperCase();
      const status = s === "NONE" || s === "UNKNOWN" ? "DYNAMIC" : s === "DYNAMIC" ? "DYNAMIC" : upstreamStatus(s);
      return { profile: "cloudflare", header: "cf-cache-status", raw, status };
    }
  },
  {
    id: "litespeed",
    label: "LiteSpeed (x-litespeed-cache)",
    headers: ["x-litespeed-cache"],
    read(get) {
      const raw = get("x-litespeed-cache");
      if (raw === null) return null;
      const parts = raw.toLowerCase().split(",").map((x) => x.trim());
      const status = parts.includes("private") ? "PRIVATE" : parts[0] === "hit" ? "HIT" : parts[0] === "miss" ? "MISS" : "UNKNOWN";
      return { profile: "litespeed", header: "x-litespeed-cache", raw, status };
    }
  },
  {
    id: "nginx",
    label: "nginx fastcgi_cache / proxy_cache ($upstream_cache_status)",
    headers: NGINX_HEADERS,
    read(get) {
      for (const h of NGINX_HEADERS) {
        const raw = get(h);
        if (raw !== null) return { profile: "nginx", header: h, raw, status: upstreamStatus(raw) };
      }
      return null;
    }
  },
  {
    id: "varnish",
    label: "Varnish (X-Varnish transaction IDs, Age)",
    headers: ["x-varnish"],
    read(get) {
      const raw = get("x-varnish");
      if (raw === null) return null;
      const ids = raw.trim().split(/\s+/).filter((x) => /^\d+$/.test(x));
      return { profile: "varnish", header: "x-varnish", raw, status: ids.length >= 2 ? "HIT" : ids.length === 1 ? "MISS" : "UNKNOWN" };
    }
  },
  {
    id: "fastly",
    label: "Fastly (X-Served-By, X-Cache)",
    headers: ["x-served-by", "x-cache"],
    read(get) {
      const servedBy = get("x-served-by");
      const xc = get("x-cache");
      if (servedBy === null || !/cache-/i.test(servedBy) || xc === null) return null;
      const last = xc.split(",").map((x) => x.trim().toUpperCase()).at(-1) ?? "";
      return { profile: "fastly", header: "x-cache", raw: xc, status: last.startsWith("HIT") ? "HIT" : last.startsWith("MISS") ? "MISS" : last.startsWith("PASS") ? "BYPASS" : "UNKNOWN" };
    }
  },
  {
    id: "generic",
    label: "Generic (X-Cache, Age)",
    headers: ["x-cache", "age"],
    read(get) {
      const xc = get("x-cache");
      if (xc !== null) {
        const s = xc.toUpperCase();
        const status = /\bHIT\b/.test(s) ? "HIT" : /\bMISS\b/.test(s) ? "MISS" : /\b(BYPASS|PASS)\b/.test(s) ? "BYPASS" : /\bEXPIRED\b/.test(s) ? "EXPIRED" : "UNKNOWN";
        return { profile: "generic", header: "x-cache", raw: xc, status };
      }
      const age = get("age");
      if (age !== null && /^\d+$/.test(age.trim())) return { profile: "generic", header: "age", raw: age, status: Number(age) > 0 ? "HIT" : "MISS" };
      return null;
    }
  }
];
var PROFILE_IDS = PROFILES.map((p) => p.id);
function parseProfiles(input) {
  const ids = input.split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (!ids.length || ids.length === 1 && ids[0] === "auto") return [...PROFILE_IDS];
  for (const id of ids) if (!PROFILE_IDS.includes(id)) throw new Error(`Unknown cache-profile "${id}". Use auto or any of: ${PROFILE_IDS.join(", ")}.`);
  return ids;
}
function readLayers(get, enabled = PROFILE_IDS) {
  const layers = [];
  for (const p of PROFILES) {
    if (!enabled.includes(p.id)) continue;
    if (p.id === "generic" && layers.some((l2) => l2.profile === "fastly")) continue;
    const l = p.read(get);
    if (!l) continue;
    if (p.id === "generic" && l.header === "age" && layers.length) continue;
    layers.push(l);
  }
  return layers;
}
var servedFromCache = (layers) => layers.some((l) => SERVED_FROM_CACHE.has(l.status));
function headerGetter(source) {
  if (typeof source !== "string") return (n) => source.get(n);
  const map = /* @__PURE__ */ new Map();
  for (const line of source.split(/\r?\n/)) {
    const m = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+):\s?(.*)$/.exec(line.trim());
    if (!m) continue;
    const k = m[1].toLowerCase();
    map.set(k, [...map.get(k) ?? [], m[2].trim()]);
  }
  return (n) => {
    const v = map.get(n.toLowerCase());
    if (!v) return null;
    return n.toLowerCase() === "set-cookie" ? v.join("\n") : v.join(", ");
  };
}
function analyzeResponse(get, enabled = PROFILE_IDS) {
  const layers = readLayers(get, enabled);
  const cached = servedFromCache(layers);
  const findings = [];
  const setCookie = get("set-cookie");
  const cc = (get("cache-control") ?? "").toLowerCase();
  const vary = (get("vary") ?? "").toLowerCase().split(",").map((x) => x.trim());
  if (!layers.length) findings.push({ id: "no-cache-header", severity: "info", text: "No known cache status header. Add one (for example add_header X-FastCGI-Cache $upstream_cache_status) or set hit rules." });
  if (cached && setCookie)
    findings.push({ id: "set-cookie-on-hit", severity: "critical", text: "Served from cache WITH Set-Cookie: every visitor who gets this object receives the same cookie (shared session)." });
  if (cached && /\b(private|no-store)\b/.test(cc))
    findings.push({ id: "private-but-cached", severity: "high", text: `Origin said "${cc}" but a shared cache served it: the cache ignores Cache-Control (fastcgi_ignore_headers or an override rule).` });
  if (vary.includes("*")) findings.push({ id: "vary-star", severity: "medium", text: "Vary: * makes the response uncacheable for most caches." });
  if (vary.includes("cookie"))
    findings.push({ id: "vary-cookie", severity: "low", text: "Vary: Cookie splits the cache per cookie string. Cloudflare ignores it for HTML, so it is not a safe way to separate shoppers." });
  if (!cached && !setCookie && /\bpublic\b|s-maxage|max-age=[1-9]/.test(cc) && layers.length)
    findings.push({ id: "cacheable-not-cached", severity: "info", text: "Response is marked cacheable but no layer served it from cache (first request, or a bypass rule matched)." });
  return { layers, cached, findings };
}

// src/check.ts
var VERSION = "1.1.0";
var DEFAULTS = {
  allowedHosts: "127.0.0.1\nlocalhost",
  catalogPaths: "/\n/shop/\n/product/fictional-mug/",
  bypassPaths: "/cart/\n/checkout/\n/my-account/",
  cartPath: "/cart/",
  accountPath: "/my-account/",
  repeat: "3",
  cacheProfile: "auto",
  sessionAAddToCart: "/?add-to-cart=101",
  sessionAMarker: "Fictional Mug",
  sessionBAddToCart: "/?add-to-cart=202",
  sessionBMarker: "Fictional Tote",
  loginPath: "/?sim-login=fictional-alex",
  loginMarker: "Hello fictional-alex",
  fragmentsPath: "/?wc-ajax=get_refreshed_fragments",
  storeApiPath: "/wp-json/wc/store/v1/cart",
  timeoutMs: "10000"
};
var RefusedTargetError = class extends Error {
};
var list = (s) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
var HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
function parseRules(text) {
  return text.split("\n").map((l) => l.trim()).filter(Boolean).map((line) => {
    const i = line.indexOf(":");
    if (i < 1) throw new Error(`Invalid hit rule "${line}". Use "header-name: regex".`);
    const header = line.slice(0, i).trim().toLowerCase();
    const source = line.slice(i + 1).trim();
    if (!HEADER_NAME.test(header)) throw new Error(`Invalid hit rule "${line}": "${header}" is not a valid header name.`);
    if (!source) throw new Error(`Invalid hit rule "${line}": the regex is empty.`);
    let pattern;
    try {
      pattern = new RegExp(source, "i");
    } catch (err) {
      throw new Error(`Invalid hit rule "${line}": ${err instanceof Error ? err.message : String(err)}`);
    }
    return { header, pattern };
  });
}
var bool = (s, name) => {
  const x = s.trim().toLowerCase();
  if (["true", "yes", "1", "on"].includes(x)) return true;
  if (["false", "no", "0", "off"].includes(x)) return false;
  throw new Error(`Input "${name}" must be true or false.`);
};
function buildConfig(get) {
  const v = (name, fallback) => {
    const x = get(name)?.trim();
    return x ? x : fallback;
  };
  const off = (name, fallback) => v(name, fallback) === "none" ? "" : v(name, fallback);
  const baseUrl = get("base-url")?.trim();
  if (!baseUrl) throw new Error('Input "base-url" is required.');
  const repeat = Number(v("repeat", DEFAULTS.repeat));
  if (!Number.isInteger(repeat) || repeat < 2 || repeat > 20) throw new Error('Input "repeat" must be an integer from 2 to 20.');
  const timeoutMs = Number(v("timeout-ms", DEFAULTS.timeoutMs));
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100 || timeoutMs > 12e4) throw new Error('Input "timeout-ms" must be a number from 100 to 120000.');
  const loginUsername = v("login-username", "");
  const loginPassword = get("login-password") ?? "";
  if (loginUsername && !loginPassword) throw new Error('Input "login-password" is required when "login-username" is set.');
  const rulesText = get("hit-rules")?.trim();
  return {
    baseUrl,
    allowedHosts: list(v("allowed-hosts", DEFAULTS.allowedHosts)).map((h) => h.toLowerCase()),
    catalogPaths: list(v("catalog-paths", DEFAULTS.catalogPaths)),
    bypassPaths: list(v("bypass-paths", DEFAULTS.bypassPaths)),
    cartPath: v("cart-path", DEFAULTS.cartPath),
    accountPath: v("account-path", DEFAULTS.accountPath),
    repeat,
    hitRules: rulesText ? parseRules(rulesText) : null,
    profiles: parseProfiles(v("cache-profile", DEFAULTS.cacheProfile)),
    sessionA: { addToCart: v("session-a-add-to-cart", DEFAULTS.sessionAAddToCart), marker: v("session-a-marker", DEFAULTS.sessionAMarker) },
    sessionB: { addToCart: v("session-b-add-to-cart", DEFAULTS.sessionBAddToCart), marker: v("session-b-marker", DEFAULTS.sessionBMarker) },
    // "none" disables a path-based check (an empty input falls back to the default).
    loginPath: off("login-path", DEFAULTS.loginPath),
    loginMarker: v("login-marker", DEFAULTS.loginMarker),
    loginUsername,
    loginPassword,
    fragmentsPath: off("fragments-path", DEFAULTS.fragmentsPath),
    storeApiPath: off("store-api-path", DEFAULTS.storeApiPath),
    utmCheck: bool(v("utm-check", "true"), "utm-check"),
    strict: bool(v("strict", "false"), "strict"),
    timeoutMs
  };
}
function assertAllowed(url, allowedHosts) {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RefusedTargetError(`Refused target "${url.protocol}" URL: only http and https are allowed.`);
  }
  if (url.username || url.password) {
    throw new RefusedTargetError("Refused target URL with credentials: remove the user name and password from the URL.");
  }
  const host = url.hostname.toLowerCase();
  if (!allowedHosts.includes(host)) {
    throw new RefusedTargetError(`Refused target host "${host}": it is not in allowed-hosts (${allowedHosts.join(", ")}).`);
  }
}
var SENSITIVE = /^(cookie|set-cookie|authorization|proxy-authorization)$|session|token|auth|nonce|csrf|secret|key/i;
function redactHeaders(h) {
  return Object.fromEntries(Object.entries(h).map(([k, val]) => [k, SENSITIVE.test(k) ? "[redacted]" : val]));
}
function isHit(headers, rules) {
  return rules.some((r) => {
    const val = headers.get(r.header);
    return val !== null && r.pattern.test(val.trim());
  });
}
var SESSION_COOKIE = /^(wp_woocommerce_session_|wordpress_logged_in_|wordpress_sec_)/i;
var jar = (name) => ({ name, cookies: /* @__PURE__ */ new Map() });
var rand = () => Math.random().toString(36).slice(2, 10);
var withQuery = (path, q) => `${path}${path.includes("?") ? "&" : "?"}${q}`;
var Checker = class {
  constructor(cfg) {
    this.cfg = cfg;
    assertAllowed(new URL(cfg.baseUrl), cfg.allowedHosts);
    if (cfg.loginPassword) this.secrets.add(cfg.loginPassword);
  }
  cfg;
  secrets = /* @__PURE__ */ new Set();
  log = [];
  layersSeen = /* @__PURE__ */ new Map();
  remember(setCookies, j) {
    for (const sc of setCookies) {
      const parts = sc.split(";");
      const pair = parts[0];
      const eq = pair.indexOf("=");
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value) this.secrets.add(value);
      if (!j) continue;
      let maxAge = null;
      let expiresAt = null;
      for (const attr of parts.slice(1)) {
        const i = attr.indexOf("=");
        const key = (i === -1 ? attr : attr.slice(0, i)).trim().toLowerCase();
        const attrValue = i === -1 ? "" : attr.slice(i + 1).trim();
        if (key === "max-age") {
          if (/^-?\d+$/.test(attrValue)) maxAge = Number(attrValue);
        } else if (key === "expires") {
          const t = Date.parse(attrValue);
          if (Number.isFinite(t)) expiresAt = t;
        }
      }
      const removed = !value || value === "deleted" || (maxAge !== null ? maxAge <= 0 : expiresAt !== null ? expiresAt <= Date.now() : /expires=thu, 01[- ]jan[- ]1970/i.test(sc));
      if (removed) j.cookies.delete(name);
      else j.cookies.set(name, value);
    }
  }
  /** One HTTP request. Redirects are followed by hand so every hop is checked against the allowlist and logged. */
  async request(method, path, j, form, hops = 0) {
    const url = new URL(path, this.cfg.baseUrl);
    assertAllowed(url, this.cfg.allowedHosts);
    const headers = { "user-agent": `woo-cache-check/${VERSION}`, accept: "text/html,application/json;q=0.9,*/*;q=0.8" };
    if (j && j.cookies.size) headers.cookie = [...j.cookies].map(([k, val]) => `${k}=${val}`).join("; ");
    if (form) headers["content-type"] = "application/x-www-form-urlencoded";
    const res = await fetch(url, { method, redirect: "manual", headers, body: form?.toString(), signal: AbortSignal.timeout(this.cfg.timeoutMs) });
    const setCookies = res.headers.getSetCookie();
    this.remember(setCookies, j);
    const obs = this.observe(0, res);
    this.log.push({
      who: j?.name ?? "anonymous",
      method,
      path: url.pathname + url.search,
      obs,
      setCookieNames: setCookies.map((c) => c.split("=")[0].trim())
    });
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && loc) {
      await res.arrayBuffer();
      if (hops >= 5) throw new Error(`Too many redirects from ${url.pathname}`);
      return this.request("GET", new URL(loc, url).href, j, void 0, hops + 1);
    }
    return { res, body: await res.text(), obs };
  }
  get(path, j) {
    return this.request("GET", path, j);
  }
  observe(n, res) {
    const { layers, cached } = analyzeResponse(headerGetter(res.headers), this.cfg.profiles);
    for (const l of layers) this.layersSeen.set(`${l.profile}:${l.header}`, `${l.profile} (${l.header})`);
    const decision = (this.cfg.hitRules ? isHit(res.headers, this.cfg.hitRules) : cached) ? "HIT" : "BYPASS";
    const keep = /* @__PURE__ */ new Set(["cache-control", "set-cookie", "vary", "age", ...layers.map((l) => l.header), ...(this.cfg.hitRules ?? []).map((r) => r.header)]);
    const headers = {};
    res.headers.forEach((val, k) => {
      if (keep.has(k)) headers[k] = val;
    });
    return {
      n,
      status: res.status,
      decision,
      cache: layers.length ? layers.map((l) => `${l.header}: ${l.raw}`).join("; ") : "no cache header",
      headers: redactHeaders(headers)
    };
  }
  async repeatGet(path, j) {
    const obs = [];
    let body = "";
    for (let n = 1; n <= this.cfg.repeat; n++) {
      const r = await this.get(path, j);
      obs.push({ ...r.obs, n });
      body = r.body;
    }
    return { obs, body };
  }
  /** Real WooCommerce login form: read the nonce from a cache-busting URL (so the probe never primes the cache), then POST. */
  async formLogin(j) {
    const c = this.cfg;
    const page = await this.get(withQuery(c.accountPath, `wcc-login=${rand()}`), j);
    const input = (name) => {
      const tag = page.body.match(new RegExp(`<input[^>]*name=["']${name}["'][^>]*>`, "i"))?.[0];
      return tag?.match(/value=["']([^"']*)["']/i)?.[1];
    };
    const nonce = input("woocommerce-login-nonce");
    if (!nonce) return `No WooCommerce login form (woocommerce-login-nonce) on ${c.accountPath}`;
    const form = new URLSearchParams({ username: c.loginUsername, password: c.loginPassword, "woocommerce-login-nonce": nonce, _wp_http_referer: input("_wp_http_referer") ?? c.accountPath, login: "Log in" });
    await this.request("POST", c.accountPath, j, form);
    return [...j.cookies.keys()].some((k) => k.startsWith("wordpress_logged_in_")) ? null : "Login form did not set a wordpress_logged_in_ cookie (wrong credentials, or a security plugin blocked the POST)";
  }
  async run() {
    const c = this.cfg;
    const results = [];
    const add = (r) => results.push({ actual: r.observations.at(-1)?.decision ?? "-", ...r, pass: r.status !== "fail" });
    const hitsOf = (obs) => obs.filter((o) => o.decision === "HIT");
    const catalogHits = [];
    for (const path of c.catalogPaths) {
      const { obs } = await this.repeatGet(path);
      const last = obs.at(-1);
      const ok200 = obs.every((o) => o.status === 200);
      catalogHits.push(...hitsOf(obs));
      add({
        id: "catalog-hit",
        journey: "catalog",
        severity: "medium",
        name: `Anonymous catalog ${path}`,
        path,
        expected: "HIT after warm-up",
        status: ok200 && last.decision === "HIT" ? "pass" : "fail",
        detail: !ok200 ? `Non-200 status: ${obs.map((o) => o.status).join(", ")}` : last.decision === "HIT" ? `HIT on request ${obs.findIndex((o) => o.decision === "HIT") + 1} of ${obs.length} (${last.cache})` : `No HIT after ${obs.length} requests (${last.cache}). Every anonymous visitor reaches PHP.`,
        observations: obs
      });
    }
    if (catalogHits.length) {
      const varies = [...new Set(catalogHits.map((o) => o.headers.vary).filter(Boolean))];
      const star = varies.some((v) => /(^|,)\s*\*/.test(v));
      const cookie = varies.some((v) => /\bcookie\b/i.test(v));
      add({
        id: "vary",
        journey: "headers",
        severity: star ? "medium" : "low",
        name: "Vary on cached catalog responses",
        path: c.catalogPaths.join(" "),
        expected: "no Vary: Cookie or Vary: *",
        actual: varies.join(" | ") || "none",
        status: star || cookie ? "warn" : "pass",
        detail: star ? "Vary: * on a cached page: most caches treat it as uncacheable, browsers revalidate every time." : cookie ? "Vary: Cookie: the cache keeps one copy per cookie string (analytics cookies make that one per visitor), and Cloudflare ignores Vary for HTML, so it does not separate shoppers there." : varies.length ? `Vary: ${varies.join(" | ")}` : "No Vary header on cached catalog pages.",
        observations: catalogHits.slice(0, 3)
      });
    }
    if (c.utmCheck && c.catalogPaths.length) {
      const base = c.catalogPaths[1] ?? c.catalogPaths[0];
      const path = withQuery(base, `utm_source=woo-cache-check&utm_medium=test&utm_campaign=${rand()}`);
      const a = await this.get(path);
      const b = await this.get(path);
      const obs = [{ ...a.obs, n: 1 }, { ...b.obs, n: 2 }];
      const first = a.obs.decision === "HIT";
      add({
        id: "utm-cache-key",
        journey: "catalog",
        severity: "low",
        name: `utm_* parameters share the cache entry of ${base}`,
        path: `${base}?utm_\u2026`,
        expected: "HIT on the first request with a new utm_campaign value",
        status: first ? "pass" : "warn",
        detail: first ? "utm_* parameters are ignored in the cache key: a never-seen campaign value was a HIT." : b.obs.decision === "HIT" ? "Each utm_* value is its own cache entry: the first visit from every new campaign link runs PHP, and the cache fills with copies." : "Requests with utm_* parameters are never cached: all campaign traffic reaches PHP.",
        observations: obs
      });
    }
    const jarA = jar("session A");
    const jarB = jar("session B");
    await this.get(c.sessionA.addToCart, jarA);
    await this.get(c.sessionB.addToCart, jarB);
    const pairs = [
      ["A", jarA, c.sessionA.marker, c.sessionB.marker],
      ["B", jarB, c.sessionB.marker, c.sessionA.marker]
    ];
    for (const [label, j, own, other] of pairs) {
      const { obs, body } = await this.repeatGet(c.cartPath, j);
      const sawOwn = body.includes(own);
      const sawOther = body.includes(other);
      const hit = hitsOf(obs).length > 0;
      add({
        id: "cart-session-separation",
        journey: "session-separation",
        severity: sawOther ? "critical" : "high",
        name: `Session ${label} sees only its own cart`,
        path: c.cartPath,
        expected: `BYPASS, shows "${own}", never "${other}"`,
        status: sawOwn && !sawOther && !hit ? "pass" : "fail",
        detail: sawOther ? `Session ${label} saw the other shopper's item "${other}": cart pages are shared between visitors` : !sawOwn ? `Session ${label} did not see its own item "${own}"${hit ? " (cart served from cache)" : ""}` : hit ? "Cart was served from cache" : "Own item only, never cached",
        observations: obs
      });
    }
    for (const [id, label, path] of [
      ["cart-fragments-session-separation", "Cart fragments (wc-ajax)", c.fragmentsPath],
      ["store-api-session-separation", "Store API cart", c.storeApiPath]
    ]) {
      if (!path) continue;
      const a = await this.repeatGet(path, jarA);
      const b = await this.repeatGet(path, jarB);
      const obs = [...a.obs, ...b.obs.map((o) => ({ ...o, n: o.n + a.obs.length }))];
      const missing = [...a.obs, ...b.obs].every((o) => o.status === 404);
      const leakA = b.body.includes(c.sessionA.marker);
      const leakB = a.body.includes(c.sessionB.marker);
      const leak = leakA || leakB;
      const hits = hitsOf(obs);
      add({
        id,
        journey: "session-separation",
        severity: leak ? "critical" : "high",
        name: `${label} never cached or shared`,
        path,
        expected: "BYPASS for both sessions, no item of the other session",
        actual: missing ? "404" : leak ? "LEAK" : hits.length ? "HIT" : "BYPASS",
        status: missing ? "skip" : leak || hits.length ? "fail" : "pass",
        detail: missing ? `${path} returned 404 for both sessions: endpoint not present, check skipped` : leakA ? `Session B received session A's cart data ("${c.sessionA.marker}") from ${path}` : leakB ? `Session A received session B's cart data ("${c.sessionB.marker}") from ${path}` : hits.length ? `HIT on request ${hits.map((o) => o.n).join(", ")} of ${obs.length} (requests 1-${a.obs.length} session A, then session B)` : `${obs.length} of ${obs.length} requests bypassed (sessions A and B)`,
        observations: obs
      });
    }
    {
      const jarC = jar("session C");
      const r = await this.get(c.sessionA.addToCart, jarC);
      const shared = [...jarC.cookies].filter(([k, val]) => SESSION_COOKIE.test(k) && [...jarA.cookies, ...jarB.cookies].some(([k2, v2]) => k2 === k && v2 === val)).map(([k]) => k);
      const issuedToA = [...jarA.cookies.keys()].some((k) => SESSION_COOKIE.test(k));
      add({
        id: "session-cookie-replay",
        journey: "session-separation",
        severity: "critical",
        name: "A new shopper never receives another shopper's session cookie",
        path: c.sessionA.addToCart,
        expected: "fresh session cookie for session C",
        actual: shared.length ? "SHARED" : "separate",
        status: !issuedToA ? "skip" : shared.length ? "fail" : "pass",
        detail: !issuedToA ? "Session A received no WooCommerce session cookie, so there is nothing to compare" : shared.length ? `Session C was handed session A's ${shared.join(", ")} (value hidden): a cached response replayed Set-Cookie, so both shoppers now share one cart` : "Session C got its own session cookie",
        observations: [{ ...r.obs, n: 1 }]
      });
    }
    if (c.loginUsername || c.loginPath) {
      const jarL = jar("logged-in");
      const loginError = c.loginUsername ? await this.formLogin(jarL) : (await this.get(c.loginPath, jarL), null);
      const acct = await this.repeatGet(c.accountPath, jarL);
      const acctHit = hitsOf(acct.obs).length > 0;
      const shown = acct.body.includes(c.loginMarker);
      add({
        id: "logged-in-account-bypass",
        journey: "logged-in",
        severity: "high",
        name: "Logged-in account page bypasses cache",
        path: c.accountPath,
        expected: `BYPASS, shows "${c.loginMarker}"`,
        status: !loginError && !acctHit && shown ? "pass" : "fail",
        detail: loginError ?? (acctHit ? "Account page was served from cache to a logged-in user" : shown ? "Bypassed, logged-in content shown" : `Login marker "${c.loginMarker}" not found`),
        observations: acct.obs
      });
      const anon = await this.repeatGet(c.accountPath);
      const leak = anon.body.includes(c.loginMarker);
      add({
        id: "logged-in-content-leak",
        journey: "logged-in",
        severity: "critical",
        name: "Anonymous visitor never sees the logged-in account",
        path: c.accountPath,
        expected: `no "${c.loginMarker}"`,
        actual: leak ? "LEAK" : "no leak",
        status: leak ? "fail" : "pass",
        detail: leak ? "Anonymous request received the logged-in account page from cache" : "Logged-in content not visible to anonymous visitor",
        observations: anon.obs
      });
      const catPath = c.catalogPaths[0] ?? "/";
      const cat = await this.repeatGet(catPath, jarL);
      const catHit = hitsOf(cat.obs).length > 0;
      add({
        id: "logged-in-catalog-bypass",
        journey: "logged-in",
        severity: "high",
        name: `Logged-in catalog ${catPath} bypasses cache`,
        path: catPath,
        expected: "BYPASS",
        status: loginError ? "skip" : catHit ? "fail" : "pass",
        detail: loginError ?? (catHit ? "Logged-in user was served the shared anonymous page (admin bar, account links and nonces are wrong or stale)" : "Bypassed for logged-in user"),
        observations: cat.obs
      });
    }
    for (const path of c.bypassPaths) {
      for (const [who, j] of [
        ["anonymous", void 0],
        ["session A", jarA]
      ]) {
        const { obs } = await this.repeatGet(path, j);
        const hits = hitsOf(obs);
        add({
          id: "bypass-route",
          journey: "bypass",
          severity: "high",
          name: `${path} bypasses cache (${who})`,
          path,
          expected: "BYPASS on every request",
          actual: hits.length ? "HIT" : "BYPASS",
          status: hits.length ? "fail" : "pass",
          detail: hits.length ? `HIT on request ${hits.map((o) => o.n).join(", ")} of ${obs.length} (${hits[0].cache})` : `${obs.length} of ${obs.length} bypassed`,
          observations: obs
        });
      }
    }
    {
      const bad = this.log.filter((l) => l.obs.decision === "HIT" && l.setCookieNames.length);
      const paths = [...new Set(bad.map((l) => l.path))];
      add({
        id: "set-cookie-on-cached-response",
        journey: "headers",
        severity: "critical",
        name: "No cached response sets a cookie",
        path: paths.join(" ") || `${this.log.length} requests`,
        expected: "no Set-Cookie on any HIT",
        actual: bad.length ? "Set-Cookie on HIT" : "none",
        status: bad.length ? "fail" : "pass",
        detail: bad.length ? `${bad.length} cached response(s) carried Set-Cookie (${[...new Set(bad.flatMap((l) => l.setCookieNames))].join(", ")}) on ${paths.join(", ")}: the cache stored a session cookie and hands it to every visitor` : `Checked all ${this.log.length} responses of this run, including redirects and login`,
        observations: bad.slice(0, 6).map((l, i) => ({ ...l.obs, n: i + 1 }))
      });
    }
    if (c.strict) {
      for (const r of results) if (r.status === "warn") Object.assign(r, { status: "fail", pass: false });
    }
    const count = (s) => results.filter((r) => r.status === s).length;
    const failed = count("fail");
    return {
      tool: "woo-cache-check",
      version: VERSION,
      target: new URL(c.baseUrl).origin,
      ok: failed === 0,
      passed: count("pass"),
      failed,
      warned: count("warn"),
      skipped: count("skip"),
      generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
      layers: [...this.layersSeen.values()],
      rules: c.hitRules ? c.hitRules.map((r) => `${r.header}: ${r.pattern.source}`) : PROFILES.filter((p) => c.profiles.includes(p.id)).map((p) => `profile ${p.id}: ${p.label}`),
      results
    };
  }
  // Final safety net: strip every cookie value (and the login password) this run ever handled from any text we emit.
  scrub(text) {
    let out2 = text;
    for (const s of [...this.secrets].sort((a, b) => b.length - a.length)) if (s.length >= 4) out2 = out2.split(s).join("[redacted]");
    return out2;
  }
  // Scrub the report's free-text values before serialising, so a cookie value that happens to match a
  // status word or a JSON/XML token cannot corrupt the JSON, XML or Markdown structure. Schema fields
  // that are fixed by the checker stay intact; header maps are scrubbed by value, not by header name.
  scrubReport(report) {
    const results = report.results.map((r) => ({
      ...r,
      id: r.id,
      journey: r.journey,
      severity: r.severity,
      status: r.status,
      name: this.scrub(r.name),
      path: this.scrub(r.path),
      expected: this.scrub(r.expected),
      actual: this.scrub(r.actual),
      detail: this.scrub(r.detail),
      observations: r.observations.map((o) => ({
        ...o,
        n: o.n,
        status: o.status,
        decision: o.decision,
        cache: this.scrub(o.cache),
        headers: Object.fromEntries(Object.entries(o.headers).map(([k, v]) => [this.scrub(k), this.scrub(v)]))
      }))
    }));
    return {
      ...report,
      tool: report.tool,
      version: report.version,
      target: report.target,
      generatedAt: report.generatedAt,
      layers: report.layers,
      rules: report.rules.map((x) => this.scrub(x)),
      results
    };
  }
};

// src/output.ts
var LABEL = { pass: "PASS", fail: "FAIL", warn: "WARN", skip: "SKIP" };
var RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
var cell = (s) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
var seq = (r) => r.observations.map((o) => o.decision === "HIT" ? "H" : "\xB7").join("");
function toMarkdown(r) {
  const problems = r.results.filter((x) => x.status === "fail" || x.status === "warn").sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const rows = r.results.map(
    (x) => `| ${LABEL[x.status]} | ${x.severity} | ${x.journey} | \`${cell(x.path)}\` | ${cell(x.name)} | \`${seq(x)}\` | ${cell(x.detail)} |`
  );
  return [
    `### woo-cache-check ${r.version}: ${r.ok ? "PASS" : "FAIL"} (${r.passed} passed, ${r.failed} failed, ${r.warned} warning${r.warned === 1 ? "" : "s"}${r.skipped ? `, ${r.skipped} skipped` : ""})`,
    "",
    `Target \`${r.target}\` \xB7 cache layers seen: ${r.layers.length ? r.layers.map((l) => `\`${l}\``).join(", ") : "none (no known cache header)"}`,
    "",
    ...problems.length ? ["**Findings, most severe first**", "", ...problems.map((x) => `- **${LABEL[x.status]} ${x.severity}** ${cell(x.name)}: ${cell(x.detail)}`), ""] : ["No failures or warnings.", ""],
    "<details><summary>All checks</summary>",
    "",
    "| Result | Severity | Journey | Path | Check | Requests | Detail |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "`Requests`: one character per request in order, `H` = served from a shared cache, `\xB7` = not.",
    "",
    "</details>",
    "",
    "Cookie, Set-Cookie, Authorization and session header values are redacted."
  ].join("\n");
}
var xml = (s) => s.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);
function toJUnit(r) {
  const journeys = [...new Set(r.results.map((x) => x.journey))];
  const suites = journeys.map((j) => {
    const rs = r.results.filter((x) => x.journey === j);
    const cases = rs.map((x) => {
      const inner = x.status === "fail" ? `<failure message="${xml(x.detail)}" type="${x.severity}">${xml(`${x.expected}
${x.observations.map((o) => `#${o.n} ${o.status} ${o.decision} ${o.cache}`).join("\n")}`)}</failure>` : x.status === "skip" ? `<skipped message="${xml(x.detail)}"/>` : `<system-out>${xml(`${LABEL[x.status]}: ${x.detail}`)}</system-out>`;
      return `    <testcase classname="woo-cache-check.${xml(j)}" name="${xml(x.name)}">${inner}</testcase>`;
    });
    return `  <testsuite name="${xml(j)}" tests="${rs.length}" failures="${rs.filter((x) => x.status === "fail").length}" skipped="${rs.filter((x) => x.status === "skip").length}" timestamp="${r.generatedAt}">
${cases.join("\n")}
  </testsuite>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="woo-cache-check ${xml(r.target)}" tests="${r.results.length}" failures="${r.failed}" skipped="${r.skipped}">
${suites.join("\n")}
</testsuites>
`;
}
var SECURITY_SEVERITY = { critical: "9.5", high: "7.5", medium: "5.0", low: "3.0", info: "0.0" };
var RULE_HELP = {
  "catalog-hit": "Anonymous catalog pages should be served from the page cache after one warm-up request.",
  vary: "Vary: Cookie or Vary: * on cached HTML fragments the cache or makes it uncacheable.",
  "utm-cache-key": "Campaign parameters (utm_*) should be removed from the cache key so campaign links reuse the cached page.",
  "cart-session-separation": "Cart pages are per shopper and must never be served from a shared cache.",
  "cart-fragments-session-separation": "wc-ajax=get_refreshed_fragments returns the mini cart of the current shopper and must bypass the cache.",
  "store-api-session-separation": "The Store API cart endpoint returns the current shopper's cart and must bypass the cache.",
  "session-cookie-replay": "A cache that stores Set-Cookie hands one shopper's session cookie to the next shopper.",
  "logged-in-account-bypass": "Logged-in requests (wordpress_logged_in_ cookie) must bypass the shared cache.",
  "logged-in-content-leak": "An anonymous visitor must never receive a page rendered for a logged-in user.",
  "logged-in-catalog-bypass": "Logged-in users must not get the shared anonymous copy of catalog pages.",
  "bypass-route": "Cart, checkout and account routes must bypass the cache, with or without a session cookie.",
  "set-cookie-on-cached-response": "A response served from a shared cache must never carry Set-Cookie."
};
function toSarif(r, workflowPath = ".github/workflows") {
  const findings = r.results.filter((x) => x.status === "fail" || x.status === "warn");
  const ids = [...new Set(r.results.map((x) => x.id))];
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "woo-cache-check",
            version: r.version,
            informationUri: "https://github.com/iammehedi1/woo-cache-check",
            rules: ids.map((id) => {
              const worst = r.results.filter((x) => x.id === id).sort((a, b) => RANK[a.severity] - RANK[b.severity])[0];
              return {
                id,
                name: id.replace(/(^|-)(\w)/g, (_, __, ch) => ch.toUpperCase()),
                shortDescription: { text: RULE_HELP[id] ?? id },
                helpUri: `https://github.com/iammehedi1/woo-cache-check#checks`,
                properties: { tags: ["cache", "woocommerce", "security"], "security-severity": SECURITY_SEVERITY[worst.severity] }
              };
            })
          }
        },
        results: findings.map((x) => ({
          ruleId: x.id,
          level: x.status === "fail" ? "error" : "warning",
          message: { text: `${x.name} on ${r.target}${x.path}: ${x.detail}` },
          locations: [{ physicalLocation: { artifactLocation: { uri: workflowPath }, region: { startLine: 1 } } }],
          partialFingerprints: { checkPath: `${x.id}:${x.name}` },
          properties: { severity: x.severity, target: r.target }
        }))
      }
    ]
  };
}

// src/run.ts
var write = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
async function execute(input, workflowPath, defaultReportPath = "woo-cache-check-report.json") {
  let checker;
  try {
    checker = new Checker(buildConfig(input));
    const report = checker.scrubReport(await checker.run());
    const json2 = JSON.stringify(report, null, 2);
    const markdown = toMarkdown(report);
    const files = {};
    const reportPath = input("report-path")?.trim() || defaultReportPath;
    if (reportPath) write(reportPath, json2 + "\n"), files["report-path"] = reportPath;
    const junit = input("junit-path")?.trim();
    if (junit) write(junit, toJUnit(report)), files["junit-path"] = junit;
    const sarif = input("sarif-path")?.trim();
    if (sarif) write(sarif, JSON.stringify(toSarif(report, workflowPath), null, 2) + "\n"), files["sarif-path"] = sarif;
    return { result: report.ok ? "pass" : "fail", report, json: json2, markdown, files };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { result: err instanceof RefusedTargetError ? "refused" : "error", error: checker ? checker.scrub(msg) : msg, files: {} };
  }
}

// src/cli.ts
var HELP = `woo-cache-check ${VERSION}: check a WooCommerce store's page cache for leaks and misses.

Usage:
  woo-cache-check --base-url <url> [--allowed-hosts <h1,h2>] [options]

Every action input works as --<input-name> <value> (see action.yml), for example:
  --cache-profile auto|cloudflare,nginx,varnish,litespeed,fastly,generic
  --catalog-paths "/,/shop/"     --bypass-paths "/cart/,/checkout/,/my-account/"
  --session-a-add-to-cart "/?add-to-cart=101" --session-a-marker "Product One"
  --login-username <user> --login-password-env <ENV_VAR>   (password is read from that env var)
  --report-path report.json --junit-path junit.xml --sarif-path results.sarif
  --strict true                  (warnings fail the run)

Output:
  --json         print the redacted JSON report to stdout instead of the Markdown summary
  --help         this text      --version   print the version

Exit codes: 0 pass, 1 one or more checks failed, 2 target refused (not in --allowed-hosts), 3 error or bad usage.
Only GET requests are sent, plus one POST to the WooCommerce login form when --login-username is set.`;
var argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h") || !argv.length) {
  console.log(HELP);
  process.exit(argv.length ? 0 : 3);
}
if (argv.includes("--version")) {
  console.log(VERSION);
  process.exit(0);
}
var inputs = /* @__PURE__ */ new Map();
var json = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--json") {
    json = true;
    continue;
  }
  const m = /^--([a-z0-9-]+)(?:=(.*))?$/.exec(a);
  if (!m) {
    console.error(`Unexpected argument "${a}". Run with --help.`);
    process.exit(3);
  }
  const value = m[2] ?? argv[++i];
  if (value === void 0) {
    console.error(`Missing value for --${m[1]}.`);
    process.exit(3);
  }
  inputs.set(m[1], value);
}
if (inputs.has("login-password")) {
  console.error("Use --login-password-env <ENV_VAR> instead of --login-password.");
  process.exit(3);
}
var pwEnv = inputs.get("login-password-env");
if (pwEnv) inputs.set("login-password", process.env[pwEnv] ?? "");
var out = await execute((n) => inputs.get(n), void 0, "");
if (out.report) {
  console.log(json ? out.json : out.markdown);
} else {
  if (json) console.log(JSON.stringify({ result: out.result, error: out.error }));
  console.error(`woo-cache-check: ${out.result}: ${out.error}`);
}
process.exitCode = { pass: 0, fail: 1, refused: 2, error: 3 }[out.result];
