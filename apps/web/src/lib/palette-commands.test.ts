import { describe, expect, it } from 'vitest';
import { fuzzyScore, parsePaletteCommand, type PalettePeerCandidate } from './palette-commands.js';

const PEERS: PalettePeerCandidate[] = [
  { userId: 'bob-sub-1', displayName: 'Bob Customer', lat: 23.025, lng: 72.575, isStale: false },
  { userId: 'carol-sub-2', displayName: 'Carol Dispatch', lat: 23.028, lng: 72.579, isStale: true },
];

describe('palette-commands local parser', () => {
  it('parses "fly to <name>" with exact, prefix, and fuzzy matching', () => {
    expect(parsePaletteCommand('fly to bob', PEERS)).toEqual({
      kind: 'fly_to_peer',
      peer: PEERS[0],
      label: 'Fly to Bob Customer',
    });

    expect(parsePaletteCommand('go to carl', PEERS)).toEqual({
      kind: 'fly_to_peer',
      peer: PEERS[1],
      label: 'Fly to Carol Dispatch',
    });

    expect(parsePaletteCommand('fly to unknown-person', PEERS)).toBeNull();
  });

  it('parses "show idle", "follow me", "toggle history", and "play history"', () => {
    const idleCmd = parsePaletteCommand('show idle', PEERS);
    expect(idleCmd).toEqual({
      kind: 'show_idle',
      idlePeers: [PEERS[1]],
      label: 'Show idle users (1)',
    });

    expect(parsePaletteCommand('follow me', PEERS)?.kind).toBe('follow_me');
    expect(parsePaletteCommand('re-center', PEERS)?.kind).toBe('follow_me');
    expect(parsePaletteCommand('toggle history', PEERS)?.kind).toBe('toggle_history');
    expect(parsePaletteCommand('play history', PEERS)?.kind).toBe('play_history');
  });

  it('scores exact and prefix matches higher than subsequence matches', () => {
    expect(fuzzyScore('bob', 'Bob Customer')).toBeGreaterThan(fuzzyScore('bc', 'Bob Customer'));
    expect(fuzzyScore('xyz', 'Bob Customer')).toBe(0);
  });
});
