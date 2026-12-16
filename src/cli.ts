// Command-line entry point: the same checks as the action, for a laptop or any CI system.
//   node dist/cli.js --base-url https://staging.example.test --allowed-hosts staging.example.test
import { execute } from './run.ts';
import { VERSION } from './check.ts';

const HELP = `woo-cache-check ${VERSION}: check a WooCommerce store's page cache for leaks and misses.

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

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h') || !argv.length) {
  console.log(HELP);
  process.exit(argv.length ? 0 : 3);
}
if (argv.includes('--version')) {
  console.log(VERSION);
  process.exit(0);
}

const inputs = new Map<string, string>();
let json = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--json') {
    json = true;
    continue;
  }
  const m = /^--([a-z0-9-]+)(?:=(.*))?$/.exec(a);
  if (!m) {
    console.error(`Unexpected argument "${a}". Run with --help.`);
    process.exit(3);
  }
  const value = m[2] ?? argv[++i];
  if (value === undefined) {
    console.error(`Missing value for --${m[1]}.`);
    process.exit(3);
  }
  inputs.set(m[1], value);
}
// Keep passwords out of shell history and process lists: the CLI only takes the name of an env var.
if (inputs.has('login-password')) {
  console.error('Use --login-password-env <ENV_VAR> instead of --login-password.');
  process.exit(3);
}
const pwEnv = inputs.get('login-password-env');
if (pwEnv) inputs.set('login-password', process.env[pwEnv] ?? '');

const out = await execute((n) => inputs.get(n), undefined, '');
if (out.report) {
  console.log(json ? out.json : out.markdown);
} else {
  if (json) console.log(JSON.stringify({ result: out.result, error: out.error }));
  console.error(`woo-cache-check: ${out.result}: ${out.error}`);
}
process.exitCode = { pass: 0, fail: 1, refused: 2, error: 3 }[out.result];
