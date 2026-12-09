export interface PalettePeerCandidate {
  userId: string;
  displayName: string;
  lat: number;
  lng: number;
  isStale: boolean;
}

export type ParsedPaletteCommand =
  | { kind: 'fly_to_peer'; peer: PalettePeerCandidate; label: string }
  | { kind: 'show_idle'; idlePeers: PalettePeerCandidate[]; label: string }
  | { kind: 'follow_me'; label: string }
  | { kind: 'toggle_history'; label: string }
  | { kind: 'play_history'; label: string };

/**
 * Simple case-insensitive fuzzy score (0 = no match, higher = better match).
 * Purely local string matching — zero network or AI calls.
 */
export function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  const t = target.trim().toLowerCase();
  if (!q || !t) return 0;
  if (t === q) return 100;
  if (t.startsWith(q)) return 90;
  const words = t.split(/\s+/);
  if (words.some((w) => w.startsWith(q))) return 80;
  if (t.includes(q)) return 70;

  // Ordered character subsequence match (e.g. "bcu" -> "Bob Customer")
  let qi = 0;
  let consecutive = 0;
  let bestRun = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi += 1;
      consecutive += 1;
      if (consecutive > bestRun) bestRun = consecutive;
    } else {
      consecutive = 0;
    }
  }
  if (qi === q.length) {
    return 30 + Math.min(30, bestRun * 10);
  }
  return 0;
}

/**
 * Parses local natural-language command palette queries such as:
 *   "fly to bob", "show idle", "follow me", "toggle history", "play history"
 * Runs strictly on the client; location and user data never leave the browser.
 */
export function parsePaletteCommand(
  rawQuery: string,
  peers: readonly PalettePeerCandidate[],
): ParsedPaletteCommand | null {
  const q = rawQuery.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!q) return null;

  // 1. "fly to <name>" / "go to <name>" / "find <name>" / "locate <name>"
  const flyMatch = /^(?:fly\s+to|go\s+to|jump\s+to|find|locate)\s+(.+)$/.exec(q);
  if (flyMatch) {
    const targetName = flyMatch[1]!.trim();
    if (targetName) {
      let bestPeer: PalettePeerCandidate | null = null;
      let bestScore = 0;
      for (const peer of peers) {
        const score = Math.max(
          fuzzyScore(targetName, peer.displayName),
          fuzzyScore(targetName, peer.userId),
        );
        if (score > bestScore) {
          bestScore = score;
          bestPeer = peer;
        }
      }
      if (bestPeer && bestScore > 0) {
        return {
          kind: 'fly_to_peer',
          peer: bestPeer,
          label: `Fly to ${bestPeer.displayName}`,
        };
      }
    }
    return null;
  }

  // 2. "show idle" / "idle users" / "stale peers"
  if (/^(?:show\s+idle|idle(?:\s+(?:users|peers))?|stale(?:\s+(?:users|peers))?)$/.test(q)) {
    const idlePeers = peers.filter((p) => p.isStale);
    return {
      kind: 'show_idle',
      idlePeers,
      label:
        idlePeers.length > 0
          ? `Show idle users (${idlePeers.length})`
          : 'Show idle users (none idle)',
    };
  }

  // 3. "follow me" / "recenter" / "re-center" / "center on me"
  if (/^(?:follow\s+me|re-?center(?:\s+on\s+me)?|center\s+on\s+me)$/.test(q)) {
    return {
      kind: 'follow_me',
      label: 'Follow me (re-center camera)',
    };
  }

  // 4. "play history" / "replay history" / "replay"
  if (/^(?:play\s+history|replay(?:\s+history)?|scrub\s+history)$/.test(q)) {
    return {
      kind: 'play_history',
      label: 'Play history trail',
    };
  }

  // 5. "toggle history" / "show history" / "hide history"
  if (/^(?:toggle|show|hide)\s+history(?:\s+trail)?$/.test(q)) {
    return {
      kind: 'toggle_history',
      label: 'Toggle my history trail',
    };
  }

  return null;
}
