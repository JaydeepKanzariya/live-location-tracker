## What & Why

<!-- Briefly describe what changed and the problem or requirement it addresses. -->

## Verification Evidence

- [ ] `npm run v1:format:check`
- [ ] `npm run v1:lint`
- [ ] `npm run v1:typecheck`
- [ ] `npm run v1:build` (web initial JS gzip <= 200 KB; no OTel SDK in web bundle)
- [ ] `npm run v1:test`
- [ ] `npm test` (v0 prototype safety net)
- [ ] Relevant integration / stack / Playwright e2e checks (paste command summaries below)

```text
Paste exact commands and concise results here.
```

## Screenshots / Traces (if UI or observability changed)

<!-- Attach before/after screenshots or Grafana/Tempo captures as applicable. -->

## Checklist

- [ ] No secrets, `.env` files, or VM IPs committed (`gitleaks` clean).
- [ ] `docs/STATUS.md` updated if scope, known limits, or deviations changed.
- [ ] Non-negotiable rules in `docs/BUILD-PROMPT.md` §4 preserved.
