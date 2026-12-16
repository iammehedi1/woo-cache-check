# Release notes

## v1.1.0 (2026-12-16)

Compatible with v1.0 (`@v1` moves to this release). Full list in [CHANGELOG.md](../CHANGELOG.md).

### Tested commit

Code, report and tests were last changed and tested at `5f96d8b93dbc` in CI run
https://github.com/iammehedi1/woo-cache-check/actions/runs/49776128489 (success, all 5 jobs). This notes file, a
mobile spacing fix in `report/styles.css` and the README screenshot are committed after that, so the final commit,
its CI run and the `v1.1.0` tag are listed in the GitHub Release body; the Pages report shows the SHA it was built from.

### Checks run locally (macOS, Node 24.24)

```sh
npm run build        # esbuild: dist/index.js (action), dist/cli.js (CLI), dist/decoder.js (browser)
npm run typecheck    # tsc --noEmit, strict
npx playwright test  # 40 passed: checker on both simulated stores, profiles, seeded fuzz (2x2000 cases),
                     # CLI exit codes, JUnit/SARIF shape, redaction, report page in Chromium
bash -n lab/setup.sh # syntax only; ruby YAML.load_file on ci.yml, action.yml, caller.yml, compose.yml
```

Not available locally: Docker (the WooCommerce lab), shellcheck, actionlint.

### Checks run only in CI (GitHub Actions, ubuntu-latest)

- `test`: `npm ci`, typecheck, rebuild + `git diff --exit-code -- dist/`, `npx playwright test`.
- `action-simulation`: `uses: ./` against the simulation in correct mode (asserts `result=pass`), misconfigured
  mode (asserts outcome `failure`, `result=fail` and 7 named failing check ids via `scripts/assert-failures.mjs`),
  `https://example.com` (asserts `result=refused`), and the published `iammehedi1/woo-cache-check@v1` with v1.0 inputs.
- `real-woocommerce`: `lab/setup.sh` starts MariaDB 11.4, WordPress 7.2 on PHP-FPM 8.3.37, WooCommerce 11.3.2
  (latest at run time, version recorded in `woo-stack.json`) and nginx 1.27.5 with two server blocks.
  `uses: ./` against the correct block: 20 of 20 passed. Against the leaky block: 15 failed, 6 critical, 1 warning;
  CI asserts the 7 expected failing check ids. CI also greps the evidence for the throwaway customer password.
- `pages-build`, `pages-deploy`: report built from those artifacts (artifact name `github-pages-<run_attempt>`).

Found by the real WooCommerce run and fixed before release: two shoppers with the same cart items get the same
`woocommerce_cart_hash`, which the first version wrongly reported as a shared session (run 49774142131).

### Publication

- Repo: https://github.com/iammehedi1/woo-cache-check; description, homepage and 11 topics set.
- Pages: https://iammehedi1.github.io/woo-cache-check/ deployed by run 49776128489.

### Verification at the published URL (commit 5f96d8b)

- `curl`: page, `styles.css`, `decoder.js`, both fonts, `OFL.txt` and all 13 evidence files return 200.
- Playwright Chromium, 1440x900 and 390x844: commit `5f96d8b93dbc` and run link shown, both fonts loaded, no
  console errors or failed requests (one transient `ERR_NETWORK_CHANGED` on the first desktop load, clean on rerun),
  no horizontal scroll at 390 px.
- Keyboard: skip link is the first stop and moves focus to `main`; 48 tab stops, all with a visible 3 px outline;
  the decoder works from the keyboard (preset button + Enter shows "Served from a shared cache" and a Critical finding).
- `impeccable detect`: remaining findings are "cramped padding" on the request squares (they hold only visually hidden
  text) and on the table wrapper (cells have 10 px padding). Inline footer links are 16 px tall (inline-text exception).

### Design process note

`/impeccable` ran as a subagent with no way to ask the owner, so its decision round was not shown; the dealt
direction (inspection report form) was built as assigned. `/ui-ux-pro-max` suggested a dark OLED theme with IBM Plex;
impeccable lists IBM Plex as a category default and asks for light/dark by use scene, so the page is light with
Public Sans and JetBrains Mono. The UI Pro Max checklist (no colour-only state, focus, reduced motion, 390 px) was applied.

### Next

- Varnish and LiteSpeed labs in CI (profiles are tested against recorded headers only).
- Cart and Checkout blocks variant of the lab (the lab uses classic shortcodes; the Store API check covers blocks).
- Publish to GitHub Marketplace (needs the owner to accept the Marketplace agreement in the web UI).

## v1.0.0 (2026-12-09)

First release of the `woo-cache-check` GitHub Action (`iammehedi1/woo-cache-check@v1`).

- Catalog cache HIT check with configurable `header: regex` hit rules.
- Bypass check for cart, checkout and account pages, anonymous and with a cart session.
- Session separation check with two fictional shoppers, and a logged-in journey.
- Exact-match host allowlist (default `127.0.0.1`, `localhost`), checked on every redirect hop.
- Redaction of Cookie, Set-Cookie, Authorization and session header values, plus a scrub of every cookie value received.
- Static verification report on GitHub Pages, built by CI from the tested commit.

### Tested commit

The last code change was tested at `19fd089f6648028e9b301c631a953504f125f489` in CI run
https://github.com/iammehedi1/woo-cache-check/actions/runs/48335236784 (success).
This notes file is committed after that, so it cannot contain its own SHA. The final commit, its CI run and the
`v1.0.0` tag are listed in the GitHub Release body, and the Pages report shows the SHA it was built from.

### Checks run locally (macOS, Node 23)

```sh
npm run build        # esbuild bundle, dist/index.js
npm run typecheck    # tsc --noEmit
npx playwright test  # 15 passed: 13 HTTP/action tests, 2 Chromium report tests
```

Also run by hand: `node dist/index.js` against both simulated stores (correct: 14 passed; misconfigured: 12 of 14 failed, exit 1).

### Checks run only in CI (GitHub Actions, ubuntu-latest)

- `test`: `npm ci`, typecheck, rebuild and `git diff --exit-code -- dist/`, `npx playwright test`.
- `action-pass`: `uses: ./` against the correct store, asserts `result=pass`.
- `action-expected-failure`: `uses: ./` against the misconfigured store with `continue-on-error`, asserts outcome `failure`, `result=fail` and two named failures in the report.
- `action-refuses-host`: `uses: ./` with `base-url: https://example.com`, asserts outcome `failure` and `result=refused`.
- `pages-build` and `pages-deploy`: build the report from those job artifacts and deploy it.

GitHub runs the `node20` action on Node 24 and prints a deprecation warning. The action works on both.

### Publication

- Repo: https://github.com/iammehedi1/woo-cache-check (public)
- Pages: https://iammehedi1.github.io/woo-cache-check/ (deployed by the CI workflow)
- First run 48334691137 failed only in the single-job Pages deploy (deploy-pages could not see the artifact uploaded a moment earlier). Fixed by splitting build and deploy into two jobs.

### Verification at the published URL

- `curl -sSfI`: page, `styles.css`, both fonts, `fonts/OFL.txt`, `report-pass.json`, `report-expected-failure.json` all 200.
- Page shows commit `19fd089f…` and links to run 48335236784.
- Playwright Chromium at 1440x900 and 390x844: fonts loaded, no console errors or failed requests, no horizontal scroll, expected-failure box present, 16 keyboard tab stops all with a visible focus outline, skip link first.

### Not done / blockers

- No real WooCommerce container in CI. All checks ran against the labeled Node simulation.
