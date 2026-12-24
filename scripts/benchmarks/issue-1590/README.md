# Issue #1590 Workspace Panel Benchmark

Standalone Playwright Chromium scripts and recorded results used to investigate
[openJiuwen-ai/sciencediscovery#1590](https://github.com/openJiuwen-ai/sciencediscovery/issues/1590)
and verify the fixes in
[openJiuwen-ai/sciencediscovery#2809](https://github.com/openJiuwen-ai/sciencediscovery/pull/2809).

## Files

- `playwright.config.ts`: Runs Desktop Vite dev server on port `4178` (`1600x1000`, `zh-CN`).
- `measure.spec.ts`: Baseline benchmark for `14x3`, `35x3`, and `35x10` sessions/artifacts (wall-clock timings, Chrome Performance trace breakdown, DOM counts, request counts, and `400 ms` delayed loading check).
- `verify-fix.spec.ts`: Verification spec for `/api/sessions/:id/artifact-directory` request counts (`35x10`) and the loading state (`正在加载产物…`) under a `400 ms` delayed load.
- `results.json`: Baseline output collected on commit `11f106acc` (mocked API, `0 ms` backend latency).
- `results-after.json`: Post-fix verification output collected for PR #2809 (`d5aa1f8b7`).

## Running

This directory is intentionally separate from `apps/desktop/e2e` and is not part of CI gates.
From the repository root, ensure the shared Playwright packages resolve (matching `apps/desktop/e2e/README.md`), then run:

```bash
ln -sfn ../../../.e2e/node_modules scripts/benchmarks/issue-1590/node_modules
PLAYWRIGHT_BROWSERS_PATH="$PWD/.e2e/browsers" \
  apps/desktop/e2e/node_modules/.bin/playwright test \
  --config scripts/benchmarks/issue-1590/playwright.config.ts measure.spec.ts
```

Replace `measure.spec.ts` with `verify-fix.spec.ts` to run the post-fix verification spec.
Remove the local `node_modules` symlink before committing if you create one.

## Scope

Measurements use Vite dev + mocked `/api/**` routes to isolate frontend rendering, DOM counts, Chrome trace timings, and request fan-out. Real Python-backed end-to-end latency is not covered by these scripts.
