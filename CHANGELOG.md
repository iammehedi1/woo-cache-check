# Changelog

All notable changes to this action. Versions follow semver; `@v1` always points at the latest 1.x release.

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
