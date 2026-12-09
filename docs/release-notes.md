# Release notes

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
