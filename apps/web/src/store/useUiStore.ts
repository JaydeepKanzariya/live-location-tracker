import { create } from 'zustand';

export type ThemeMode = 'dark' | 'light';

const THEME_STORAGE_KEY = 'signal:theme';

function readInitialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Ignore storage errors (e.g. private browsing restrictions)
  }
  return 'dark'; // Dark is the default (DESIGN.md)
}

export interface UiStoreState {
  theme: ThemeMode;
  panelExpanded: boolean;
  eventLogOpen: boolean;
  historyVisible: boolean;
  simulatorActive: boolean;
  commandPaletteOpen: boolean;
  isFollowing: boolean;
  selectedUserId: string | null;
  permissionCardDismissed: boolean;

  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setPanelExpanded: (expanded: boolean) => void;
  togglePanelExpanded: () => void;
  setEventLogOpen: (open: boolean) => void;
  setHistoryVisible: (visible: boolean) => void;
  toggleHistoryVisible: () => void;
  setSimulatorActive: (active: boolean) => void;
  toggleSimulatorActive: () => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setIsFollowing: (following: boolean) => void;
  setSelectedUserId: (userId: string | null) => void;
  setPermissionCardDismissed: (dismissed: boolean) => void;
}

export const useUiStore = create<UiStoreState>((set) => ({
  theme: typeof window !== 'undefined' ? readInitialTheme() : 'dark',
  panelExpanded: false, // Avatar stack collapsed by default (DESIGN.md §4)
  eventLogOpen: false, // Collapsed by default, expanded for demo
  historyVisible: false,
  simulatorActive: false,
  commandPaletteOpen: false,
  isFollowing: true,
  selectedUserId: null,
  permissionCardDismissed: false,

  setTheme: (theme) => {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore
    }
    set({ theme });
  },

  toggleTheme: () =>
    set((state) => {
      const next: ThemeMode = state.theme === 'dark' ? 'light' : 'dark';
      try {
        window.localStorage.setItem(THEME_STORAGE_KEY, next);
      } catch {
        // ignore
      }
      return { theme: next };
    }),

  setPanelExpanded: (panelExpanded) => set({ panelExpanded }),
  togglePanelExpanded: () => set((state) => ({ panelExpanded: !state.panelExpanded })),
  setEventLogOpen: (eventLogOpen) => set({ eventLogOpen }),
  setHistoryVisible: (historyVisible) => set({ historyVisible }),
  toggleHistoryVisible: () => set((state) => ({ historyVisible: !state.historyVisible })),
  setSimulatorActive: (simulatorActive) => set({ simulatorActive }),
  toggleSimulatorActive: () => set((state) => ({ simulatorActive: !state.simulatorActive })),
  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
  setIsFollowing: (isFollowing) => set({ isFollowing }),
  setSelectedUserId: (selectedUserId) => set({ selectedUserId }),
  setPermissionCardDismissed: (permissionCardDismissed) => set({ permissionCardDismissed }),
}));
