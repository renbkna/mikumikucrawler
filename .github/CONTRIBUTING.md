# contributing

follow the [quick start](../README.md#quick-start) to install Bun, dependencies and Chromium.
you don't need a running dev server for verification.

## local checks

run `bun run verify` (or `bun run check`) for TypeScript, Biome, tests and a
production build. the check selects the Bun version pinned in [package.json](../package.json)
from your PATH. run `bun run hooks:install` to enable local Git hooks.

browser tests need an unprivileged user with Chromium sandbox support.
if Linux is missing browser libraries, run `bunx playwright install --with-deps chromium`.

## benchmark

run `bun run build`, then `bun run bench` to crawl, render and watch a generated local site.
name `crawl`, `render` or `map` to run one of them. `--root ../other` measures another
checkout on the same site. [the tool](../tools/benchmark.ts) explains the numbers.

## coverage

[Verify](workflows/verify.yml) runs the full suite, including Chromium, on pull requests and
pushes to main. the job summary uses totals across all measured lines and functions.
Bun's console summary averages percentages per file. download
`bun-coverage` for LCOV data. Bun measures modules loaded in its own process.
code that runs only inside Chromium is outside those counts.

## mutation testing

after verification passes, StrykerJS runs on the push introducing its config
to main, Mondays at 04:23 UTC and through **Actions → Verify → Run workflow**.
each [scope](../stryker.config.mjs) runs a focused Bun suite against its mutants.
browser-only interactions stay in the regular suite. the command runner
reports whether the suite failed for each mutant, without per-test attribution.

download the HTML and JSON reports from each mutation job within 14 days.
review survivors before setting a score threshold. a surviving mutant does
not fail the workflow on its own.

for a local baseline with Node.js 24 and the pinned Bun on PATH, run
`MUTATION_SCOPE=storage bun run mutate --dryRunOnly`. omit `--dryRunOnly`
to run that campaign. the default scope is `crawl`. reports go under
`reports/mutation/<scope>/`. the sandbox excludes `tsconfig.json` because
Stryker's project rewriter uses an API removed in TypeScript 7. Bun loads
TypeScript directly and the regular verification step typechecks the project.
