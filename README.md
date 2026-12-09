# woo-cache-check

A reusable GitHub Action that checks how a WooCommerce staging store behaves behind its page cache:

- Anonymous catalog pages (home, shop, product) become cache **HITs** after warm-up, and no cached response sets a cookie.
- Cart, checkout and account pages **bypass** the cache, anonymous and with a cart session.
- Two fictional shoppers never see each other's cart (**session separation**).
- A logged-in user bypasses the cache, and an anonymous visitor never sees the logged-in account page.

It refuses any host that is not in its allowlist, and it redacts cookie, auth and session header values from all output.

**Verification report:** https://iammehedi1.github.io/woo-cache-check/ (built by CI from the tested commit, with links to the passing run and a labeled expected-failure example).

## Use it

```yaml
- uses: iammehedi1/woo-cache-check@v1
  with:
    base-url: https://staging.example.test
    allowed-hosts: staging.example.test
    hit-rules: |
      cf-cache-status: ^HIT$
      x-cache: \bHIT\b
    login-path: none
```

A full caller workflow is in [`examples/caller.yml`](examples/caller.yml).

| Input | Default | Purpose |
| --- | --- | --- |
| `base-url` | required | Store to check. Its host must be in `allowed-hosts`. |
| `allowed-hosts` | `127.0.0.1`, `localhost` | Exact host names the action may contact. Redirect hops are checked too. |
| `hit-rules` | x-cache, cf-cache-status, x-litespeed-cache, x-proxy-cache HIT, positive `age` | One `header: regex` per line, case-insensitive. Any match means HIT. |
| `catalog-paths` | `/`, `/shop/`, `/product/fictional-mug/` | Must be a HIT after warm-up. |
| `bypass-paths` | `/cart/`, `/checkout/`, `/my-account/` | Must never be a HIT. |
| `cart-path`, `account-path` | `/cart/`, `/my-account/` | Pages used by the session and login journeys. |
| `session-a-add-to-cart`, `session-a-marker` | `/?add-to-cart=101`, `Fictional Mug` | Session A's product and the text its cart must show. |
| `session-b-add-to-cart`, `session-b-marker` | `/?add-to-cart=202`, `Fictional Tote` | Session B's product and text. |
| `login-path`, `login-marker` | `/?sim-login=fictional-alex`, `Hello fictional-alex` | GET login for the simulation. `none` skips the logged-in journey. |
| `repeat` | `3` | Requests per path (2 to 20). |
| `timeout-ms` | `10000` | Per-request timeout. |
| `report-path` | `woo-cache-check-report.json` | Redacted JSON report. |

Outputs: `result` (`pass`, `fail`, `refused`, `error`), `failed` (count), `report-path`. The step fails when any check fails, and a Markdown table goes to the job summary.

## Run it locally

Needs Node 20 or newer.

```sh
npm ci
npm run build                 # bundles src/ into dist/index.js (committed)
npx playwright test           # starts both simulated stores on 127.0.0.1:10510 and :10511
```

Try the action by hand against the simulation:

```sh
npm run fixture:correct &     # or fixture:misconfigured (port 10511)
env 'INPUT_BASE-URL=http://127.0.0.1:10510' node dist/index.js
```

## The fixture is a simulation

`fixture/store.mjs` is a small seeded Node server that imitates a WooCommerce shop with a page cache. It is **not WooCommerce** and runs no PHP. Products, shoppers and sessions are fictional.

- `correct` mode caches anonymous catalog pages only, and bypasses cart, checkout, account and any request with a WooCommerce session or logged-in cookie.
- `misconfigured` mode caches every page by URL only (so `/cart/` is shared between shoppers) and its home page starts a session for every visitor, so the `Set-Cookie` header is cached and replayed.

## Tests

`tests/check.spec.ts` (Playwright test runner, HTTP level):

- the cache decision for every route on the correct store,
- the misconfigured store is reported as failure, with the right reasons,
- the bundled `dist/index.js` passes, fails and sets outputs like it will on GitHub,
- no cookie value the stores ever issued appears in stdout, the report, outputs or the summary,
- non-allowlisted hosts, other IPs, look-alike names, `file:` URLs and off-list redirects are refused.

`tests/report.spec.ts` builds the Pages report and checks it in Chromium: commit SHA, expected-failure label, run link, no horizontal scroll at 390px, skip link.

CI (`.github/workflows/ci.yml`) runs those tests, then runs the action with `uses: ./` against both stores. The misconfigured job uses `continue-on-error` and then asserts that the step failed with `result=fail`. A third job asserts `example.com` is refused. Only when all of that passes does the Pages job build and deploy the report.

## Architecture decisions

- **HTTP, not a browser.** Cache decisions live in response headers. Plain `fetch` with one cookie jar per session is fast, exact and keeps the action small. Playwright is the test runner and checks the report page.
- **No runtime dependencies.** Inputs come from `INPUT_*` env vars and outputs go to `GITHUB_OUTPUT`, so the bundle is one 12 KB file built with esbuild.
- **Two layers of redaction.** Sensitive header values are replaced before they enter the report, and every cookie value received during the run is scrubbed from the final text.
- **Manual redirects.** Each hop is checked against the allowlist, so a redirect cannot carry the scanner to another host.
- **Exact-match allowlist.** No wildcards or suffix matching, so `localhost.example.com` is not `localhost`.

## Known limits

- The CI fixture is a Node simulation. A real WooCommerce container in CI was not built.
- The logged-in journey uses a GET login URL. Real WooCommerce logins are POST forms with a nonce, so for a real staging site set `login-path: none` or add a test-only login endpoint.
- Cart markers are plain text matches on the cart page HTML.
- Only GET requests are sent. Checkout is viewed, never submitted, and no payment runs.
- The action targets `node20` as requested. If GitHub runs it on a newer Node runtime, it still works (no Node 20 specific APIs).

## License

MIT. Report fonts: IBM Plex, SIL Open Font License 1.1 (`report/fonts/OFL.txt`).
