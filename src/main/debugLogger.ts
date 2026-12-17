/**
 * @module main/debugLogger
 * Main-process telemetry and sanitized diagnostic log collector streamed to the Debug Console window.
 */
import {
  ApiRequestLogEntry,
  DebugLogEntry,
  DebugLogLevel,
  DebugSourceDomain,
  DebugStreamEvent,
  DebugTelemetrySnapshot,
  DebugTelemetryStats,
} from '../renderer/types';

const MAX_LOGS = 500;
const MAX_API_REQUESTS = 250;
const MAX_RAW_BODY_CHARS = 60000;
const NETATMO_HOURLY_RATE_LIMIT = 100;
const HOURLY_WINDOW_MS = 60 * 60 * 1000;
const API_CALL_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const API_CALL_PRUNE_INTERVAL = 100;

/** Persistence adapter for saving and restoring minimal Netatmo API call metadata across app restarts. */
export interface ApiCallPersistence {
  recordApiCall: (record: {
    ts: number;
    baseHost: string;
    endpoint: string;
    method: string;
    status: number | null;
    ok: boolean;
    durationMs: number;
    source: DebugSourceDomain;
  }) => void;
  getRecentNetatmoApiCallTimestamps: (sinceMs: number) => number[];
  pruneOldApiCalls: (olderThanMs: number) => number;
}

/** Returns true when a logged request targets Netatmo's rate-limited cloud REST API hosts. */
function isNetatmoApiHost(baseHost: string): boolean {
  const host = (baseHost || '').trim().toLowerCase();
  return host === 'api.netatmo.com' || host === 'app.netatmo.net';
}

/** Redacts tokens, secrets, JSON secret properties, and camera VPN/LAN secret URLs from diagnostic text. */
function redactSensitiveText(input: string): string {
  return input
    .replace(
      /(access_token|refresh_token|client_secret|token|key)=([^&\s"'`]+)/gi,
      '$1=[REDACTED]'
    )
    .replace(/(Bearer\s+)[A-Za-z0-9\-_.~+/=]+/gi, '$1[REDACTED]')
    .replace(
      /("(?:access_token|refresh_token|client_secret|vpn_url|local_url|key|secret|password|authorization|cookie)"\s*:\s*")([^"]*)(")/gi,
      '$1[REDACTED]$3'
    )
    .replace(
      /(https?:\/\/[a-z0-9.-]*vpn[a-z0-9.-]*\.netatmo\.net\/[^/\s"']+\/)([^/\s"']+\/[^/\s"']+)/gi,
      '$1[REDACTED]'
    )
    .replace(
      /(https?:\/\/(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?\/)([a-f0-9]{16,})/gi,
      '$1[REDACTED]'
    );
}

function formatArgs(args: any[]): string {
  return args
    .map((arg) => {
      if (arg instanceof Error) {
        return arg.stack || arg.message;
      }
      if (typeof arg === 'string') return arg;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(' ');
}

function inferCategoryFromMessage(msg: string): string {
  const m = msg.match(/^\[([A-Za-z0-9_-]+)\]/);
  if (m) return m[1];
  if (msg.toLowerCase().includes('sqlite') || msg.toLowerCase().includes('database')) {
    return 'SQLite';
  }
  if (msg.toLowerCase().includes('safestorage') || msg.toLowerCase().includes('token')) {
    return 'Auth';
  }
  return 'App';
}

function inferLogSource(category: string, message: string): DebugSourceDomain {
  const cat = category.toLowerCase();
  const msg = message.toLowerCase();
  if (cat.startsWith('security')) return 'security';
  if (cat === 'auth') return 'auth';
  if (
    msg.includes('/homesdata') ||
    msg.includes('/homestatus') ||
    msg.includes('/getevents') ||
    msg.includes('/gethomedata') ||
    msg.includes('hls proxy')
  ) {
    return 'security';
  }
  return 'weather';
}

const SECURITY_ENDPOINTS = new Set([
  'homesdata',
  'homestatus',
  'getevents',
  'geteventsuntil',
  'getnextevents',
  'getlasteventof',
  'gethomedata',
  'getcamerapicture',
  'setpersonshome',
  'setpersonsaway',
  'setstate',
]);

/** Infers whether an API request belongs to the security, auth, or weather telemetry domain. */
function inferApiSource(endpoint: string, note?: string): DebugSourceDomain {
  const ep = endpoint.toLowerCase().replace(/^\/+/, '');
  const n = (note || '').toLowerCase();
  if (
    SECURITY_ENDPOINTS.has(ep) ||
    ep.startsWith('security/') ||
    ep.startsWith('hls/') ||
    ep.startsWith('vod/') ||
    ep.startsWith('command/') ||
    ep.includes('/command/') ||
    n.startsWith('security')
  ) {
    return 'security';
  }
  if (ep.startsWith('oauth2')) return 'auth';
  return 'weather';
}

/**
 * Ring-buffered in-memory logger and API telemetry tracker with live subscriber streaming.
 */
export class DebugLogger {
  private logs: DebugLogEntry[] = [];
  private apiRequests: ApiRequestLogEntry[] = [];
  private netatmoRequestTimestamps: number[] = [];
  private seq = 0;
  private listeners: Array<(event: DebugStreamEvent) => void> = [];
  private consoleAttached = false;
  private isWritingConsole = false;
  private persistence: ApiCallPersistence | null = null;
  private persistedWritesSincePrune = 0;

  private stats: DebugTelemetryStats = {
    totalRequests: 0,
    successfulRequests: 0,
    failedRequests: 0,
    totalBytesReceived: 0,
    totalDurationMs: 0,
    averageLatencyMs: 0,
    averageTransferRateBps: 0,
    lastTransferRateBps: 0,
    rateLimitHits: 0,
    hourlyApiRequests: 0,
    hourlyApiLimit: NETATMO_HOURLY_RATE_LIMIT,
    hourlyApiRemaining: NETATMO_HOURLY_RATE_LIMIT,
    startedAt: Date.now(),
  };

  /** Prunes timestamps outside the rolling 60-minute window and returns current Netatmo quota usage. */
  private getHourlyQuotaStats(now = Date.now()): Pick<
    DebugTelemetryStats,
    | 'hourlyApiRequests'
    | 'hourlyApiLimit'
    | 'hourlyApiRemaining'
    | 'hourlyOldestRequestAt'
  > {
    const cutoff = now - HOURLY_WINDOW_MS;
    while (
      this.netatmoRequestTimestamps.length > 0 &&
      this.netatmoRequestTimestamps[0] < cutoff
    ) {
      this.netatmoRequestTimestamps.shift();
    }
    const hourlyApiRequests = this.netatmoRequestTimestamps.length;
    return {
      hourlyApiRequests,
      hourlyApiLimit: NETATMO_HOURLY_RATE_LIMIT,
      hourlyApiRemaining: Math.max(
        0,
        NETATMO_HOURLY_RATE_LIMIT - hourlyApiRequests
      ),
      hourlyOldestRequestAt: this.netatmoRequestTimestamps[0],
    };
  }

  /**
   * Attaches durable SQLite persistence for Netatmo API call metadata, prunes expired entries,
   * and hydrates the rolling 60-minute quota window on app startup.
   */
  public attachApiCallPersistence(persistence: ApiCallPersistence): void {
    this.persistence = persistence;
    const now = Date.now();
    try {
      persistence.pruneOldApiCalls(now - API_CALL_LOG_RETENTION_MS);
      const restored = persistence.getRecentNetatmoApiCallTimestamps(
        now - HOURLY_WINDOW_MS
      );
      this.netatmoRequestTimestamps = [
        ...restored,
        ...this.netatmoRequestTimestamps,
      ]
        .filter((ts) => Number.isFinite(ts) && ts >= now - HOURLY_WINDOW_MS)
        .sort((a, b) => a - b);

      const quota = this.getHourlyQuotaStats(now);
      this.stats = {
        ...this.stats,
        ...quota,
      };
      if (quota.hourlyApiRequests > 0) {
        this.log(
          'info',
          'Quota',
          `Restored ${quota.hourlyApiRequests}/${quota.hourlyApiLimit} Netatmo API calls from last 60m (${quota.hourlyApiRemaining} remaining)`
        );
      }
    } catch (err) {
      this.log(
        'warn',
        'Quota',
        `Failed to hydrate Netatmo API quota history: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /** Subscribes to live log, API telemetry, and clear events. @returns Unsubscribe callback. */
  public subscribe(cb: (event: DebugStreamEvent) => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((fn) => fn !== cb);
    };
  }

  private emit(event: DebugStreamEvent): void {
    for (const cb of this.listeners) {
      try {
        cb(event);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  /** Returns a shallow copy of cumulative API telemetry statistics including rolling 60m Netatmo usage. */
  public getStats(): DebugTelemetryStats {
    return {
      ...this.stats,
      ...this.getHourlyQuotaStats(),
    };
  }

  /** Returns a snapshot of buffered logs, API request traces, and statistics. */
  public getSnapshot(): DebugTelemetrySnapshot {
    return {
      logs: [...this.logs],
      apiRequests: [...this.apiRequests],
      stats: this.getStats(),
    };
  }

  /** Clears buffered logs and API requests and resets cumulative telemetry counters (preserving the 60m quota window). */
  public clear(): void {
    this.logs = [];
    this.apiRequests = [];
    this.stats = {
      totalRequests: 0,
      successfulRequests: 0,
      failedRequests: 0,
      totalBytesReceived: 0,
      totalDurationMs: 0,
      averageLatencyMs: 0,
      averageTransferRateBps: 0,
      lastTransferRateBps: 0,
      rateLimitHits: 0,
      ...this.getHourlyQuotaStats(),
      startedAt: Date.now(),
    };
    this.emit({
      type: 'clear',
      stats: this.getStats(),
    });
  }

  /** Appends a secret-redacted diagnostic log entry to the ring buffer and notifies listeners. */
  public log(
    level: DebugLogLevel,
    category: string,
    message: string,
    details?: string,
    source?: DebugSourceDomain
  ): void {
    const entry: DebugLogEntry = {
      id: `log-${++this.seq}`,
      timestamp: Date.now(),
      level,
      category,
      source: source || inferLogSource(category, message),
      message: redactSensitiveText(message),
      details: details ? redactSensitiveText(details) : undefined,
    };

    this.logs.push(entry);
    if (this.logs.length > MAX_LOGS) {
      this.logs.shift();
    }

    this.emit({
      type: 'log',
      logEntry: entry,
      stats: this.getStats(),
    });
  }

  /** Records a completed Netatmo/media HTTP request, updating latency, throughput, and rate-limit metrics. */
  public recordApiRequest(input: {
    method: string;
    endpoint: string;
    baseHost: string;
    url: string;
    source?: DebugSourceDomain;
    status: number | null;
    ok: boolean;
    durationMs: number;
    bytesReceived: number;
    rawBody?: string;
    error?: string;
    note?: string;
  }): ApiRequestLogEntry {
    const safeDuration = Math.max(1, Math.round(input.durationMs));
    const bps =
      input.bytesReceived > 0
        ? Math.round((input.bytesReceived * 1000) / safeDuration)
        : 0;

    let rawBodyPreview = input.rawBody;
    let rawBodyTruncated = false;
    if (rawBodyPreview && rawBodyPreview.length > MAX_RAW_BODY_CHARS) {
      rawBodyPreview = rawBodyPreview.slice(0, MAX_RAW_BODY_CHARS);
      rawBodyTruncated = true;
    }
    if (rawBodyPreview) {
      rawBodyPreview = redactSensitiveText(rawBodyPreview);
    }

    const entry: ApiRequestLogEntry = {
      id: `api-${++this.seq}`,
      timestamp: Date.now(),
      method: input.method,
      endpoint: input.endpoint,
      baseHost: input.baseHost,
      url: redactSensitiveText(input.url),
      source: input.source || inferApiSource(input.endpoint, input.note),
      status: input.status,
      ok: input.ok,
      durationMs: safeDuration,
      bytesReceived: input.bytesReceived,
      transferRateBytesPerSec: bps,
      error: input.error ? redactSensitiveText(input.error) : undefined,
      rawBodyPreview,
      rawBodyTruncated,
      note: input.note,
    };

    this.apiRequests.push(entry);
    if (this.apiRequests.length > MAX_API_REQUESTS) {
      this.apiRequests.shift();
    }
    if (isNetatmoApiHost(input.baseHost)) {
      this.netatmoRequestTimestamps.push(entry.timestamp);
      if (this.persistence) {
        try {
          this.persistence.recordApiCall({
            ts: entry.timestamp,
            baseHost: input.baseHost.trim().toLowerCase(),
            endpoint: redactSensitiveText(entry.endpoint),
            method: entry.method,
            status: entry.status,
            ok: entry.ok,
            durationMs: entry.durationMs,
            source: entry.source || 'weather',
          });
          this.persistedWritesSincePrune += 1;
          if (this.persistedWritesSincePrune >= API_CALL_PRUNE_INTERVAL) {
            this.persistedWritesSincePrune = 0;
            this.persistence.pruneOldApiCalls(
              entry.timestamp - API_CALL_LOG_RETENTION_MS
            );
          }
        } catch {
          // Ignore persistence errors so telemetry logging stays non-blocking
        }
      }
    }

    this.stats.totalRequests += 1;
    if (input.ok) {
      this.stats.successfulRequests += 1;
    } else {
      this.stats.failedRequests += 1;
    }
    if (
      input.status === 429 ||
      /\b(rate limit|usage limit|too many requests|quota exceeded)\b/i.test(
        input.error || ''
      )
    ) {
      this.stats.rateLimitHits += 1;
      this.stats.lastRateLimitAt = entry.timestamp;
      this.stats.lastRateLimitEndpoint = entry.endpoint;
      this.stats.lastRateLimitMessage =
        entry.error || 'Netatmo API rate limit exceeded (HTTP 429)';
    }

    this.stats.totalBytesReceived += input.bytesReceived;
    this.stats.totalDurationMs += safeDuration;
    this.stats.averageLatencyMs = Math.round(
      this.stats.totalDurationMs / this.stats.totalRequests
    );
    this.stats.averageTransferRateBps =
      this.stats.totalDurationMs > 0
        ? Math.round(
            (this.stats.totalBytesReceived * 1000) / this.stats.totalDurationMs
          )
        : 0;
    if (bps > 0) {
      this.stats.lastTransferRateBps = bps;
    }

    this.emit({
      type: 'api',
      apiEntry: entry,
      stats: this.getStats(),
    });

    return entry;
  }

  /**
   * Intercepts main-process console output so terminal logs & warnings
   * appear in the Debug Console UI automatically.
   */
  public attachConsoleCapture(): void {
    if (this.consoleAttached) return;
    this.consoleAttached = true;

    const origLog = console.log.bind(console);
    const origWarn = console.warn.bind(console);
    const origError = console.error.bind(console);

    console.log = (...args: any[]) => {
      origLog(...args);
      if (this.isWritingConsole) return;
      this.isWritingConsole = true;
      try {
        const msg = formatArgs(args);
        this.log('info', inferCategoryFromMessage(msg), msg);
      } finally {
        this.isWritingConsole = false;
      }
    };

    console.warn = (...args: any[]) => {
      origWarn(...args);
      if (this.isWritingConsole) return;
      this.isWritingConsole = true;
      try {
        const msg = formatArgs(args);
        this.log('warn', inferCategoryFromMessage(msg), msg);
      } finally {
        this.isWritingConsole = false;
      }
    };

    console.error = (...args: any[]) => {
      origError(...args);
      if (this.isWritingConsole) return;
      this.isWritingConsole = true;
      try {
        const msg = formatArgs(args);
        this.log('error', inferCategoryFromMessage(msg), msg);
      } finally {
        this.isWritingConsole = false;
      }
    };
  }
}

/** Shared singleton debug logger instance for the Electron main process. */
export const debugLogger = new DebugLogger();
