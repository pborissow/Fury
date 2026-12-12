'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import ChatTab, { type MobileChatStatus } from '@/components/ChatTab';
import MobileHeader from '@/components/chat/MobileHeader';
import ThemeToggle from '@/components/ThemeToggle';
import type { MobilePane } from '@/components/chat/MobileChatLayout';
import { useIsMobileSsr, useIsPwa } from '@/lib/useIsMobile';
import CanvasTab from '@/components/CanvasTab';
import StatsTab, { type StatsPrefs } from '@/components/StatsTab';
import SearchTab, { type SearchPrefs } from '@/components/search/SearchTab';
import type { SessionListPrefs } from '@/components/sessions/useSessionListView';
import { EllipsisVertical, CircleUserRound, LogOut } from 'lucide-react';
import Dialog from '@/components/Dialog';
import SettingsPanel, { type ServiceSettings } from '@/components/SettingsPanel';

export default function Home() {
  // Theme state
  const [theme, setTheme] = useState<'light' | 'dark'>('dark');

  // Settings dialog
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Auth state (external users only)
  const [loggedInUser, setLoggedInUser] = useState<string | null>(null);
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const userMenuRef = useRef<HTMLDivElement>(null);

  // Check if current user is authenticated (external)
  useEffect(() => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/auth/whoami', true);
    xhr.setRequestHeader('Cache-Control', 'no-cache, no-transform');
    xhr.onreadystatechange = () => {
      if (xhr.readyState === 4 && xhr.status === 200) {
        try {
          const data = JSON.parse(xhr.responseText);
          if (data.username) setLoggedInUser(data.username);
        } catch {}
      }
    };
    xhr.send(null);
  }, []);

  // Close user menu on outside click
  useEffect(() => {
    if (!userMenuOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [userMenuOpen]);

  const handleLogout = () => {
    setUserMenuOpen(false);
    // Step 1: GET /api/auth/logout?prompt=false (clear server-side, no WWW-Authenticate)
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/auth/logout?prompt=false', true);
    xhr.setRequestHeader('Cache-Control', 'no-cache, no-transform');
    xhr.onreadystatechange = () => {
      if (xhr.readyState === 4) {
        // Step 2: Overwrite browser's cached credentials with dummy ones
        const xhr2 = new XMLHttpRequest();
        xhr2.open('GET', '/', true, 'logout', 'logout');
        xhr2.setRequestHeader('Cache-Control', 'no-cache, no-transform');
        xhr2.onreadystatechange = () => {
          if (xhr2.readyState === 4) {
            window.location.replace('/login');
          }
        };
        xhr2.send('');
      }
    };
    xhr.send('');
  };

  // App settings (persisted to server)
  const [ttsEnabled, setTtsEnabled] = useState(false);
  // Persist pasted/Read-tool images to the on-disk store once they age out of
  // the recent-turn window (vs. discard them). 'ephemeral' | 'persist'. Defaults
  // to persist (see DEFAULTS) so every image stays fetchable via /api/images.
  const [imagePersist, setImagePersist] = useState(true);
  const [sdkSessionsEnabled, setSdkSessionsEnabled] = useState(true);
  const [localhostOnly, setLocalhostOnly] = useState(true);
  const [hasCredentials, setHasCredentials] = useState(false);
  const [authUsername, setAuthUsername] = useState('');
  const [services, setServices] = useState<ServiceSettings>({
    summarizerProvider: 'none',
    hasAnthropicApiKey: false,
    ollamaHost: '',
    ollamaPort: '11434',
    ttsProvider: 'local',
    ttsRemoteHost: '',
    ttsRemotePort: '5656',
    bedrockAwsProfile: '',
    bedrockAwsRegion: 'us-east-1',
    bedrockModel: 'us.anthropic.claude-sonnet-4-6',
    bedrockSmallFastModel: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    bedrockAuthRefreshCmd: '',
    bedrockClaudeFailoverEnabled: false,
  });
  const settingsLoaded = useRef(false);

  // Load settings on mount
  useEffect(() => {
    fetch('/api/settings').then(r => r.json()).then(s => {
      if (s.ttsEnabled !== undefined) setTtsEnabled(s.ttsEnabled);
      if (s.imagePersistence !== undefined) setImagePersist(s.imagePersistence === 'persist');
      if (s.sdkSessionsEnabled !== undefined) setSdkSessionsEnabled(s.sdkSessionsEnabled);
      if (s.localhostOnly !== undefined) setLocalhostOnly(s.localhostOnly);
      if (s.hasCredentials !== undefined) setHasCredentials(s.hasCredentials);
      if (s.authUsername) setAuthUsername(s.authUsername);
      setServices(prev => ({
        ...prev,
        summarizerProvider: s.summarizerProvider ?? prev.summarizerProvider,
        hasAnthropicApiKey: s.hasAnthropicApiKey ?? prev.hasAnthropicApiKey,
        ollamaHost: s.ollamaHost ?? prev.ollamaHost,
        ollamaPort: s.ollamaPort ?? prev.ollamaPort,
        ttsProvider: s.ttsProvider ?? prev.ttsProvider,
        ttsRemoteHost: s.ttsRemoteHost ?? prev.ttsRemoteHost,
        ttsRemotePort: s.ttsRemotePort ?? prev.ttsRemotePort,
        bedrockAwsProfile: s.bedrockAwsProfile ?? prev.bedrockAwsProfile,
        bedrockAwsRegion: s.bedrockAwsRegion ?? prev.bedrockAwsRegion,
        bedrockModel: s.bedrockModel ?? prev.bedrockModel,
        bedrockSmallFastModel: s.bedrockSmallFastModel ?? prev.bedrockSmallFastModel,
        bedrockAuthRefreshCmd: s.bedrockAuthRefreshCmd ?? prev.bedrockAuthRefreshCmd,
        bedrockClaudeFailoverEnabled: s.bedrockClaudeFailoverEnabled ?? prev.bedrockClaudeFailoverEnabled,
      }));
      settingsLoaded.current = true;
    }).catch(() => { settingsLoaded.current = true; });
  }, []);

  // Persist settings when they change
  const saveSettings = useCallback((updates: Record<string, unknown>) => {
    if (!settingsLoaded.current) return;
    fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    }).catch(err => console.error('[Settings] Failed to save:', err));
  }, []);

  useEffect(() => {
    saveSettings({ ttsEnabled });
  }, [ttsEnabled, saveSettings]);

  useEffect(() => {
    saveSettings({ imagePersistence: imagePersist ? 'persist' : 'ephemeral' });
  }, [imagePersist, saveSettings]);

  useEffect(() => {
    saveSettings({ localhostOnly });
  }, [localhostOnly, saveSettings]);

  // Tab control state
  const [activeTab, setActiveTab] = useState<'chat' | 'canvas' | 'stats' | 'search'>('chat');

  // Phone layout (docs/ticket-mobile-pwa.md). The server renders desktop; a
  // phone switches right after hydration.
  const isMobile = useIsMobileSsr();
  // Installed PWA: no desktop header (the OS window shows the icon and name);
  // the user / theme / settings buttons move to the tab bar instead.
  const isPwa = useIsPwa();
  // The Chat carousel's pane. Lifted here because the header (indicator) and
  // ChatTab (carousel) both need it. In memory only — never /api/ui-state,
  // which is server-wide and shared with desktop. Sessions on every load.
  const [mobilePane, setMobilePane] = useState<MobilePane>('sessions');
  const [mobileChatStatus, setMobileChatStatus] = useState<MobileChatStatus>({ title: 'Sessions', conversationBadge: false });

  // Size the phone shell to the VISIBLE viewport. iOS Safari ignores
  // interactive-widget=resizes-content, so without this the on-screen keyboard
  // covers the composer; iOS also pans the page when an input focuses, so the
  // shell follows the visual viewport's offset (see .mobile-shell).
  useEffect(() => {
    const vv = window.visualViewport;
    if (!isMobile || !vv) return;
    const root = document.documentElement;
    const update = () => {
      root.style.setProperty('--vvh', `${vv.height}px`);
      root.style.setProperty('--vvt', `${vv.offsetTop}px`);
    };
    update();
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
      root.style.removeProperty('--vvh');
      root.style.removeProperty('--vvt');
    };
  }, [isMobile]);

  // Track which tabs have been mounted at least once (lazy mount + CSS hide)
  const [mountedTabs, setMountedTabs] = useState<Set<string>>(new Set(['chat']));

  // When activeTab changes, mark it as mounted
  useEffect(() => {
    setMountedTabs(prev => {
      if (prev.has(activeTab)) return prev;
      return new Set(prev).add(activeTab);
    });
  }, [activeTab]);

  // Persisted workflow ID (loaded from UI state, saved on change)
  const [activeWorkflowId, setActiveWorkflowId] = useState<string | null>(null);

  // Deep link from another tab (Stats sessions table, Search results) into a
  // Chat transcript. Those tabs can find the session but have no way to open
  // it, so the request is lifted here (the only common ancestor) and handed to
  // ChatTab. A monotonic `nonce` makes re-opening the SAME session re-fire the
  // effect — without it, clicking the same row twice after navigating away
  // would be a no-op, since the payload would be referentially identical.
  // `turnIndex` (Search only) scrolls the opened transcript to that message.
  const [sessionToOpen, setSessionToOpen] = useState<
    { sessionId: string; project: string; display: string; nonce: number; turnIndex?: number } | null
  >(null);
  const openSessionNonce = useRef(0);

  const handleOpenSession = useCallback(
    (sessionId: string, project: string, display: string, turnIndex?: number) => {
      openSessionNonce.current += 1;
      setSessionToOpen({ sessionId, project, display, turnIndex, nonce: openSessionNonce.current });
      // Same render as the state set: ChatTab's SSE/effects are gated on
      // isActive, so the tab must already be 'chat' when the open fires.
      setActiveTab('chat');
    },
    [],
  );

  // Panel layout state
  const [chatHorizontalLayout, setChatHorizontalLayout] = useState<number[]>([20, 45, 35]);
  const [chatVerticalLayout, setChatVerticalLayout] = useState<number[]>([70, 30]);
  const [canvasHorizontalLayout, setCanvasHorizontalLayout] = useState<number[]>([20, 80]);
  const [layoutsLoaded, setLayoutsLoaded] = useState(false);
  const layoutSaveTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Restored Stats view prefs, populated from UI state during load and handed to
  // StatsTab as initialPrefs. `undefined` until loaded; StatsTab only mounts
  // after layoutsLoaded, so it always reads the restored value (or defaults).
  const [statsPrefs, setStatsPrefs] = useState<Partial<StatsPrefs>>();

  // Restored Search view prefs — same contract as statsPrefs (populated before
  // layoutsLoaded flips, read once on SearchTab's first mount).
  const [searchPrefs, setSearchPrefs] = useState<Partial<SearchPrefs>>();

  // Restored session-list prefs (view + grouped-view collapse overrides) — same
  // contract: populated before layoutsLoaded flips, read on ChatTab's mount.
  const [sessionListPrefs, setSessionListPrefs] = useState<Partial<SessionListPrefs>>();

  // Load UI state on mount
  useEffect(() => {
    const loadUIState = async () => {
      try {
        const res = await fetch('/api/ui-state');
        if (res.ok) {
          const { state } = await res.json();
          if (state) {
            // activeTab is deliberately NOT restored — Chat is always the
            // startup tab. Restoring it stranded people on whatever they last
            // opened (typically Stats), and because this restore lands after
            // mount it silently overrode the 'chat' initial state a moment
            // later, which is unpleasant to debug from the outside.
            if (state.activeWorkflowId) setActiveWorkflowId(state.activeWorkflowId);
            if (state.chatHorizontalLayout) setChatHorizontalLayout(state.chatHorizontalLayout);
            if (state.chatVerticalLayout) setChatVerticalLayout(state.chatVerticalLayout);
            if (state.canvasHorizontalLayout) setCanvasHorizontalLayout(state.canvasHorizontalLayout);
            // Stats view prefs — passed to StatsTab as initialPrefs. Set here,
            // before setLayoutsLoaded(true) below, so they're in place by the
            // time StatsTab first mounts (its mount is gated on layoutsLoaded).
            setStatsPrefs({
              measure: state.statsMeasure ?? undefined,
              range: state.statsRange ?? undefined,
              sortKey: state.statsSortKey ?? undefined,
              sortDir: state.statsSortDir ?? undefined,
              onlyFlagged: state.statsOnlyFlagged ?? undefined,
            });
            setSessionListPrefs({
              view: state.sessionListView ?? undefined,
              collapsed: state.sessionListCollapsed ?? undefined,
            });
            setSearchPrefs({
              query: state.searchQuery ?? undefined,
              includeArchived: state.searchIncludeArchived ?? undefined,
              role: state.searchRole ?? undefined,
              sort: state.searchSort ?? undefined,
            });
          }
        }
      } catch (error) {
        console.error('[App] Failed to load UI state:', error);
      } finally {
        setLayoutsLoaded(true);
      }
    };
    loadUIState();
  }, []);

  // Save UI state when activeWorkflowId changes. activeTab is not persisted:
  // startup is always Chat, so storing it would be a write nobody reads. This
  // also stops a POST firing on every tab switch.
  useEffect(() => {
    const saveUIState = async () => {
      try {
        await fetch('/api/ui-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ activeWorkflowId }),
        });
      } catch (error) {
        console.error('[App] Failed to save UI state:', error);
      }
    };
    saveUIState();
  }, [activeWorkflowId]);

  // Persist Stats view prefs on change. No debounce: unlike panel resizes these
  // change on discrete clicks, not a continuous drag. Reuses the same UI-state
  // mechanism as everything else; the server merges each field independently.
  const persistStatsPrefs = useCallback((p: StatsPrefs) => {
    fetch('/api/ui-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        statsMeasure: p.measure,
        statsRange: p.range,
        statsSortKey: p.sortKey,
        statsSortDir: p.sortDir,
        statsOnlyFlagged: p.onlyFlagged,
      }),
    }).catch(error => console.error('[App] Failed to save stats prefs:', error));
  }, []);

  // Persist Search view prefs (query + filters) on change. SearchTab debounces
  // its calls alongside the search itself, so typing doesn't spam POSTs.
  const persistSearchPrefs = useCallback((p: SearchPrefs) => {
    fetch('/api/ui-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        searchQuery: p.query,
        searchIncludeArchived: p.includeArchived,
        searchRole: p.role,
        searchSort: p.sort,
      }),
    }).catch(error => console.error('[App] Failed to save search prefs:', error));
  }, []);

  // Persist session-list prefs on change (discrete clicks — no debounce).
  const persistSessionListPrefs = useCallback((p: Partial<SessionListPrefs>) => {
    fetch('/api/ui-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(p.view !== undefined ? { sessionListView: p.view } : {}),
        ...(p.collapsed !== undefined ? { sessionListCollapsed: p.collapsed } : {}),
      }),
    }).catch(error => console.error('[App] Failed to save session list prefs:', error));
  }, []);

  // Debounced save for panel layout changes
  const saveLayoutState = useCallback((updates: Record<string, number[]>) => {
    if (layoutSaveTimerRef.current) {
      clearTimeout(layoutSaveTimerRef.current);
    }
    layoutSaveTimerRef.current = setTimeout(async () => {
      try {
        await fetch('/api/ui-state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(updates),
        });
      } catch (error) {
        console.error('[App] Failed to save panel layout:', error);
      }
    }, 500);
  }, []);

  // Load theme preference on mount
  useEffect(() => {
    const savedTheme = localStorage.getItem('theme') as 'light' | 'dark' | null;
    if (savedTheme) setTheme(savedTheme);
  }, []);

  // Save theme preference and apply to document
  useEffect(() => {
    localStorage.setItem('theme', theme);
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    // Installed-PWA title bar / Android status bar follow this tag (layout.tsx sets the default).
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0a0a0a' : '#ffffff');
  }, [theme]);

  // User menu, theme toggle, settings: in the header (browser tab) or the tab bar (installed PWA).
  const toolbarActions = (
    <>
    {loggedInUser && (
      <div className="relative" ref={userMenuRef}>
        <Button
          variant="ghost"
          size="sm"
          title={loggedInUser}
          className="h-8 w-8 p-0"
          onClick={() => setUserMenuOpen(!userMenuOpen)}
        >
          <CircleUserRound className="h-4 w-4" />
        </Button>
        {userMenuOpen && (
          <div className="absolute right-0 top-full mt-1 w-48 rounded-md border border-border bg-card shadow-lg z-50">
            <div className="px-3 py-2 border-b border-border">
              <div className="text-sm font-medium truncate">{loggedInUser}</div>
            </div>
            <button
              onClick={handleLogout}
              className="w-full flex items-center gap-2 px-3 py-2 text-sm text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign out
            </button>
          </div>
        )}
      </div>
    )}
    <ThemeToggle theme={theme} onToggle={() => setTheme(theme === 'dark' ? 'light' : 'dark')} />
    <Button variant="ghost" size="sm" title="Settings" className="h-8 w-8 p-0" onClick={() => setSettingsOpen(true)}>
      <EllipsisVertical className="h-4 w-4" />
    </Button>
    </>
  );

  return (
    <div className={isMobile ? 'mobile-shell w-full bg-background flex flex-col' : 'h-dvh w-screen bg-background flex flex-col'}>
      {/* Settings: a portal, so it lives outside either header. */}
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen} title="Settings" noPadding>
        <SettingsPanel
          ttsEnabled={ttsEnabled}
          onTtsChange={setTtsEnabled}
          imagePersist={imagePersist}
          onImagePersistChange={setImagePersist}
          localhostOnly={localhostOnly}
          onLocalhostOnlyChange={setLocalhostOnly}
          hasCredentials={hasCredentials}
          authUsername={authUsername}
          onCredentialsSaved={(name) => { setHasCredentials(true); setAuthUsername(name); }}
          services={services}
          onServicesChanged={(updates) => setServices(prev => ({ ...prev, ...updates }))}
        />
      </Dialog>
      {isMobile ? (
        <MobileHeader
          activeTab={activeTab}
          onTabChange={setActiveTab}
          title={activeTab === 'chat' ? mobileChatStatus.title : activeTab[0].toUpperCase() + activeTab.slice(1)}
          pane={mobilePane}
          onPaneChange={setMobilePane}
          conversationBadge={mobileChatStatus.conversationBadge}
          theme={theme}
          onToggleTheme={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
          onOpenSettings={() => setSettingsOpen(true)}
          user={loggedInUser}
          onSignOut={handleLogout}
        />
      ) : !isPwa && (
      /* Toolbar (browser tab only). Always the dark palette — the `dark` class scopes every token
         inside to the dark set — so the logo sits on the black it was drawn for in both themes. */
      <div className="dark bg-card text-foreground border-b border-border h-[54px] px-4 flex items-center justify-end gap-3">
        {/* Brand */}
        <div className="mr-auto flex items-center gap-2 select-none">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/fury-mark-xs.svg" alt="" className="h-12 w-12 -ml-[9px]" draggable={false} />
          <span
            className="text-[22px] leading-none text-muted-foreground relative -top-px"
            style={{ fontFamily: 'var(--font-kaushan)' }}
          >
            Fury
          </span>
        </div>
        {toolbarActions}
      </div>
      )}

      {/* Main Content with Tabs */}
      <div className="flex-1 overflow-hidden flex flex-col">
        {/* Primary Tabs (desktop; the phone header's drawer replaces them) */}
        {!isMobile && (
        <div className={`border-b border-border px-4 flex items-center gap-6 ${isPwa ? 'bg-card' : ''}`}>
          <button
            onClick={() => setActiveTab('chat')}
            className={`relative py-3 text-sm font-medium transition-colors ${
              activeTab === 'chat' ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Chat
            {activeTab === 'chat' && (
              <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-primary rounded-full" />
            )}
          </button>
          <button
            onClick={() => setActiveTab('canvas')}
            className={`relative py-3 text-sm font-medium transition-colors ${
              activeTab === 'canvas' ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Canvas
            {activeTab === 'canvas' && (
              <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-primary rounded-full" />
            )}
          </button>
          <button
            onClick={() => setActiveTab('stats')}
            className={`relative py-3 text-sm font-medium transition-colors ${
              activeTab === 'stats' ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Stats
            {activeTab === 'stats' && (
              <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-primary rounded-full" />
            )}
          </button>
          <button
            onClick={() => setActiveTab('search')}
            className={`relative py-3 text-sm font-medium transition-colors ${
              activeTab === 'search' ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            Search
            {activeTab === 'search' && (
              <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-primary rounded-full" />
            )}
          </button>
          {/* With the header hidden (installed PWA) the actions live here instead */}
          {isPwa && <div className="ml-auto flex items-center gap-3">{toolbarActions}</div>}
        </div>
        )}
        {/* Tab Content — lazy mount, then CSS hide to preserve state */}
        <div className="flex-1 overflow-hidden relative">
          {layoutsLoaded && mountedTabs.has('chat') && (
            <div
              className="absolute inset-0"
              style={activeTab !== 'chat' ? { visibility: 'hidden', pointerEvents: 'none' } : undefined}
            >
              <ChatTab
                chatHorizontalLayout={chatHorizontalLayout}
                chatVerticalLayout={chatVerticalLayout}
                onHorizontalLayoutChange={(sizes) => {
                  setChatHorizontalLayout(sizes);
                  saveLayoutState({ chatHorizontalLayout: sizes });
                }}
                onVerticalLayoutChange={(sizes) => {
                  setChatVerticalLayout(sizes);
                  saveLayoutState({ chatVerticalLayout: sizes });
                }}
                isActive={activeTab === 'chat'}
                ttsEnabled={ttsEnabled}
                sdkSessionsEnabled={sdkSessionsEnabled}
                openSessionRequest={sessionToOpen}
                mobilePane={mobilePane}
                onMobilePaneChange={setMobilePane}
                onMobileStatus={setMobileChatStatus}
                sessionListPrefs={sessionListPrefs}
                onSessionListPrefsChange={persistSessionListPrefs}
              />
            </div>
          )}

          {layoutsLoaded && mountedTabs.has('canvas') && (
            <div
              className="absolute inset-0"
              style={activeTab !== 'canvas' ? { visibility: 'hidden', pointerEvents: 'none' } : undefined}
            >
              <CanvasTab
                canvasHorizontalLayout={canvasHorizontalLayout}
                onLayoutChange={(sizes) => {
                  setCanvasHorizontalLayout(sizes);
                  saveLayoutState({ canvasHorizontalLayout: sizes });
                }}
                initialWorkflowId={activeWorkflowId}
                onWorkflowIdChange={setActiveWorkflowId}
              />
            </div>
          )}

          {layoutsLoaded && mountedTabs.has('stats') && (
            <div
              className="absolute inset-0"
              style={activeTab !== 'stats' ? { visibility: 'hidden', pointerEvents: 'none' } : undefined}
            >
              <StatsTab
                isActive={activeTab === 'stats'}
                onOpenSession={handleOpenSession}
                initialPrefs={statsPrefs}
                onPrefsChange={persistStatsPrefs}
              />
            </div>
          )}

          {layoutsLoaded && mountedTabs.has('search') && (
            <div
              className="absolute inset-0"
              style={activeTab !== 'search' ? { visibility: 'hidden', pointerEvents: 'none' } : undefined}
            >
              <SearchTab
                isActive={activeTab === 'search'}
                onOpenSession={handleOpenSession}
                initialPrefs={searchPrefs}
                onPrefsChange={persistSearchPrefs}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
