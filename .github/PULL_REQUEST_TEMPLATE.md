## Summary

<!-- Briefly describe what this pull request changes and why. -->

## Upstream Source Grounding (for `./docs/` changes)

<!-- If modifying ./docs/, cite the audited package version(s) and upstream module/symbol path(s) verified (e.g., langgraph 1.3.6 — libs/langgraph/langgraph/pregel/_algo.py::apply_writes). Write "N/A — tooling/site change only" if ./docs/ is untouched. -->

## Verification

- [ ] `npm run build` completes without errors
- [ ] `npm run verify` passes route parity, directive compilation, and link/anchor checks
- [ ] For non-content PRs: `node scripts/verify-build.mjs --frozen-docs` confirms zero modifications to `./docs/`
- [ ] For `src/` UI or styling changes: verified in both light and dark modes via `npm run preview`
