/**
 * @module main/store
 * Encrypted local configuration, session state, cached stations, and DPAPI API-key persistence.
 * Never persists credentials in plaintext when OS encryption (`safeStorage` / DPAPI) is unavailable.
 */
import { app, safeStorage } from 'electron';
import path from 'path';
import fs from 'fs';
import {
  AccountInfo,
  LanguageId,
  PinnedSensorItem,
  SessionData,
  StoredApiKeysInfo,
  UserSettings,
  WeatherStation,
} from '../renderer/types';

const DPAPI_PREFIX = 'dpapi:';

/** Detects a supported UI language from the host OS locale, defaulting to `'en'`. */
function detectSystemLanguage(): LanguageId {
  try {
    const loc = (app.getLocale?.() || '').toLowerCase();
    if (loc.startsWith('de')) return 'de';
    if (loc.startsWith('fr')) return 'fr';
    if (loc.startsWith('es')) return 'es';
    if (loc.startsWith('pt')) return 'pt';
    if (loc.startsWith('it')) return 'it';
    if (loc.startsWith('pl')) return 'pl';
    if (loc.startsWith('cs')) return 'cs';
    if (loc.startsWith('el')) return 'el';
  } catch {}
  return 'en';
}

/** Encrypts a secret asynchronously via Electron `safeStorage`, failing closed (`undefined`) if unavailable. */
async function encryptSecretAsync(plain?: string): Promise<string | undefined> {
  if (!plain) return undefined;
  if (plain.startsWith(DPAPI_PREFIX)) return plain;
  try {
    if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
      const isAvail = await safeStorage.isAsyncEncryptionAvailable();
      if (isAvail && typeof safeStorage.encryptStringAsync === 'function') {
        const buf = await safeStorage.encryptStringAsync(plain);
        return DPAPI_PREFIX + buf.toString('base64');
      }
    }
    if (
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable()
    ) {
      const buf = safeStorage.encryptString(plain);
      return DPAPI_PREFIX + buf.toString('base64');
    }
  } catch (err) {
    console.warn('[AppStore] Secret encryption failed; refusing plaintext fallback:', err);
    return undefined;
  }
  console.warn(
    process.platform === 'linux'
      ? '[AppStore] Linux OS keyring (gnome-keyring / libsecret or kwallet) unavailable; refusing plaintext storage.'
      : '[AppStore] OS credential encryption unavailable; refusing plaintext storage.'
  );
  return undefined;
}

/** Synchronously encrypts a secret during `before-quit` flush, failing closed if DPAPI is unavailable. */
function encryptSecretSync(plain?: string): string | undefined {
  if (!plain) return undefined;
  if (plain.startsWith(DPAPI_PREFIX)) return plain;
  try {
    if (
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable()
    ) {
      const buf = safeStorage.encryptString(plain);
      return DPAPI_PREFIX + buf.toString('base64');
    }
  } catch (err) {
    console.warn('[AppStore] Synchronous secret encryption failed:', err);
  }
  return undefined;
}

/** Decrypts a `dpapi:`-prefixed secret via `safeStorage`, returning `undefined` on error. */
async function decryptSecretAsync(stored?: string): Promise<string | undefined> {
  if (!stored) return undefined;
  if (!stored.startsWith(DPAPI_PREFIX)) return stored;
  try {
    const buf = Buffer.from(stored.slice(DPAPI_PREFIX.length), 'base64');
    if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
      const isAvail = await safeStorage.isAsyncEncryptionAvailable();
      if (isAvail && typeof safeStorage.decryptStringAsync === 'function') {
        const res = await safeStorage.decryptStringAsync(buf);
        if (typeof res === 'string') return res;
        if (res && typeof (res as any).result === 'string') return (res as any).result;
      }
    }
    if (
      typeof safeStorage.isEncryptionAvailable === 'function' &&
      safeStorage.isEncryptionAvailable()
    ) {
      return safeStorage.decryptString(buf);
    }
  } catch {}
  return undefined;
}

interface PersistedState {
  settings: UserSettings;
  session: SessionData;
  cachedStations: WeatherStation[];
  lastSyncAt?: number;
}

const DEFAULT_SETTINGS: UserSettings = {
  language: detectSystemLanguage(),
  historyDays: 14, // Default 14 days as requested
  historyMaxMode: false, // Can be toggled in settings to load up to Netatmo's maximum (since station setup)
  defaultScale: '30min',
  refreshIntervalMinutes: 10,
  temperatureUnit: 'C',
  pressureUnit: 'mbar',
  windUnit: 'kph',
  rainUnit: 'mm',
  theme: 'fluent-dark',
  widgetEnabled: false,
  widgetAlwaysOnTop: true,
  widgetLocked: false,
  widgetOpacity: 0.94,
  widgetCompact: false,
  widgetExpanded: false,
  pinnedSensors: [],
  taskbarDisplayMode: 'sensor',
  taskbarSensorTarget: 'outdoor_temp',
  taskbarTextColor: 'auto',
  taskbarSecondaryEnabled: false,
  taskbarSecondarySensorTarget: 'indoor_temp',
  taskbarSecondaryTextColor: 'auto',
  storeApiKeysLocally: false,
  autoUpdateTokens: true,
  storeSecurityData: true,
  minimizeToTray: true,
  launchOnStartup: false,
  airQualityAlertsEnabled: false,
  airQualityAlertCo2Enabled: true,
  airQualityAlertCo2Threshold: 1600,
  airQualityAlertHumidityEnabled: true,
  airQualityAlertHumidityThreshold: 70,
  airQualityAlertLowTempEnabled: true,
  airQualityAlertLowTempThresholdC: 16,
  airQualityAlertCooldownMinutes: 60,
};

const DEFAULT_SESSION: SessionData = {
  loggedIn: false,
  authMethod: 'web',
  cookies: [],
};

/**
 * Manages persisted user settings, Netatmo session tokens/cookies, transient OAuth credentials,
 * and `netatmo-api-keys.enc.json` storage.
 */
export class AppStore {
  private filePath: string;
  private apiKeysPath: string;
  private state: PersistedState;
  private saveTimeout: NodeJS.Timeout | null = null;
  private isSaving = false;
  private saveQueued = false;
  private cachedEncryptedSecrets: {
    plainAccessToken?: string;
    encAccessToken?: string;
    plainRefreshToken?: string;
    encRefreshToken?: string;
    plainOauthSecret?: string;
    encOauthSecret?: string;
  } = {};
  private cachedEncryptedCookies?: any[];
  private transientOauthClientId?: string;
  private transientOauthClientSecret?: string;

  constructor() {
    const userDataDir = app.getPath('userData');
    if (!fs.existsSync(userDataDir)) {
      fs.mkdirSync(userDataDir, { recursive: true });
    }
    this.filePath = path.join(userDataDir, 'winatmo-config.json');
    this.apiKeysPath = path.join(userDataDir, 'netatmo-api-keys.enc.json');
    this.state = this.load();
  }

  /** Decrypts persisted tokens/cookies and overlays any separately stored DPAPI API-key credentials. */
  public async init(): Promise<void> {
    await this.decryptLoadedState();
    await this.loadEncryptedApiKeysFile();
  }

  /** Reads and decrypts optional `netatmo-api-keys.enc.json` credentials into memory. */
  private async loadEncryptedApiKeysFile(): Promise<void> {
    try {
      if (fs.existsSync(this.apiKeysPath)) {
        const raw = await fs.promises.readFile(this.apiKeysPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (parsed.encryptedData) {
          const plainJson = await decryptSecretAsync(parsed.encryptedData);
          if (plainJson) {
            const creds = JSON.parse(plainJson);
            if (creds.clientId) {
              this.state.settings.oauthClientId = creds.clientId;
            }
            if (creds.clientSecret) {
              this.state.settings.oauthClientSecret = creds.clientSecret;
              this.cachedEncryptedSecrets.plainOauthSecret = creds.clientSecret;
            }
            this.state.settings.storeApiKeysLocally = true;
            if (creds.autoUpdate !== undefined) {
              this.state.settings.autoUpdateTokens = Boolean(creds.autoUpdate);
            }
            if (creds.accessToken && !this.state.session.accessToken) {
              this.state.session.accessToken = creds.accessToken;
              this.cachedEncryptedSecrets.plainAccessToken = creds.accessToken;
              if (creds.refreshToken) {
                this.state.session.refreshToken = creds.refreshToken;
                this.cachedEncryptedSecrets.plainRefreshToken = creds.refreshToken;
              }
              if (creds.expiresAt) {
                this.state.session.expiresAt = creds.expiresAt;
              }
            }
          }
        }
      }
    } catch (err) {
      console.warn('[AppStore] Failed to load encrypted API keys file:', err);
    }
  }

  /** Decrypts DPAPI-protected fields loaded synchronously during startup into in-memory state. */
  private async decryptLoadedState(): Promise<void> {
    try {
      if (this.state.settings.oauthClientSecret) {
        this.cachedEncryptedSecrets.encOauthSecret =
          this.state.settings.oauthClientSecret;
        this.state.settings.oauthClientSecret = await decryptSecretAsync(
          this.state.settings.oauthClientSecret
        );
        this.cachedEncryptedSecrets.plainOauthSecret =
          this.state.settings.oauthClientSecret;
      }
      if (this.state.session.accessToken) {
        this.cachedEncryptedSecrets.encAccessToken =
          this.state.session.accessToken;
        this.state.session.accessToken = await decryptSecretAsync(
          this.state.session.accessToken
        );
        this.cachedEncryptedSecrets.plainAccessToken =
          this.state.session.accessToken;
      }
      if (this.state.session.refreshToken) {
        this.cachedEncryptedSecrets.encRefreshToken =
          this.state.session.refreshToken;
        this.state.session.refreshToken = await decryptSecretAsync(
          this.state.session.refreshToken
        );
        this.cachedEncryptedSecrets.plainRefreshToken =
          this.state.session.refreshToken;
      }
      if (Array.isArray(this.state.session.cookies)) {
        this.cachedEncryptedCookies = this.state.session.cookies;
        this.state.session.cookies = await Promise.all(
          this.state.session.cookies.map(async (c: any) => ({
            ...c,
            value: (await decryptSecretAsync(c.value)) || '',
          }))
        );
      }
    } catch (err) {
      console.warn('[AppStore] Failed to decrypt secrets:', err);
    }
  }

  private load(): PersistedState {
    try {
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(raw);
        const rawStations: WeatherStation[] = Array.isArray(
          parsed.cachedStations
        )
          ? parsed.cachedStations
          : [];
        const normalizedStations = this.normalizeStations(rawStations);
        const parsedSettings = parsed.settings || {};
        const settings: UserSettings = {
          ...DEFAULT_SETTINGS,
          ...parsedSettings,
        };

        // Clamp legacy <10-minute intervals (e.g. 2 or 5 min) to 10 min for Netatmo's 100 req/hr limit
        if (
          !(parsed as any).migratedMinRefresh10 ||
          !Number.isFinite(settings.refreshIntervalMinutes) ||
          settings.refreshIntervalMinutes < 10
        ) {
          if (
            !Number.isFinite(settings.refreshIntervalMinutes) ||
            settings.refreshIntervalMinutes < 10
          ) {
            settings.refreshIntervalMinutes = 10;
          }
          (parsed as any).migratedDefaultRefresh10 = true;
          (parsed as any).migratedMinRefresh10 = true;
          try {
            fs.writeFileSync(
              this.filePath,
              JSON.stringify(
                {
                  ...parsed,
                  migratedDefaultRefresh10: true,
                  migratedMinRefresh10: true,
                  settings: {
                    ...parsedSettings,
                    refreshIntervalMinutes: settings.refreshIntervalMinutes,
                  },
                },
                null,
                2
              ),
              { encoding: 'utf-8', mode: 0o600 }
            );
          } catch {}
        }

        const rawSession = { ...DEFAULT_SESSION, ...(parsed.session || {}) };

        if (normalizedStations.length > 0 && settings.pinnedSensors?.length) {
          const primaryHome = normalizedStations[0];
          settings.pinnedSensors = settings.pinnedSensors.map((pin) => {
            const mod = primaryHome.modules.find((m) => m.id === pin.moduleId);
            if (mod) {
              return {
                ...pin,
                id: `${primaryHome.id}::${mod.id}::${pin.metric}`,
                stationId: primaryHome.id,
                stationName: primaryHome.stationName,
                moduleName: mod.moduleName,
              };
            }
            return pin;
          });
        }
        return {
          settings,
          session: rawSession,
          cachedStations: normalizedStations,
          lastSyncAt: parsed.lastSyncAt,
        };
      }
    } catch (err) {
      console.warn('[AppStore] Failed to load state, using defaults:', err);
    }
    return {
      settings: { ...DEFAULT_SETTINGS },
      session: { ...DEFAULT_SESSION },
      cachedStations: [],
    };
  }

  private save(): void {
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
    }
    this.saveTimeout = setTimeout(() => {
      this.saveAsync().catch((err) =>
        console.error('[AppStore] Failed to save state:', err)
      );
    }, 50);
  }

  /** Serializes and DPAPI-encrypts current settings and session state asynchronously to `winatmo-config.json`. */
  public async saveAsync(): Promise<void> {
    if (this.isSaving) {
      this.saveQueued = true;
      return;
    }
    this.isSaving = true;
    try {
      const sessionSnapshot = { ...this.state.session };
      const settingsSnapshot = { ...this.state.settings };

      // Encrypt accessToken if changed
      let encAccessToken: string | undefined = this.cachedEncryptedSecrets.encAccessToken;
      if (sessionSnapshot.accessToken !== this.cachedEncryptedSecrets.plainAccessToken) {
        encAccessToken = await encryptSecretAsync(sessionSnapshot.accessToken);
        this.cachedEncryptedSecrets.plainAccessToken = sessionSnapshot.accessToken;
        this.cachedEncryptedSecrets.encAccessToken = encAccessToken;
      }

      // Encrypt refreshToken if changed
      let encRefreshToken: string | undefined = this.cachedEncryptedSecrets.encRefreshToken;
      if (sessionSnapshot.refreshToken !== this.cachedEncryptedSecrets.plainRefreshToken) {
        encRefreshToken = await encryptSecretAsync(sessionSnapshot.refreshToken);
        this.cachedEncryptedSecrets.plainRefreshToken = sessionSnapshot.refreshToken;
        this.cachedEncryptedSecrets.encRefreshToken = encRefreshToken;
      }

      // Encrypt oauthClientSecret if changed
      let encOauthSecret: string | undefined = this.cachedEncryptedSecrets.encOauthSecret;
      if (settingsSnapshot.oauthClientSecret !== this.cachedEncryptedSecrets.plainOauthSecret) {
        encOauthSecret = await encryptSecretAsync(settingsSnapshot.oauthClientSecret);
        this.cachedEncryptedSecrets.plainOauthSecret = settingsSnapshot.oauthClientSecret;
        this.cachedEncryptedSecrets.encOauthSecret = encOauthSecret;
      }

      const encCookies = await Promise.all(
        (sessionSnapshot.cookies || []).map(async (c) => ({
          ...c,
          value: (await encryptSecretAsync(c.value)) || '',
        }))
      );
      this.cachedEncryptedCookies = encCookies;

      const diskState: PersistedState = {
        ...this.state,
        settings: {
          ...settingsSnapshot,
          oauthClientSecret: encOauthSecret,
        },
        session: {
          ...sessionSnapshot,
          accessToken: encAccessToken,
          refreshToken: encRefreshToken,
          cookies: encCookies,
        },
      };

      await fs.promises.writeFile(
        this.filePath,
        JSON.stringify(diskState, null, 2),
        { encoding: 'utf-8', mode: 0o600 }
      );
    } catch (err) {
      console.error('[AppStore] Failed to save state asynchronously:', err);
    } finally {
      this.isSaving = false;
      if (this.saveQueued) {
        this.saveQueued = false;
        this.save();
      }
    }
  }

  private syncEncryptOrReuse(
    plain: string | undefined,
    cachedPlain: string | undefined,
    cachedEnc: string | undefined
  ): string | undefined {
    if (!plain) return undefined;
    if (plain === cachedPlain && cachedEnc) return cachedEnc;
    return encryptSecretSync(plain);
  }

  /** Flushes current settings and DPAPI-encrypted secrets synchronously on app quit (`before-quit`). */
  public flushSync(): void {
    if (this.saveTimeout) {
      clearTimeout(this.saveTimeout);
      this.saveTimeout = null;
    }
    try {
      const encOauthSecret = this.syncEncryptOrReuse(
        this.state.settings.oauthClientSecret,
        this.cachedEncryptedSecrets.plainOauthSecret,
        this.cachedEncryptedSecrets.encOauthSecret
      );
      const encAccessToken = this.syncEncryptOrReuse(
        this.state.session.accessToken,
        this.cachedEncryptedSecrets.plainAccessToken,
        this.cachedEncryptedSecrets.encAccessToken
      );
      const encRefreshToken = this.syncEncryptOrReuse(
        this.state.session.refreshToken,
        this.cachedEncryptedSecrets.plainRefreshToken,
        this.cachedEncryptedSecrets.encRefreshToken
      );
      const encCookies = (this.state.session.cookies || []).map((c) => ({
        ...c,
        value: encryptSecretSync(c.value) || '',
      }));

      const diskState: PersistedState = {
        ...this.state,
        settings: {
          ...this.state.settings,
          oauthClientSecret: encOauthSecret,
        },
        session: {
          ...this.state.session,
          accessToken: encAccessToken,
          refreshToken: encRefreshToken,
          cookies: encCookies,
        },
      };
      fs.writeFileSync(
        this.filePath,
        JSON.stringify(diskState, null, 2),
        { encoding: 'utf-8', mode: 0o600 }
      );
    } catch (err) {
      console.error('[AppStore] Failed to flush state synchronously:', err);
    }
  }

  /** Returns full settings (for main-process use only), including decrypted `oauthClientSecret`. */
  public getSettings(): UserSettings {
    return {
      ...this.state.settings,
      oauthClientId:
        this.state.settings.oauthClientId || this.transientOauthClientId,
      oauthClientSecret:
        this.state.settings.oauthClientSecret ||
        this.transientOauthClientSecret,
    };
  }

  /** Returns renderer-safe settings with `oauthClientSecret` stripped. */
  public getPublicSettings(): UserSettings {
    return {
      ...this.state.settings,
      oauthClientId:
        this.state.settings.oauthClientId || this.transientOauthClientId,
      oauthClientSecret: undefined,
    };
  }

  /** Holds OAuth credentials strictly in memory when the user opts out of local key persistence. */
  public setTransientOAuthCredentials(
    clientId: string,
    clientSecret: string
  ): void {
    this.transientOauthClientId = clientId.trim() || undefined;
    this.transientOauthClientSecret = clientSecret.trim() || undefined;
  }

  /** Merges partial settings into store state, schedules disk persistence, and returns updated settings. */
  public updateSettings(partial: Partial<UserSettings>): UserSettings {
    this.state.settings = {
      ...this.state.settings,
      ...partial,
    };
    this.save();
    return this.getSettings();
  }

  /** Returns a shallow copy of current Netatmo authentication session state. */
  public getSession(): SessionData {
    return { ...this.state.session };
  }

  /** Merges partial authentication session fields and schedules encrypted persistence. */
  public updateSession(partial: Partial<SessionData>): SessionData {
    this.state.session = {
      ...this.state.session,
      ...partial,
    };
    this.save();
    return this.getSession();
  }

  /** Clears active session tokens, cached stations, and optionally unlinks persisted API keys. */
  public clearSession(clearStoredKeys = false): void {
    this.cachedEncryptedSecrets = {};
    this.cachedEncryptedCookies = undefined;
    this.transientOauthClientId = undefined;
    this.transientOauthClientSecret = undefined;
    this.state.session = { ...DEFAULT_SESSION };
    this.state.cachedStations = [];
    this.state.lastSyncAt = undefined;
    if (clearStoredKeys) {
      this.clearStoredApiKeys(true).catch(() => {});
    }
    this.save();
  }

  /** Builds UI-safe account metadata summarizing login state, auth method, and credential storage. */
  public getAccountInfo(): AccountInfo {
    const s = this.state.session;
    const hasFile = fs.existsSync(this.apiKeysPath);
    return {
      loggedIn: s.loggedIn,
      email: s.email,
      userId: s.userId,
      authMethod: s.authMethod,
      country: s.country,
      locale: s.locale,
      tokenExpiresAt: s.expiresAt,
      hasStoredKeys:
        hasFile ||
        Boolean(this.state.settings.oauthClientId || this.transientOauthClientId),
      autoUpdateEnabled: Boolean(this.state.settings.autoUpdateTokens),
    };
  }

  private async writeEncryptedApiKeysFile(
    creds: Record<string, any>
  ): Promise<void> {
    const plain = JSON.stringify(creds, null, 2);
    const cipher = await encryptSecretAsync(plain);
    if (!cipher || !cipher.startsWith(DPAPI_PREFIX)) {
      throw new Error(
        process.platform === 'linux'
          ? 'Linux OS keyring (gnome-keyring / libsecret or kwallet) is unavailable; refusing to store plaintext API keys.'
          : 'OS credential encryption (DPAPI/safeStorage) is unavailable; refusing to store plaintext API keys.'
      );
    }
    const fileContent = JSON.stringify(
      {
        format: 'winatmo-dpapi-encrypted-credentials',
        version: 1,
        notice:
          'Locally encrypted Netatmo API keys and tokens. Never commit to git or sync to external servers.',
        encryptedData: cipher,
        updatedAt: Math.floor(Date.now() / 1000),
      },
      null,
      2
    );
    await fs.promises.writeFile(this.apiKeysPath, fileContent, {
      encoding: 'utf-8',
      mode: 0o600,
    });
  }

  /** Validates and encrypts OAuth client credentials and optional tokens into `netatmo-api-keys.enc.json`. */
  public async saveApiKeys(payload: {
    clientId: string;
    clientSecret?: string;
    accessToken?: string;
    refreshToken?: string;
    autoUpdate?: boolean;
  }): Promise<{ success: boolean; error?: string }> {
    try {
      const cleanClientId = payload.clientId.trim();
      const cleanClientSecret =
        payload.clientSecret?.trim() ||
        this.state.settings.oauthClientSecret ||
        this.transientOauthClientSecret ||
        '';
      if (!cleanClientId || !cleanClientSecret) {
        return {
          success: false,
          error: 'Both Client ID and Client Secret are required.',
        };
      }
      const cleanAccessToken = payload.accessToken?.trim();
      const cleanRefreshToken = payload.refreshToken?.trim();
      const autoUpdate =
        payload.autoUpdate !== undefined ? payload.autoUpdate : true;

      this.transientOauthClientId = undefined;
      this.transientOauthClientSecret = undefined;
      this.state.settings.oauthClientId = cleanClientId;
      this.state.settings.oauthClientSecret = cleanClientSecret;
      this.state.settings.storeApiKeysLocally = true;
      this.state.settings.autoUpdateTokens = autoUpdate;

      this.cachedEncryptedSecrets.plainOauthSecret = cleanClientSecret;
      this.cachedEncryptedSecrets.encOauthSecret = undefined;

      if (cleanAccessToken) {
        this.state.session.accessToken = cleanAccessToken;
        this.cachedEncryptedSecrets.plainAccessToken = cleanAccessToken;
        this.cachedEncryptedSecrets.encAccessToken = undefined;
      }
      if (cleanRefreshToken) {
        this.state.session.refreshToken = cleanRefreshToken;
        this.cachedEncryptedSecrets.plainRefreshToken = cleanRefreshToken;
        this.cachedEncryptedSecrets.encRefreshToken = undefined;
      }

      await this.writeEncryptedApiKeysFile({
        clientId: cleanClientId,
        clientSecret: cleanClientSecret,
        accessToken: cleanAccessToken || this.state.session.accessToken,
        refreshToken: cleanRefreshToken || this.state.session.refreshToken,
        expiresAt: this.state.session.expiresAt,
        authMethod: this.state.session.authMethod || 'oauth',
        autoUpdate,
        updatedAt: Math.floor(Date.now() / 1000),
      });

      this.save();
      return { success: true };
    } catch (err: any) {
      console.error('[AppStore] Failed to save API keys:', err);
      return {
        success: false,
        error: err?.message || 'Failed to save API keys',
      };
    }
  }

  /** Refreshes the stored access/refresh tokens inside `netatmo-api-keys.enc.json` if enabled. */
  public async updateStoredApiKeysTokens(
    accessToken: string,
    refreshToken?: string,
    expiresAt?: number
  ): Promise<void> {
    if (
      !this.state.settings.storeApiKeysLocally &&
      !fs.existsSync(this.apiKeysPath)
    ) {
      return;
    }
    try {
      await this.writeEncryptedApiKeysFile({
        clientId: this.state.settings.oauthClientId,
        clientSecret: this.state.settings.oauthClientSecret,
        accessToken,
        refreshToken: refreshToken || this.state.session.refreshToken,
        expiresAt: expiresAt || this.state.session.expiresAt,
        authMethod: this.state.session.authMethod || 'oauth',
        autoUpdate: this.state.settings.autoUpdateTokens,
        updatedAt: Math.floor(Date.now() / 1000),
      });
    } catch (err) {
      console.warn(
        '[AppStore] Failed to update tokens in encrypted keys file:',
        err
      );
    }
  }

  /** Deletes `netatmo-api-keys.enc.json` and optionally clears in-memory OAuth credentials. */
  public async clearStoredApiKeys(clearSettings = true): Promise<void> {
    try {
      if (fs.existsSync(this.apiKeysPath)) {
        await fs.promises.unlink(this.apiKeysPath);
      }
    } catch (err) {
      console.warn('[AppStore] Failed to delete encrypted keys file:', err);
    }
    if (clearSettings) {
      this.transientOauthClientId = undefined;
      this.transientOauthClientSecret = undefined;
      this.state.settings.oauthClientId = undefined;
      this.state.settings.oauthClientSecret = undefined;
      this.state.settings.storeApiKeysLocally = false;
      this.cachedEncryptedSecrets.plainOauthSecret = undefined;
      this.cachedEncryptedSecrets.encOauthSecret = undefined;
      this.save();
    }
  }

  /** Returns masked metadata about locally stored OAuth keys/tokens without exposing raw secrets. */
  public getStoredApiKeysInfo(): StoredApiKeysInfo {
    const hasFile = fs.existsSync(this.apiKeysPath);
    const s = this.getSettings();
    const sess = this.state.session;
    return {
      hasStoredKeys: hasFile || Boolean(s.oauthClientId && s.oauthClientSecret),
      storeApiKeysLocally: Boolean(s.storeApiKeysLocally || hasFile),
      autoUpdateTokens: Boolean(s.autoUpdateTokens),
      clientId: s.oauthClientId
        ? `${s.oauthClientId.slice(0, 6)}...${s.oauthClientId.slice(-4)}`
        : undefined,
      hasClientSecret: Boolean(s.oauthClientSecret),
      hasAccessToken: Boolean(sess.accessToken),
      hasRefreshToken: Boolean(sess.refreshToken),
      tokenExpiresAt: sess.expiresAt,
      filePath: hasFile ? this.apiKeysPath : undefined,
      updatedAt: sess.expiresAt ? sess.expiresAt - 10800 : undefined,
    };
  }

  /**
   * Ensures any NHC Air Quality sensors are grouped into the primary Weather Station Home
   * and use their room name instead of "Indoor".
   */
  private normalizeStations(stations: WeatherStation[]): WeatherStation[] {
    if (!Array.isArray(stations) || stations.length === 0) return [];

    const primaryHome = stations.find((s) => s.type !== 'NHC') || stations[0];
    const result: WeatherStation[] = [];

    for (const st of stations) {
      if (st.type === 'NHC' && st.id !== primaryHome.id) {
        for (const mod of st.modules) {
          const roomName = (
            st.stationName ||
            st.homeName ||
            (mod.moduleName &&
            mod.moduleName.trim().toLowerCase() !== 'indoor'
              ? mod.moduleName
              : '') ||
            'Air Quality'
          ).trim();

          const normalizedMod = {
            ...mod,
            stationId: primaryHome.id,
            stationName: primaryHome.stationName,
            homeName: primaryHome.homeName,
            moduleName: roomName,
          };

          const existingIdx = primaryHome.modules.findIndex(
            (m) => m.id === normalizedMod.id
          );
          if (existingIdx >= 0) {
            primaryHome.modules[existingIdx] = normalizedMod;
          } else {
            primaryHome.modules.push(normalizedMod);
          }
        }
      } else {
        // Also normalize any NHC modules already inside primaryHome
        st.modules = st.modules.map((mod) => {
          if (
            mod.type === 'NHC' &&
            mod.moduleName.trim().toLowerCase() === 'indoor'
          ) {
            return {
              ...mod,
              moduleName: (st.stationName || st.homeName || 'Air Quality').trim(),
            };
          }
          return {
            ...mod,
            moduleName: mod.moduleName.trim(),
          };
        });
        result.push(st);
      }
    }

    return result;
  }

  /** Returns cached weather station topology and latest dashboard readings. */
  public getCachedStations(): WeatherStation[] {
    return this.state.cachedStations || [];
  }

  /** Normalizes and caches stations locally and auto-pins initial default widget sensors when empty. */
  public setCachedStations(stations: WeatherStation[]): void {
    const normalized = this.normalizeStations(stations);
    this.state.cachedStations = normalized;
    this.state.lastSyncAt = Math.floor(Date.now() / 1000);

    // If user has no pinned sensors yet, auto-pin the most useful default sensors
    if (
      this.state.settings.pinnedSensors.length === 0 &&
      normalized.length > 0
    ) {
      const defaults: PinnedSensorItem[] = [];
      for (const st of normalized) {
        // Outdoor temperature first if available
        const outdoor = st.modules.find((m) => m.type === 'NAModule1');
        if (outdoor && outdoor.availableMetrics.includes('temperature')) {
          defaults.push({
            id: `${st.id}::${outdoor.id}::temperature`,
            stationId: st.id,
            moduleId: outdoor.id,
            moduleName: outdoor.moduleName,
            stationName: st.stationName,
            metric: 'temperature',
            color: '#38bdf8',
          });
        }
        // Main indoor temperature and CO2
        const mainMod = st.modules.find(
          (m) => m.type === 'NAMain' || m.type === 'NHC'
        );
        if (mainMod) {
          if (mainMod.availableMetrics.includes('temperature')) {
            defaults.push({
              id: `${st.id}::${mainMod.id}::temperature`,
              stationId: st.id,
              moduleId: mainMod.id,
              moduleName: mainMod.moduleName,
              stationName: st.stationName,
              metric: 'temperature',
              color: '#f59e0b',
            });
          }
          if (mainMod.availableMetrics.includes('co2')) {
            defaults.push({
              id: `${st.id}::${mainMod.id}::co2`,
              stationId: st.id,
              moduleId: mainMod.id,
              moduleName: mainMod.moduleName,
              stationName: st.stationName,
              metric: 'co2',
              color: '#10b981',
            });
          }
        }
        // Rain or Wind if present
        const rain = st.modules.find((m) => m.type === 'NAModule3');
        if (rain && rain.availableMetrics.includes('rain')) {
          defaults.push({
            id: `${st.id}::${rain.id}::rain`,
            stationId: st.id,
            moduleId: rain.id,
            moduleName: rain.moduleName,
            stationName: st.stationName,
            metric: 'rain',
            color: '#60a5fa',
          });
        }
        if (defaults.length >= 4) break;
      }
      if (defaults.length > 0) {
        this.state.settings.pinnedSensors = defaults.slice(0, 4);
      }
    }

    this.save();
  }

  /** Returns Unix epoch seconds of the last successful station cache update. */
  public getLastSyncAt(): number | undefined {
    return this.state.lastSyncAt;
  }
}
