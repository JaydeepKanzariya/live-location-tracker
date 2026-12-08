# Phase 3.2 brief: whole-app UI polish, background-tab heartbeat, themed Keycloak login, history playback

> Hand this file to the AI coding agent doing Phase 3.2. Read all of it before changing anything.
> Repo: `d:\Jaydeep\live-location-tracker` · Written 2026-12-08 · Branch `phase-3.2/ui-polish` from the latest `main` (`4365eae` or later).
> **Runs BEFORE Phase 4** (decided 2026-12-08: one phase at a time). Phase 4 (`docs/PHASE-4-BUILD-PROMPT.md`) starts only after this phase is merged to `main`. Section 8 lists what you must leave ready for it.

---

## 1. Mission

Phases 0 to 3.1 are merged and the app works end to end. Phase 3.1 polished the signed-out login card. Phase 3.2 does the rest of the user-facing work before the demo video is recorded:

| # | Work item | Type | Section |
|---|---|---|---|
| **A** | Background-tab heartbeat fix (Known limit #20) | Bug fix, MUST | 4 |
| **B** | Themed Keycloak login page | Feature, MUST | 5 |
| **C** | History playback scrubber | Feature, MUST | 6 |
| **D** | Whole-app HUD and live-map polish | Polish, MUST | 7 |

The owner has decided to **build all four, properly**. Do them in this order: A is a real bug, B is the second screen every grader sees, and C and D are visual.

**Deliver in two pull requests**, so each review is small and the bug fix lands early:
- **PR 1: Parts A + B** (heartbeat fix, Keycloak theme).
- **PR 2: Parts C + D** (playback, HUD polish), branched from `main` after PR 1 merges.

**Target: both merged by 2026-12-15.** Phase 4 starts right after the merge and needs about nine days; Phase 5 starts 2026-12-25; the deadline is 2026-12-31. The owner has said time is not tight, so build it properly, but a slip here moves everything after it. If a part will not fit, tell the owner early. Do not quietly cut it.

**Not a rewrite.** Keep the architecture, the stores, the contracts and the test hooks. Do not change the backend except where section 5 (Keycloak theme files and realm setting) explicitly allows it.

---

## 2. Read first, in this order

1. `DESIGN.md`: the visual rules. Change a rule only deliberately (section 9).
2. `docs/plan/08-frontend.md` Parts 2 and 3 (Part 3 overrides Part 2), including the §12 "not made by a template" checklist.
3. `docs/STATUS.md`: "Known Limits" #20 and #22, the "Later" list (the HUD polish notes and review warnings are there), and the "Decisions That Deviate from the Plan" table.
4. `docs/UI-IMPROVEMENT-BRIEF.md`, **section 6 only**. Its hard constraints and "known pitfalls" apply to this phase too.
5. Code: `apps/web/src/lib/location-scheduler.ts`, `hooks/useGeolocationStream.ts`, `hooks/useSocketBridge.ts`, `store/usePresenceStore.ts`, `components/map/*`, `components/hud/*`, `api/history.ts`, `styles/signal.css`, `infra/keycloak/tracker-realm.json`, `infra/compose/docker-compose.yml`, `apps/web/e2e/*`.
6. Screenshots: `docs/screenshots/phase-3/` (the live map today) and `docs/screenshots/login-ui/` (the polished login).

---

## 3. Facts checked on 2026-12-08 (do not rediscover them)

- Stack: React 19, Vite, TypeScript strict, Tailwind v4, Leaflet 1.9 / react-leaflet 5, Zustand, TanStack Query, `motion`, `cmdk`, `vaul`, `sonner`, `lucide-react` (the only icon set), self-hosted Geist, Geist Mono and Instrument Serif.
- **Initial JS 162.84 KB gzip, budget 200 KB.** The authenticated workspace is a lazy chunk; the login page is in the initial bundle.
- `LocationSendScheduler` (`apps/web/src/lib/location-scheduler.ts`) runs the stationary heartbeat with `setTimeout` (`heartbeatMs` from `session:ready.settings`, 15 s). **Nothing in `apps/web` listens to `visibilitychange` today.**
- The existing stationary heartbeat **resends the last fix** with a new `eventId` and `occurredAt = now` (STATUS, Phase 3).
- The gateway plausibility check (`apps/gateway/src/location/plausibility.ts`) compares each fix with the previous **accepted** one in `loc:last:<sub>` (**60 s TTL**), using **server `receivedAt`**, never the client clock, and rejects implied speeds above 300 m/s. Every accepted heartbeat refreshes `loc:last` with the old position and a new `receivedAt`. This matters for Part A.
- `GET /api/locations/history` already returns `properties.timestamps` (ISO strings, one per coordinate, ascending) and `properties.count` alongside the `LineString`. `?window=30m|2h|7d` or `from`/`to`, `limit` 1 to 5,000, default 1,000. When there are more points than `limit`, the API keeps the **newest** `limit` points (`ORDER BY recorded_at DESC`, then re-sorted ascending). There is **no "truncated" flag**; infer it from `count === limit`. **Playback needs no backend change.**
- Keycloak is `quay.io/keycloak/keycloak:26.0.7` started with `start-dev --import-realm`. The realm (`infra/keycloak/tracker-realm.json`) sets **no `loginTheme`**, so users see stock Keycloak. `start-dev` already **disables theme caching**, so CSS edits show on reload; no extra flags are needed in dev.
- **Realm import is skipped when the realm already exists.** After changing `tracker-realm.json`, recreate the Keycloak container (`docker compose -f infra/compose/docker-compose.yml up -d --force-recreate keycloak`) or the change will not show. Fresh CI runs always import.
- Checked in the 26.0.7 theme jar: `keycloak.v2/login` has `parent=keycloak`, and its templates keep **`#kc-login`, `username` and `password`**.
- The e2e login helper (`apps/web/e2e/helpers.ts`) fills **`#username`, `#password` and clicks `#kc-login`**. A Keycloak theme must keep those ids.
- **Playwright launches Chromium with `--disable-background-timer-throttling`, `--disable-renderer-backgrounding` and `--disable-backgrounding-occluded-windows`.** Hidden-tab timer throttling therefore **never happens in e2e tests**. Part A's throttling proof has to be a manual run in normal Chrome (section 11).
- Numbers the plan fixes (BUILD-PROMPT rule 9): heartbeat 15 s, client stale fade 25 s, client removal 35 s, server stale 30 s.
- e2e: 6 Playwright tests, 18/18 at `--repeat-each=3`, axe 0 serious or critical. **They run in CI** (`web-e2e` job in `.github/workflows/ci.yml`, retries 0), so every PR you open is checked against the real stack.

---

## 4. Part A: background-tab heartbeat fix (Known limit #20), MUST

**The bug.** Browsers throttle `setTimeout`/`setInterval` in hidden tabs (Chromium after about 5 minutes hidden: once per minute; Safari similar). A stationary user who switches tabs keeps "sharing" but stops heartbeating, so peers see them fade at 25 s and the server drops them at 30 s. On **iOS Safari and most mobile browsers, a backgrounded page is suspended entirely**, so no JavaScript runs at all. No web fix can keep sending from a suspended page, and **the app must say so honestly instead of pretending**.

**Required behaviour:**
0. **Reproduce first.** Before writing the fix, prove the bug on current desktop Chrome (a normal browser, **not** Playwright; see section 3). Sign in as alice and bob in two windows, start sharing as alice while stationary, hide alice's tab for 6+ minutes (Chrome's intensive throttling starts after about 5 minutes hidden), and record the gaps between alice's sends (gateway debug log or the peer's last-seen time) and when bob sees alice fade. Put the before numbers in STATUS. If the bug does not reproduce, stop and report to the owner before building the worker.
1. **Worker-driven tick.** Move the heartbeat (and trailing-send) timing into a small dedicated Web Worker that posts "tick" messages. Dedicated workers are not subject to the same intensive throttling as page timers on desktop Chromium and Firefox. The worker only keeps time; **sending stays on the main thread over the existing socket** (Rule 1 and the session-bound socket are unchanged). If `Worker` is unavailable or the CSP blocks it, fall back to the current timers. Use Vite's `new Worker(new URL('./heartbeat.worker.ts', import.meta.url), { type: 'module' })` so it stays **same-origin** (Phase 4's CSP is `worker-src 'self'`; tell the Phase 4 builder if you need anything else).
2. **Catch up on return, fresh fix first.** On `visibilitychange` to `visible` (and on `pageshow` with `persisted`, for the back-forward cache), let the socket reconnect first if it dropped. Then:
   - Request a **fresh position** (`getCurrentPosition`, `maximumAge: 0`, a short timeout such as 5 s) and restart `watchPosition` if the browser dropped it.
   - If a fresh fix arrives in time, send **it** as a normal update.
   - Only if no fresh fix arrives in time **and** a heartbeat is overdue, send the normal heartbeat (last fix, new `eventId`, `occurredAt = now`, exactly as the existing heartbeat does).
   - Never send both for the same return, and never send more than one catch-up message per return.
3. **Honest UI, based on what really happened.** Show the return notice ("Sharing paused while the app was in the background, now live again", existing `sonner` toast, non-blocking) **only if the gap since the last acknowledged send was more than 25 s**, which is when peers really saw you go idle. Do **not** base it on how long the tab was hidden: with the worker working on desktop, peers never saw a gap and the notice would be false. On mobile, the permission/status area explains that sharing **only runs while the app is open on screen**. Do not use colour alone.
4. **Do not change** server timings, contracts or the plausibility check. Note the interaction (section 3): while hidden, the worker heartbeat keeps refreshing `loc:last` with the **old** position. So a device that moved far while hidden is compared over roughly one heartbeat interval, not the whole hidden time. A fresh fix more than about 4.5 km away within 15 s is above 300 m/s and is rejected (`INVALID_PAYLOAD`) until `loc:last` expires (up to 60 s), the same family as Known limit #2. Do not work around it in the client. Add it to STATUS as a known limit with this explanation, and make sure a rejected catch-up is not reported to the user as "live again".

**Tests (MUST):**
- **Unit** (scheduler and visibility controller, fake timers, a simulated `document.visibilityState`, a stubbed `Worker` and geolocation):
  - On return with a fresh fix available, exactly one normal update is sent and no heartbeat.
  - On return with no fix in time and a heartbeat overdue, exactly one heartbeat is sent, with a new `eventId`.
  - On return when nothing is overdue, nothing extra is sent.
  - The notice appears only when the acknowledged-send gap is more than 25 s.
  - Without `Worker`, the fallback is the existing timers.
  - The worker is terminated on stop sharing, sign-out and unmount.
- **e2e** (return behaviour only, since Playwright cannot reproduce throttling; see section 3): override `document.visibilityState`, dispatch `visibilitychange` to hidden then visible, and assert one catch-up update reaches the peer through Kafka and the peer stays or returns to "Live". Also assert no worker and no `/socket.io` traffic while signed out.
- Tag all of them `[F3][#20]`.

**Document** in STATUS: the before and after numbers from the manual Chrome run, what is fixed (desktop hidden tabs), what is impossible on the web (suspended mobile pages), the plausibility interaction from item 4, and what the UI tells the user. Then move #20 to a "Resolved in Phase 3.2" note with those caveats.

---

## 5. Part B: themed Keycloak login page, MUST

The flow today: the polished dark login card, then a **stock Keycloak form**, then the map. Part B makes the Keycloak screen look like the same product.

**Approach (industry practice for Keycloak 26):**
- A custom login theme at `infra/keycloak/themes/signal/login/` with `theme.properties` setting **`parent=keycloak.v2`** (the PatternFly 5 login theme shipped in Keycloak 26; confirmed in 26.0.7, section 3). Change mainly through **CSS and theme properties**. Override `.ftl` templates **only where CSS cannot do it** (for example the page header or wordmark), and keep overrides minimal so Keycloak upgrades do not break them. List every overridden template and why.
- Visual match with `DESIGN.md` and the Phase 3.1 login: always dark, same tokens (`--bg`, `--surface`, `--border`, `--text`, `--text-muted`, `--accent #FF7A45`), a solid card with the same specular rim, Geist for UI text, Instrument Serif only for a heading if it matches the app's card. **Fonts self-hosted inside the theme** (copy the woff2 files from the installed `@fontsource` packages into `resources/fonts/`, **with each font's OFL `LICENSE` file next to them**); **no Google Fonts, no CDN, no external requests**. No background map (no tile requests from Keycloak); a dark background with the same soft accent aura is enough.
- **Keep the element ids** `#username`, `#password`, `#kc-login` and the existing error-message markup, or the e2e helper breaks. The e2e suite must stay green unchanged.
- Cover every login-theme page a user can reach with the current realm settings: login, invalid credentials error, "session expired / try again", the logout confirmation (if shown), and error pages. Registration and password reset are disabled in production (Phase 4); style only what is reachable. Check the realm's settings and list the pages.
- **Wiring (dev):** mount `infra/keycloak/themes` into `/opt/keycloak/themes` (read-only) in `infra/compose/docker-compose.yml`, and set `"loginTheme": "signal"` in `tracker-realm.json`. No cache flags are needed (`start-dev` already disables theme caching). **Recreate the Keycloak container after the realm change** (section 3), or the import is skipped and you will think the theme is broken. Tell the owner to do the same on their machine. Note in STATUS that this is a small, allowed change outside `apps/web`, and update the "Login page visual decisions (Phase 3.1)" row in STATUS's deviations table, which still says the themed Keycloak page is deferred.
- **Accessibility:** contrast ≥ 4.5:1, visible focus ring, labels kept, 44 px targets, works at 390 px, error text announced (`aria-live`, as Keycloak's markup provides). Run axe against the Keycloak page too: 0 serious or critical.
- **Do not** add JavaScript to the theme unless unavoidable, change the authentication flow, client settings, redirect URIs or token settings, or show demo credentials on the Keycloak page.

**Hand-off to Phase 4 (required):** Phase 4 builds a **separate production realm** and a production Keycloak (`start --optimized`). Write a short note in STATUS, and tell the owner, that production must (1) set `loginTheme: signal` in the production realm and (2) include `infra/keycloak/themes/signal` in the production Keycloak image or mount, built **before** `kc.sh build` when `--optimized` is used. Theme caching stays **on** in production.

**Verify:** screenshots (390 px and desktop) of login, invalid password and any error page, in `docs/screenshots/phase-3.2/keycloak/`, plus before/after of the stock page.

---

## 6. Part C: history playback scrubber, MUST

Today the history toggle draws the whole trail at once. Part C lets the user **replay** their trail.

**Behaviour:**
- When the history layer is on and the trail has ≥ 2 points, show a **playback bar** (a solid surface, not a fourth glass piece; `DESIGN.md` limits glass to the three floating pieces) docked above the Action Dock on desktop and inside the bottom sheet on phones.
- Controls: play/pause, a **time slider** across the trail's real time range, speed (1×, 4×, 16×, 64×; relative to real time, with idle gaps longer than a threshold such as 2 minutes **compressed** so a lunch break does not mean dead air, and the compression shown honestly on the slider), the current timestamp (local time, Geist Mono tabular), and a close button.
- A **playhead marker** moves along the trail by **interpolating between recorded points with `requestAnimationFrame`** (Rule 8 style: imperative Leaflet, not React state per frame). The trail already travelled is drawn solid and the rest dimmed. Use the "you" orange accent. The follow-me camera is **suspended** during playback and restored afterwards. Manual pan never fights the playhead.
- Uses the **existing** `GET /api/locations/history` data (`coordinates` + `properties.timestamps`) through the existing TanStack Query hook. **No backend or contract change.** Respect the existing window selection. Handle 0, 1 and 2 points and the `limit` cap. When `properties.count === limit`, the trail is the **newest** `limit` points, so say so in the UI ("Showing the most recent N points").
- Keyboard: Space to play/pause, Left/Right to step, Home/End, all with visible focus, plus a **command-palette** action ("Play history"). The slider is a real slider (`role="slider"` with `aria-valuetext` set to the readable time).
- **Reduced motion:** no autoplay; the playhead jumps on scrub instead of gliding; play still works but steps rather than animates.
- Pause playback when the tab is hidden. Stop and clean up when history is turned off, deleted (the existing DELETE flow) or the user signs out.
- Live peers keep updating during playback. Playback is your own trail only (owner-only API).

**Bundle:** playback code lives in the lazy workspace chunk (or its own lazy chunk on first open). Initial JS must not grow.

**Tests:** unit tests for the interpolation and gap compression (pure functions), the store or controller state machine (play, pause, seek, end, speed, cleanup); an e2e test that seeds a short trail (sign in, simulate walking, wait for history-writer), opens history, plays, and asserts the playhead time advances and the slider updates. Tag `[F10][C-playback]`.

---

## 7. Part D: whole-app HUD and live-map polish, MUST

**Start with an audit,** as in Phase 3.1: walk every signed-in state (screenshots in `docs/screenshots/phase-3/`), list the weak spots honestly, and propose a ranked list with effort, risk and bundle impact per item. **Wait for the owner's go-ahead on that list before coding Part D.** Parts A to C need no extra approval.

**Already-identified items (include them in the proposal):**
1. **Legible dark-map labels:** move the Esri Reference label layer into its own Leaflet `Pane` (z-index about 250, `pointer-events: none`) so the dark tile-pane filter no longer darkens place names. The preview map already does this; reuse the pattern.
2. **Specular rim on the three glass pieces** (Status Island, Avatar Stack pill, Action Dock) using **per-theme tokens** (`--specular`, `--rim-shade`), matching the login card. No hard-coded white or black.
3. **2.5D marker depth:** a soft ground shadow and a subtle top highlight on markers. **Never put a transform rule on `.leaflet-marker-icon` or `.signal-marker-wrapper`**; style inner elements only.
4. **Kafka echo heartbeat on the latency pill:** a brief pulse each time your own update comes back out of Kafka (the existing echo confirmation), so the pipeline is visible in the demo. Under reduced motion, a static change only.
5. **Collapsible permission-denied card** so it does not cover the map permanently.
6. **Shortcut hints in Action Dock tooltips** (for example `Ctrl/⌘ K`).
7. **Command palette commands parsed locally** ("fly to bob", "show idle", "follow me", "toggle history", "play history"): plain keyword and fuzzy matching on the client. **No external AI or LLM calls; location data never leaves the app.**
8. Anything else your audit finds: empty, loading and error states, toast copy, the bottom-sheet snap points, light-theme parity, motion consistency against the motion tokens.

**Out of Part D:** the Three.js login hero (stretch, needs a separate OK), any change to the signed-out login card from Phase 3.1, a 3D or tilted map, a second map engine.

---

## 8. What you must leave ready for Phase 4 (it starts after you merge)

Phase 4 (production images, Caddy, tracing, deploy, load test) is built on top of your merged work, one phase at a time. So the live URL, the load test and the demo all run the polished build. Stay inside your lane and leave these things ready:

| Area | Rule |
|---|---|
| Scope | Stay in `apps/web/**`, `infra/keycloak/themes/**`, the dev `tracker-realm.json` `loginTheme` and the dev Compose theme volume. **Do not touch** `.github/workflows/ci.yml`, `infra/caddy`, Dockerfiles, `packages/*`, `apps/gateway` or the workers; Phase 4 owns them. |
| Production hand-off | Phase 4 will build a production realm and a production Keycloak. Leave the hand-off note from section 5 in STATUS, so Phase 4 knows to set `loginTheme: signal` and bake the theme in. |
| CSP | Phase 4's Caddy will enforce `default-src 'self'`, `worker-src 'self'`, Esri tiles, no inline scripts. Your web additions must already work under that. **No new third-party origins.** List anything you load in STATUS. |
| Local stack | You own the local Docker stack while you work. Leave it stopped (`npm run v1:infra:down`) when you finish. |
| `docs/STATUS.md` | Add a "Phase 3.2" section (what was built, how it was verified, the files that matter, known limits, deviations). Phase 4 adds its own section later. |

Rebase on `main` before asking the owner to open each PR. CI (including `web-e2e`) must be green. When PR 2 is merged, the owner starts Phase 4 from the new `main`.

---

## 9. Hard constraints

Everything in `docs/UI-IMPROVEMENT-BRIEF.md` **section 6** applies (Leaflet only, Kafka-only path for peers, no new network calls, self-hosted fonts, sign-in as a plain link, test hooks unchanged, budget, axe, reduced motion, 390 px, the known pitfalls). In addition:

- **BUILD-PROMPT non-negotiable rules 1 to 9 still hold.** In particular Rule 1 (peers move only from Kafka-backed events), Rule 2 (`userId` from the session) and Rule 9 (15 / 25 / 35 / 30 s).
- **No backend change** beyond section 5's theme files, the realm `loginTheme` and the dev Compose volume. If something else seems necessary, stop and ask.
- **`DESIGN.md` first:** if a polish item changes a rule (for example the glass rule or a new surface type for the playback bar), update `DESIGN.md` in its own commit before the code, and keep the §12 checklist in `docs/plan/08-frontend.md` in sync.
- **Never log coordinates.** Playback reads history in memory only; do not cache trails in `localStorage`.
- **No AI attribution** in commits or docs (no `Co-Authored-By`, no "Generated with"). **Do not push or open a PR** until the owner says so.
- Small conventional commits, one concern each: `fix(web): ...` for Part A, `feat(keycloak): ...` for Part B, `feat(web): ...` for Part C, `style(web): ...` / `feat(web): ...` for Part D, and `docs: ...` for docs.

---

## 10. How to work

1. **PR 1 (A + B)** on branch `phase-3.2/ui-polish` from the latest `main`. **PR 2 (C + D)** on a new branch `phase-3.2b/playback-hud` from `main` **after PR 1 is merged**. The owner pushes branches and opens PRs; tell the owner when a branch is ready.
2. **First reply only with:**
   - (a) your plan for Part A (the reproduction run, worker, return logic, UI copy, tests)
   - (b) your Keycloak theme plan (parent theme, which templates you will override and why, the dev wiring)
   - (c) the playback design (layout on desktop and phone, controls, gap compression rule)
   - (d) the Part D audit and ranked proposal
   - (e) the exact files you will create or change, split by PR

   **Then wait for the owner's go-ahead.**
3. Build in the order A, B, then C, D. Run the checks in section 11 after each part, not only at the end. Stop after PR 1 and report before starting PR 2.

### Run it locally
```bash
npm install
cp .env.example .env                 # APP_BASE_URL=http://localhost:5173
npm run v1:infra:up                  # Kafka, Keycloak, Redis, TimescaleDB
npm run v1:db:migrate
npm run v1:dev                       # gateway :3000, web :5173, history-writer, presence-projector
```
Sign in as `alice` / `alice` and `bob` / `bob` (dev only), in two browser profiles.

---

## 11. Before you say you are done, run and paste the real output of

```bash
npm run v1:format:check
npm run v1:lint
npm run v1:typecheck
npm run v1:build                     # report initial JS gzip vs the 200 KB budget, and the new lazy chunks
npm run v1:test                      # all unit tests, including the new web tests
npm test                             # v0 prototype, must stay 14/14
npm run test:e2e -- --repeat-each=3  # all existing + new e2e tests, zero flakes
```

Plus:
- **Part A:** the same manual run as the reproduction (normal desktop Chrome, **not** Playwright, tab hidden 6+ minutes), now showing that a stationary user stays "Live" on the peer's screen, with the before and after send gaps side by side. Show the return behaviour too (one catch-up message). State plainly what you could not test on real mobile.
- **Part B:** axe on the Keycloak page; screenshots; no external requests from the Keycloak page (DevTools network list).
- **Part C:** a short screen recording or a screenshot sequence of playback; reduced-motion behaviour shown.
- **Part D:** before/after screenshots of every signed-in state at desktop and 390 px, dark and light, in `docs/screenshots/phase-3.2/`; axe 0 serious or critical on the live map, history and playback views.
- A 10-second performance trace on the live map with two users moving: no new long tasks, idle CPU low, animations paused when hidden.
- Firefox and Safari (or say plainly that you could not) for the worker, the slider and the visual effects.

Report honestly what you skipped, what failed and what is unverified. Never claim something works because it compiles.

---

## 12. Acceptance checklist

- [ ] **A:** bug reproduced first in normal Chrome (before numbers recorded); worker-driven heartbeat with a timer fallback; on return, a fresh fix first and the heartbeat only as fallback, one catch-up message at most; notice shown only when the acknowledged-send gap exceeded 25 s; tests `[F3][#20]` green; after numbers recorded; STATUS updated with the mobile-suspension caveat and the plausibility interaction.
- [ ] **B:** `signal` Keycloak theme (parent `keycloak.v2`), self-hosted fonts with their OFL licenses, no external requests, ids `#username`/`#password`/`#kc-login` intact, axe clean, all reachable pages styled; STATUS deviations row updated; Phase 4 hand-off note written.
- [ ] Delivered as two PRs (A+B, then C+D), each with CI green including `web-e2e`.
- [ ] **C:** playback bar with play/pause/seek/speed/gap compression, rAF playhead, keyboard and slider accessibility, reduced-motion behaviour, cleanup on toggle/delete/sign-out, no backend change, tests green.
- [ ] **D:** audit and owner-approved list implemented; labels legible on the dark map; glass rim via tokens; marker depth without touching Leaflet transforms; echo pulse; collapsible permission card; shortcut hints; local-only palette commands.
- [ ] Initial JS ≤ 200 KB gzip (and not larger than 162.84 KB plus a few KB unless justified); new code in lazy chunks.
- [ ] Axe 0 serious or critical on every screen; 390 px verified; dark and light verified; reduced motion honoured everywhere.
- [ ] `DESIGN.md` and `docs/plan/08-frontend.md` §12 match the code.
- [ ] All unit tests and e2e (`--repeat-each=3`) green; v0 prototype 14/14; no backend change beyond section 5.
- [ ] `docs/STATUS.md` has a Phase 3.2 section: what was built, how it was verified, the files that matter most, known limits, deviations.
