/**
 * @module main/database
 * Native SQLite (`node:sqlite` in WAL mode) persistence layer for sensor time-series,
 * Netatmo security entities, dashboard sensor arrangement, and custom themes.
 */
import { app } from 'electron';
import path from 'path';
import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import {
  CustomThemeRecord,
  DbBrowserOverview,
  DbColumnInfo,
  DbTableInfo,
  DbTableQueryOptions,
  DbTableQueryResult,
  MeasurePoint,
  MetricType,
  NetatmoScale,
  SecurityCamera,
  SecurityDataPayload,
  SecurityEvent,
  SecurityHome,
  SecurityPerson,
  SecuritySubEvent,
  SeriesStats,
  StorageStats,
} from '../renderer/types';

/** Single normalized sensor measurement row written in bulk into `measurements`. */
export interface BatchMeasurementRow {
  stationId: string;
  moduleId: string;
  metric: MetricType;
  scale: NetatmoScale;
  ts: number;
  value: number;
}

/** Minimal metadata persisted per Netatmo API request for rolling hourly quota tracking across restarts. */
export interface ApiCallMetadataRecord {
  ts: number;
  baseHost: string;
  endpoint: string;
  method: string;
  status: number | null;
  ok: boolean;
  durationMs: number;
  source: string;
}

/** Summary of most recent weather and security synchronization timestamps stored in SQLite. */
export interface DbSyncState {
  lastWeatherSyncMs: number | null;
  syncLogCount: number;
  lastSecuritySyncMs: number | null;
}

const API_CALL_LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Manages `winatmo-history.sqlite` schema initialization and all weather, security, and customization queries.
 */
export class TimeSeriesDatabase {
  private db: DatabaseSync;
  private dbPath: string;

  constructor() {
    const userDataDir = app.getPath('userData');
    if (!fs.existsSync(userDataDir)) {
      fs.mkdirSync(userDataDir, { recursive: true });
    }
    this.dbPath = path.join(userDataDir, 'winatmo-history.sqlite');
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
  }

  /**
   * Initializes WAL pragmas, creates all tables/indexes if missing, and scrubs legacy
   * plaintext camera stream URLs (`vpn_url`, `local_url`) from prior schema versions.
   */
  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -16000;

      CREATE TABLE IF NOT EXISTS measurements (
        station_id TEXT NOT NULL,
        module_id TEXT NOT NULL,
        metric TEXT NOT NULL,
        scale TEXT NOT NULL,
        ts INTEGER NOT NULL,
        val REAL NOT NULL,
        PRIMARY KEY (module_id, metric, scale, ts)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS sync_log (
        module_id TEXT NOT NULL,
        scale TEXT NOT NULL,
        min_ts INTEGER NOT NULL,
        max_ts INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (module_id, scale)
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS idx_measurements_scale ON measurements (scale);

      CREATE TABLE IF NOT EXISTS security_homes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        timezone TEXT,
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS security_cameras (
        id TEXT PRIMARY KEY,
        home_id TEXT NOT NULL,
        home_name TEXT NOT NULL,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        room_name TEXT,
        monitoring TEXT,
        status TEXT,
        sd_status TEXT,
        alim_status TEXT,
        wifi_strength INTEGER,
        wifi_state TEXT,
        firmware_revision TEXT,
        is_local INTEGER,
        floodlight TEXT,
        siren_status TEXT,
        last_setup INTEGER,
        vpn_url TEXT,
        local_url TEXT,
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS security_persons (
        id TEXT PRIMARY KEY,
        home_id TEXT NOT NULL,
        pseudo TEXT,
        out_of_sight INTEGER,
        last_seen INTEGER,
        face_url TEXT,
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS security_events (
        id TEXT PRIMARY KEY,
        home_id TEXT NOT NULL,
        home_name TEXT NOT NULL,
        camera_id TEXT,
        camera_name TEXT,
        type TEXT NOT NULL,
        sub_type INTEGER,
        time INTEGER NOT NULL,
        category TEXT,
        message TEXT NOT NULL,
        person_id TEXT,
        person_name TEXT,
        snapshot_url TEXT,
        snapshot_expires_at INTEGER,
        vignette_url TEXT,
        video_id TEXT,
        video_status TEXT,
        sub_events_json TEXT,
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS idx_security_events_home_time ON security_events (home_id, time DESC);
      CREATE INDEX IF NOT EXISTS idx_security_events_time ON security_events (time DESC);

      CREATE TABLE IF NOT EXISTS sensor_tile_order (
        station_id TEXT NOT NULL,
        module_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (station_id, module_id)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS custom_themes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mode TEXT NOT NULL,
        family TEXT NOT NULL,
        definition_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS api_call_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        base_host TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        method TEXT NOT NULL,
        status INTEGER,
        ok INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        source TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_api_call_log_ts ON api_call_log (ts);
      CREATE INDEX IF NOT EXISTS idx_api_call_log_host_ts ON api_call_log (base_host, ts);

      UPDATE security_cameras
      SET vpn_url = NULL, local_url = NULL
      WHERE vpn_url IS NOT NULL OR local_url IS NOT NULL;
    `);
  }

  /**
   * Atomically inserts or replaces a batch of measurement points inside `BEGIN IMMEDIATE`.
   * @param rows Normalized sensor measurement rows to persist.
   * @returns Number of valid rows written.
   */
  public insertBatch(rows: BatchMeasurementRow[]): number {
    if (rows.length === 0) return 0;

    const insertStmt = this.db.prepare(`
      INSERT OR REPLACE INTO measurements (station_id, module_id, metric, scale, ts, val)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    let inserted = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        if (
          r.value === null ||
          r.value === undefined ||
          Number.isNaN(r.value)
        ) {
          continue;
        }
        insertStmt.run(
          r.stationId,
          r.moduleId,
          r.metric,
          r.scale,
          Math.floor(r.ts),
          Number(r.value)
        );
        inserted++;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return inserted;
  }

  /** Expands recorded min/max timestamp sync coverage for a `(moduleId, scale)` pair. */
  public updateSyncCoverage(
    moduleId: string,
    scale: NetatmoScale,
    minTs: number,
    maxTs: number
  ): void {
    const existing = this.getSyncCoverage(moduleId, scale);
    const newMin = existing ? Math.min(existing.minTs, minTs) : minTs;
    const newMax = existing ? Math.max(existing.maxTs, maxTs) : maxTs;
    const now = Math.floor(Date.now() / 1000);

    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO sync_log (module_id, scale, min_ts, max_ts, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `);
    stmt.run(moduleId, scale, Math.floor(newMin), Math.floor(newMax), now);
  }

  /**
   * Retrieves synced timestamp bounds for a module at a given scale, falling back to scanning
   * `measurements` if `sync_log` has no entry yet.
   */
  public getSyncCoverage(
    moduleId: string,
    scale: NetatmoScale
  ): { minTs: number; maxTs: number; updatedAt: number } | null {
    const stmt = this.db.prepare(`
      SELECT min_ts, max_ts, updated_at
      FROM sync_log
      WHERE module_id = ? AND scale = ?
    `);
    const row = stmt.get(moduleId, scale) as
      | { min_ts: number; max_ts: number; updated_at: number }
      | undefined;
    if (!row) {
      // Fallback: check actual table bounds
      const boundStmt = this.db.prepare(`
        SELECT MIN(ts) as min_ts, MAX(ts) as max_ts, COUNT(*) as cnt
        FROM measurements
        WHERE module_id = ? AND scale = ?
      `);
      const b = boundStmt.get(moduleId, scale) as
        | { min_ts: number | null; max_ts: number | null; cnt: number }
        | undefined;
      if (b && b.cnt > 0 && b.min_ts !== null && b.max_ts !== null) {
        return {
          minTs: b.min_ts,
          maxTs: b.max_ts,
          updatedAt: Math.floor(Date.now() / 1000),
        };
      }
      return null;
    }
    return {
      minTs: Number(row.min_ts),
      maxTs: Number(row.max_ts),
      updatedAt: Number(row.updated_at),
    };
  }

  /**
   * Queries stored points for a metric within `[dateBegin, dateEnd]`, aggregating locally from
   * finer scales (`30min`, `max`, `1hour`) when the target scale is not cached directly.
   */
  public queryPoints(
    moduleId: string,
    metric: MetricType,
    scale: NetatmoScale,
    dateBegin: number,
    dateEnd: number
  ): MeasurePoint[] {
    const stmt = this.db.prepare(`
      SELECT ts, val
      FROM measurements
      WHERE module_id = ?
        AND metric = ?
        AND scale = ?
        AND ts >= ?
        AND ts <= ?
      ORDER BY ts ASC
    `);
    const rows = stmt.all(
      moduleId,
      metric,
      scale,
      Math.floor(dateBegin),
      Math.floor(dateEnd)
    ) as Array<{ ts: number; val: number }>;

    if (rows.length > 0) {
      return rows.map((r) => ({ ts: Number(r.ts), value: Number(r.val) }));
    }

    // Smart local aggregation fallback: if requested scale isn't directly in DB yet,
    // aggregate from '30min' or 'max' if present in DB!
    const bucketSeconds = this.getScaleSeconds(scale);
    const fallbackStmt = this.db.prepare(`
      SELECT
        CAST(ts / ? AS INTEGER) * ? AS bucket_ts,
        AVG(val) AS avg_val,
        SUM(val) AS sum_val
      FROM measurements
      WHERE module_id = ?
        AND metric = ?
        AND scale IN ('30min', 'max', '1hour')
        AND ts >= ?
        AND ts <= ?
      GROUP BY bucket_ts
      ORDER BY bucket_ts ASC
    `);
    const aggRows = fallbackStmt.all(
      bucketSeconds,
      bucketSeconds,
      moduleId,
      metric,
      Math.floor(dateBegin),
      Math.floor(dateEnd)
    ) as Array<{ bucket_ts: number; avg_val: number; sum_val: number }>;

    const isCumulativeRain = metric === 'rain' || metric === 'sum_rain';
    return aggRows.map((r) => ({
      ts: Number(r.bucket_ts),
      value: Number(
        (isCumulativeRain ? r.sum_val : r.avg_val).toFixed(2)
      ),
    }));
  }

  /** Computes min, max, average, first, latest, delta, and count statistics for a point series. */
  public computeStats(points: MeasurePoint[]): SeriesStats {
    if (points.length === 0) {
      return {
        min: 0,
        max: 0,
        avg: 0,
        latest: 0,
        first: 0,
        delta: 0,
        count: 0,
      };
    }
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    for (const p of points) {
      if (p.value < min) min = p.value;
      if (p.value > max) max = p.value;
      sum += p.value;
    }
    const first = points[0].value;
    const latest = points[points.length - 1].value;
    return {
      min: Number(min.toFixed(2)),
      max: Number(max.toFixed(2)),
      avg: Number((sum / points.length).toFixed(2)),
      latest: Number(latest.toFixed(2)),
      first: Number(first.toFixed(2)),
      delta: Number((latest - first).toFixed(2)),
      count: points.length,
    };
  }

  /** Converts a Netatmo scale identifier into its bucket width in seconds. */
  public getScaleSeconds(scale: NetatmoScale): number {
    switch (scale) {
      case 'max':
        return 300; // 5 min
      case '30min':
        return 1800;
      case '1hour':
        return 3600;
      case '3hours':
        return 10800;
      case '1day':
        return 86400;
      case '1week':
        return 604800;
      case '1month':
        return 2592000;
      default:
        return 1800;
    }
  }

  /** Collects database file size, row counts, timestamp ranges, and per-scale breakdowns. */
  public getStorageStats(): StorageStats {
    let fileSizeBytes = 0;
    try {
      if (fs.existsSync(this.dbPath)) {
        fileSizeBytes += fs.statSync(this.dbPath).size;
      }
      if (fs.existsSync(this.dbPath + '-wal')) {
        fileSizeBytes += fs.statSync(this.dbPath + '-wal').size;
      }
    } catch {}

    const syncSummaryStmt = this.db.prepare(`
      SELECT
        COUNT(DISTINCT module_id) as module_count,
        MIN(min_ts) as oldest_ts,
        MAX(max_ts) as newest_ts
      FROM sync_log
    `);
    const syncSummary = syncSummaryStmt.get() as
      | {
          module_count: number;
          oldest_ts: number | null;
          newest_ts: number | null;
        }
      | undefined;

    const totalStmt = this.db.prepare(`
      SELECT COUNT(*) as total_points FROM measurements
    `);
    const totalRow = totalStmt.get() as { total_points: number } | undefined;

    const byScaleStmt = this.db.prepare(`
      SELECT
        scale,
        COUNT(*) as cnt
      FROM measurements
      GROUP BY scale
      ORDER BY cnt DESC
    `);
    const byScaleRows = byScaleStmt.all() as Array<{
      scale: string;
      cnt: number;
    }>;

    const scaleRangeStmt = this.db.prepare(`
      SELECT
        scale,
        MIN(min_ts) as oldest,
        MAX(max_ts) as newest
      FROM sync_log
      GROUP BY scale
    `);
    const scaleRangeRows = scaleRangeStmt.all() as Array<{
      scale: string;
      oldest: number;
      newest: number;
    }>;
    const rangeMap = new Map<string, { oldest: number; newest: number }>();
    for (const sr of scaleRangeRows) {
      rangeMap.set(sr.scale, {
        oldest: Number(sr.oldest || 0),
        newest: Number(sr.newest || 0),
      });
    }

    const secEventsRow = this.db
      .prepare('SELECT COUNT(*) as cnt FROM security_events')
      .get() as { cnt: number } | undefined;
    const secCamsRow = this.db
      .prepare('SELECT COUNT(*) as cnt FROM security_cameras')
      .get() as { cnt: number } | undefined;
    const secPersonsRow = this.db
      .prepare('SELECT COUNT(*) as cnt FROM security_persons')
      .get() as { cnt: number } | undefined;

    return {
      dbPath: this.dbPath,
      fileSizeBytes,
      totalPoints: Number(totalRow?.total_points || 0),
      moduleCount: Number(syncSummary?.module_count || 0),
      oldestTimestamp: syncSummary?.oldest_ts
        ? Number(syncSummary.oldest_ts)
        : null,
      newestTimestamp: syncSummary?.newest_ts
        ? Number(syncSummary.newest_ts)
        : null,
      securityEventsCount: Number(secEventsRow?.cnt || 0),
      securityCamerasCount: Number(secCamsRow?.cnt || 0),
      securityPersonsCount: Number(secPersonsRow?.cnt || 0),
      byScale: byScaleRows.map((r) => {
        const rng = rangeMap.get(r.scale);
        return {
          scale: r.scale,
          count: Number(r.cnt),
          oldest: rng?.oldest || 0,
          newest: rng?.newest || 0,
        };
      }),
    };
  }

  /** Returns the set of already-stored Netatmo security event IDs for incremental sync. */
  public getKnownSecurityEventIds(homeId?: string): Set<string> {
    const rows = homeId
      ? (this.db
          .prepare('SELECT id FROM security_events WHERE home_id = ?')
          .all(homeId) as Array<{ id: string }>)
      : (this.db.prepare('SELECT id FROM security_events').all() as Array<{
          id: string;
        }>);
    return new Set(rows.map((r) => String(r.id)));
  }

  /**
   * Persists security homes, cameras, known persons, and events while intentionally omitting
   * secret camera URLs (`vpn_url`, `local_url`) from SQLite.
   */
  public upsertSecurityData(payload: {
    homes: SecurityHome[];
    events: SecurityEvent[];
  }): number {
    const now = Math.floor(Date.now() / 1000);

    const upsertHomeStmt = this.db.prepare(`
      INSERT OR REPLACE INTO security_homes (id, name, timezone, updated_at)
      VALUES (?, ?, ?, ?)
    `);
    const deleteCamsForHomeStmt = this.db.prepare(
      'DELETE FROM security_cameras WHERE home_id = ?'
    );
    const deletePersonsForHomeStmt = this.db.prepare(
      'DELETE FROM security_persons WHERE home_id = ?'
    );
    const upsertCamStmt = this.db.prepare(`
      INSERT OR REPLACE INTO security_cameras (
        id, home_id, home_name, name, type, room_name, monitoring, status,
        sd_status, alim_status, wifi_strength, wifi_state, firmware_revision,
        is_local, floodlight, siren_status, last_setup, vpn_url, local_url, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const upsertPersonStmt = this.db.prepare(`
      INSERT OR REPLACE INTO security_persons (
        id, home_id, pseudo, out_of_sight, last_seen, face_url, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const selectExistingImagesStmt = this.db.prepare(`
      SELECT snapshot_url, vignette_url, snapshot_expires_at
      FROM security_events
      WHERE id = ?
    `);
    const upsertEventStmt = this.db.prepare(`
      INSERT OR REPLACE INTO security_events (
        id, home_id, home_name, camera_id, camera_name, type, sub_type, time,
        category, message, person_id, person_name, snapshot_url, snapshot_expires_at,
        vignette_url, video_id, video_status, sub_events_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let upsertedEvents = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const home of payload.homes) {
        upsertHomeStmt.run(home.id, home.name, home.timezone ?? null, now);

        deleteCamsForHomeStmt.run(home.id);
        for (const cam of home.cameras) {
          upsertCamStmt.run(
            cam.id,
            cam.homeId,
            cam.homeName,
            cam.name,
            cam.type,
            cam.roomName ?? null,
            cam.monitoring ?? null,
            cam.status ?? null,
            cam.sdStatus !== undefined ? String(cam.sdStatus) : null,
            cam.alimStatus !== undefined ? String(cam.alimStatus) : null,
            cam.wifiStrength !== undefined ? Number(cam.wifiStrength) : null,
            cam.wifiState ?? null,
            cam.firmwareRevision !== undefined
              ? String(cam.firmwareRevision)
              : null,
            cam.isLocal !== undefined ? (cam.isLocal ? 1 : 0) : null,
            cam.floodlight ?? null,
            cam.sirenStatus ?? null,
            cam.lastSetup !== undefined ? Number(cam.lastSetup) : null,
            null,
            null,
            now
          );
        }

        deletePersonsForHomeStmt.run(home.id);
        for (const p of home.persons) {
          upsertPersonStmt.run(
            p.id,
            p.homeId,
            p.pseudo ?? null,
            p.outOfSight !== undefined ? (p.outOfSight ? 1 : 0) : null,
            p.lastSeen !== undefined ? Number(p.lastSeen) : null,
            p.faceUrl ?? null,
            now
          );
        }
      }

      for (const ev of payload.events) {
        const existing = selectExistingImagesStmt.get(ev.id) as
          | {
              snapshot_url: string | null;
              vignette_url: string | null;
              snapshot_expires_at: number | null;
            }
          | undefined;

        const hasIncomingDataUri = Boolean(
          ev.snapshotUrl?.startsWith('data:') || ev.vignetteUrl?.startsWith('data:')
        );
        const hasExistingDataUri = Boolean(
          existing?.snapshot_url?.startsWith('data:') ||
            existing?.vignette_url?.startsWith('data:')
        );

        const finalSnapshotUrl =
          hasExistingDataUri && !hasIncomingDataUri
            ? existing?.snapshot_url ?? null
            : ev.snapshotUrl ?? existing?.snapshot_url ?? null;
        const finalVignetteUrl =
          hasExistingDataUri && !hasIncomingDataUri
            ? existing?.vignette_url ?? null
            : ev.vignetteUrl ?? existing?.vignette_url ?? null;
        const finalExpiresAt =
          ev.snapshotExpiresAt !== undefined
            ? Number(ev.snapshotExpiresAt)
            : existing?.snapshot_expires_at ?? null;

        upsertEventStmt.run(
          ev.id,
          ev.homeId,
          ev.homeName,
          ev.cameraId ?? null,
          ev.cameraName ?? null,
          ev.type,
          ev.subType !== undefined ? Number(ev.subType) : null,
          Math.floor(ev.time),
          ev.category ?? null,
          ev.message,
          ev.personId ?? null,
          ev.personName ?? null,
          finalSnapshotUrl,
          finalExpiresAt,
          finalVignetteUrl,
          ev.videoId ?? null,
          ev.videoStatus ?? null,
          ev.subEvents && ev.subEvents.length > 0
            ? JSON.stringify(ev.subEvents)
            : null,
          now
        );
        upsertedEvents++;
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return upsertedEvents;
  }

  /** Updates the cached snapshot/vignette image URLs and expiration for a security event. */
  public updateSecurityEventImage(
    eventId: string,
    snapshotUrl: string,
    vignetteUrl?: string,
    snapshotExpiresAt?: number,
    refreshedEvent?: SecurityEvent
  ): void {
    const now = Math.floor(Date.now() / 1000);
    if (refreshedEvent) {
      this.upsertSecurityData({
        homes: [],
        events: [
          {
            ...refreshedEvent,
            snapshotUrl,
            vignetteUrl: vignetteUrl ?? refreshedEvent.vignetteUrl ?? snapshotUrl,
            snapshotExpiresAt:
              snapshotExpiresAt ?? refreshedEvent.snapshotExpiresAt,
          },
        ],
      });
      return;
    }

    this.db
      .prepare(
        `UPDATE security_events
         SET snapshot_url = ?,
             vignette_url = COALESCE(?, vignette_url),
             snapshot_expires_at = COALESCE(?, snapshot_expires_at),
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        snapshotUrl,
        vignetteUrl ?? null,
        snapshotExpiresAt !== undefined ? Number(snapshotExpiresAt) : null,
        now,
        eventId
      );
  }

  /** Reconstructs cached `SecurityDataPayload` (homes, cameras, persons, events) from SQLite. */
  public getSecurityData(homeId?: string): SecurityDataPayload {
    const homeRows = (
      homeId
        ? this.db
            .prepare(
              'SELECT id, name, timezone, updated_at FROM security_homes WHERE id = ?'
            )
            .all(homeId)
        : this.db
            .prepare('SELECT id, name, timezone, updated_at FROM security_homes')
            .all()
    ) as Array<{
      id: string;
      name: string;
      timezone: string | null;
      updated_at: number;
    }>;

    const camRows = (
      homeId
        ? this.db
            .prepare('SELECT * FROM security_cameras WHERE home_id = ?')
            .all(homeId)
        : this.db.prepare('SELECT * FROM security_cameras').all()
    ) as Array<any>;

    const personRows = (
      homeId
        ? this.db
            .prepare('SELECT * FROM security_persons WHERE home_id = ?')
            .all(homeId)
        : this.db.prepare('SELECT * FROM security_persons').all()
    ) as Array<any>;

    const eventRows = (
      homeId
        ? this.db
            .prepare(
              'SELECT * FROM security_events WHERE home_id = ? ORDER BY time DESC'
            )
            .all(homeId)
        : this.db
            .prepare('SELECT * FROM security_events ORDER BY time DESC')
            .all()
    ) as Array<any>;

    let maxUpdatedAt = 0;

    const camerasByHome = new Map<string, SecurityCamera[]>();
    for (const r of camRows) {
      maxUpdatedAt = Math.max(maxUpdatedAt, Number(r.updated_at || 0));
      const list = camerasByHome.get(String(r.home_id)) || [];
      const parsedSd =
        r.sd_status !== null && !Number.isNaN(Number(r.sd_status))
          ? Number(r.sd_status)
          : r.sd_status ?? undefined;
      const parsedAlim =
        r.alim_status !== null && !Number.isNaN(Number(r.alim_status))
          ? Number(r.alim_status)
          : r.alim_status ?? undefined;
      const parsedFw =
        r.firmware_revision !== null &&
        !Number.isNaN(Number(r.firmware_revision))
          ? Number(r.firmware_revision)
          : r.firmware_revision ?? undefined;

      list.push({
        id: String(r.id),
        homeId: String(r.home_id),
        homeName: String(r.home_name),
        name: String(r.name),
        type: String(r.type),
        roomName: r.room_name ?? undefined,
        monitoring: r.monitoring ?? undefined,
        status: r.status ?? undefined,
        sdStatus: parsedSd,
        alimStatus: parsedAlim,
        wifiStrength:
          r.wifi_strength !== null ? Number(r.wifi_strength) : undefined,
        wifiState: r.wifi_state ?? undefined,
        firmwareRevision: parsedFw,
        isLocal: r.is_local !== null ? Boolean(r.is_local) : undefined,
        floodlight: r.floodlight ?? undefined,
        sirenStatus: r.siren_status ?? undefined,
        lastSetup: r.last_setup !== null ? Number(r.last_setup) : undefined,
      });
      camerasByHome.set(String(r.home_id), list);
    }

    const personsByHome = new Map<string, SecurityPerson[]>();
    for (const r of personRows) {
      maxUpdatedAt = Math.max(maxUpdatedAt, Number(r.updated_at || 0));
      const list = personsByHome.get(String(r.home_id)) || [];
      list.push({
        id: String(r.id),
        homeId: String(r.home_id),
        pseudo: r.pseudo ?? undefined,
        outOfSight: r.out_of_sight !== null ? Boolean(r.out_of_sight) : undefined,
        lastSeen: r.last_seen !== null ? Number(r.last_seen) : undefined,
        faceUrl: r.face_url ?? undefined,
      });
      personsByHome.set(String(r.home_id), list);
    }

    const homes: SecurityHome[] = homeRows.map((h) => {
      maxUpdatedAt = Math.max(maxUpdatedAt, Number(h.updated_at || 0));
      return {
        id: String(h.id),
        name: String(h.name),
        timezone: h.timezone ?? undefined,
        cameras: camerasByHome.get(String(h.id)) || [],
        persons: personsByHome.get(String(h.id)) || [],
      };
    });

    const events: SecurityEvent[] = eventRows.map((r) => {
      maxUpdatedAt = Math.max(maxUpdatedAt, Number(r.updated_at || 0));
      let subEvents: SecuritySubEvent[] | undefined;
      if (r.sub_events_json) {
        try {
          subEvents = JSON.parse(r.sub_events_json);
        } catch {}
      }
      return {
        id: String(r.id),
        homeId: String(r.home_id),
        homeName: String(r.home_name),
        cameraId: r.camera_id ?? undefined,
        cameraName: r.camera_name ?? undefined,
        type: String(r.type),
        subType: r.sub_type !== null ? Number(r.sub_type) : undefined,
        time: Number(r.time),
        category: r.category ?? undefined,
        message: String(r.message),
        personId: r.person_id ?? undefined,
        personName: r.person_name ?? undefined,
        snapshotUrl: r.snapshot_url ?? undefined,
        snapshotExpiresAt:
          r.snapshot_expires_at !== null
            ? Number(r.snapshot_expires_at)
            : undefined,
        vignetteUrl: r.vignette_url ?? undefined,
        videoId: r.video_id ?? undefined,
        videoStatus: r.video_status ?? undefined,
        subEvents,
      };
    });

    return {
      homes,
      events,
      fetchedAt: maxUpdatedAt > 0 ? maxUpdatedAt * 1000 : 0,
    };
  }

  /** Marks all persisted person records for a home as away (`out_of_sight = 1`). */
  public markHomePersonsAway(homeId: string): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        'UPDATE security_persons SET out_of_sight = 1, updated_at = ? WHERE home_id = ?'
      )
      .run(now, homeId);
  }

  /** Updates the cached floodlight mode (`auto` | `on` | `off`) for a camera in SQLite. */
  public updateCameraFloodlight(
    homeId: string,
    cameraId: string,
    floodlight: string
  ): void {
    const now = Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        'UPDATE security_cameras SET floodlight = ?, updated_at = ? WHERE home_id = ? AND id = ?'
      )
      .run(floodlight, now, homeId, cameraId);
  }

  /** Returns stored per-station module tile ID arrays ordered by user drag position. */
  public getSensorTileOrder(): Record<string, string[]> {
    const rows = this.db
      .prepare(
        'SELECT station_id, module_id FROM sensor_tile_order ORDER BY station_id ASC, position ASC'
      )
      .all() as Array<{ station_id: string; module_id: string }>;

    const result: Record<string, string[]> = {};
    for (const row of rows) {
      const sid = String(row.station_id);
      const mid = String(row.module_id);
      if (!result[sid]) result[sid] = [];
      result[sid].push(mid);
    }
    return result;
  }

  /** Replaces the saved module tile arrangement for `stationId` atomically. */
  public setSensorTileOrder(
    stationId: string,
    moduleIds: string[]
  ): Record<string, string[]> {
    const sid = stationId.trim();
    if (!sid) return this.getSensorTileOrder();

    const seen = new Set<string>();
    const cleanIds: string[] = [];
    for (const rawId of moduleIds) {
      if (typeof rawId !== 'string') continue;
      const mid = rawId.trim();
      if (!mid || seen.has(mid)) continue;
      seen.add(mid);
      cleanIds.push(mid);
    }

    const now = Math.floor(Date.now() / 1000);
    const deleteStmt = this.db.prepare(
      'DELETE FROM sensor_tile_order WHERE station_id = ?'
    );
    const insertStmt = this.db.prepare(`
      INSERT OR REPLACE INTO sensor_tile_order (station_id, module_id, position, updated_at)
      VALUES (?, ?, ?, ?)
    `);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      deleteStmt.run(sid);
      for (let i = 0; i < cleanIds.length; i++) {
        insertStmt.run(sid, cleanIds[i], i, now);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getSensorTileOrder();
  }

  /** Deletes custom tile arrangement for a station, or for all stations when omitted. */
  public resetSensorTileOrder(stationId?: string): Record<string, string[]> {
    if (stationId && stationId.trim()) {
      this.db
        .prepare('DELETE FROM sensor_tile_order WHERE station_id = ?')
        .run(stationId.trim());
    } else {
      this.db.exec('DELETE FROM sensor_tile_order');
    }
    return this.getSensorTileOrder();
  }

  /** Returns all user-created custom themes sorted by most recently updated. */
  public getCustomThemes(): CustomThemeRecord[] {
    const rows = this.db
      .prepare(
        'SELECT id, name, mode, family, definition_json, created_at, updated_at FROM custom_themes ORDER BY updated_at DESC, name ASC'
      )
      .all() as Array<{
      id: string;
      name: string;
      mode: string;
      family: string;
      definition_json: string;
      created_at: number;
      updated_at: number;
    }>;

    const list: CustomThemeRecord[] = [];
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.definition_json) as CustomThemeRecord;
        if (!parsed || typeof parsed !== 'object') continue;
        list.push({
          ...parsed,
          id: String(row.id),
          name: String(row.name || parsed.name || 'Custom Theme'),
          mode: row.mode === 'light' ? 'light' : 'dark',
          family: (row.family || parsed.family || 'custom') as CustomThemeRecord['family'],
          isCustom: true,
          createdAt: Number(row.created_at) || parsed.createdAt,
          updatedAt: Number(row.updated_at) || parsed.updatedAt,
        });
      } catch {}
    }
    return list;
  }

  /** Looks up a single custom theme record by its `custom-*` ID, or returns `null`. */
  public getCustomThemeById(id: string): CustomThemeRecord | null {
    const tid = id.trim();
    if (!tid) return null;
    const row = this.db
      .prepare(
        'SELECT id, name, mode, family, definition_json, created_at, updated_at FROM custom_themes WHERE id = ?'
      )
      .get(tid) as
      | {
          id: string;
          name: string;
          mode: string;
          family: string;
          definition_json: string;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.definition_json) as CustomThemeRecord;
      if (!parsed || typeof parsed !== 'object') return null;
      return {
        ...parsed,
        id: String(row.id),
        name: String(row.name || parsed.name || 'Custom Theme'),
        mode: row.mode === 'light' ? 'light' : 'dark',
        family: (row.family || parsed.family || 'custom') as CustomThemeRecord['family'],
        isCustom: true,
        createdAt: Number(row.created_at) || parsed.createdAt,
        updatedAt: Number(row.updated_at) || parsed.updatedAt,
      };
    } catch {
      return null;
    }
  }

  /** Inserts or updates a custom theme while preserving its original creation timestamp. */
  public upsertCustomTheme(theme: CustomThemeRecord): CustomThemeRecord[] {
    const now = Date.now();
    const existing = this.getCustomThemeById(theme.id);
    const createdAt = existing?.createdAt || theme.createdAt || now;
    const record: CustomThemeRecord = {
      ...theme,
      isCustom: true,
      createdAt,
      updatedAt: now,
    };
    this.db
      .prepare(
        `
        INSERT OR REPLACE INTO custom_themes (
          id, name, mode, family, definition_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        record.id,
        record.name,
        record.mode,
        record.family,
        JSON.stringify(record),
        createdAt,
        now
      );
    return this.getCustomThemes();
  }

  /** Deletes a custom theme by ID and returns the remaining custom themes. */
  public deleteCustomTheme(id: string): CustomThemeRecord[] {
    const tid = id.trim();
    if (tid) {
      this.db.prepare('DELETE FROM custom_themes WHERE id = ?').run(tid);
    }
    return this.getCustomThemes();
  }

  /** Deletes all cached security homes, cameras, persons, and events and compacts the database. */
  public clearSecurityData(): StorageStats {
    this.db.exec(`
      DELETE FROM security_events;
      DELETE FROM security_cameras;
      DELETE FROM security_persons;
      DELETE FROM security_homes;
      PRAGMA wal_checkpoint(TRUNCATE);
      VACUUM;
    `);
    return this.getStorageStats();
  }

  /** Clears all weather measurements and sync logs while preserving security, layout, and custom themes. */
  public clearAllHistory(): StorageStats {
    this.db.exec(`
      DELETE FROM measurements;
      DELETE FROM sync_log;
      PRAGMA wal_checkpoint(TRUNCATE);
      VACUUM;
    `);
    return this.getStorageStats();
  }

  /** Removes synthetic demo-mode weather, security, and tile-order records from SQLite. */
  public clearDemoHistory(): void {
    this.db.exec(`
      DELETE FROM measurements WHERE station_id LIKE '70:ee:50:de:m0:%';
      DELETE FROM sync_log WHERE module_id LIKE '70:ee:50:de:m0:%' OR module_id LIKE '02:00:00:de:m0:%' OR module_id LIKE '03:00:00:de:m0:%' OR module_id LIKE '05:00:00:de:m0:%' OR module_id LIKE '06:00:00:de:m0:%';
      DELETE FROM security_events WHERE home_id LIKE 'demo-%' OR id LIKE 'demo-%';
      DELETE FROM security_cameras WHERE home_id LIKE 'demo-%';
      DELETE FROM security_persons WHERE home_id LIKE 'demo-%';
      DELETE FROM security_homes WHERE id LIKE 'demo-%';
      DELETE FROM sensor_tile_order WHERE station_id LIKE '70:ee:50:de:m0:%';
    `);
  }

  /** Truncates the WAL, runs `PRAGMA optimize`, and vacuums SQLite storage. */
  public optimizeDatabase(): StorageStats {
    this.pruneApiCallLog(Date.now() - API_CALL_LOG_RETENTION_MS);
    this.db.exec(`
      PRAGMA wal_checkpoint(TRUNCATE);
      PRAGMA optimize;
      VACUUM;
    `);
    return this.getStorageStats();
  }

  /** Persists minimal API call metadata into `api_call_log` for rolling quota recovery on restart. */
  public recordApiCall(record: ApiCallMetadataRecord): void {
    const stmt = this.db.prepare(`
      INSERT INTO api_call_log (ts, base_host, endpoint, method, status, ok, duration_ms, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      Math.floor(record.ts),
      (record.baseHost || '').trim().toLowerCase(),
      (record.endpoint || '').slice(0, 128),
      (record.method || 'GET').toUpperCase().slice(0, 16),
      typeof record.status === 'number' && Number.isFinite(record.status)
        ? Math.floor(record.status)
        : null,
      record.ok ? 1 : 0,
      Math.max(0, Math.round(record.durationMs)),
      (record.source || 'weather').slice(0, 32)
    );
  }

  /** Returns sorted ascending epoch-ms timestamps for Netatmo API calls recorded at or after `sinceMs`. */
  public getRecentNetatmoApiCallTimestamps(sinceMs: number): number[] {
    const rows = this.db
      .prepare(
        `
        SELECT ts
        FROM api_call_log
        WHERE ts >= ?
          AND base_host IN ('api.netatmo.com', 'app.netatmo.net')
        ORDER BY ts ASC
      `
      )
      .all(Math.floor(sinceMs)) as Array<{ ts: number }>;

    const result: number[] = [];
    for (const row of rows) {
      const ts = Number(row.ts);
      if (Number.isFinite(ts)) {
        result.push(ts);
      }
    }
    return result;
  }

  /** Deletes `api_call_log` entries older than `olderThanMs` and returns the number of removed rows. */
  public pruneApiCallLog(olderThanMs: number): number {
    const res = this.db
      .prepare('DELETE FROM api_call_log WHERE ts < ?')
      .run(Math.floor(olderThanMs));
    return Number(res.changes || 0);
  }

  /** Returns the most recent persisted weather/security sync timestamps and `sync_log` coverage count. */
  public getLastSyncState(): DbSyncState {
    const syncRow = this.db
      .prepare(
        'SELECT COUNT(*) as cnt, MAX(updated_at) as max_updated_at FROM sync_log'
      )
      .get() as
      | { cnt: number; max_updated_at: number | null }
      | undefined;
    const syncLogCount = Number(syncRow?.cnt || 0);
    const syncLogMs = syncRow?.max_updated_at
      ? Number(syncRow.max_updated_at) * 1000
      : 0;

    const weatherApiRow = this.db
      .prepare(
        `
        SELECT MAX(ts) as max_ts
        FROM api_call_log
        WHERE ok = 1
          AND base_host IN ('api.netatmo.com', 'app.netatmo.net')
          AND endpoint IN ('getstationsdata', 'getmeasure')
      `
      )
      .get() as { max_ts: number | null } | undefined;
    const weatherApiMs = Number(weatherApiRow?.max_ts || 0);
    const bestWeatherMs = Math.max(
      Number.isFinite(syncLogMs) ? syncLogMs : 0,
      Number.isFinite(weatherApiMs) ? weatherApiMs : 0
    );

    const secApiRow = this.db
      .prepare(
        `
        SELECT MAX(ts) as max_ts
        FROM api_call_log
        WHERE ok = 1
          AND base_host IN ('api.netatmo.com', 'app.netatmo.net')
          AND endpoint IN ('homesdata', 'homestatus', 'getevents')
      `
      )
      .get() as { max_ts: number | null } | undefined;
    const secApiMs = Number(secApiRow?.max_ts || 0);

    const secHomesRow = this.db
      .prepare('SELECT MAX(updated_at) as max_updated_at FROM security_homes')
      .get() as { max_updated_at: number | null } | undefined;
    const secHomesMs = secHomesRow?.max_updated_at
      ? Number(secHomesRow.max_updated_at) * 1000
      : 0;
    const bestSecurityMs = Math.max(
      Number.isFinite(secApiMs) ? secApiMs : 0,
      Number.isFinite(secHomesMs) ? secHomesMs : 0
    );

    return {
      lastWeatherSyncMs: bestWeatherMs > 0 ? bestWeatherMs : null,
      syncLogCount,
      lastSecuritySyncMs: bestSecurityMs > 0 ? bestSecurityMs : null,
    };
  }

  /** Safely quotes a validated SQLite table or column identifier. */
  private quoteIdentifier(ident: string): string {
    return `"${ident.replace(/"/g, '""')}"`;
  }

  /** Lists all user-defined tables present in the SQLite database. */
  private getValidTableNames(): string[] {
    const rows = this.db
      .prepare(
        `
        SELECT name
        FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite_%'
        ORDER BY name ASC
      `
      )
      .all() as Array<{ name: string }>;
    return rows.map((r) => String(r.name));
  }

  /** Reads SQLite column schema metadata for a validated table name. */
  private getTableColumns(tableName: string): DbColumnInfo[] {
    const rows = this.db
      .prepare(`PRAGMA table_info(${this.quoteIdentifier(tableName)})`)
      .all() as Array<{
      name: string;
      type: string | null;
      notnull: number;
      pk: number;
      dflt_value: unknown;
    }>;

    return rows.map((r) => ({
      name: String(r.name),
      type: r.type ? String(r.type) : 'ANY',
      notNull: Boolean(r.notnull),
      pk: Number(r.pk || 0),
      defaultValue:
        r.dflt_value === null || r.dflt_value === undefined
          ? null
          : String(r.dflt_value),
    }));
  }

  /** Returns the database path, file size, and table/column inventory for the Database Viewer. */
  public getDatabaseBrowserOverview(): DbBrowserOverview {
    let fileSizeBytes = 0;
    try {
      if (fs.existsSync(this.dbPath)) {
        fileSizeBytes += fs.statSync(this.dbPath).size;
      }
      if (fs.existsSync(this.dbPath + '-wal')) {
        fileSizeBytes += fs.statSync(this.dbPath + '-wal').size;
      }
    } catch {}

    const tableNames = this.getValidTableNames();
    const tables: DbTableInfo[] = tableNames.map((name) => {
      const columns = this.getTableColumns(name);
      const countRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${this.quoteIdentifier(name)}`)
        .get() as { cnt: number } | undefined;
      return {
        name,
        rowCount: Number(countRow?.cnt || 0),
        columns,
      };
    });

    return {
      dbPath: this.dbPath,
      fileSizeBytes,
      tables,
    };
  }

  /**
   * Executes a validated read-only paginated, sorted, and search-filtered query
   * against any table in `winatmo-history.sqlite`.
   */
  public queryTableRows(options: DbTableQueryOptions): DbTableQueryResult {
    const validTables = this.getValidTableNames();
    if (!options?.table || !validTables.includes(options.table)) {
      throw new Error(`Unknown database table: ${String(options?.table || '')}`);
    }

    const table = options.table;
    const quotedTable = this.quoteIdentifier(table);
    const columns = this.getTableColumns(table);
    const validColNames = new Set(columns.map((c) => c.name));

    const pageSize = Math.min(
      200,
      Math.max(10, Math.floor(Number(options.pageSize) || 50))
    );
    const requestedPage = Math.max(1, Math.floor(Number(options.page) || 1));

    let sortBy: string | null = null;
    let sortDir: 'asc' | 'desc' = 'desc';
    if (options.sortBy && validColNames.has(options.sortBy)) {
      sortBy = options.sortBy;
      sortDir = options.sortDir === 'asc' ? 'asc' : 'desc';
    } else if (validColNames.has('ts')) {
      sortBy = 'ts';
      sortDir = 'desc';
    } else if (validColNames.has('time')) {
      sortBy = 'time';
      sortDir = 'desc';
    } else if (validColNames.has('updated_at')) {
      sortBy = 'updated_at';
      sortDir = 'desc';
    } else if (validColNames.has('id')) {
      sortBy = 'id';
      sortDir = 'desc';
    } else if (columns.length > 0) {
      sortBy = columns[0].name;
      sortDir = 'asc';
    }

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM ${quotedTable}`)
      .get() as { cnt: number } | undefined;
    const totalRows = Number(totalRow?.cnt || 0);

    const trimmedSearch =
      typeof options.search === 'string' ? options.search.trim() : '';
    let whereClause = '';
    const whereParams: string[] = [];
    if (trimmedSearch.length > 0 && columns.length > 0) {
      const escapedSearch = trimmedSearch
        .replace(/\\/g, '\\\\')
        .replace(/%/g, '\\%')
        .replace(/_/g, '\\_');
      const likePattern = `%${escapedSearch}%`;
      const predicates = columns.map((c) => {
        whereParams.push(likePattern);
        return `CAST(${this.quoteIdentifier(c.name)} AS TEXT) LIKE ? ESCAPE '\\'`;
      });
      whereClause = `WHERE (${predicates.join(' OR ')})`;
    }

    let filteredRows = totalRows;
    if (whereClause) {
      const filteredRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${quotedTable} ${whereClause}`)
        .get(...whereParams) as { cnt: number } | undefined;
      filteredRows = Number(filteredRow?.cnt || 0);
    }

    const maxPage = Math.max(1, Math.ceil(filteredRows / pageSize));
    const page = Math.min(requestedPage, maxPage);
    const offset = (page - 1) * pageSize;

    const colList =
      columns.length > 0
        ? columns.map((c) => this.quoteIdentifier(c.name)).join(', ')
        : '*';
    const orderClause = sortBy
      ? `ORDER BY ${this.quoteIdentifier(sortBy)} ${sortDir.toUpperCase()}`
      : '';

    const rawRows = this.db
      .prepare(
        `SELECT ${colList} FROM ${quotedTable} ${whereClause} ${orderClause} LIMIT ? OFFSET ?`
      )
      .all(...whereParams, pageSize, offset) as Array<Record<string, unknown>>;

    const rows: Array<Record<string, string | number | null>> = rawRows.map(
      (raw) => {
        const clean: Record<string, string | number | null> = {};
        for (const col of columns) {
          const val = raw[col.name];
          if (val === null || val === undefined) {
            clean[col.name] = null;
          } else if (typeof val === 'number') {
            clean[col.name] = Number.isFinite(val) ? val : null;
          } else if (typeof val === 'bigint') {
            clean[col.name] =
              val >= BigInt(Number.MIN_SAFE_INTEGER) &&
              val <= BigInt(Number.MAX_SAFE_INTEGER)
                ? Number(val)
                : val.toString();
          } else if (val instanceof Uint8Array) {
            clean[col.name] = `[BLOB ${val.byteLength} bytes]`;
          } else {
            clean[col.name] = String(val);
          }
        }
        return clean;
      }
    );

    return {
      table,
      columns,
      rows,
      totalRows,
      filteredRows,
      page,
      pageSize,
      sortBy,
      sortDir,
    };
  }
}
