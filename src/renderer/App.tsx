/**
 * @module renderer/App
 * Top-level renderer router, multi-window entry dispatcher, and main application state shell.
 */

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  CloudRain,
  CloudSun,
  Database,
  ExternalLink,
  Gauge,
  Globe,
  KeyRound,
  LayoutDashboard,
  LayoutGrid,
  LineChart,
  Play,
  RefreshCw,
  Settings,
  Shield,
  ShieldCheck,
  Sparkles,
  Terminal,
} from 'lucide-react';
import {
  AccountInfo,
  DebugTelemetryStats,
  MetricType,
  SyncProgress,
  ThemeId,
  UserSettings,
  WeatherStation,
} from './types';
import { StationDashboard } from './components/StationDashboard';
import { ChartStudio } from './components/ChartStudio';
import { RadarMapView } from './components/RadarMapView';
import { SecurityView } from './components/SecurityView';
import { SettingsView } from './components/SettingsView';
import { TaskbarWidget } from './components/TaskbarWidget';
import { DebugConsoleWindow } from './components/DebugConsoleWindow';
import { ThemeEditorWindow } from './components/ThemeEditorWindow';
import { DatabaseViewerWindow } from './components/DatabaseViewerWindow';
import { SyncOverlayWindow } from './components/SyncOverlayWindow';
import { WindowTopBar } from './components/WindowTopBar';
import { applyThemeToDocument, setCustomThemes, THEMES } from './utils/themes';
import { LanguageProvider, useI18n } from './utils/i18n';
import { WinAtmoAPI } from '../main/preload';

declare global {
  interface Window {
    winatmo: WinAtmoAPI;
  }
}

/** Props for {@link TabErrorBoundary}. */
interface TabErrorBoundaryProps {
  resetKey: string;
  children: React.ReactNode;
}

interface TabErrorBoundaryState {
  errorMessage: string | null;
}

class TabErrorBoundary extends React.Component<
  TabErrorBoundaryProps,
  TabErrorBoundaryState
> {
  constructor(props: TabErrorBoundaryProps) {
    super(props);
    this.state = { errorMessage: null };
  }

  static getDerivedStateFromError(err: Error): TabErrorBoundaryState {
    return { errorMessage: err?.message || 'Unexpected UI rendering error' };
  }

  componentDidUpdate(prevProps: TabErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.errorMessage) {
      this.setState({ errorMessage: null });
    }
  }

  componentDidCatch(err: Error): void {
    console.error('[winAtmo] Tab render error:', err);
  }

  render(): React.ReactNode {
    if (this.state.errorMessage) {
      return (
        <div className="error-banner" style={{ margin: '16px 0' }}>
          <span>View error: {this.state.errorMessage}</span>
          <button
            type="button"
            onClick={() => this.setState({ errorMessage: null })}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/** Root application router selecting between main studio, taskbar widget, debug console, and theme editor windows. */
export const App: React.FC = () => {
  const mode =
    typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search).get('mode')
      : null;

  if (mode === 'widget') {
    return <TaskbarWidget />;
  }

  if (mode === 'debug') {
    return <DebugConsoleWindow />;
  }

  if (mode === 'theme-editor') {
    return <ThemeEditorWindow />;
  }

  if (mode === 'db-viewer') {
    return <DatabaseViewerWindow />;
  }

  return <MainStudioApp />;
};

/** Main stateful container managing Electron IPC subscriptions, auth flows, settings, stations, and sync state. */
const MainStudioApp: React.FC = () => {
  const [activeTab, setActiveTab] = useState<
    'dashboard' | 'charts' | 'map' | 'security' | 'settings'
  >('dashboard');
  const [account, setAccount] = useState<AccountInfo>({ loggedIn: false });
  const [stations, setStations] = useState<WeatherStation[]>([]);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [syncProgress, setSyncProgress] = useState<SyncProgress>({
    active: false,
    phase: 'idle',
    message: 'Idle',
    completedModules: 0,
    totalModules: 0,
    pointsStored: 0,
  });
  const [rateLimitStats, setRateLimitStats] = useState<
    Pick<
      DebugTelemetryStats,
      | 'rateLimitHits'
      | 'lastRateLimitAt'
      | 'lastRateLimitEndpoint'
      | 'lastRateLimitMessage'
      | 'hourlyApiRequests'
      | 'hourlyApiLimit'
      | 'hourlyApiRemaining'
      | 'hourlyOldestRequestAt'
    >
  >({
    rateLimitHits: 0,
    hourlyApiRequests: 0,
    hourlyApiLimit: 100,
    hourlyApiRemaining: 100,
  });
  const [authBannerError, setAuthBannerError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [showInlineAuth, setShowInlineAuth] = useState<boolean>(false);
  const [welcomeAuthTab, setWelcomeAuthTab] = useState<'token' | 'oauth'>('token');
  const [welcomeToken, setWelcomeToken] = useState<string>('');
  const [welcomeRefresh, setWelcomeRefresh] = useState<string>('');
  const [welcomeClientId, setWelcomeClientId] = useState<string>('');
  const [welcomeClientSecret, setWelcomeClientSecret] = useState<string>('');
  const [welcomeStoreLocally, setWelcomeStoreLocally] = useState<boolean>(true);
  const [chartFocus, setChartFocus] = useState<{
    moduleId: string;
    metric?: string;
  } | null>(null);
  const [dashboardHighlight, setDashboardHighlight] = useState<{
    items: Array<{ moduleId: string; metric: MetricType }>;
    token: number;
  } | null>(null);
  const [customThemeRevision, setCustomThemeRevision] = useState(0);

  useEffect(() => {
    const init = async () => {
      const [acc, cached, s, prog, debugSnap, customThemes] = await Promise.all([
        window.winatmo.getAccountInfo(),
        window.winatmo.getCachedStations(),
        window.winatmo.getSettings(),
        window.winatmo.getSyncProgress(),
        window.winatmo.getDebugSnapshot?.().catch(() => null),
        window.winatmo.getCustomThemes?.().catch(() => []),
      ]);
      if (Array.isArray(customThemes)) {
        setCustomThemes(customThemes);
        setCustomThemeRevision((r) => r + 1);
      }
      setAccount(acc);
      setStations(cached.stations || []);
      setSettings(s);
      setSyncProgress(prog);
      if (debugSnap?.stats) {
        setRateLimitStats(debugSnap.stats);
      }
      if (s?.oauthClientId) setWelcomeClientId(s.oauthClientId);
    };
    init();

    const unsubDebug = window.winatmo.onDebugStream?.((evt) => {
      if (evt?.stats) {
        setRateLimitStats(evt.stats);
      }
    });

    const unsubStations = window.winatmo.onStationsUpdated((next) => {
      setStations(next);
      window.winatmo.getAccountInfo().then(setAccount);
    });

    const unsubAccount = window.winatmo.onAccountUpdated?.((next) => {
      setAccount(next);
    });

    const unsubProgress = window.winatmo.onSyncProgress((prog) => {
      setSyncProgress(prog);
    });

    const unsubSettings = window.winatmo.onSettingsUpdated((next) => {
      setSettings(next);
    });

    const unsubCustomThemes = window.winatmo.onCustomThemesUpdated?.((themes) => {
      setCustomThemes(themes);
      setCustomThemeRevision((r) => r + 1);
    });

    const unsubFocus = window.winatmo.onFocusSensor((payload) => {
      if (payload.targetTab === 'dashboard') {
        setActiveTab('dashboard');
        const items =
          Array.isArray(payload.highlights) && payload.highlights.length > 0
            ? payload.highlights
                .filter(
                  (h): h is { moduleId: string; metric: MetricType } =>
                    Boolean(h?.moduleId && h?.metric)
                )
            : payload.moduleId && payload.metric
              ? [
                  {
                    moduleId: payload.moduleId,
                    metric: payload.metric as MetricType,
                  },
                ]
              : [];
        if (items.length > 0) {
          setDashboardHighlight({
            items,
            token: payload.token || Date.now(),
          });
        }
        return;
      }

      if (payload.moduleId) {
        setChartFocus({ moduleId: payload.moduleId, metric: payload.metric });
        setActiveTab('charts');
      }
    });

    const quotaDecayTimer = window.setInterval(() => {
      window.winatmo
        .getDebugSnapshot?.()
        .then((snap) => {
          if (snap?.stats) {
            setRateLimitStats(snap.stats);
          }
        })
        .catch(() => {});
    }, 30_000);

    return () => {
      window.clearInterval(quotaDecayTimer);
      unsubStations();
      unsubAccount?.();
      unsubProgress();
      unsubSettings();
      unsubCustomThemes?.();
      unsubFocus();
      unsubDebug?.();
    };
  }, []);

  const handleUpdateSettings = async (partial: Partial<UserSettings>) => {
    const next = await window.winatmo.updateSettings(partial);
    setSettings(next);
  };

  const handleStartWebLogin = async () => {
    setAuthBusy(true);
    setAuthBannerError(null);
    try {
      const res = await window.winatmo.startWebLogin();
      if (res.success && res.account) {
        setAccount(res.account);
        const cached = await window.winatmo.getCachedStations();
        setStations(cached.stations || []);
        setActiveTab('dashboard');
      } else if (res.error) {
        setAuthBannerError(res.error);
      }
    } catch (err: any) {
      setAuthBannerError(err?.message || 'Web login failed');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleStartOAuthLogin = async (
    clientId: string,
    clientSecret: string,
    storeLocally = true
  ) => {
    setAuthBusy(true);
    setAuthBannerError(null);
    try {
      const res = await window.winatmo.startOAuthLogin(
        clientId,
        clientSecret,
        storeLocally
      );
      if (res.success && res.account) {
        setAccount(res.account);
        const cached = await window.winatmo.getCachedStations();
        setStations(cached.stations || []);
        setActiveTab('dashboard');
      } else if (res.error) {
        setAuthBannerError(res.error);
      }
    } catch (err: any) {
      setAuthBannerError(err?.message || 'OAuth login failed');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleTokenLogin = async (
    token: string,
    refresh?: string,
    clientId?: string,
    clientSecret?: string,
    storeLocally = true
  ) => {
    setAuthBusy(true);
    setAuthBannerError(null);
    try {
      const res = await window.winatmo.loginWithToken(
        token,
        refresh,
        clientId,
        clientSecret,
        storeLocally
      );
      if (res.success && res.account) {
        setAccount(res.account);
        const cached = await window.winatmo.getCachedStations();
        setStations(cached.stations || []);
        setActiveTab('dashboard');
      } else if (res.error) {
        setAuthBannerError(res.error);
      }
    } catch (err: any) {
      setAuthBannerError(err?.message || 'Token login failed');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleEnableDemo = async () => {
    setAuthBusy(true);
    setAuthBannerError(null);
    try {
      const res = await window.winatmo.enableDemoMode();
      setAccount(res.account);
      setStations(res.stations);
      setActiveTab('dashboard');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async (eraseDatabase = false) => {
    await window.winatmo.logout({ eraseDatabase });
    setAccount({ loggedIn: false });
    setStations([]);
    setChartFocus(null);
    setDashboardHighlight(null);
    setActiveTab('dashboard');
  };

  const handleSyncNow = async (forceFull = false) => {
    await window.winatmo.syncHistory({ forceFull });
  };

  useEffect(() => {
    if (settings?.theme) {
      applyThemeToDocument(settings.theme);
    }
  }, [settings?.theme, customThemeRevision]);

  if (!settings) {
    return (
      <div className="loading-screen">
        <RefreshCw size={24} className="spin" />
        <span>Initializing winAtmo...</span>
      </div>
    );
  }

  return (
    <LanguageProvider language={settings.language}>
      <MainStudioShell
        settings={settings}
        account={account}
        stations={stations}
        syncProgress={syncProgress}
        rateLimitStats={rateLimitStats}
        authBannerError={authBannerError}
        setAuthBannerError={setAuthBannerError}
        authBusy={authBusy}
        showInlineAuth={showInlineAuth}
        setShowInlineAuth={setShowInlineAuth}
        welcomeAuthTab={welcomeAuthTab}
        setWelcomeAuthTab={setWelcomeAuthTab}
        welcomeToken={welcomeToken}
        setWelcomeToken={setWelcomeToken}
        welcomeRefresh={welcomeRefresh}
        setWelcomeRefresh={setWelcomeRefresh}
        welcomeClientId={welcomeClientId}
        setWelcomeClientId={setWelcomeClientId}
        welcomeClientSecret={welcomeClientSecret}
        setWelcomeClientSecret={setWelcomeClientSecret}
        welcomeStoreLocally={welcomeStoreLocally}
        setWelcomeStoreLocally={setWelcomeStoreLocally}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        chartFocus={chartFocus}
        setChartFocus={setChartFocus}
        dashboardHighlight={dashboardHighlight}
        setDashboardHighlight={setDashboardHighlight}
        handleUpdateSettings={handleUpdateSettings}
        handleStartWebLogin={handleStartWebLogin}
        handleStartOAuthLogin={handleStartOAuthLogin}
        handleTokenLogin={handleTokenLogin}
        handleEnableDemo={handleEnableDemo}
        handleLogout={handleLogout}
        handleSyncNow={handleSyncNow}
      />
    </LanguageProvider>
  );
};

/** Props for {@link MainStudioShell}. */
interface MainStudioShellProps {
  settings: UserSettings;
  account: AccountInfo;
  stations: WeatherStation[];
  syncProgress: SyncProgress;
  rateLimitStats: Pick<
    DebugTelemetryStats,
    | 'rateLimitHits'
    | 'lastRateLimitAt'
    | 'lastRateLimitEndpoint'
    | 'lastRateLimitMessage'
    | 'hourlyApiRequests'
    | 'hourlyApiLimit'
    | 'hourlyApiRemaining'
    | 'hourlyOldestRequestAt'
  >;
  authBannerError: string | null;
  setAuthBannerError: (err: string | null) => void;
  authBusy: boolean;
  showInlineAuth: boolean;
  setShowInlineAuth: React.Dispatch<React.SetStateAction<boolean>>;
  welcomeAuthTab: 'token' | 'oauth';
  setWelcomeAuthTab: (tab: 'token' | 'oauth') => void;
  welcomeToken: string;
  setWelcomeToken: (val: string) => void;
  welcomeRefresh: string;
  setWelcomeRefresh: (val: string) => void;
  welcomeClientId: string;
  setWelcomeClientId: (val: string) => void;
  welcomeClientSecret: string;
  setWelcomeClientSecret: (val: string) => void;
  welcomeStoreLocally: boolean;
  setWelcomeStoreLocally: (val: boolean) => void;
  activeTab: 'dashboard' | 'charts' | 'map' | 'security' | 'settings';
  setActiveTab: (tab: 'dashboard' | 'charts' | 'map' | 'security' | 'settings') => void;
  chartFocus: { moduleId: string; metric?: string } | null;
  setChartFocus: (focus: { moduleId: string; metric?: string } | null) => void;
  dashboardHighlight: {
    items: Array<{ moduleId: string; metric: MetricType }>;
    token: number;
  } | null;
  setDashboardHighlight: (
    highlight: {
      items: Array<{ moduleId: string; metric: MetricType }>;
      token: number;
    } | null
  ) => void;
  handleUpdateSettings: (partial: Partial<UserSettings>) => Promise<void>;
  handleStartWebLogin: () => Promise<void>;
  handleStartOAuthLogin: (
    clientId: string,
    clientSecret: string,
    storeLocally?: boolean
  ) => Promise<void>;
  handleTokenLogin: (
    token: string,
    refresh?: string,
    clientId?: string,
    clientSecret?: string,
    storeLocally?: boolean
  ) => Promise<void>;
  handleEnableDemo: () => Promise<void>;
  handleLogout: (eraseDatabase?: boolean) => Promise<void>;
  handleSyncNow: (forceFull?: boolean) => Promise<void>;
}

/** Primary window presentation shell hosting navigation tabs, banners, auth onboarding, and sync overlay. */
const MainStudioShell: React.FC<MainStudioShellProps> = ({
  settings,
  account,
  stations,
  syncProgress,
  rateLimitStats,
  authBannerError,
  setAuthBannerError,
  authBusy,
  showInlineAuth,
  setShowInlineAuth,
  welcomeAuthTab,
  setWelcomeAuthTab,
  welcomeToken,
  setWelcomeToken,
  welcomeRefresh,
  setWelcomeRefresh,
  welcomeClientId,
  setWelcomeClientId,
  welcomeClientSecret,
  setWelcomeClientSecret,
  welcomeStoreLocally,
  setWelcomeStoreLocally,
  activeTab,
  setActiveTab,
  chartFocus,
  setChartFocus,
  dashboardHighlight,
  setDashboardHighlight,
  handleUpdateSettings,
  handleStartWebLogin,
  handleStartOAuthLogin,
  handleTokenLogin,
  handleEnableDemo,
  handleLogout,
  handleSyncNow,
}) => {
  const { t } = useI18n();
  const [rateLimitHovered, setRateLimitHovered] = useState(false);
  const rateLimitCloseTimerRef = useRef<number | null>(null);
  const [quotaHovered, setQuotaHovered] = useState(false);
  const quotaCloseTimerRef = useRef<number | null>(null);
  const [navIconsOnly, setNavIconsOnly] = useState(false);
  const navIconsOnlyRef = useRef(false);
  navIconsOnlyRef.current = navIconsOnly;
  const handleClearDashboardHighlight = useCallback(() => {
    setDashboardHighlight(null);
  }, [setDashboardHighlight]);
  const fullNavWidthRef = useRef<number>(0);
  const headerRef = useRef<HTMLElement | null>(null);
  const brandRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const rightControlsRef = useRef<HTMLDivElement | null>(null);

  const evaluateNavCollapse = useCallback(() => {
    const headerEl = headerRef.current;
    const brandEl = brandRef.current;
    const navEl = navRef.current;
    const rightEl = rightControlsRef.current;
    if (!headerEl || !brandEl || !navEl || !rightEl) return;

    const headerRect = headerEl.getBoundingClientRect();
    const brandRect = brandEl.getBoundingClientRect();
    const navRect = navEl.getBoundingClientRect();
    const rightRect = rightEl.getBoundingClientRect();
    if (headerRect.width <= 0) return;

    if (!navIconsOnlyRef.current) {
      fullNavWidthRef.current = navRect.width;
      const centerLeft = headerRect.left + (headerRect.width - navRect.width) / 2;
      const centerRight = centerLeft + navRect.width;
      if (centerLeft < brandRect.right + 14 || centerRight > rightRect.left - 14) {
        navIconsOnlyRef.current = true;
        setNavIconsOnly(true);
      }
    } else {
      const neededWidth = fullNavWidthRef.current;
      if (neededWidth > 0) {
        const centerLeft = headerRect.left + (headerRect.width - neededWidth) / 2;
        const centerRight = centerLeft + neededWidth;
        if (centerLeft >= brandRect.right + 26 && centerRight <= rightRect.left - 26) {
          navIconsOnlyRef.current = false;
          setNavIconsOnly(false);
        }
      }
    }
  }, []);

  useLayoutEffect(() => {
    fullNavWidthRef.current = 0;
    navIconsOnlyRef.current = false;
    setNavIconsOnly(false);
  }, [settings.language, settings.theme]);

  useLayoutEffect(() => {
    evaluateNavCollapse();
    const ro = new ResizeObserver(() => {
      evaluateNavCollapse();
    });
    if (headerRef.current) ro.observe(headerRef.current);
    if (brandRef.current) ro.observe(brandRef.current);
    if (navRef.current) ro.observe(navRef.current);
    if (rightControlsRef.current) ro.observe(rightControlsRef.current);
    window.addEventListener('resize', evaluateNavCollapse);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', evaluateNavCollapse);
    };
  }, [
    evaluateNavCollapse,
    navIconsOnly,
    settings.language,
    settings.theme,
    account.loggedIn,
    account.authMethod,
    rateLimitStats.rateLimitHits,
    settings.widgetEnabled,
    syncProgress.active,
  ]);

  useEffect(() => {
    return () => {
      if (rateLimitCloseTimerRef.current !== null) {
        window.clearTimeout(rateLimitCloseTimerRef.current);
      }
      if (quotaCloseTimerRef.current !== null) {
        window.clearTimeout(quotaCloseTimerRef.current);
      }
    };
  }, []);

  const openRateLimitPopover = () => {
    if (rateLimitCloseTimerRef.current !== null) {
      window.clearTimeout(rateLimitCloseTimerRef.current);
      rateLimitCloseTimerRef.current = null;
    }
    setRateLimitHovered(true);
  };

  const scheduleCloseRateLimitPopover = () => {
    if (rateLimitCloseTimerRef.current !== null) {
      window.clearTimeout(rateLimitCloseTimerRef.current);
    }
    rateLimitCloseTimerRef.current = window.setTimeout(() => {
      setRateLimitHovered(false);
    }, 180);
  };

  const openQuotaPopover = () => {
    if (quotaCloseTimerRef.current !== null) {
      window.clearTimeout(quotaCloseTimerRef.current);
      quotaCloseTimerRef.current = null;
    }
    setQuotaHovered(true);
  };

  const scheduleCloseQuotaPopover = () => {
    if (quotaCloseTimerRef.current !== null) {
      window.clearTimeout(quotaCloseTimerRef.current);
    }
    quotaCloseTimerRef.current = window.setTimeout(() => {
      setQuotaHovered(false);
    }, 180);
  };

  const hourlyLimit = Math.max(1, rateLimitStats.hourlyApiLimit || 100);
  const hourlyCount = Math.max(0, rateLimitStats.hourlyApiRequests || 0);
  const hourlyPct = Math.min(100, Math.round((hourlyCount / hourlyLimit) * 100));
  const hourlyRemaining =
    typeof rateLimitStats.hourlyApiRemaining === 'number'
      ? Math.max(0, rateLimitStats.hourlyApiRemaining)
      : Math.max(0, hourlyLimit - hourlyCount);
  const hourlyTone =
    hourlyPct >= 85 || hourlyCount >= hourlyLimit
      ? 'tone-danger'
      : hourlyPct >= 60
      ? 'tone-warn'
      : 'tone-ok';
  const nextSlotMins = rateLimitStats.hourlyOldestRequestAt
    ? Math.max(
        1,
        Math.ceil(
          (rateLimitStats.hourlyOldestRequestAt + 60 * 60 * 1000 - Date.now()) /
            60_000
        )
      )
    : null;
  const primaryStation = stations.length > 0 ? stations[0] : undefined;
  const primaryStationName =
    primaryStation?.stationName || primaryStation?.homeName;

  return (
    <div
      className={`app-shell theme-${settings.theme} platform-${
        window.winatmo?.platform || 'win32'
      }`}
    >
      {/* Theme-Synced Window Top Bar with Integrated Theme Selector & Controls */}
      <WindowTopBar
        title="winAtmo"
        activeStationName={primaryStationName}
        currentTheme={settings.theme}
        onThemeChange={(theme) => handleUpdateSettings({ theme })}
      />

      {/* Top Navigation & Status Header */}
      <header className="app-header" ref={headerRef}>
        <div className="brand-block" ref={brandRef}>
          <div className="brand-logo-icon">
            <CloudSun size={20} />
          </div>
          <div>
            <h1>winAtmo</h1>
            <span className="brand-tagline">
              {t('brand_tagline')}
            </span>
          </div>
        </div>

        <nav
          className={`main-nav-tabs ${navIconsOnly ? 'icons-only' : ''}`}
          ref={navRef}
        >
          <button
            className={`nav-tab-btn ${activeTab === 'dashboard' ? 'active' : ''}`}
            onClick={() => setActiveTab('dashboard')}
            title={t('nav_sensors')}
            aria-label={t('nav_sensors')}
          >
            <LayoutDashboard size={15} />
            <span>{t('nav_sensors')}</span>
          </button>
          <button
            className={`nav-tab-btn ${activeTab === 'charts' ? 'active' : ''}`}
            onClick={() => setActiveTab('charts')}
            title={t('nav_charts')}
            aria-label={t('nav_charts')}
          >
            <LineChart size={15} />
            <span>{t('nav_charts')}</span>
          </button>
          <button
            className={`nav-tab-btn ${activeTab === 'map' ? 'active' : ''}`}
            onClick={() => setActiveTab('map')}
            title={t('nav_map')}
            aria-label={t('nav_map')}
          >
            <CloudRain size={15} />
            <span>{t('nav_map')}</span>
          </button>
          <button
            className={`nav-tab-btn ${activeTab === 'security' ? 'active' : ''}`}
            onClick={() => setActiveTab('security')}
            title={t('nav_security')}
            aria-label={t('nav_security')}
          >
            <Shield size={15} />
            <span>{t('nav_security')}</span>
          </button>
          <button
            className={`nav-tab-btn ${activeTab === 'settings' ? 'active' : ''}`}
            onClick={() => setActiveTab('settings')}
            title={t('nav_settings')}
            aria-label={t('nav_settings')}
          >
            <Settings size={15} />
            <span>{t('nav_settings')}</span>
          </button>
        </nav>

        <div className="header-right-controls" ref={rightControlsRef}>
          {account.loggedIn && account.authMethod !== 'demo' && (
            <div
              className={`api-quota-wrap ${quotaHovered ? 'is-open' : ''}`}
              onMouseEnter={openQuotaPopover}
              onMouseLeave={scheduleCloseQuotaPopover}
              onFocus={openQuotaPopover}
              onBlur={scheduleCloseQuotaPopover}
            >
              <button
                type="button"
                className={`header-btn api-quota-btn ${hourlyTone}`}
                onClick={() => window.winatmo?.openDebugWindow?.()}
                aria-label={`Netatmo API requests in last 60 minutes: ${hourlyCount} of ${hourlyLimit}`}
              >
                <Gauge size={14} />
                <span className="api-quota-count">
                  {hourlyCount}/{hourlyLimit}
                </span>
                <span className="api-quota-mini-bar" aria-hidden="true">
                  <span
                    className="api-quota-mini-fill"
                    style={{ width: `${hourlyPct}%` }}
                  />
                </span>
              </button>

              <div
                className="api-quota-popover-bridge"
                role="tooltip"
                aria-hidden={!quotaHovered}
              >
                <div className="api-quota-popover">
                  <div className="api-quota-popover-header">
                    <span className={`api-quota-popover-title ${hourlyTone}`}>
                      <Gauge size={13} />
                      Netatmo API (Last 60m)
                    </span>
                    <span className="api-quota-popover-pct">
                      {hourlyCount} / {hourlyLimit} ({hourlyPct}%)
                    </span>
                  </div>
                  <div className="api-quota-progress-track">
                    <div
                      className={`api-quota-progress-fill ${hourlyTone}`}
                      style={{ width: `${hourlyPct}%` }}
                    />
                  </div>
                  <div className="api-quota-meta-row">
                    <span>{hourlyRemaining} req remaining</span>
                    <span>
                      {nextSlotMins !== null
                        ? `Oldest expires in ~${nextSlotMins}m`
                        : 'Window empty'}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="rate-limit-debug-link"
                    onClick={() => {
                      setQuotaHovered(false);
                      window.winatmo?.openDebugWindow?.();
                    }}
                  >
                    <Terminal size={12} />
                    <span>Open Debug Window</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {rateLimitStats.rateLimitHits > 0 && (
            <div
              className={`rate-limit-warning-wrap ${
                rateLimitHovered ? 'is-open' : ''
              }`}
              onMouseEnter={openRateLimitPopover}
              onMouseLeave={scheduleCloseRateLimitPopover}
              onFocus={openRateLimitPopover}
              onBlur={scheduleCloseRateLimitPopover}
            >
              <button
                type="button"
                className="header-btn rate-limit-warning-btn"
                onClick={() => window.winatmo?.openDebugWindow?.()}
                aria-label={`API rate limit warning (${rateLimitStats.rateLimitHits} hit${
                  rateLimitStats.rateLimitHits === 1 ? '' : 's'
                })`}
              >
                <AlertTriangle size={14} />
                {rateLimitStats.rateLimitHits > 1 && (
                  <span className="rate-limit-count-badge">
                    {rateLimitStats.rateLimitHits}
                  </span>
                )}
              </button>

              <div
                className="rate-limit-popover-bridge"
                role="tooltip"
                aria-hidden={!rateLimitHovered}
              >
                <div className="rate-limit-popover">
                  <div className="rate-limit-popover-header">
                    <span className="rate-limit-popover-title">
                      <AlertTriangle size={13} />
                      API Rate Limit Hit ({rateLimitStats.rateLimitHits}×)
                    </span>
                    {rateLimitStats.lastRateLimitAt && (
                      <span className="rate-limit-popover-time">
                        {new Date(
                          rateLimitStats.lastRateLimitAt
                        ).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        })}
                      </span>
                    )}
                  </div>
                  <p className="rate-limit-popover-desc">
                    Netatmo temporarily throttled requests
                    {rateLimitStats.lastRateLimitEndpoint
                      ? ` on /${rateLimitStats.lastRateLimitEndpoint}`
                      : ''}
                    .{' '}
                    {rateLimitStats.lastRateLimitMessage
                      ? `${rateLimitStats.lastRateLimitMessage}. `
                      : ''}
                    Some live or historical updates may be delayed until the
                    quota resets.
                  </p>
                  <button
                    type="button"
                    className="rate-limit-debug-link"
                    onClick={() => {
                      setRateLimitHovered(false);
                      window.winatmo?.openDebugWindow?.();
                    }}
                  >
                    <Terminal size={12} />
                    <span>Open Debug Window</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          <button
            className={`header-btn ${settings.widgetEnabled ? 'widget-on' : ''}`}
            onClick={() => window.winatmo.toggleWidget()}
            title="Show or hide the floating Windows Taskbar Widget"
          >
            <LayoutGrid size={14} />
            <span>
              {t('taskbar_widget_btn', {
                status: settings.widgetEnabled ? t('on') : t('off'),
              })}
            </span>
          </button>

          {account.loggedIn && (
            <button
              className="header-btn primary"
              onClick={() => handleSyncNow(false)}
              disabled={syncProgress.active}
              title={`Sync current readings & ${
                settings.historyMaxMode
                  ? 'max history'
                  : `${settings.historyDays}d history`
              }`}
            >
              <RefreshCw
                size={14}
                className={syncProgress.active ? 'spin' : ''}
              />
              <span>{syncProgress.active ? t('syncing') : t('sync_now')}</span>
            </button>
          )}
        </div>
      </header>

      {authBannerError && (
        <div className="error-banner">
          <span>{authBannerError}</span>
          <button onClick={() => setAuthBannerError(null)}>×</button>
        </div>
      )}

      {/* Main Content Area */}
      <main
        className={`app-main-content${
          activeTab === 'dashboard' && (account.loggedIn || stations.length > 0)
            ? ' sensors-view-active'
            : ''
        }`}
      >
        {activeTab === 'settings' ? (
          <SettingsView
            settings={settings}
            account={account}
            stations={stations}
            syncProgress={syncProgress}
            onUpdateSettings={handleUpdateSettings}
            onSyncNow={handleSyncNow}
            onStartWebLogin={handleStartWebLogin}
            onStartOAuthLogin={handleStartOAuthLogin}
            onTokenLogin={handleTokenLogin}
            onLogout={handleLogout}
          />
        ) : !account.loggedIn && stations.length === 0 ? (
          <div className="welcome-onboarding-card">
            <div className="welcome-hero-icon">
              <CloudSun size={40} />
            </div>
            <h2>{t('welcome_title')}</h2>
            <p>{t('welcome_desc')}</p>

            <div className="welcome-cta-row">
              <button
                className="cta-btn primary"
                onClick={handleStartWebLogin}
                disabled={authBusy}
              >
                <Globe size={17} />
                <span>
                  {authBusy
                    ? t('welcome_btn_web_waiting')
                    : t('welcome_btn_web')}
                </span>
              </button>

              <button
                className="cta-btn secondary"
                onClick={handleEnableDemo}
                disabled={authBusy}
              >
                <Sparkles size={17} />
                <span>{t('welcome_btn_demo')}</span>
              </button>

              <button
                className={`cta-btn ghost ${showInlineAuth ? 'active' : ''}`}
                onClick={() => setShowInlineAuth((prev) => !prev)}
                title="Enter Personal Access Token or OAuth2 App Credentials"
              >
                <KeyRound size={16} />
                <span>{t('welcome_btn_token')}</span>
              </button>
            </div>

            {showInlineAuth && (
              <div className="welcome-inline-auth-card">
                <div className="inline-auth-tabs">
                  <button
                    className={`inline-auth-tab ${welcomeAuthTab === 'token' ? 'active' : ''}`}
                    onClick={() => setWelcomeAuthTab('token')}
                  >
                    <KeyRound size={14} />
                    <span>{t('welcome_tab_token')}</span>
                  </button>
                  <button
                    className={`inline-auth-tab ${welcomeAuthTab === 'oauth' ? 'active' : ''}`}
                    onClick={() => setWelcomeAuthTab('oauth')}
                  >
                    <ShieldCheck size={14} />
                    <span>{t('welcome_tab_oauth')}</span>
                  </button>
                </div>

                {welcomeAuthTab === 'token' ? (
                  <div className="inline-auth-form">
                    <p className="inline-auth-desc">
                      {t('welcome_token_desc')}{' '}
                      <a
                        href="#"
                        onClick={(e) => {
                          e.preventDefault();
                          window.winatmo.openExternal(
                            'https://dev.netatmo.com/apps/'
                          );
                        }}
                      >
                        Netatmo Developer Portal <ExternalLink size={11} />
                      </a>:
                    </p>
                    <div className="inline-auth-inputs">
                      <input
                        type="password"
                        placeholder={t('welcome_token_placeholder')}
                        value={welcomeToken}
                        onChange={(e) => setWelcomeToken(e.target.value)}
                        className="text-input"
                        autoFocus
                      />
                      <input
                        type="password"
                        placeholder={t('welcome_refresh_placeholder')}
                        value={welcomeRefresh}
                        onChange={(e) => setWelcomeRefresh(e.target.value)}
                        className="text-input"
                      />
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 4 }}>
                        <input
                          type="text"
                          placeholder={t('welcome_client_id_placeholder')}
                          value={welcomeClientId}
                          onChange={(e) => setWelcomeClientId(e.target.value)}
                          className="text-input"
                        />
                        <input
                          type="password"
                          placeholder={t('welcome_client_secret_placeholder')}
                          value={welcomeClientSecret}
                          onChange={(e) => setWelcomeClientSecret(e.target.value)}
                          className="text-input"
                        />
                      </div>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-subtle)', cursor: 'pointer', marginTop: 6 }}>
                        <input
                          type="checkbox"
                          checked={welcomeStoreLocally}
                          onChange={(e) => setWelcomeStoreLocally(e.target.checked)}
                        />
                        <span>{t('welcome_store_locally_checkbox')}</span>
                      </label>
                    </div>
                    <div className="inline-auth-actions">
                      <button
                        className="cta-btn primary"
                        disabled={!welcomeToken.trim() || authBusy}
                        onClick={() =>
                          handleTokenLogin(
                            welcomeToken.trim(),
                            welcomeRefresh.trim() || undefined,
                            welcomeClientId.trim() || undefined,
                            welcomeClientSecret.trim() || undefined,
                            welcomeStoreLocally
                          )
                        }
                      >
                        <CheckCircle2 size={15} />
                        <span>
                          {authBusy ? t('welcome_btn_connecting') : t('welcome_btn_connect_token')}
                        </span>
                      </button>
                      <button
                        className="cta-btn ghost"
                        onClick={() => setActiveTab('settings')}
                      >
                        <Settings size={14} />
                        <span>{t('welcome_btn_open_settings')}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="inline-auth-form">
                    <p className="inline-auth-desc">
                      {t('welcome_oauth_desc')}{' '}
                      <a
                        href="#"
                        onClick={(e) => {
                          e.preventDefault();
                          window.winatmo.openExternal(
                            'https://dev.netatmo.com/apidocumentation/oauth'
                          );
                        }}
                      >
                        dev.netatmo.com <ExternalLink size={11} />
                      </a>:
                    </p>
                    <div className="inline-auth-inputs">
                      <input
                        type="text"
                        placeholder={t('welcome_oauth_client_id')}
                        value={welcomeClientId}
                        onChange={(e) => setWelcomeClientId(e.target.value)}
                        className="text-input"
                        autoFocus
                      />
                      <input
                        type="password"
                        placeholder={t('welcome_oauth_client_secret')}
                        value={welcomeClientSecret}
                        onChange={(e) =>
                          setWelcomeClientSecret(e.target.value)
                        }
                        className="text-input"
                      />
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-subtle)', cursor: 'pointer', marginTop: 6 }}>
                        <input
                          type="checkbox"
                          checked={welcomeStoreLocally}
                          onChange={(e) => setWelcomeStoreLocally(e.target.checked)}
                        />
                        <span>{t('welcome_store_locally_checkbox')}</span>
                      </label>
                    </div>
                    <div className="inline-auth-actions">
                      <button
                        className="cta-btn primary"
                        disabled={
                          !welcomeClientId.trim() ||
                          !welcomeClientSecret.trim() ||
                          authBusy
                        }
                        onClick={() =>
                          handleStartOAuthLogin(
                            welcomeClientId.trim(),
                            welcomeClientSecret.trim(),
                            welcomeStoreLocally
                          )
                        }
                      >
                        <ShieldCheck size={15} />
                        <span>
                          {authBusy ? t('welcome_btn_authorizing') : t('welcome_btn_authorize')}
                        </span>
                      </button>
                      <button
                        className="cta-btn ghost"
                        onClick={() => setActiveTab('settings')}
                      >
                        <Settings size={14} />
                        <span>{t('welcome_btn_open_settings')}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="welcome-features-grid">
              <div className="feature-mini-card">
                <LineChart size={18} />
                <h4>{t('welcome_feature_2_title')}</h4>
                <p>{t('welcome_feature_2_desc')}</p>
              </div>
              <div className="feature-mini-card">
                <Database size={18} />
                <h4>{t('welcome_feature_1_title')}</h4>
                <p>{t('welcome_feature_1_desc')}</p>
              </div>
              <div className="feature-mini-card">
                <LayoutGrid size={18} />
                <h4>{t('welcome_feature_3_title')}</h4>
                <p>{t('welcome_feature_3_desc')}</p>
              </div>
            </div>
          </div>
        ) : (
          <>
            {account.authMethod === 'demo' && (
              <div className="demo-mode-banner">
                <div>
                  <Sparkles size={15} />
                  <span>
                    <strong>Demo Mode Active:</strong> Showing simulated Zürich
                    Weather Station with 5 modules & 30 days of historical SQLite
                    data.
                  </span>
                </div>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  <button
                    className="banner-exit-btn"
                    onClick={() => handleLogout(false)}
                  >
                    {t('exit_demo')}
                  </button>
                  <button
                    className="banner-login-btn"
                    onClick={handleStartWebLogin}
                  >
                    <Globe size={13} /> {t('welcome_btn_web')}
                  </button>
                </div>
              </div>
            )}

            {activeTab === 'dashboard' && (
              <StationDashboard
                stations={stations}
                settings={settings}
                onUpdateSettings={handleUpdateSettings}
                highlightFocus={dashboardHighlight}
                onClearHighlight={handleClearDashboardHighlight}
                onOpenInChart={(moduleId: string, metric: MetricType) => {
                  setChartFocus({ moduleId, metric });
                  setActiveTab('charts');
                }}
              />
            )}

            {activeTab === 'charts' && (
              <ChartStudio
                stations={stations}
                settings={settings}
                initialFocus={chartFocus}
                onClearFocus={() => setChartFocus(null)}
              />
            )}

            {activeTab === 'map' && (
              <TabErrorBoundary resetKey={activeTab}>
                <RadarMapView
                  stations={stations}
                  settings={settings}
                  onOpenInChart={(moduleId: string, metric: MetricType) => {
                    setChartFocus({ moduleId, metric });
                    setActiveTab('charts');
                  }}
                />
              </TabErrorBoundary>
            )}

            {activeTab === 'security' && (
              <SecurityView
                account={account}
                onOpenSettings={() => setActiveTab('settings')}
              />
            )}
          </>
        )}
      </main>

      {/* Floating Sync & Download Overlay Window */}
      <SyncOverlayWindow progress={syncProgress} />
    </div>
  );
};
