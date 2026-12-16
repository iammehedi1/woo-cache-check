# Changelog

All notable changes to this action. Versions follow semver; `@v1` always points at the latest 1.x release.

## 1.1.1 (2026-12-17)

### Fixed
- `hit-rules` rejects invalid header names, empty regexes and malformed patterns before any request with a readable error, instead of failing later inside `Headers.get`.
- Target URLs with embedded credentials are refused without echoing the user name or password in output.
- Cookie deletion from `Set-Cookie` honours `Max-Age` and any past `Expires` date, not only empty/`deleted`/1970 values; malformed empty `Max-Age` attributes keep the cookie instead of deleting it.
- Report scrubbing runs on report fields before JSON, JUnit, SARIF and Markdown are built, so a cookie value matching a token such as `true` or `pass` cannot corrupt the output or make the run fail. Header maps are scrubbed by value, so response headers named `version`, `id` or `status` do not bypass scrubbing.
- A skipped Store API endpoint reports `actual: "404"`, and cart-fragments/Store API leak details name the shopper that actually received the other item.
- The logged-in catalog check is skipped when the login fails instead of reporting a misleading failure or pass.
- The header decoder accepts the full HTTP header-name token syntax (for example names containing `_`).
- Verification report journey headings count skipped checks truthfully, including alongside failures; non-http(s) server URL values fall back to https://github.com; and commit/repository/run values from the environment are HTML-escaped.
- The simulated store ignores unknown `add-to-cart` ids instead of crashing on prototype names such as `constructor` or `__proto__`.

## 1.1.0 (2026-12-16)

Compatible with 1.0: every 1.0 input keeps its meaning, and an explicit `hit-rules` still decides HIT exactly as before.

### Added
- Cache header profiles, read on every response: Cloudflare, nginx (`X-FastCGI-Cache` and the other `$upstream_cache_status` headers), Varnish, LiteSpeed, Fastly, generic `X-Cache`/`Age`. `cache-profile: auto` (default) reads all of them; `STALE`, `UPDATING` and `REVALIDATED` count as served from cache; LiteSpeed `hit,private` does not.
- Checks: cart fragments (`wc-ajax`) and Store API cart per shopper; session cookie replay (a third shopper repeating shopper A's add-to-cart URL); `Set-Cookie` on any cached response across the whole run, including redirects; `Vary` and `utm_*` cache key (warnings).
- Real WooCommerce login form (`login-username`, `login-password`), with the nonce read from a cache-busting URL.
- Severity per check, `warn` and `skip` statuses, `strict` input; outputs `warned` and `layers`.
- JUnit XML (`junit-path`) and SARIF 2.1.0 (`sarif-path`) output.
- CLI (`node dist/cli.js`) with `--json`, `--help` and exit codes 0/1/2/3.
- CI runs the action against real WooCommerce behind nginx `fastcgi_cache` with a correct and a deliberately leaky config, and against the published `@v1` tag.
- Verification report redesigned, with a browser header decoder that runs the same profile code.

### Changed
- `runs.using: node24` (GitHub deprecated the Node 20 runtime for actions).
- Job summary lists findings by severity first; the full table is collapsed.
- The default `catalog` check no longer reports Set-Cookie itself; the run-wide `set-cookie-on-cached-response` check does.

### Fixed
- `woocommerce_cart_hash` is not treated as a session identifier (same cart contents give the same hash; found against real WooCommerce).

## 1.0.0 (2026-12-09)

First release: catalog HIT, bypass routes, two-shopper cart separation, GET login journey, exact host allowlist, redaction, Pages report built from a Node simulation.
