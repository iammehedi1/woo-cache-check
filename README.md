# woo-cache-check

A GitHub Action and CLI that walks fictional shoppers through a WooCommerce staging store and fails the build when the page cache leaks: one shopper's cart shown to another, a session cookie replayed from cache, a logged-in page served to a stranger, cart fragments or the Store API cached.

[![CI](https://github.com/iammehedi1/woo-cache-check/actions/workflows/ci.yml/badge.svg)](https://github.com/iammehedi1/woo-cache-check/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/iammehedi1/woo-cache-check)](https://github.com/iammehedi1/woo-cache-check/releases)
[![Marketplace](https://img.shields.io/badge/GitHub%20Marketplace-WooCommerce%20Cache%20Leak%20Check-blue?logo=github)](https://github.com/marketplace/actions/woocommerce-cache-leak-check)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[![Verification report: correct nginx config passes, leaky config fails with 6 critical findings](docs/report-desktop.png)](https://iammehedi1.github.io/woo-cache-check/)

**Verification report:** https://iammehedi1.github.io/woo-cache-check/ — rebuilt by CI on every push to `main` from that commit's run against real WooCommerce.

## Why it exists

A page cache in front of WooCommerce is the fastest way to make a store quick and the fastest way to leak customer data. The classic failures are not "the cache is off": they are a cart page cached for the first shopper, `fastcgi_ignore_headers Set-Cookie` storing a session cookie and handing it to the next visitor, or a logged-in account page served to anonymous traffic. One `curl -I` on one URL cannot see any of that. You need several shoppers with separate cookie jars, in the right order, comparing what each one actually received.

## Quick start

```yaml
# .github/workflows/cache-check.yml
- uses: iammehedi1/woo-cache-check@v1
  with:
    base-url: https://staging.example.test
    allowed-hosts: staging.example.test
    session-a-add-to-cart: /?add-to-cart=101   # a real product ID on your staging store
    session-a-marker: Example Product One       # text the cart shows for it
    session-b-add-to-cart: /?add-to-cart=202
    session-b-marker: Example Product Two
    login-username: cache-check-customer       # optional: a throwaway customer
    login-password: ${{ secrets.CACHE_CHECK_PASSWORD }}
    login-marker: woocommerce-MyAccount-navigation
    sarif-path: cache-check.sarif               # optional: code scanning alerts
```

Full caller workflow: [`examples/caller.yml`](examples/caller.yml). The same checks from a laptop, no install beyond Node 20+:

```sh
git clone https://github.com/iammehedi1/woo-cache-check && cd woo-cache-check
node dist/cli.js --base-url https://staging.example.test --allowed-hosts staging.example.test --json > report.json
echo $?   # 0 pass, 1 checks failed, 2 host refused, 3 error
```

## Example output

Real job summary from CI, WooCommerce 11.3.2 on WordPress 7.2 behind nginx 1.27.5 with the deliberately [leaky config](lab/nginx/leaky.conf) (excerpt):

```text
### woo-cache-check 1.1.0: FAIL (4 passed, 15 failed, 1 warning)
Target http://127.0.0.1:10521 · cache layers seen: nginx (x-fastcgi-cache)

- FAIL critical Session B sees only its own cart: Session B saw the other shopper's item "Fictional Mug": cart pages are shared between visitors
- FAIL critical Cart fragments (wc-ajax) never cached or shared: Session B received session A's cart data ("Fictional Mug") from /?wc-ajax=get_refreshed_fragments
- FAIL critical Store API cart never cached or shared: Session B received session A's cart data ("Fictional Mug") from /wp-json/wc/store/v1/cart
- FAIL critical A new shopper never receives another shopper's session cookie: Session C was handed session A's wp_woocommerce_session_47df… (value hidden): a cached response replayed Set-Cookie, so both shoppers now share one cart
- FAIL critical Anonymous visitor never sees the logged-in account: Anonymous request received the logged-in account page from cache
- FAIL critical No cached response sets a cookie: 1 cached response(s) carried Set-Cookie (…) on /?add-to-cart=12
- FAIL high     /cart/ bypasses cache (anonymous): HIT on request 1, 2, 3 of 3 (x-fastcgi-cache: HIT)
- WARN low      utm_* parameters share the cache entry of /shop/: Each utm_* value is its own cache entry …
```

The same run against the [correct config](lab/nginx/correct.conf) on the same WordPress install: 20 of 20 passed. Raw JSON, JUnit and SARIF from that run are linked at the bottom of the [report](https://iammehedi1.github.io/woo-cache-check/#method).

## How it works

```mermaid
flowchart LR
  subgraph Journeys["Shopper journeys (one cookie jar each)"]
    C[Anonymous catalog<br/>warm-up, then HIT?]
    U[utm_* campaign URL]
    A[Shopper A adds Mug]
    B[Shopper B adds Tote]
    F[Cart page, wc-ajax fragments,<br/>Store API cart: A then B]
    R[Shopper C repeats<br/>A's add-to-cart URL]
    L[Customer logs in via the<br/>WooCommerce form, then a stranger]
    X[Cart, checkout, account:<br/>anonymous and with a cart cookie]
  end
  Journeys --> G{Host allowlist<br/>every redirect hop}
  G --> S[(Store behind<br/>page cache)]
  S --> P[Profiles read every cache layer:<br/>Cloudflare, nginx, Varnish,<br/>LiteSpeed, Fastly, generic]
  P --> J[Judge by what each shopper<br/>received + Set-Cookie on any HIT]
  J --> O[Job summary, JSON,<br/>JUnit, SARIF, exit code]
```

Decisions that are not obvious:

- **Judge by content, not by header.** A cache can say `MISS` and still be wrong (stale private data from a layer you forgot), and `HIT` on a cart page is only a problem because of whose cart it is. The session checks look for shopper A's product name in shopper B's cart page, fragments and Store API response.
- **The replay probe.** Shopper C requests the exact add-to-cart URL shopper A used. If a cache stored that response with its `Set-Cookie`, C receives A's `wp_woocommerce_session_*` value and now edits A's cart. The action compares cookie values in memory and prints only cookie names.
- **Cookies derived from cart contents are not identity.** `woocommerce_cart_hash` is the same for any two shoppers with the same items. The first CI run against real WooCommerce flagged that as a shared session; it is now excluded (see `src/check.ts`, `SESSION_COOKIE`), with a fixture that reproduces it.
- **Every layer, not one header.** Cloudflare in front of nginx sends both `cf-cache-status: DYNAMIC` and `x-fastcgi-cache: HIT`. The response counts as served from cache when any shared layer says `HIT`, `STALE`, `UPDATING` or `REVALIDATED`. LiteSpeed `hit,private` is a per-visitor cache and does not count; Varnish is read from the number of IDs in `X-Varnish`; Fastly from the edge (last) value of `X-Cache` under shielding.
- **The login probe never primes the cache.** The WooCommerce login nonce is read from `/my-account/?wcc-login=<random>`, so the anonymous login page is not stored under `/my-account/` before the logged-in journey runs.
- **No runtime dependencies.** Inputs are `INPUT_*` env vars, outputs go to `GITHUB_OUTPUT`; esbuild bundles `dist/index.js` (38 KB). CI rebuilds and fails if `dist/` differs from source.
- **Two layers of redaction.** Sensitive header values are replaced before they enter the report, and every cookie value and the login password are scrubbed from report fields before output is written.

## Checks

| Check | Severity | Fails when | Why it matters |
| --- | --- | --- | --- |
| `catalog-hit` | medium | last anonymous request to a catalog path is not served from cache | every visitor reaches PHP |
| `cart-session-separation` | critical / high | shopper B's cart shows A's item, or a cart page is a HIT | shared carts, leaked names and addresses on checkout |
| `cart-fragments-session-separation` | critical / high | `?wc-ajax=get_refreshed_fragments` is a HIT or carries the other shopper's item | mini cart in the header shows a stranger's cart |
| `store-api-session-separation` | critical / high | `/wp-json/wc/store/v1/cart` is a HIT or carries the other shopper's item | Cart and Checkout blocks read this endpoint |
| `session-cookie-replay` | critical | shopper C receives a `wp_woocommerce_session_*` / `wordpress_logged_in_*` value issued to A | two shoppers share one session |
| `set-cookie-on-cached-response` | critical | any response served from cache, in the whole run, carries `Set-Cookie` | the cache hands one cookie to everyone |
| `logged-in-account-bypass` | high | account page is a HIT for a logged-in customer | stale or foreign account data |
| `logged-in-content-leak` | critical | an anonymous request after the login gets the logged-in page | personal data to strangers |
| `logged-in-catalog-bypass` | high | catalog is a HIT for a logged-in customer | wrong admin bar, links and stale nonces |
| `bypass-route` | high | cart, checkout or account is a HIT, anonymous or with a cart cookie | the usual source of all of the above |
| `vary` | warning | cached catalog has `Vary: Cookie` or `Vary: *` | cache fragmentation; Cloudflare ignores Vary for HTML |
| `utm-cache-key` | warning | a new `utm_campaign` value is not a HIT | campaign traffic runs PHP and fills the cache with copies |

Warnings do not fail the step unless `strict: true`. Paths can be changed or set to `none`; a Store API path that answers 404 is reported as skipped.

<details><summary>All inputs and outputs</summary>

| Input | Default | Purpose |
| --- | --- | --- |
| `base-url` | required | Store to check. Its host must be in `allowed-hosts`. |
| `allowed-hosts` | `127.0.0.1`, `localhost` | Exact host names the action may contact. Redirect hops are checked too. |
| `cache-profile` | `auto` | `auto`, or a list of `cloudflare`, `nginx`, `varnish`, `litespeed`, `fastly`, `generic`. |
| `hit-rules` | none | Override: `header: regex` per line. When set, only these decide HIT (v1.0 behaviour). |
| `catalog-paths` | `/`, `/shop/`, `/product/fictional-mug/` | Must be served from cache after warm-up. The second path is used for the utm check. |
| `bypass-paths` | `/cart/`, `/checkout/`, `/my-account/` | Must never be served from cache. |
| `cart-path`, `account-path` | `/cart/`, `/my-account/` | Pages used by the session and login journeys. |
| `fragments-path` | `/?wc-ajax=get_refreshed_fragments` | `none` skips. |
| `store-api-path` | `/wp-json/wc/store/v1/cart` | `none` skips; 404 is reported as skipped. |
| `utm-check` | `true` | Campaign parameter check (warning only). |
| `session-a-add-to-cart`, `session-a-marker` | `/?add-to-cart=101`, `Fictional Mug` | Shopper A's product and the text its cart must show. |
| `session-b-add-to-cart`, `session-b-marker` | `/?add-to-cart=202`, `Fictional Tote` | Shopper B's product and text. |
| `login-username`, `login-password` | none | Real WooCommerce login form (one POST with the form nonce). Pass the password from a secret. |
| `login-path`, `login-marker` | `/?sim-login=fictional-alex`, `Hello fictional-alex` | GET login for the simulation; `none` skips. Marker: text only a logged-in account page shows. |
| `repeat` | `3` | Requests per path (2 to 20). |
| `strict` | `false` | Warnings fail the step. |
| `timeout-ms` | `10000` | Per-request timeout. |
| `report-path`, `junit-path`, `sarif-path` | `woo-cache-check-report.json`, none, none | Output files. |

Outputs: `result` (`pass`, `fail`, `refused`, `error`), `failed`, `warned`, `layers`, `report-path`, `junit-path`, `sarif-path`.

</details>

## Compatibility and test matrix

| What | Where | Versions |
| --- | --- | --- |
| Action against real WooCommerce, correct and leaky nginx `fastcgi_cache` | CI only (Docker Compose, `lab/`) | WordPress 7.2, WooCommerce 11.3.2, PHP-FPM 8.3, nginx 1.27, MariaDB 11.4 (versions are read from the stack at run time and printed on the report) |
| Action against the Node simulation (pass, expected failure, refused host) | CI | `runs.using: node24`, ubuntu-latest |
| Published `@v1` tag with v1.0 inputs | CI, every push | whatever `v1` points to |
| 53 Playwright tests: checker, profiles, 2000-case seeded fuzz of the header and rule parsers, CLI exit codes, JUnit/SARIF shape, report page in Chromium (desktop, 390 px, keyboard) | local and CI | Node 20+ |

Cloudflare, Varnish, LiteSpeed and Fastly profiles are tested against recorded header shapes, not live services. Only nginx `fastcgi_cache` has an end-to-end lab.

## Compared with other approaches

- **`curl -sI` in a loop** shows one layer's status for one URL. It is the right tool to debug a single response, and the [header decoder](https://iammehedi1.github.io/woo-cache-check/#decoder) on the report reads its output. It cannot tell you that shopper B received shopper A's cart.
- **Your cache plugin's own exclusion list** (WP Rocket, LiteSpeed Cache, W3 Total Cache, Cloudflare APO) is where the fix usually goes. Those settings are better documented than anything here; this action tests the result from outside, including layers the plugin does not control.
- **Load testing tools** (k6, Locust) can script sessions too, and are better for throughput. They do not ship WooCommerce-specific leak checks or cache-layer parsing.
- **Manual QA in two browsers** catches the same leaks if someone remembers to do it after every config change. This runs on a schedule and on every deploy.

## Limits and safety

- Read-mostly: GET requests only, plus one POST to the WooCommerce login form when `login-username` is set. It adds two products to two fictional carts and creates WooCommerce sessions on the target; run it against staging.
- Refuses any host not in `allowed-hosts` before sending a request, including redirect targets. No wildcards.
- Sends nothing anywhere except the target. Cookie values, session headers and the password never appear in output.
- Cart markers are plain text matches. If your theme renders product names in JavaScript only, pick a marker that is in the HTML (the SKU or the product URL).
- Security plugins that rate-limit or block scripted logins will make the login journey fail with a clear message; use a test-only customer and allowlist the runner if needed.

## Development

```sh
npm ci
npm run build && npm run typecheck
npx playwright test        # starts both simulated stores on 127.0.0.1:10510 and :10511
bash lab/setup.sh          # real WooCommerce lab on :10520 (correct) and :10521 (leaky); needs Docker
```

`fixture/store.mjs` is a seeded Node simulation of a WooCommerce store with a page cache. It is not WooCommerce; the real one only runs in CI.

## Related tools

- [wordpress-vps-blueprint](https://github.com/iammehedi1/wordpress-vps-blueprint): Ansible roles with a WooCommerce-safe nginx fastcgi cache and bypass maps; use it as a reference when the leaky config needs a correct replacement.
- [request-path-inspector](https://github.com/iammehedi1/request-path-inspector): DevTools panel and HAR analyzer for cache layers, cookies and redirect chains; use it to inspect a single page when the action reports a leak.
- [nginx-wp-lint](https://github.com/iammehedi1/nginx-wp-lint): WordPress-aware nginx config linter; use it to check fastcgi cache bypass and `Set-Cookie` rules in the config under test.
- [cache-blockers](https://github.com/iammehedi1/cache-blockers): WordPress plugin that names what stops a page from being cached; use it when a leak or bypass needs attribution inside WordPress rather than at nginx.
- [wp-hosting-doctor](https://github.com/iammehedi1/wp-hosting-doctor): Read-only WP-CLI checks for autoload, object cache, cron and PHP limits; use it to rule out hosting configuration before blaming the page cache.

## License

MIT. Report fonts: Public Sans and JetBrains Mono, SIL Open Font License 1.1 ([`report/fonts/OFL.txt`](report/fonts/OFL.txt)).
