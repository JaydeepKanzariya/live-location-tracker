# DESIGN.md · Live Location Tracker ("Signal")

> Project-level design spec. If anything here conflicts with a general guideline, this file wins. Full rationale, screens and component details are in `docs/plan/08-frontend.md` (Part 2 = behaviour, Part 3 = visual system).

## Overview

A dark, quiet mission-control console for watching people move on a live map. The map is the hero; everything else is small, solid and calm. One warm accent ("signal orange") marks *you* and the primary action. Feel: Linear / Raycast, with a serif headline on the login page only.

## Colors

Tokens only; never hard-code a hex in a component. Dark is default.

| Token | Dark | Light |
|---|---|---|
| `--bg` | `#0A0B0D` | `#F6F5F2` |
| `--surface` | `#101215` | `#FFFFFF` |
| `--surface-2` | `#16181C` | `#F0EEE9` |
| `--border` / `--border-2` | `#23262B` / `#2F333A` | `#E4E2DC` / `#D3D0C8` |
| `--text` | `#ECEDEF` | `#14151A` |
| `--text-muted` | `#9097A1` | `#565B66` |
| `--text-faint` (decorative only) | `#626872` | `#8A8F99` |
| `--accent` / `--accent-ink` | `#FF7A45` / `#0A0B0D` | `#C2410C` / `#FFFFFF` |
| `--ok` / `--warn` / `--bad` | `#3DD68C` / `#F5A524` / `#F0524F` | `#15803D` / `#B45309` / `#B91C1C` |
| `--bad-ink` | `#FFFFFF` | `#FFFFFF` |
| `--specular` / `--rim-shade` | `rgb(255 255 255 / 0.14)` / `rgb(0 0 0 / 0.45)` | `rgb(255 255 255 / 0.85)` / `rgb(20 21 26 / 0.10)` |

The signed-out login screen stays **always dark** (redefining the dark tokens on its wrapper so a saved light preference never turns the login card white over the dark preview map). The session-expired modal continues to follow the user's saved theme.

Peers use 7 desaturated hues (95, 140, 180, 220, 260, 300, 340) via `oklch`, chosen from a hash of the user id. Orange is never used for a peer.

## Typography

- **Geist** for UI, **Geist Mono** (tabular-nums) for numbers, coordinates, latency and ids, **Instrument Serif** for the login headline only.
- Scale 11 / 12 / 13 / 14 / 16 / 20 / 28 px. Body 13 to 14 px. Panel titles 12 px uppercase, tracking .06em, `--text-muted`.

## Layout

- 4 px spacing base. Floating elements sit 16 px from the viewport edge (12 px on phones).
- No full-height sidebar and no full-width navbar. Three floating "islands" over an edge-to-edge map (`100dvh`):
  - **Status island** (top-centre, rounded-full): connection dot, latency, share toggle, avatar menu. It morphs with state (grows when reconnecting or acquiring GPS, shows speed and accuracy while sharing).
  - **Avatar stack** (left): collapsed to overlapping avatars plus "+4 live"; click to expand into a floating card (max 60% viewport height).
  - **Action dock** (bottom-right): re-centre / follow-me, theme, history trail, simulator.
  - **History playback bar** (solid surface, not a fourth glass island): shown when the history trail is open with ≥ 2 points; docked above the Action dock on desktop (right-aligned, never overlapping the re-center pill or Leaflet attribution) and embedded inside the bottom sheet on phones. Controls: play/pause, real-time slider with idle-gap (> 2 min) compression markers, `1× / 4× / 16× / 64×` speed, local Geist Mono tabular timestamp, and close button.
- Phone: the expanded list becomes a bottom sheet with peek / half / full snap points; touch targets 44 px or more.
- `Ctrl/Cmd+K` command palette with local client-side command matching (`fly to <name>`, `show idle`, `follow me`, `toggle history`, `play history`; zero external/AI calls).
- **Follow-me camera:** keeps you centred while sharing, releases the moment the user pans or zooms (ignore our own programmatic moves), and shows a "Re-center" pill. Clicking a user flies there with `flyTo(..., 16, { duration: 1.2 })`. Follow-me suspends during history playback and restores afterwards.
- Telemetry shown as speed (`14 km/h`), accuracy (`±8 m GPS`), freshness (`2s ago`) and coordinates with a Copy button. Hide speed when it is null.

## Elevation & Depth

Two surface types:
- **Glass**, only on the status island, avatar stack and action dock (+ re-center pill): `var(--glass-bg)`, `backdrop-filter: blur(20px) saturate(140%)`, `var(--glass-ring)` hairline ring, per-theme `--specular` top rim and `--rim-shade` inner edge, and `var(--glass-shadow)`. No hard-coded white or black. Solid `--surface` fallback when blur is unsupported.
- **Solid**, for everything large (expanded list, bottom sheet, modals, toasts, history playback bar): `--surface` at about 92–95% opacity, 1 px `--border`, one layered shadow.
- **Login card (solid with depth):** stays solid (`--solid-bg`, never blurred glass) so text contrast stays safely above 4.5:1. Uses dedicated `.signal-login-*` rules (leaving `.signal-solid` untouched) to add a subtle top specular rim (`--specular`), inner rim shade (`--rim-shade`), layered depth shadows, and a restrained warm `--accent-rgb` radial aura behind the card.

Never blur a large area. A 3 to 4% noise layer covers the app chrome, not the map.

## Shapes

Radius: controls 10 px, panels 16 px, pills and avatars full. Nested radius = outer minus padding.

## Components

Built from shadcn/ui (Radix), restyled to these tokens (never ship the default look). Bottom sheet `vaul`, palette `cmdk`, toasts `sonner`, icons `lucide-react` (one set, 1.5 px stroke), animation `motion`.

Markers: peer = 32 px circle with initials and a hue ring; you = 36 px accent fill with a dual-ring radar ripple, an accuracy circle and a heading cone (hidden when heading is null, rotates by the shortest angle); inner marker circles carry subtle 2.5D depth (soft offset ground shadow + top highlight, never touching `.leaflet-marker-icon` or `.signal-marker-wrapper` transforms); stale (over 25 s) = grayscale at 40% opacity with an "Idle" chip; clusters when zoomed out. Basemap: Esri World Dark Gray Canvas (dark) / World Light Gray Canvas (light), each with its Reference label layer rendered in a dedicated un-dimmed Leaflet `Pane` (`z-index: 250`, `pointer-events: none`) and smooth tile fade-in. (CARTO was the original choice, but its anonymous tile URLs now return "API key required" watermark tiles.) The stored-history trail draws itself once per toggle (`stroke-dashoffset`), then settles to dashed; during playback, the travelled path draws solid, the remaining path dims dashed, and an imperative rAF playhead glides along the trail (stepped under reduced motion).

## Motion

Durations 80 / 150 / 250 / 400 ms. Easings: enter `cubic-bezier(.16,1,.3,1)`, exit `cubic-bezier(.7,0,.84,0)`, move `cubic-bezier(.65,0,.35,1)`. Stagger 60 ms, capped at about 600 ms total. Animate only `transform`, `opacity`, `filter` (plus low-alpha box-shadow glow on the login CTA and echo confirmation pulse on the latency pill). HUD panels use a spring `{ stiffness: 380, damping: 30 }`. Markers and the history playhead glide with `requestAnimationFrame` (never a CSS transition on the Leaflet marker element). On the login screen: staged entrance (≤ 600 ms, no transform on the Sign in `<a>` itself, `"move."` stays real unsplit text), an animated `Socket.IO → Kafka → Map` pipeline pulse labelled `Preview · simulated`, and an imperative DPR-capped (≤ 1.5) preview-map canvas showing glowing moving peers, fading comet trails, and occasional soft ping rings. Every continuous animation (on both the login screen and live map) pauses when the tab is hidden and switches off or settles immediately under `prefers-reduced-motion`.

## Do's and Don'ts

**Do**
- Keep one accent visible per screen.
- Use real, specific copy.
- Design every state: empty, denied, offline, expired, loading.
- Keep text contrast at 4.5:1 or better and show a focus ring on every control.
- Show status with words as well as colour.

**Don't**
- Don't put glass on large panels, and don't use gradient text, purple gradients or emoji icons.
- Don't let the follow-me camera fight a manual pan or zoom.
- Don't promise "share link" anywhere: the app has no invite links.
- Don't use default OSM tiles.
- Don't give peers the accent colour.
- Don't animate `width`, `height`, `top` or `left`.
- Don't use `--text-faint` for text people need to read.
