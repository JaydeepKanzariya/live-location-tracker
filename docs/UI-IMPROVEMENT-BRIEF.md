# UI Improvement Brief: Login Page ("Signal" signed-out screen)

> Hand this file to the AI coding agent that will improve the login page. Read all of it before changing anything.
> Repo: `d:\Jaydeep\live-location-tracker` · UI lives in `apps/web` · Written: 2026-12-04
> **Scope of this brief: the signed-out login screen only.** The live map HUD (status island, presence card, action dock, markers) is out of scope.

---

## 1. Your mission

The app works and is fully tested. The owner wants the **login page to feel current, memorable and "alive"**: it is frame one of the demo video and the first thing every user and grader sees. Bring it in line with present design trends (depth / 3D feel, liquid-glass edges, kinetic motion, tasteful graphics and effects, "AI-era" polish) **without breaking the project's hard rules** (section 6).

Your job:

1. Audit the current login page (sections 4 and 5).
2. Propose a short, ranked list of improvements (section 7), each with effort, risk and bundle impact.
3. After the owner picks, implement them in small commits, **inside the hard constraints**.

Do not rewrite the app. Do not touch the backend. Do not touch the signed-in map UI.

---

## 2. What the project is (short version)

**Live Location Tracker v1** is a real-time, authenticated map where signed-in users share their location and see each other move live. It is a **student assignment graded on a rubric**; the owner must explain every part in a demo video. Graders check: OIDC login, Socket.IO tied to that login, Apache Kafka really being in the data path, and a working Leaflet map. A polished demo helps, but visual flair earns no marks on its own, so it must never put those four things at risk.

Fixed technology (not negotiable): **OIDC / OAuth 2.0** (Keycloak locally, BFF + session cookie), **Socket.IO**, **Apache Kafka**, **Leaflet** (`react-leaflet`). No other map engine.

Flow (why the login page says what it says): `Browser GPS -> Socket.IO -> Gateway -> Kafka -> Gateway -> Socket.IO -> other browsers`.

The login page's story is exactly that pipeline: **Socket.IO → Kafka → Map**.

---

## 3. Files that matter for the login page

```
apps/web/src/
  App.tsx                         renders <PreviewMap theme="dark"/> + <LoginOverlay/> when signed out
  components/auth/LoginOverlay.tsx   the card: badge, serif headline, paragraph, error banner, Sign in, pipeline chips
  components/auth/SessionExpiredModal.tsx   shares the same preview map background
  components/map/PreviewMap.tsx   Esri dark/light tiles + <LoginPreviewDots/> (7 drifting dots, rAF)
  styles/signal.css               tokens; .signal-solid, .signal-noise, .signal-enter-up, keyframes, reduced-motion
  api/auth.ts                     buildLoginUrl(), parseLoginErrorFromSearch(), error messages
apps/web/e2e/live-tracker.spec.ts     the "signed out gate" test + login helper in e2e/helpers.ts
DESIGN.md                         the visual rules (read it)
docs/plan/08-frontend.md          Part 3 §9 "Login page" and §12 checklist
docs/screenshots/phase-3/01-signed-out.png   current look (also 12-light-theme.png for the light tokens)
```

**Read first, in this order:** `DESIGN.md`, `docs/plan/08-frontend.md` Part 3 §9 and §12, `LoginOverlay.tsx`, `PreviewMap.tsx`, `signal.css`, then look at `01-signed-out.png`.

Stack: React 19, Vite 6, TypeScript strict, Tailwind v4, Leaflet 1.9 / react-leaflet 5, `motion`, `lucide-react` (only icon set). Fonts are self-hosted: **Geist**, **Geist Mono**, **Instrument Serif** (login headline only).

---

## 4. The login page today (verified from the code)

**Layout:** full-viewport dark Esri map behind, a left-to-right dark vignette (`linear-gradient(90deg, rgb(10 11 13 / .86) → .56 → .16)`), and a **left-aligned solid card** (`.signal-solid .signal-noise .signal-enter-up`, max 440 px, radius 16 px, padding 28 to 36 px). The map is real and interactive behind the card (`pointer-events: none` on the wrapper, `auto` on the card).

**Card content, top to bottom:**
1. Badge: orange 8 px dot + "SIGNAL · LIVE LOCATION TRACKER" (12 px, uppercase, tracking .06em, `--text-muted`).
2. Headline: *Watch it **move.*** in Instrument Serif, `clamp(2.5rem, 1.5rem + 4.5vw, 4.5rem)`, letter-spacing −0.03em, `text-wrap: balance`, "move." italic.
3. Paragraph (14 px muted): "Authenticated real-time location telemetry streamed end to end over Socket.IO and Apache Kafka, rendered live on a shared map."
4. Optional error banner (`role="alert"`, `data-testid="login-error-banner"`) for `?error=login_failed` / `login_expired`, with a dismiss button. Dismissing strips `?error=` from the URL.
5. **Sign in** button: an `<a href="/auth/login?returnTo=…" data-testid="sign-in-button">`, 44 px high, accent background, arrow icon. It is a plain link (navigation), **never a `fetch`**.
6. Divider, then "How it works:" with three static pills `Socket.IO` → `Kafka` → `Map` (Geist Mono 11 px).

**Background dots:** `LoginPreviewDots` adds 7 Leaflet `circleMarker`s (radius 6, `oklch(72% 0.12 <peer hue>)`) that drift in small ellipses via `requestAnimationFrame` (`lat/lng + sin/cos`, radius about 0.0015 to 0.0025 degrees). **Zero network, zero Socket.IO.** Under `prefers-reduced-motion` they stay still.

**Map and theme:** the signed-out page always passes `theme="dark"`, so it is **dark even if the user chose light theme** (the session-expired view uses the saved theme). Tiles: Esri World Dark Gray Base + Reference at 0.78 opacity; the whole tile pane is darkened by `.signal-map-dark .leaflet-tile-pane { filter: brightness(.62) contrast(1.18) saturate(.85) }`.

**Existing motion on this page:** a single card entrance (`signal-enter-up`) and a pressable button. Everything else is static.

**Tokens (from `signal.css`, never hard-code hex):** `--bg #0A0B0D`, `--surface #101215`, `--surface-2 #16181C`, `--border #23262B`, `--text #ECEDEF`, `--text-muted #9097A1`, `--accent #FF7A45` (light: `#C2410C`), `--bad #F0524F`. Motion tokens: `--dur-instant 80ms`, `--dur-fast 150ms`, `--dur-base 250ms`, `--dur-slow 400ms`, `--ease-out`, `--ease-in`, `--ease-move`, `--stagger 60ms`. Peer hues (oklch): 95, 140, 180, 220, 260, 300, 340.

**After the click:** the user leaves our app and lands on the **stock Keycloak login page** (served by Keycloak, not by `apps/web`). That page is unstyled by us today (see weak spot 7).

**Numbers:** initial JS **160.67 KB gzip** (budget **200 KB**, so about 39 KB headroom). `LoginOverlay` and `PreviewMap` are in the **initial** bundle (the authenticated workspace is a lazy chunk), so anything you add to the login page counts against the budget unless you lazy-load it.

---

## 5. Honest weak spots (confirm them yourself)

1. **No focal "wow" in the first frame.** The card is calm and quiet but flat; hierarchy comes only from the headline. For a demo video this is the opening shot.
2. **The dots read as jitter, not as people moving.** They circle in tiny ellipses and are plain 6 px circles with no glow, trail or sense of travel, so they do not tell the "live tracking" story.
3. **The "Socket.IO → Kafka → Map" pills are static text.** This is the project's core story and the grading focus, and it does not animate.
4. **No depth or pointer response.** No tilt, no light, no parallax; the card feels pasted on top of the map.
5. **Always dark.** The login ignores a saved light theme. **Owner decision: keep it always dark** and document that in `DESIGN.md` (section 8).
6. **Map tiles pop in** over an empty dark background on first paint (no fade-in).
7. **The next screen is stock Keycloak.** The jump from the polished card to Keycloak's default form breaks the flow. A themed Keycloak login (CSS/FTL theme in `infra/keycloak`) would fix it, but it lives **outside `apps/web`**, so it is **out of scope for this task**; the owner will do it later as a separate change (section 8).
8. **Copy is technical.** The paragraph describes the stack more than the experience. (Keep honest, specific copy; no marketing filler.)
9. **Unverified:** how the card fits at 390 px (it should leave the map visible), and real-device behaviour. Check both.

---

## 6. HARD constraints (never break these)

### Product and architecture
- Keep **Leaflet** as the map. No other map engine, no tilted/3D base map. Do **not** put a CSS 3D `perspective` transform on the Leaflet container.
- **Do not change the backend** (`apps/gateway`, `apps/*-writer`, `apps/presence-projector`, `packages/*`) or any socket/API contract. If a backend change seems necessary, stop and report it.
- While signed out there must be **zero `/socket.io` requests**. Do not initialise the socket on this page.
- The page must stay on **one origin** (Vite proxy in dev).

### Security and privacy
- Sign in stays a **plain link (navigation)** to `/auth/login?returnTo=…`. Never `fetch` it. Tokens never reach browser JavaScript.
- **No new runtime network calls** except the existing Esri tile requests. Fonts stay **self-hosted**. No analytics, no CDNs, no external AI/LLM calls. Never log coordinates.
- **Do not display real credentials in production builds.** If you add a "demo accounts" hint (`alice` / `alice`, `bob` / `bob`), show it **only in dev** (`import.meta.env.DEV` or an explicit `VITE_` flag that defaults to off).
- Any "live pipeline" visual on this page must be clearly **simulated** (label it, for example "Preview · simulated"). Never present fake numbers as real telemetry.

### Quality
- **Initial JS ≤ 200 KB gzip** (measure with `npm run v1:build`). The login page is in the initial bundle, so keep additions tiny or **lazy-load them after first paint** (`requestIdleCallback` / dynamic `import()`); they must never delay the Sign-in button.
- **Accessibility:** text contrast ≥ 4.5:1 (including over bright map areas behind the card), visible 2 px focus ring, keyboard reachable, 44 px touch targets, status never colour-only. The page keeps its `<main aria-label="Sign in">` landmark and one `<h1>`. Axe must report **0 serious or critical** issues.
- **`prefers-reduced-motion`:** every new animation, tilt, parallax, glow pulse, trail or 3D motion must switch off or become a plain fade.
- **Performance:** animate only `transform`, `opacity`, `filter`; never blur a large area; keep dot motion imperative (rAF), not React state; pause animation when the tab is hidden; cap device-pixel-ratio for any canvas/WebGL; no continuous heavy GPU load.
- **Keep these hooks and behaviours** (the e2e suite depends on them): `data-testid="login-card"`, `sign-in-button` (an `<a>` whose `href` contains `/auth/login`), `login-error-banner` (still `role="alert"`, still showing the existing titles: "Sign-in could not be completed" for `login_failed`, "Sign-in session expired" for `login_expired`), `preview-map-container`. The `returnTo` behaviour must stay (re-login after session expiry returns to the same view).
- Must work in **dark and light themes where applicable**, at **390 px width**, and with **no backdrop-filter / no WebGL** (graceful fallback).

### Known pitfalls in this codebase (verified by review; do not repeat them)
- **Use the real class names:** `.signal-solid`, `.signal-noise`, `.signal-enter-up`, `.signal-pressable`, `.signal-dot-breathe`, `.font-display-serif`, `.font-mono-tabular`. Classes such as `.signal-marker`, `.spotlight-surface`, `.tilt-card` or `.esri-reference-layer` do **not** exist. Check with a search before writing CSS against a class.
- **Tile darkening also darkens the map labels.** `.signal-map-dark .leaflet-tile-pane` applies `brightness(.62) contrast(1.18) saturate(.85)`, and the Esri *Reference* label layer sits in that same pane, so the place names fade. If you touch the preview map's legibility, render the label layer in its own Leaflet `Pane` (z-index about 250, `pointer-events: none`) so the filter does not hit it.
- **Never put `transform: none !important` (or any transform rule) on `.leaflet-marker-icon` or `.signal-marker-wrapper`.** Leaflet positions those elements with `transform`; a reset sends every marker to the corner. Scope reduced-motion rules to inner elements only.
- **Keep the accent orange.** Peer hues are 95, 140, 180, 220, 260, 300, 340. A lime (about hue 125) or cyan (about hue 230) accent collides with them. In light theme keep `--accent: #C2410C` (5.18:1 on white); `#C84312` measured 4.47:1 on the page background, which fails 4.5:1.
- **Do not hard-code white/black colours in glass or card shadows.** Use per-theme tokens so both themes keep working.
- **Already present, extend instead of duplicating:** `.signal-spotlight` (pointer glow), Radix tooltips, the card entrance, reduced-motion overrides near the end of `signal.css`.

---

## 7. What you may change (with one rule)

`DESIGN.md` says: login uses a **solid** card, "no gradient text", "no illustration", "no emoji", glass only on the three HUD pieces, one accent. **You may change these rules, but only deliberately:** update `DESIGN.md` **first** (its own commit), explain why, then build to the new rules. Never let the code and `DESIGN.md` disagree. Update the §12 "not made by a template" checklist in `docs/plan/08-frontend.md` if a rule it checks changes.

### Trend menu (pick, rank and cost them; do not do all)

**Tier 1: safe, CSS/SVG, low risk (small bundle cost)**
- **Entrance choreography:** staged reveal (badge → headline word-by-word or mask reveal, with "move." landing last → paragraph → button → pills) using the existing motion tokens and `--stagger`. Replaces the single `signal-enter-up`.
- **Liquid-glass edge on the card:** a bright specular top rim and soft inner shadow via new per-theme tokens (`--specular`, `--rim-shade`) added as extra `box-shadow` layers. Keep the solid token background so text contrast stays safe. (Do **not** replace `--glass-bg`/`--solid-bg` with hard-coded white/black colours.)
- **Sign-in button polish:** subtle breathing outer glow (accent at low alpha), light sweep on hover, press squash. No gradient text.
- **Animated pipeline pills:** a small packet/dot travelling `Socket.IO → Kafka → Map` in a loop (CSS keyframes), with the active pill briefly highlighting. This is the project's story, so make it the page's signature detail.
- **Soft accent aura** behind the card (a restrained radial glow in `--accent-rgb` at low alpha). Not a purple-blue "AI gradient".
- **Map tiles fade in** (opacity transition on tile load) instead of popping.

**Tier 2: medium (small JS, still in or near the initial bundle)**
- **Pointer tilt and glare on the card:** 3 to 4° `perspective()` tilt following the pointer plus a glare layer moving opposite. Desktop only, **on the card, never on the map**, off under reduced motion.
- **Better dots:** glowing dots (CSS `drop-shadow` via a `divIcon`, or a small canvas overlay), **fading comet trails**, occasional soft "ping" ring, and smoother, longer paths (Lissajous/curved loops instead of small ellipses) so they read as people travelling. Keep rAF imperative and the dot count at 7 to 10.
- **Simulated pipeline ticker (optional):** a small line such as `p2 · offset 4812 · 148 ms` that ticks, **clearly labelled "Preview · simulated"**, to hint at the Kafka path. Static labels only; no real data.
- **Dev-only demo-accounts hint** (see section 6) so the flow is quick to record.
- **Copy refresh:** keep it honest and specific; describe what the user will see, not only the stack.

**Tier 3: stretch (only with time and the owner's explicit OK)**
- **Lazy-loaded 3D hero:** a small Three.js scene (orbiting points / globe arcs) loaded as a **separate chunk after first paint**, with a static fallback when WebGL is unavailable, on low-power devices and under reduced motion; DPR capped at 1.5; paused when the tab is hidden. It must not delay the Sign-in button or push the initial bundle past 200 KB.
- **Themed Keycloak login page** (CSS/FTL theme in `infra/keycloak`) to match the card. **Decided: out of scope for this task.** It lives outside `apps/web` and will be a separate, owner-approved change later.

### Do NOT do
- **Neumorphism** (low contrast, fails 4.5:1) and heavy gradients or gradient text (unless `DESIGN.md` is changed first).
- **A 3D / tilted / extruded map**, or any map library other than Leaflet.
- **WebGPU or shader work for decoration**; **GSAP or any second animation library** (`motion` + rAF already cover this); **Lottie**, stock illustrations, emoji, purple-blue gradient clichés, big hero photos.
- **Anything that blurs or heavily animates the whole map every frame.**
- **Sending any user data to an AI service, or faking real telemetry.**

---

## 8. How to work

1. Create a branch from the latest `main`: `phase-3.1/login-ui`. (Phase 3 is merged: PR #4, `ebdc20f`.)
2. **First reply only with:** (a) your audit of the current login page, (b) your ranked proposal from section 7 with effort, risk and bundle impact per item, (c) the exact list of files you will change. The three owner decisions below are already made. **Wait for the owner's go-ahead** before coding.
3. Commit order: `docs: update DESIGN.md for login visual rules` first, then one small conventional commit per effect (`feat(web): ...`, `style(web): ...`).
4. **Do NOT add `Co-Authored-By` or "Generated with" lines** to commits (repo rule). **Do not push or open a PR** until the owner says so.
5. Time-box: about half a day to one day. Phase 4 (deploy, tracing, load test) matters more for the grade than extra polish.

### Owner decisions (already made; do not re-ask)
1. **The login stays always dark.** A consistent dark hero avoids a light/dark flash, and the map behind it is a preview anyway. Document this in `DESIGN.md`.
2. **The login card stays solid** (token background, safest text contrast). Add depth with a specular rim and shadow layers only; do **not** turn it into a glass (blurred) surface. No `DESIGN.md` glass-rule change is needed.
3. **A themed Keycloak login page is out of scope** for this task. It lives outside `apps/web` and will be a separate, owner-approved change later.

### Run it locally
```bash
npm install
cp .env.example .env                 # APP_BASE_URL must be http://localhost:5173
npm run v1:infra:up                  # Docker: Kafka, Keycloak, Redis, TimescaleDB
npm run v1:db:migrate
npm run dev -w @llt/gateway          # :3000
npm run dev -w @llt/web              # http://localhost:5173 (signed-out login page)
```
Sign in with `alice` / `alice` or `bob` / `bob`. Test the signed-out page in a fresh/incognito window.

### Before you say you are done, run and paste the real output of
```bash
npm run v1:format:check
npm run v1:lint
npm run v1:typecheck
npm run v1:build                     # report initial JS gzip vs the 200 KB budget
npm run v1:test                      # web unit tests must stay green
npm test                             # v0 prototype, must stay 14/14
npm run test:e2e -- --repeat-each=3  # needs infra up + v1:build + v1:db:migrate; must stay 18/18
```
Plus:
- Screenshots (before/after) of: signed-out dark; the same at **390 px**; `?error=login_failed`; `?error=login_expired`; keyboard focus on Sign in; the session-expired modal over the preview map; light theme if you change it. Save to `docs/screenshots/login-ui/`.
- Proof that **`prefers-reduced-motion`** turns every new animation off (test it, state how).
- A **performance check** of ~10 s on the login page: no long tasks introduced by your effects, low idle CPU, animation pauses when the tab is hidden.
- Confirmation of **zero `/socket.io` requests** and **no new network calls** while signed out (the existing e2e test covers this; do not weaken it).
- Test the Chromium-only effects in Firefox and Safari (or say plainly that you could not) and show the fallback.

Report honestly: what you skipped, what failed, what is unverified. Never claim something works because it compiles.

---

## 9. Acceptance checklist

- [ ] Sign in is still a plain `<a>` link to `/auth/login?returnTo=…`; `returnTo` and the session-expired return still work.
- [ ] Zero `/socket.io` requests and no new network calls while signed out; fonts self-hosted.
- [ ] No backend, contract or auth change; no real credentials shown in production builds.
- [ ] Any pipeline/telemetry visual is clearly labelled simulated.
- [ ] Initial JS ≤ 200 KB gzip; heavy effects are lazy chunks loaded after first paint.
- [ ] Axe: 0 serious/critical on the signed-out screen; contrast ≥ 4.5:1 over bright map areas; focus ring intact.
- [ ] `prefers-reduced-motion` honoured by every new effect; animation pauses when the tab is hidden.
- [ ] Both error banners still show their existing messages; test hooks unchanged.
- [ ] 390 px layout verified; no horizontal scroll; touch targets ≥ 44 px.
- [ ] Every effect has a graceful fallback (no `backdrop-filter`, no WebGL, reduced motion, low-power).
- [ ] `DESIGN.md` (and the §12 checklist) updated to match the code, with changed rules explained.
- [ ] All existing unit and e2e tests still pass (18/18 e2e with repeat 3); the live map HUD is untouched.
