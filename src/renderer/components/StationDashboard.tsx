/**
 * @module renderer/components/StationDashboard
 * Live Netatmo weather station and module grid supporting tile drag-and-drop reordering and widget pinning.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowDownRight,
  ArrowRight,
  ArrowUpRight,
  BatteryCharging,
  Cloud,
  CloudDrizzle,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  CloudSun,
  Compass,
  Cpu,
  Droplets,
  ExternalLink,
  Gauge,
  GripVertical,
  LineChart,
  MapPin,
  Pin,
  Radio,
  RotateCcw,
  Star,
  Sun,
  Thermometer,
  Volume2,
  Wifi,
  Wind,
} from 'lucide-react';
import {
  MetricType,
  PinnedSensorItem,
  StationForecastPayload,
  StationModule,
  UserSettings,
  WeatherStation,
} from '../types';
import {
  convertMetricValue,
  extractLiveMetricValue,
  formatMetricValue,
  getCo2QualityBadge,
  getCompassDirection,
  getHumidityQualityBadge,
  getModuleTypeLabel,
  getRfQualityLabel,
  getWifiQualityLabel,
  HUMIDITY_THRESHOLDS,
  METRIC_METADATA,
  SERIES_PALETTE,
} from '../utils/metrics';
import { useI18n } from '../utils/i18n';

declare const __APP_VERSION__: string | undefined;
declare const __APP_BUILD__: number | undefined;
declare const __APP_COMMIT__: string | undefined;
declare const __APP_DATE__: string | undefined;

const MAC_ADDRESS_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;

/** Builds a fallback Netatmo Weathermap URL using supported query parameters (`stationid`, `zoom`). */
function getWeathermapFallbackUrl(station: WeatherStation): string {
  const stationId = station.id?.trim().toLowerCase();
  if (stationId && MAC_ADDRESS_RE.test(stationId)) {
    return `https://weathermap.netatmo.com/?stationid=${stationId}&zoom=13`;
  }
  return 'https://weathermap.netatmo.com/';
}

/** Opens Netatmo Weathermap centered on the station (or nearest public station when private/demo). */
function openStationOnWeathermap(station: WeatherStation): void {
  const loc = station.place?.location;
  let lon: number | undefined;
  let lat: number | undefined;
  if (loc && Array.isArray(loc) && loc.length >= 2) {
    const parsedLon = Number(loc[0]);
    const parsedLat = Number(loc[1]);
    if (Number.isFinite(parsedLat) && Number.isFinite(parsedLon)) {
      lon = parsedLon;
      lat = parsedLat;
    }
  }

  if (typeof window.winatmo.openWeathermap === 'function') {
    void window.winatmo.openWeathermap({
      stationId: station.id,
      lat,
      lon,
      zoom: 13,
    });
    return;
  }

  void window.winatmo.openExternal(getWeathermapFallbackUrl(station));
}

/** Orders a station's modules according to the user's persisted drag-and-drop tile order. */
function getOrderedModules(
  modules: StationModule[],
  savedOrder?: string[]
): StationModule[] {
  if (!savedOrder || savedOrder.length === 0) {
    return modules;
  }
  const byId = new Map<string, StationModule>();
  for (const mod of modules) {
    byId.set(mod.id, mod);
  }
  const ordered: StationModule[] = [];
  const used = new Set<string>();
  for (const id of savedOrder) {
    const mod = byId.get(id);
    if (mod && !used.has(id)) {
      ordered.push(mod);
      used.add(id);
    }
  }
  for (const mod of modules) {
    if (!used.has(mod.id)) {
      ordered.push(mod);
    }
  }
  return ordered;
}

/** Maps a WMO weather code to a compact Lucide icon, label, and visual tone class. */
function getWmoForecastVisual(code: number): {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  label: string;
  tone: 'clear' | 'partly' | 'cloudy' | 'fog' | 'rain' | 'snow' | 'storm';
} {
  if (code === 0) return { icon: Sun, label: 'Clear sky', tone: 'clear' };
  if (code === 1 || code === 2) {
    return { icon: CloudSun, label: 'Partly cloudy', tone: 'partly' };
  }
  if (code === 3) return { icon: Cloud, label: 'Overcast', tone: 'cloudy' };
  if (code === 45 || code === 48) {
    return { icon: CloudFog, label: 'Fog', tone: 'fog' };
  }
  if ((code >= 51 && code <= 57)) {
    return { icon: CloudDrizzle, label: 'Drizzle', tone: 'rain' };
  }
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) {
    return { icon: CloudRain, label: 'Rain', tone: 'rain' };
  }
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) {
    return { icon: CloudSnow, label: 'Snow', tone: 'snow' };
  }
  if (code >= 95 && code <= 99) {
    return { icon: CloudLightning, label: 'Thunderstorm', tone: 'storm' };
  }
  return { icon: CloudSun, label: 'Mixed conditions', tone: 'partly' };
}

/** Props for {@link StationDashboard}. */
interface StationDashboardProps {
  stations: WeatherStation[];
  settings: UserSettings;
  onUpdateSettings: (partial: Partial<UserSettings>) => void;
  onOpenInChart: (moduleId: string, metric: MetricType) => void;
  highlightFocus?: {
    items: Array<{ moduleId: string; metric: MetricType }>;
    token: number;
  } | null;
  onClearHighlight?: () => void;
}

/** Displays station telemetry cards, metric tiles, drag-and-drop module ordering, and quick pin/chart links. */
export const StationDashboard: React.FC<StationDashboardProps> = ({
  stations,
  settings,
  onUpdateSettings,
  onOpenInChart,
  highlightFocus,
  onClearHighlight,
}) => {
  const { t, formatDate, formatTime } = useI18n();
  const [filterMode, setFilterMode] = useState<
    'all' | 'indoor' | 'outdoor' | 'diagnostics'
  >('all');
  const [tileOrderByStation, setTileOrderByStation] = useState<
    Record<string, string[]>
  >({});
  const [draggedTile, setDraggedTile] = useState<{
    stationId: string;
    moduleId: string;
  } | null>(null);
  const [dragOverTile, setDragOverTile] = useState<{
    stationId: string;
    moduleId: string;
  } | null>(null);
  const [forecastsByStation, setForecastsByStation] = useState<
    Record<string, StationForecastPayload>
  >({});
  const [activeHighlightKeys, setActiveHighlightKeys] = useState<Set<string>>(
    () => new Set()
  );
  const [activeHighlightModules, setActiveHighlightModules] = useState<
    Set<string>
  >(() => new Set());
  const draggedTileRef = useRef<{
    stationId: string;
    moduleId: string;
  } | null>(null);
  const onClearHighlightRef = useRef(onClearHighlight);
  onClearHighlightRef.current = onClearHighlight;
  const [versionInfo, setVersionInfo] = useState<{
    version: string;
    build: number;
    commit: string;
    date: string;
  }>({
    version: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '0.6.1',
    build: typeof __APP_BUILD__ !== 'undefined' ? __APP_BUILD__ : 1,
    commit: typeof __APP_COMMIT__ !== 'undefined' ? __APP_COMMIT__ : 'main',
    date: typeof __APP_DATE__ !== 'undefined' ? __APP_DATE__ : '2026-10-24',
  });

  useEffect(() => {
    fetch('/__winatmo_version')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data && data.version) {
          setVersionInfo(data);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!highlightFocus || highlightFocus.items.length === 0) {
      return;
    }

    if (filterMode === 'outdoor' || filterMode === 'diagnostics') {
      setFilterMode('all');
    }

    const keys = new Set(
      highlightFocus.items.map((item) => `${item.moduleId}::${item.metric}`)
    );
    const modIds = new Set(highlightFocus.items.map((item) => item.moduleId));

    // Briefly clear before re-applying so repeated clicks restart CSS keyframes without remounting nodes
    setActiveHighlightKeys(new Set());
    setActiveHighlightModules(new Set());

    const firstItem = highlightFocus.items[0];
    const firstKey = `${firstItem.moduleId}::${firstItem.metric}`;
    let rafId = 0;
    const scrollTimer = window.setTimeout(() => {
      setActiveHighlightKeys(keys);
      setActiveHighlightModules(modIds);
      rafId = window.requestAnimationFrame(() => {
        const escapedKey =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(firstKey)
            : firstKey.replace(/["\\]/g, '\\$&');
        const rowEl = document.querySelector(
          `[data-metric-key="${escapedKey}"]`
        );
        if (rowEl instanceof HTMLElement) {
          rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
        const escapedModId =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(firstItem.moduleId)
            : firstItem.moduleId.replace(/["\\]/g, '\\$&');
        const cardEl = document.querySelector(
          `[data-module-id="${escapedModId}"]`
        );
        if (cardEl instanceof HTMLElement) {
          cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    }, 80);

    const clearTimer = window.setTimeout(() => {
      setActiveHighlightKeys(new Set());
      setActiveHighlightModules(new Set());
      onClearHighlightRef.current?.();
    }, 3600);

    return () => {
      window.clearTimeout(scrollTimer);
      if (rafId) window.cancelAnimationFrame(rafId);
      window.clearTimeout(clearTimer);
    };
  }, [highlightFocus]);

  const stationCoordSignature = useMemo(
    () =>
      stations
        .map((st) => {
          const loc = st.place?.location;
          if (!Array.isArray(loc) || loc.length < 2) return '';
          const lon = Number(loc[0]);
          const lat = Number(loc[1]);
          if (!Number.isFinite(lat) || !Number.isFinite(lon)) return '';
          return `${st.id}@${lat.toFixed(3)},${lon.toFixed(3)}`;
        })
        .filter(Boolean)
        .join('|'),
    [stations]
  );

  useEffect(() => {
    if (
      !stationCoordSignature ||
      typeof window.winatmo?.getStationForecast !== 'function'
    ) {
      return;
    }
    let cancelled = false;
    const targets = stationCoordSignature
      .split('|')
      .filter(Boolean)
      .map((entry) => {
        const [stationId, coords] = entry.split('@');
        const [latStr, lonStr] = (coords ?? '').split(',');
        return {
          stationId,
          lat: Number(latStr),
          lon: Number(lonStr),
        };
      })
      .filter(
        (item) =>
          Boolean(item.stationId) &&
          Number.isFinite(item.lat) &&
          Number.isFinite(item.lon)
      );

    const loadForecasts = () => {
      targets.forEach(({ stationId, lat, lon }) => {
        window.winatmo
          .getStationForecast({ lat, lon })
          .then((payload) => {
            if (
              !cancelled &&
              payload &&
              Array.isArray(payload.days) &&
              payload.days.length > 0
            ) {
              setForecastsByStation((prev) => ({
                ...prev,
                [stationId]: payload,
              }));
            }
          })
          .catch(() => {});
      });
    };

    loadForecasts();
    const timer = window.setInterval(loadForecasts, 30 * 60 * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [stationCoordSignature]);

  useEffect(() => {
    let cancelled = false;
    if (typeof window.winatmo?.getSensorTileOrder === 'function') {
      window.winatmo
        .getSensorTileOrder()
        .then((order) => {
          if (!cancelled && order && typeof order === 'object') {
            setTileOrderByStation(order);
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, []);

  const hasCustomOrder = useMemo(() => {
    if (stations.length === 0) {
      return Object.values(tileOrderByStation).some((ids) => ids.length > 0);
    }
    return stations.some((st) => {
      const saved = tileOrderByStation[st.id];
      if (!saved || saved.length === 0) return false;
      const defaultIds = st.modules.map((m) => m.id);
      const orderedIds = getOrderedModules(st.modules, saved).map((m) => m.id);
      return orderedIds.some((id, idx) => id !== defaultIds[idx]);
    });
  }, [stations, tileOrderByStation]);

  const handleReorderModules = useCallback(
    (
      station: WeatherStation,
      sourceModuleId: string,
      targetModuleId: string
    ) => {
      const currentFullIds = getOrderedModules(
        station.modules,
        tileOrderByStation[station.id]
      ).map((m) => m.id);
      const fromIdx = currentFullIds.indexOf(sourceModuleId);
      const toIdx = currentFullIds.indexOf(targetModuleId);
      if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;

      const nextIds = [...currentFullIds];
      nextIds.splice(fromIdx, 1);
      nextIds.splice(toIdx, 0, sourceModuleId);

      setTileOrderByStation((prev) => ({
        ...prev,
        [station.id]: nextIds,
      }));

      if (typeof window.winatmo?.setSensorTileOrder === 'function') {
        window.winatmo
          .setSensorTileOrder(station.id, nextIds)
          .then((updated) => {
            if (updated && typeof updated === 'object') {
              setTileOrderByStation(updated);
            }
          })
          .catch(() => {});
      }
    },
    [tileOrderByStation]
  );

  const handleResetTileOrder = useCallback(async () => {
    setTileOrderByStation({});
    draggedTileRef.current = null;
    setDraggedTile(null);
    setDragOverTile(null);
    if (typeof window.winatmo?.resetSensorTileOrder === 'function') {
      try {
        await window.winatmo.resetSensorTileOrder();
      } catch {}
    }
  }, []);

  const isPinned = (stationId: string, moduleId: string, metric: MetricType) => {
    const id = `${stationId}::${moduleId}::${metric}`;
    return settings.pinnedSensors.some((p) => p.id === id);
  };

  const togglePinSensor = (
    st: WeatherStation,
    mod: StationModule,
    metric: MetricType
  ) => {
    const id = `${st.id}::${mod.id}::${metric}`;
    const existing = settings.pinnedSensors.find((p) => p.id === id);
    let nextPinned: PinnedSensorItem[];
    if (existing) {
      nextPinned = settings.pinnedSensors.filter((p) => p.id !== id);
    } else {
      const color =
        METRIC_METADATA[metric]?.defaultColor ||
        SERIES_PALETTE[settings.pinnedSensors.length % SERIES_PALETTE.length];
      nextPinned = [
        ...settings.pinnedSensors,
        {
          id,
          stationId: st.id,
          moduleId: mod.id,
          moduleName: mod.moduleName,
          stationName: st.stationName,
          metric,
          color,
        },
      ];
    }
    onUpdateSettings({ pinnedSensors: nextPinned });
  };

  const renderTrendIcon = (trend?: 'up' | 'down' | 'stable') => {
    if (trend === 'up') {
      return (
        <span className="trend-badge up" title={t('trend_up')}>
          <ArrowUpRight size={13} /> {t('trend_up')}
        </span>
      );
    }
    if (trend === 'down') {
      return (
        <span className="trend-badge down" title={t('trend_down')}>
          <ArrowDownRight size={13} /> {t('trend_down')}
        </span>
      );
    }
    if (trend === 'stable') {
      return (
        <span className="trend-badge stable" title={t('trend_stable')}>
          <ArrowRight size={13} /> {t('trend_stable')}
        </span>
      );
    }
    return null;
  };

  const hasWindOrRain = stations.some((st) =>
    st.modules.some((m) => m.type === 'NAModule2' || m.type === 'NAModule3')
  );

  return (
    <div className="dashboard-container">
      {/* Filter & Pin Info Bar */}
      <div className="dashboard-topbar">
        <div className="pill-group">
          <button
            className={`pill-btn ${filterMode === 'all' ? 'active' : ''}`}
            onClick={() => setFilterMode('all')}
          >
            {t('filter_all')}
          </button>
          <button
            className={`pill-btn ${filterMode === 'indoor' ? 'active' : ''}`}
            onClick={() => setFilterMode('indoor')}
          >
            {t('filter_indoor')}
          </button>
          <button
            className={`pill-btn ${filterMode === 'outdoor' ? 'active' : ''}`}
            onClick={() => setFilterMode('outdoor')}
          >
            {hasWindOrRain ? t('filter_outdoor_wind_rain') : t('filter_outdoor')}
          </button>
          <button
            className={`pill-btn ${filterMode === 'diagnostics' ? 'active' : ''}`}
            onClick={() => setFilterMode('diagnostics')}
          >
            {t('filter_diagnostics')}
          </button>
        </div>

        <div className="dashboard-topbar-right">
          {filterMode !== 'diagnostics' && (
            <button
              type="button"
              className={`pill-btn reset-order-btn ${hasCustomOrder ? 'has-custom' : ''}`}
              onClick={handleResetTileOrder}
              disabled={!hasCustomOrder}
              title={t('reset_tile_order')}
            >
              <RotateCcw size={13} />
              <span>{t('reset_tile_order')}</span>
            </button>
          )}
          <div className="pinned-summary-pill">
            <Pin size={13} />
            <span>
              {settings.pinnedSensors.length === 1
                ? t('pinned_summary_single')
                : t('pinned_summary_plural', { count: settings.pinnedSensors.length })}
            </span>
          </div>
        </div>
      </div>

      {stations.map((station) => {
        const orderedModules = getOrderedModules(
          station.modules,
          tileOrderByStation[station.id]
        );
        const filteredModules = orderedModules.filter((m) => {
          if (filterMode === 'indoor') {
            return (
              m.type === 'NAMain' || m.type === 'NAModule4' || m.type === 'NHC'
            );
          }
          if (filterMode === 'outdoor') {
            return (
              m.type === 'NAModule1' ||
              m.type === 'NAModule2' ||
              m.type === 'NAModule3'
            );
          }
          return true;
        });

        const locationParts = [station.place?.city, station.place?.country].filter(Boolean);
        const locationText =
          locationParts.length > 0
            ? locationParts.join(', ')
            : station.place?.location
              ? 'Weathermap'
              : null;

        return (
          <section key={station.id} className="station-section">
            <div className="station-header-banner">
              <div className="station-title-block">
                <h2>{station.homeName}</h2>
                <div className="station-sub">
                  <span>{station.stationName}</span>
                  {locationText && (
                    <>
                      <span className="station-sub-sep">•</span>
                      <button
                        type="button"
                        className="station-location-btn"
                        onClick={() => openStationOnWeathermap(station)}
                        title={`Open ${locationText} on Netatmo Weathermap`}
                      >
                        <MapPin size={12} className="location-pin-icon" />
                        <span>{locationText}</span>
                        <ExternalLink size={10} className="location-ext-icon" />
                      </button>
                    </>
                  )}
                  {station.place?.altitude !== undefined
                    ? ` • ${t('altitude', { alt: station.place.altitude })}`
                    : ''}
                </div>
              </div>
              {forecastsByStation[station.id]?.days?.length ? (
                <div
                  className="station-forecast-strip"
                  title={forecastsByStation[station.id].attribution}
                >
                  {forecastsByStation[station.id].days.map((day) => {
                    const visual = getWmoForecastVisual(day.weatherCode);
                    const Icon = visual.icon;
                    const parsedDate = new Date(`${day.date}T12:00:00`);
                    const dayLabel = Number.isNaN(parsedDate.getTime())
                      ? day.date.slice(5)
                      : formatDate(parsedDate, { weekday: 'short' });
                    const maxVal = Math.round(
                      convertMetricValue(day.tempMaxC, 'temperature', settings)
                    );
                    const minVal = Math.round(
                      convertMetricValue(day.tempMinC, 'temperature', settings)
                    );
                    const precipText =
                      typeof day.precipProbability === 'number' &&
                      day.precipProbability >= 25
                        ? `${day.precipProbability}%`
                        : null;
                    const tooltipParts = [
                      `${dayLabel} (${day.date}): ${visual.label}`,
                      `${maxVal}° / ${minVal}°`,
                    ];
                    if (typeof day.precipProbability === 'number') {
                      tooltipParts.push(`Precip: ${day.precipProbability}%`);
                    }
                    if (typeof day.precipSumMm === 'number' && day.precipSumMm > 0) {
                      tooltipParts.push(`${day.precipSumMm.toFixed(1)} mm`);
                    }
                    return (
                      <div
                        key={day.date}
                        className="station-forecast-day"
                        title={tooltipParts.join(' • ')}
                      >
                        <span className="station-forecast-weekday">
                          {dayLabel}
                        </span>
                        <Icon
                          size={15}
                          className={`station-forecast-icon tone-${visual.tone}`}
                        />
                        <span className="station-forecast-temps">
                          <strong>{maxVal}°</strong>
                          <span className="station-forecast-low">
                            {minVal}°
                          </span>
                        </span>
                        {precipText && (
                          <span className="station-forecast-precip">
                            {precipText}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : null}
              <div className="station-meta-badges">
                {station.place?.timezone && (
                  <button
                    type="button"
                    className="meta-badge clickable"
                    onClick={() => openStationOnWeathermap(station)}
                    title={`${t('open_weathermap')} (${station.place.timezone})`}
                  >
                    <MapPin size={12} /> {station.place.timezone}
                  </button>
                )}
                <span className="meta-badge">
                  {t('station_setup', {
                    date: formatDate(station.dateSetup * 1000),
                  })}
                </span>
                <span
                  className={`meta-badge ${station.reachable ? 'online' : 'offline'}`}
                >
                  {station.reachable ? `● ${t('online')}` : `○ ${t('offline')}`}
                </span>
              </div>
            </div>

            {filterMode === 'diagnostics' ? (
              <div className="diagnostics-table-card">
                <table className="diagnostics-table">
                  <thead>
                    <tr>
                      <th>{t('diag_module_name')}</th>
                      <th>{t('diag_product_type')}</th>
                      <th>{t('diag_mac')}</th>
                      <th>{t('diag_status')}</th>
                      <th>{t('diag_signal')}</th>
                      <th>{t('diag_battery')}</th>
                      <th>{t('diag_firmware')}</th>
                      <th>{t('diag_last_update')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {station.modules.map((mod) => {
                      const wifi = getWifiQualityLabel(mod.wifiStatus);
                      const rf = getRfQualityLabel(mod.rfStatus);
                      return (
                        <tr key={mod.id}>
                          <td>
                            <strong>{mod.moduleName}</strong>
                          </td>
                          <td>
                            <span className="code-badge">{mod.type}</span>{' '}
                            {getModuleTypeLabel(mod.type)}
                          </td>
                          <td>
                            <code className="mac-code">{mod.id}</code>
                          </td>
                          <td>
                            <span
                              className={`status-dot-pill ${mod.reachable ? 'ok' : 'err'}`}
                            >
                              {mod.reachable ? t('diag_reachable') : t('diag_unreachable')}
                            </span>
                          </td>
                          <td>
                            {mod.wifiStatus !== undefined ? (
                              <span style={{ color: wifi.color }}>
                                <Wifi size={13} /> {t('wifi_signal')}: {wifi.label}
                              </span>
                            ) : (
                              <span style={{ color: rf.color }}>
                                <Radio size={13} /> {t('rf_signal')}: {rf.label}
                              </span>
                            )}
                          </td>
                          <td>
                            {mod.batteryPercent !== undefined ||
                            mod.batteryVp !== undefined ? (
                              <span className="battery-cell">
                                <BatteryCharging size={14} />
                                {mod.batteryPercent !== undefined
                                  ? `${mod.batteryPercent}%`
                                  : ''}{' '}
                                {mod.batteryVp !== undefined
                                  ? `(${mod.batteryVp} mV • ${mod.batteryState || 'ok'})`
                                  : ''}
                              </span>
                            ) : (
                              <span className="muted-text">
                                {t('usb_powered')}
                              </span>
                            )}
                          </td>
                          <td>v{mod.firmware ?? '--'}</td>
                          <td>
                            {mod.lastSeen
                              ? formatTime(mod.lastSeen * 1000)
                              : '--'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="modules-cards-grid">
                {filteredModules.map((mod) => {
                  const d = mod.dashboard;
                  const co2Badge =
                    d?.CO2 !== undefined ? getCo2QualityBadge(d.CO2) : null;
                  const isDragging =
                    draggedTile?.stationId === station.id &&
                    draggedTile?.moduleId === mod.id;
                  const isDragOver =
                    dragOverTile?.stationId === station.id &&
                    dragOverTile?.moduleId === mod.id &&
                    !isDragging;

                  return (
                    <div
                      key={mod.id}
                      data-module-id={mod.id}
                      draggable
                      className={`module-card draggable-tile${isDragging ? ' dragging' : ''}${isDragOver ? ' drag-over' : ''}${activeHighlightModules.has(mod.id) ? ' module-card-alert-highlight' : ''}`}
                      onDragStart={(e) => {
                        const targetEl = e.target as HTMLElement | null;
                        if (targetEl?.closest('button, a, input, select')) {
                          e.preventDefault();
                          return;
                        }
                        const info = { stationId: station.id, moduleId: mod.id };
                        draggedTileRef.current = info;
                        setDraggedTile(info);
                        if (e.dataTransfer) {
                          e.dataTransfer.effectAllowed = 'move';
                          e.dataTransfer.setData(
                            'text/plain',
                            JSON.stringify(info)
                          );
                        }
                      }}
                      onDragOver={(e) => {
                        const activeDrag = draggedTileRef.current || draggedTile;
                        if (
                          !activeDrag ||
                          activeDrag.stationId !== station.id ||
                          activeDrag.moduleId === mod.id
                        ) {
                          return;
                        }
                        e.preventDefault();
                        if (e.dataTransfer) {
                          e.dataTransfer.dropEffect = 'move';
                        }
                        if (
                          dragOverTile?.stationId !== station.id ||
                          dragOverTile?.moduleId !== mod.id
                        ) {
                          setDragOverTile({
                            stationId: station.id,
                            moduleId: mod.id,
                          });
                        }
                      }}
                      onDragLeave={(e) => {
                        if (
                          !e.currentTarget.contains(
                            e.relatedTarget as Node | null
                          )
                        ) {
                          setDragOverTile((prev) =>
                            prev?.stationId === station.id &&
                            prev?.moduleId === mod.id
                              ? null
                              : prev
                          );
                        }
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        let activeDrag = draggedTileRef.current || draggedTile;
                        if (!activeDrag && e.dataTransfer) {
                          try {
                            const raw = e.dataTransfer.getData('text/plain');
                            const parsed = raw ? JSON.parse(raw) : null;
                            if (
                              parsed &&
                              typeof parsed.stationId === 'string' &&
                              typeof parsed.moduleId === 'string'
                            ) {
                              activeDrag = {
                                stationId: parsed.stationId,
                                moduleId: parsed.moduleId,
                              };
                            }
                          } catch {}
                        }
                        if (
                          activeDrag &&
                          activeDrag.stationId === station.id &&
                          activeDrag.moduleId !== mod.id
                        ) {
                          handleReorderModules(
                            station,
                            activeDrag.moduleId,
                            mod.id
                          );
                        }
                        draggedTileRef.current = null;
                        setDraggedTile(null);
                        setDragOverTile(null);
                      }}
                      onDragEnd={() => {
                        draggedTileRef.current = null;
                        setDraggedTile(null);
                        setDragOverTile(null);
                      }}
                    >
                      <div className="module-card-header">
                        <div>
                          <div className="module-title-row">
                            <span
                              className="module-drag-handle"
                              title={t('drag_to_rearrange')}
                              aria-hidden="true"
                            >
                              <GripVertical size={14} />
                            </span>
                            <h3>{mod.moduleName}</h3>
                            {co2Badge && (
                              <span
                                className={`co2-quality-pill co2-level-${co2Badge.level}`}
                              >
                                {co2Badge.label}
                              </span>
                            )}
                          </div>
                          <span className="module-subtitle">
                            {getModuleTypeLabel(mod.type)}
                          </span>
                        </div>

                        <div className="module-hw-icons">
                          {mod.wifiStatus !== undefined && (
                            <span
                              className="hw-pill"
                              title={`Wi-Fi Signal: ${getWifiQualityLabel(mod.wifiStatus).label}`}
                            >
                              <Wifi size={13} />
                            </span>
                          )}
                          {mod.rfStatus !== undefined && (
                            <span
                              className="hw-pill"
                              title={`Radio RF: ${getRfQualityLabel(mod.rfStatus).label}`}
                            >
                              <Radio size={13} />
                            </span>
                          )}
                          {mod.batteryPercent !== undefined && (
                            <span
                              className="hw-pill"
                              title={`Battery: ${mod.batteryPercent}% (${mod.batteryVp || '--'} mV)`}
                            >
                              <BatteryCharging size={13} />
                              {mod.batteryPercent}%
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Primary Hero Metric + Secondary Metrics */}
                      <div className="module-metrics-list">
                        {mod.availableMetrics.map((metric) => {
                          const liveVal = extractLiveMetricValue(d, metric);
                          const pinned = isPinned(station.id, mod.id, metric);
                          const co2Level =
                            metric === 'co2' && liveVal !== undefined
                              ? getCo2QualityBadge(liveVal)
                              : null;
                          const isIndoorModule =
                            mod.type === 'NAMain' ||
                            mod.type === 'NAModule4' ||
                            mod.type === 'NHC';
                          const humidityLevel =
                            isIndoorModule &&
                            metric === 'humidity' &&
                            liveVal !== undefined
                              ? getHumidityQualityBadge(liveVal)
                              : null;

                          const isRowHighlighted = activeHighlightKeys.has(
                            `${mod.id}::${metric}`
                          );
                          const rowBaseClass = co2Level
                            ? `metric-row-item co2-metric-row co2-level-${co2Level.level}`
                            : humidityLevel
                              ? `metric-row-item humidity-metric-row humidity-level-${humidityLevel.level}`
                              : 'metric-row-item';

                          return (
                            <div
                              key={metric}
                              data-metric-key={`${mod.id}::${metric}`}
                              className={
                                isRowHighlighted
                                  ? `${rowBaseClass} metric-row-alert-highlight`
                                  : rowBaseClass
                              }
                              title={
                                co2Level
                                  ? `CO₂: ${formatMetricValue(liveVal, 'co2', settings)} (${co2Level.label})`
                                  : humidityLevel
                                    ? `Humidity: ${formatMetricValue(liveVal, 'humidity', settings)} (${humidityLevel.label} • Healthy: ${HUMIDITY_THRESHOLDS.healthyMin}–${HUMIDITY_THRESHOLDS.healthyMax}%)`
                                    : undefined
                              }
                            >
                              <div className="metric-row-left">
                                <span
                                  className="metric-icon-box"
                                  style={
                                    co2Level || humidityLevel
                                      ? undefined
                                      : {
                                          color:
                                            METRIC_METADATA[metric]?.defaultColor,
                                          backgroundColor: `${METRIC_METADATA[metric]?.defaultColor}18`,
                                        }
                                  }
                                >
                                  {renderMetricIcon(metric)}
                                </span>
                                <div className="metric-row-text">
                                  <div
                                    className="metric-row-label"
                                    title={METRIC_METADATA[metric]?.label || metric}
                                  >
                                    <span className="metric-label-full">
                                      {METRIC_METADATA[metric]?.label || metric}
                                    </span>
                                    <span className="metric-label-compact">
                                      {METRIC_METADATA[metric]?.compactLabel ||
                                        METRIC_METADATA[metric]?.label ||
                                        metric}
                                    </span>
                                    <span className="metric-label-short">
                                      {METRIC_METADATA[metric]?.shortLabel ||
                                        metric}
                                    </span>
                                  </div>
                                  {metric === 'humidity' && humidityLevel && (
                                    <div className="metric-row-sub humidity-level-sub">
                                      {humidityLevel.label}
                                    </div>
                                  )}
                                  {metric === 'temperature' && d && (
                                    <div className="metric-row-sub">
                                      {d.min_temp !== undefined &&
                                        `Min ${formatMetricValue(d.min_temp, 'temperature', settings)}`}{' '}
                                      {d.max_temp !== undefined &&
                                        `• Max ${formatMetricValue(d.max_temp, 'temperature', settings)}`}
                                    </div>
                                  )}
                                  {metric === 'rain' && d && (
                                    <div className="metric-row-sub">
                                      1h:{' '}
                                      {formatMetricValue(
                                        d.sum_rain_1,
                                        'rain',
                                        settings
                                      )}{' '}
                                      • 24h:{' '}
                                      {formatMetricValue(
                                        d.sum_rain_24,
                                        'rain',
                                        settings
                                      )}
                                    </div>
                                  )}
                                  {metric === 'windangle' && d && (
                                    <div className="metric-row-sub">
                                      Compass:{' '}
                                      <strong>
                                        {getCompassDirection(d.WindAngle)}
                                      </strong>
                                    </div>
                                  )}
                                  {metric === 'guststrength' &&
                                    d?.max_wind_str !== undefined && (
                                      <div className="metric-row-sub">
                                        Max Gust Today:{' '}
                                        {formatMetricValue(
                                          d.max_wind_str,
                                          'guststrength',
                                          settings
                                        )}
                                      </div>
                                    )}
                                </div>
                              </div>

                              <div className="metric-row-right">
                                <div className="metric-val-col">
                                  <span className="metric-primary-val">
                                    {formatMetricValue(
                                      liveVal,
                                      metric,
                                      settings
                                    )}
                                  </span>
                                  {metric === 'temperature' &&
                                    renderTrendIcon(d?.temp_trend)}
                                  {metric === 'pressure' &&
                                    renderTrendIcon(d?.pressure_trend)}
                                </div>

                                <div className="metric-row-actions">
                                  <button
                                    className={`icon-action-btn ${pinned ? 'pinned' : ''}`}
                                    onClick={() =>
                                      togglePinSensor(station, mod, metric)
                                    }
                                    title={
                                      pinned
                                        ? t('unpin_from_widget')
                                        : t('pin_to_widget')
                                    }
                                  >
                                    <Pin size={13} />
                                  </button>
                                  <button
                                    className="icon-action-btn"
                                    onClick={() =>
                                      onOpenInChart(mod.id, metric)
                                    }
                                    title={t('open_in_charts')}
                                  >
                                    <LineChart size={13} />
                                  </button>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      <div className="module-card-footer">
                        <span>
                          ID: <code>{mod.id.slice(-8)}</code> • FW v
                          {mod.firmware ?? '--'}
                        </span>
                        <span>
                          Measured:{' '}
                          {d?.time_utc
                            ? new Date(d.time_utc * 1000).toLocaleTimeString(
                                [],
                                {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                }
                              )
                            : '--'}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );
      })}

      <footer className="dashboard-version-footer">
        <span>
          winAtmo <strong>v{versionInfo.version}</strong> (build #
          {versionInfo.build} • {versionInfo.date} • {versionInfo.commit})
        </span>
        <span className="footer-sep">•</span>
        <a
          href="https://github.com/guidooswald/winAtmo"
          onClick={(e) => {
            e.preventDefault();
            window.winatmo.openExternal('https://github.com/guidooswald/winAtmo');
          }}
        >
          github.com/guidooswald/winAtmo <ExternalLink size={10} />
        </a>
        <span className="footer-sep">•</span>
        <a
          href="https://guido.swiss"
          onClick={(e) => {
            e.preventDefault();
            window.winatmo.openExternal('https://guido.swiss');
          }}
        >
          guido.swiss <ExternalLink size={10} />
        </a>
        {(window.winatmo?.platform || 'win32') === 'win32' && (
          <>
            <span className="footer-sep">•</span>
            <button
              type="button"
              className="footer-rate-btn"
              onClick={() => window.winatmo.openStoreReview?.()}
              title={t('footer_rate_app')}
            >
              <Star size={10} />
              <span>{t('footer_rate_app')}</span>
            </button>
          </>
        )}
      </footer>
    </div>
  );
};

/** Returns the Lucide icon component representing a sensor metric type. */
function renderMetricIcon(metric: MetricType) {
  switch (metric) {
    case 'temperature':
      return <Thermometer size={15} />;
    case 'humidity':
      return <Droplets size={15} />;
    case 'co2':
      return <Activity size={15} />;
    case 'pressure':
      return <Gauge size={15} />;
    case 'noise':
      return <Volume2 size={15} />;
    case 'rain':
    case 'sum_rain':
      return <CloudRain size={15} />;
    case 'windstrength':
    case 'guststrength':
      return <Wind size={15} />;
    case 'windangle':
    case 'gustangle':
      return <Compass size={15} />;
    default:
      return <Cpu size={15} />;
  }
}
