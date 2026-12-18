/**
 * @module main/airQualityAlerts
 * Evaluates indoor Netatmo readings against user-configured air quality thresholds
 * with cooldown and hysteresis, and formats native Windows notification payloads.
 */

import { UserSettings, WeatherStation } from '../renderer/types';

/** Default thresholds and cooldown for optional indoor air quality Windows notifications. */
export const AIR_QUALITY_ALERT_DEFAULTS = {
  enabled: false,
  co2Enabled: true,
  co2Threshold: 1600,
  humidityEnabled: true,
  humidityThreshold: 70,
  lowTempEnabled: true,
  lowTempThresholdC: 16,
  cooldownMinutes: 60,
} as const;

/** Indoor Netatmo module hardware types monitored by air quality alerts. */
export const INDOOR_MODULE_TYPES = new Set<string>(['NAMain', 'NAModule4', 'NHC']);

/** Ignore sensor readings older than 2 hours so stale cached timestamps do not trigger alerts. */
export const STALE_READING_MAX_AGE_SEC = 2 * 60 * 60;

/** Minimum gap after threshold recovery before firing a repeat alert on a fresh spike. */
export const MIN_RECOVERY_RENOTIFY_MS = 5 * 60 * 1000;

export const CO2_HYSTERESIS_PPM = 100;
export const HUMIDITY_HYSTERESIS_PCT = 3;
export const LOW_TEMP_HYSTERESIS_C = 0.5;

/** Monitored indoor air quality issue kind. */
export type AirQualityAlertKind = 'co2' | 'humidity' | 'low_temp';

/** Triggered indoor air quality alert event emitted by {@link AirQualityAlertManager.evaluate}. */
export interface AirQualityAlertEvent {
  kind: AirQualityAlertKind;
  stationId: string;
  stationName: string;
  moduleId: string;
  moduleName: string;
  metric: 'co2' | 'humidity' | 'temperature';
  value: number;
  threshold: number;
}

/** Formatted title, body, and click target for a Windows toast notification. */
export interface AirQualityNotificationPayload {
  title: string;
  body: string;
  focusModuleId?: string;
  focusMetric?: string;
  highlights?: Array<{
    moduleId: string;
    metric: 'co2' | 'humidity' | 'temperature';
  }>;
}

interface AlertTrackState {
  active: boolean;
  lastNotifiedAt: number;
}

/**
 * Evaluates indoor station modules against air quality thresholds while suppressing
 * duplicate notifications using per-module/per-condition cooldown and hysteresis.
 */
export class AirQualityAlertManager {
  private alertStates = new Map<string, AlertTrackState>();

  /** Clears all tracked alert states or only those belonging to a specific condition kind. */
  public reset(kind?: AirQualityAlertKind): void {
    if (!kind) {
      this.alertStates.clear();
      return;
    }
    const suffix = `::${kind}`;
    for (const key of Array.from(this.alertStates.keys())) {
      if (key.endsWith(suffix)) {
        this.alertStates.delete(key);
      }
    }
  }

  /**
   * Evaluates current live indoor sensor readings and returns alert events that should fire now.
   *
   * @param stations - Cached or freshly fetched Netatmo stations.
   * @param settings - Active user notification preferences.
   * @param nowMs - Current epoch milliseconds (injectable for deterministic testing).
   */
  public evaluate(
    stations: WeatherStation[],
    settings: UserSettings,
    nowMs = Date.now()
  ): AirQualityAlertEvent[] {
    if (!settings.airQualityAlertsEnabled) {
      return [];
    }

    const co2Enabled = settings.airQualityAlertCo2Enabled !== false;
    const humidityEnabled = settings.airQualityAlertHumidityEnabled !== false;
    const lowTempEnabled = settings.airQualityAlertLowTempEnabled !== false;

    const co2Threshold = clampNumber(
      settings.airQualityAlertCo2Threshold,
      600,
      5000,
      AIR_QUALITY_ALERT_DEFAULTS.co2Threshold
    );
    const humidityThreshold = clampNumber(
      settings.airQualityAlertHumidityThreshold,
      50,
      95,
      AIR_QUALITY_ALERT_DEFAULTS.humidityThreshold
    );
    const lowTempThresholdC = clampNumber(
      settings.airQualityAlertLowTempThresholdC,
      0,
      25,
      AIR_QUALITY_ALERT_DEFAULTS.lowTempThresholdC
    );
    const cooldownMinutes = clampNumber(
      settings.airQualityAlertCooldownMinutes,
      10,
      1440,
      AIR_QUALITY_ALERT_DEFAULTS.cooldownMinutes
    );
    const cooldownMs = cooldownMinutes * 60 * 1000;

    const triggered: AirQualityAlertEvent[] = [];
    const nowSec = nowMs / 1000;

    for (const station of stations) {
      for (const mod of station.modules || []) {
        if (!INDOOR_MODULE_TYPES.has(mod.type)) continue;
        if (mod.reachable === false) continue;

        const d = mod.dashboard;
        if (!d) continue;

        if (
          typeof d.time_utc === 'number' &&
          d.time_utc > 0 &&
          nowSec - d.time_utc > STALE_READING_MAX_AGE_SEC
        ) {
          continue;
        }

        if (co2Enabled && typeof d.CO2 === 'number' && Number.isFinite(d.CO2)) {
          this.checkCondition(
            {
              key: `${station.id}::${mod.id}::co2`,
              kind: 'co2',
              stationId: station.id,
              stationName: station.homeName || station.stationName,
              moduleId: mod.id,
              moduleName: mod.moduleName,
              metric: 'co2',
              value: d.CO2,
              threshold: co2Threshold,
              isBreached: d.CO2 >= co2Threshold,
              isRecovered: d.CO2 <= co2Threshold - CO2_HYSTERESIS_PPM,
            },
            cooldownMs,
            nowMs,
            triggered
          );
        }

        if (
          humidityEnabled &&
          typeof d.Humidity === 'number' &&
          Number.isFinite(d.Humidity)
        ) {
          this.checkCondition(
            {
              key: `${station.id}::${mod.id}::humidity`,
              kind: 'humidity',
              stationId: station.id,
              stationName: station.homeName || station.stationName,
              moduleId: mod.id,
              moduleName: mod.moduleName,
              metric: 'humidity',
              value: d.Humidity,
              threshold: humidityThreshold,
              isBreached: d.Humidity >= humidityThreshold,
              isRecovered: d.Humidity <= humidityThreshold - HUMIDITY_HYSTERESIS_PCT,
            },
            cooldownMs,
            nowMs,
            triggered
          );
        }

        if (
          lowTempEnabled &&
          typeof d.Temperature === 'number' &&
          Number.isFinite(d.Temperature)
        ) {
          this.checkCondition(
            {
              key: `${station.id}::${mod.id}::low_temp`,
              kind: 'low_temp',
              stationId: station.id,
              stationName: station.homeName || station.stationName,
              moduleId: mod.id,
              moduleName: mod.moduleName,
              metric: 'temperature',
              value: d.Temperature,
              threshold: lowTempThresholdC,
              isBreached: d.Temperature <= lowTempThresholdC,
              isRecovered:
                d.Temperature >= lowTempThresholdC + LOW_TEMP_HYSTERESIS_C,
            },
            cooldownMs,
            nowMs,
            triggered
          );
        }
      }
    }

    return triggered;
  }

  private checkCondition(
    input: AirQualityAlertEvent & {
      key: string;
      isBreached: boolean;
      isRecovered: boolean;
    },
    cooldownMs: number,
    nowMs: number,
    out: AirQualityAlertEvent[]
  ): void {
    const prev = this.alertStates.get(input.key);

    if (input.isBreached) {
      const recoveryGuardMs = Math.min(cooldownMs, MIN_RECOVERY_RENOTIFY_MS);
      const shouldNotify =
        !prev ||
        nowMs - prev.lastNotifiedAt >= cooldownMs ||
        (!prev.active && nowMs - prev.lastNotifiedAt >= recoveryGuardMs);

      if (shouldNotify) {
        this.alertStates.set(input.key, {
          active: true,
          lastNotifiedAt: nowMs,
        });
        out.push({
          kind: input.kind,
          stationId: input.stationId,
          stationName: input.stationName,
          moduleId: input.moduleId,
          moduleName: input.moduleName,
          metric: input.metric,
          value: input.value,
          threshold: input.threshold,
        });
      } else if (!prev.active) {
        this.alertStates.set(input.key, {
          active: true,
          lastNotifiedAt: prev.lastNotifiedAt,
        });
      }
      return;
    }

    if (input.isRecovered && prev?.active) {
      this.alertStates.set(input.key, {
        active: false,
        lastNotifiedAt: prev.lastNotifiedAt,
      });
    }
  }
}

/** Formats one or more air quality alert events into a Windows toast notification payload. */
export function formatAirQualityNotification(
  events: AirQualityAlertEvent[],
  settings: UserSettings
): AirQualityNotificationPayload | null {
  if (events.length === 0) return null;

  const first = events[0];
  const seenHighlights = new Set<string>();
  const highlights: Array<{
    moduleId: string;
    metric: 'co2' | 'humidity' | 'temperature';
  }> = [];
  for (const ev of events) {
    const key = `${ev.moduleId}::${ev.metric}`;
    if (!seenHighlights.has(key)) {
      seenHighlights.add(key);
      highlights.push({ moduleId: ev.moduleId, metric: ev.metric });
    }
  }

  if (events.length === 1) {
    if (first.kind === 'co2') {
      return {
        title: `High CO₂ in ${first.moduleName}`,
        body: `CO₂ reached ${Math.round(first.value)} ppm (threshold: ${Math.round(first.threshold)} ppm). Open windows to ventilate.`,
        focusModuleId: first.moduleId,
        focusMetric: first.metric,
        highlights,
      };
    }
    if (first.kind === 'humidity') {
      return {
        title: `High Humidity in ${first.moduleName}`,
        body: `Humidity reached ${Math.round(first.value)}% (threshold: ${Math.round(first.threshold)}%). Consider ventilating or dehumidifying.`,
        focusModuleId: first.moduleId,
        focusMetric: first.metric,
        highlights,
      };
    }
    return {
      title: `Low Indoor Temperature in ${first.moduleName}`,
      body: `Temperature dropped to ${formatTemp(first.value, settings)} (threshold: ${formatTemp(first.threshold, settings)}).`,
      focusModuleId: first.moduleId,
      focusMetric: first.metric,
      highlights,
    };
  }

  const byModule = new Map<string, { moduleName: string; parts: string[] }>();
  for (const ev of events) {
    let group = byModule.get(ev.moduleId);
    if (!group) {
      group = { moduleName: ev.moduleName, parts: [] };
      byModule.set(ev.moduleId, group);
    }
    if (ev.kind === 'co2') {
      group.parts.push(`CO₂ ${Math.round(ev.value)} ppm`);
    } else if (ev.kind === 'humidity') {
      group.parts.push(`Humidity ${Math.round(ev.value)}%`);
    } else {
      group.parts.push(`Temp ${formatTemp(ev.value, settings)}`);
    }
  }

  const groups = Array.from(byModule.values());
  if (groups.length === 1) {
    return {
      title: `Indoor Air Quality Alert • ${groups[0].moduleName}`,
      body: `${groups[0].parts.join(' • ')}. Check room ventilation and comfort.`,
      focusModuleId: first.moduleId,
      focusMetric: first.metric,
      highlights,
    };
  }

  const lines = groups
    .slice(0, 4)
    .map((g) => `${g.moduleName}: ${g.parts.join(', ')}`);
  if (groups.length > 4) {
    lines.push(`+${groups.length - 4} more room(s)`);
  }

  return {
    title: `Indoor Air Quality Alert (${groups.length} rooms)`,
    body: lines.join('\n'),
    focusModuleId: first.moduleId,
    focusMetric: first.metric,
    highlights,
  };
}

/** Builds a sample Windows notification payload reflecting the user's current thresholds. */
export function buildTestNotificationPayload(
  settings: UserSettings,
  stations?: WeatherStation[]
): AirQualityNotificationPayload {
  const co2Enabled = settings.airQualityAlertCo2Enabled !== false;
  const humidityEnabled = settings.airQualityAlertHumidityEnabled !== false;
  const lowTempEnabled = settings.airQualityAlertLowTempEnabled !== false;

  const co2Threshold = clampNumber(
    settings.airQualityAlertCo2Threshold,
    600,
    5000,
    AIR_QUALITY_ALERT_DEFAULTS.co2Threshold
  );
  const humidityThreshold = clampNumber(
    settings.airQualityAlertHumidityThreshold,
    50,
    95,
    AIR_QUALITY_ALERT_DEFAULTS.humidityThreshold
  );
  const lowTempThresholdC = clampNumber(
    settings.airQualityAlertLowTempThresholdC,
    0,
    25,
    AIR_QUALITY_ALERT_DEFAULTS.lowTempThresholdC
  );

  const activeParts: string[] = [];
  if (co2Enabled) activeParts.push(`CO₂ ≥ ${Math.round(co2Threshold)} ppm`);
  if (humidityEnabled) {
    activeParts.push(`Humidity ≥ ${Math.round(humidityThreshold)}%`);
  }
  if (lowTempEnabled) {
    activeParts.push(`Temp ≤ ${formatTemp(lowTempThresholdC, settings)}`);
  }

  let focusModuleId: string | undefined;
  let focusMetric: 'co2' | 'humidity' | 'temperature' | undefined;
  if (Array.isArray(stations)) {
    const preferredMetrics: Array<'co2' | 'humidity' | 'temperature'> = [];
    if (co2Enabled) preferredMetrics.push('co2');
    if (humidityEnabled) preferredMetrics.push('humidity');
    if (lowTempEnabled) preferredMetrics.push('temperature');
    for (const fallbackMetric of ['co2', 'humidity', 'temperature'] as const) {
      if (!preferredMetrics.includes(fallbackMetric)) {
        preferredMetrics.push(fallbackMetric);
      }
    }

    for (const station of stations) {
      for (const mod of station.modules || []) {
        if (!INDOOR_MODULE_TYPES.has(mod.type)) continue;
        const available = mod.availableMetrics || [];
        const matched = preferredMetrics.find((m) => available.includes(m));
        if (matched) {
          focusModuleId = mod.id;
          focusMetric = matched;
          break;
        }
      }
      if (focusModuleId) break;
    }
  }

  return {
    title: 'winAtmo • Test Air Quality Alert',
    body:
      activeParts.length > 0
        ? `Windows notifications are working. Active indoor rules: ${activeParts.join(' • ')}.`
        : 'Windows notifications are working, but all individual air quality alert rules are currently unchecked.',
    focusModuleId,
    focusMetric,
    highlights:
      focusModuleId && focusMetric
        ? [{ moduleId: focusModuleId, metric: focusMetric }]
        : undefined,
  };
}

function formatTemp(tempC: number, settings: UserSettings): string {
  if (settings.temperatureUnit === 'F') {
    return `${((tempC * 9) / 5 + 32).toFixed(1)}°F`;
  }
  return `${tempC.toFixed(1)}°C`;
}

function clampNumber(
  raw: number | undefined,
  min: number,
  max: number,
  fallback: number
): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}
