/**
 * @module renderer/utils/metrics
 * Sensor metric metadata, unit conversion, formatting, and signal-quality helpers.
 */

import {
  DashboardReadings,
  MetricType,
  ModuleType,
  UserSettings,
} from '../types';

/** Display metadata, palette default color, and precision rules for a sensor metric. */
export interface MetricMeta {
  key: MetricType;
  label: string;
  compactLabel: string;
  shortLabel: string;
  defaultColor: string;
  decimals: number;
  isBarPreferred?: boolean;
}

/** Static lookup table mapping every supported `MetricType` to display metadata. */
export const METRIC_METADATA: Record<MetricType, MetricMeta> = {
  temperature: {
    key: 'temperature',
    label: 'Temperature',
    compactLabel: 'Temperature',
    shortLabel: 'Temp',
    defaultColor: '#38bdf8',
    decimals: 1,
  },
  humidity: {
    key: 'humidity',
    label: 'Humidity',
    compactLabel: 'Humidity',
    shortLabel: 'Hum',
    defaultColor: '#818cf8',
    decimals: 0,
  },
  co2: {
    key: 'co2',
    label: 'CO₂ Concentration',
    compactLabel: 'CO₂',
    shortLabel: 'CO₂',
    defaultColor: '#10b981',
    decimals: 0,
  },
  pressure: {
    key: 'pressure',
    label: 'Barometric Pressure',
    compactLabel: 'Pressure',
    shortLabel: 'Press',
    defaultColor: '#f59e0b',
    decimals: 1,
  },
  noise: {
    key: 'noise',
    label: 'Acoustic Noise',
    compactLabel: 'Noise',
    shortLabel: 'Noise',
    defaultColor: '#ec4899',
    decimals: 0,
  },
  rain: {
    key: 'rain',
    label: 'Rainfall',
    compactLabel: 'Rain',
    shortLabel: 'Rain',
    defaultColor: '#60a5fa',
    decimals: 1,
    isBarPreferred: true,
  },
  sum_rain: {
    key: 'sum_rain',
    label: 'Cumulative Rain',
    compactLabel: 'Rain 24h',
    shortLabel: 'Rain 24h',
    defaultColor: '#3b82f6',
    decimals: 1,
    isBarPreferred: true,
  },
  windstrength: {
    key: 'windstrength',
    label: 'Wind Speed',
    compactLabel: 'Wind',
    shortLabel: 'Wind',
    defaultColor: '#2dd4bf',
    decimals: 0,
  },
  guststrength: {
    key: 'guststrength',
    label: 'Wind Gusts',
    compactLabel: 'Gusts',
    shortLabel: 'Gust',
    defaultColor: '#f97316',
    decimals: 0,
  },
  windangle: {
    key: 'windangle',
    label: 'Wind Direction',
    compactLabel: 'Wind Dir',
    shortLabel: 'Dir',
    defaultColor: '#a78bfa',
    decimals: 0,
  },
  gustangle: {
    key: 'gustangle',
    label: 'Gust Direction',
    compactLabel: 'Gust Dir',
    shortLabel: 'Gust Dir',
    defaultColor: '#c084fc',
    decimals: 0,
  },
};

/** Default distinct color palette cycled when charting multiple sensor series. */
export const SERIES_PALETTE = [
  '#38bdf8', // Sky blue
  '#f59e0b', // Amber
  '#10b981', // Emerald
  '#a855f7', // Purple
  '#f43f5e', // Rose
  '#2dd4bf', // Teal
  '#60a5fa', // Blue
  '#fb923c', // Orange
  '#eab308', // Yellow
  '#ec4899', // Pink
];

/**
 * Returns the display unit symbol for a metric under the active user unit settings.
 *
 * @param metric - Metric identifier.
 * @param settings - Active user unit preferences.
 * @returns Unit string such as `°C`, `%`, `ppm`, `hPa`, `mm`, or `km/h`.
 */
export function getMetricUnit(
  metric: MetricType,
  settings: UserSettings
): string {
  switch (metric) {
    case 'temperature':
      return `°${settings.temperatureUnit}`;
    case 'humidity':
      return '%';
    case 'co2':
      return 'ppm';
    case 'pressure':
      return settings.pressureUnit;
    case 'noise':
      return 'dB';
    case 'rain':
    case 'sum_rain':
      return settings.rainUnit;
    case 'windstrength':
    case 'guststrength':
      return settings.windUnit === 'ms'
        ? 'm/s'
        : settings.windUnit === 'mph'
          ? 'mph'
          : settings.windUnit === 'kn'
            ? 'kn'
            : 'km/h';
    case 'windangle':
    case 'gustangle':
      return '°';
  }
}

/**
 * Converts a raw metric measurement (stored in SI/Netatmo units) into the user's configured unit.
 *
 * @param value - Raw measurement value from the station or database.
 * @param metric - Metric identifier governing conversion rules.
 * @param settings - Active user unit preferences.
 * @returns Converted numeric value rounded to display precision.
 */
export function convertMetricValue(
  value: number,
  metric: MetricType,
  settings: UserSettings
): number {
  switch (metric) {
    case 'temperature':
      return settings.temperatureUnit === 'F'
        ? Number(((value * 9) / 5 + 32).toFixed(1))
        : Number(value.toFixed(1));
    case 'pressure':
      if (settings.pressureUnit === 'inHg') {
        return Number((value * 0.02953).toFixed(2));
      }
      if (settings.pressureUnit === 'mmHg') {
        return Number((value * 0.750062).toFixed(1));
      }
      return Number(value.toFixed(1));
    case 'rain':
    case 'sum_rain':
      return settings.rainUnit === 'in'
        ? Number((value * 0.0393701).toFixed(2))
        : Number(value.toFixed(1));
    case 'windstrength':
    case 'guststrength':
      if (settings.windUnit === 'ms') {
        return Number((value / 3.6).toFixed(1));
      }
      if (settings.windUnit === 'mph') {
        return Number((value * 0.621371).toFixed(1));
      }
      if (settings.windUnit === 'kn') {
        return Number((value * 0.539957).toFixed(1));
      }
      return Math.round(value);
    default:
      return Number(
        value.toFixed(METRIC_METADATA[metric]?.decimals ?? 1)
      );
  }
}

/**
 * Converts and formats a metric reading for UI display, returning `'--'` when missing.
 *
 * @param value - Raw measurement value, or `undefined` if unavailable.
 * @param metric - Metric identifier.
 * @param settings - Active user unit preferences.
 * @param includeUnit - Whether to append the unit symbol.
 * @returns Formatted reading string.
 */
export function formatMetricValue(
  value: number | undefined,
  metric: MetricType,
  settings: UserSettings,
  includeUnit = true
): string {
  if (value === undefined || value === null || Number.isNaN(value)) {
    return '--';
  }
  const converted = convertMetricValue(value, metric, settings);
  const decimals =
    metric === 'pressure' && settings.pressureUnit === 'inHg'
      ? 2
      : METRIC_METADATA[metric]?.decimals ?? 1;
  const formatted = converted.toFixed(decimals);
  if (!includeUnit) return formatted;
  const unit = getMetricUnit(metric, settings);
  return unit.startsWith('°') ? `${formatted}${unit}` : `${formatted} ${unit}`;
}

/**
 * Extracts the latest reading for a given metric from a module's live dashboard payload.
 *
 * @param dashboard - Module dashboard readings object.
 * @param metric - Metric key to read.
 * @returns Raw numeric value if present.
 */
export function extractLiveMetricValue(
  dashboard: DashboardReadings | undefined,
  metric: MetricType
): number | undefined {
  if (!dashboard) return undefined;
  switch (metric) {
    case 'temperature':
      return dashboard.Temperature;
    case 'humidity':
      return dashboard.Humidity;
    case 'co2':
      return dashboard.CO2;
    case 'pressure':
      return dashboard.Pressure;
    case 'noise':
      return dashboard.Noise;
    case 'rain':
      return dashboard.Rain;
    case 'sum_rain':
      return dashboard.sum_rain_24 ?? dashboard.Rain;
    case 'windstrength':
      return dashboard.WindStrength;
    case 'guststrength':
      return dashboard.GustStrength;
    case 'windangle':
      return dashboard.WindAngle;
    case 'gustangle':
      return dashboard.GustAngle;
  }
}

/** Shared threshold boundaries for humidity comfort & health tiers (% RH). */
export const HUMIDITY_THRESHOLDS = {
  veryDryMax: 30,
  healthyMin: 40,
  healthyMax: 60,
  humidMax: 70,
} as const;

/** Shared threshold boundaries for indoor CO2 quality tiers (ppm). */
export const CO2_THRESHOLDS = {
  healthyMax: 800,
  goodMax: 1150,
  moderateMax: 1600,
} as const;

/** Qualitative indoor CO2 concentration tier. */
export type Co2Level = 'unknown' | 'excellent' | 'good' | 'moderate' | 'high';

/**
 * Classifies a CO2 reading (ppm) into a severity tier with badge label and colors.
 *
 * @param co2 - CO2 concentration in parts per million.
 * @returns Tier classification, label, and foreground/background badge colors.
 */
export function getCo2QualityBadge(co2?: number): {
  level: Co2Level;
  label: string;
  color: string;
  bg: string;
} {
  if (co2 === undefined) {
    return {
      level: 'unknown',
      label: 'N/A',
      color: '#94a3b8',
      bg: 'rgba(148,163,184,0.15)',
    };
  }
  if (co2 < CO2_THRESHOLDS.healthyMax) {
    return {
      level: 'excellent',
      label: 'Excellent',
      color: '#10b981',
      bg: 'rgba(16,185,129,0.16)',
    };
  }
  if (co2 < CO2_THRESHOLDS.goodMax) {
    return {
      level: 'good',
      label: 'Good',
      color: '#84cc16',
      bg: 'rgba(132,204,22,0.16)',
    };
  }
  if (co2 < CO2_THRESHOLDS.moderateMax) {
    return {
      level: 'moderate',
      label: 'Ventilate',
      color: '#f59e0b',
      bg: 'rgba(245,158,11,0.18)',
    };
  }
  return {
    level: 'high',
    label: 'High CO₂',
    color: '#f43f5e',
    bg: 'rgba(244,63,94,0.2)',
  };
}

/** Qualitative relative humidity comfort and health tier. */
export type HumidityLevel =
  | 'unknown'
  | 'very-dry'
  | 'dry'
  | 'healthy'
  | 'humid'
  | 'very-humid';

/**
 * Classifies a relative humidity reading (%) into a health/comfort tier with label and colors.
 *
 * @param humidity - Relative humidity percentage (`0-100`).
 * @returns Tier classification, label, and foreground/background badge colors.
 */
export function getHumidityQualityBadge(humidity?: number): {
  level: HumidityLevel;
  label: string;
  color: string;
  bg: string;
} {
  if (humidity === undefined || Number.isNaN(humidity)) {
    return {
      level: 'unknown',
      label: 'N/A',
      color: '#94a3b8',
      bg: 'rgba(148,163,184,0.15)',
    };
  }
  if (humidity < HUMIDITY_THRESHOLDS.veryDryMax) {
    return {
      level: 'very-dry',
      label: 'Very Dry',
      color: '#f43f5e',
      bg: 'rgba(244,63,94,0.2)',
    };
  }
  if (humidity < HUMIDITY_THRESHOLDS.healthyMin) {
    return {
      level: 'dry',
      label: 'Dry',
      color: '#f59e0b',
      bg: 'rgba(245,158,11,0.18)',
    };
  }
  if (humidity <= HUMIDITY_THRESHOLDS.healthyMax) {
    return {
      level: 'healthy',
      label: 'Healthy',
      color: '#10b981',
      bg: 'rgba(16,185,129,0.16)',
    };
  }
  if (humidity <= HUMIDITY_THRESHOLDS.humidMax) {
    return {
      level: 'humid',
      label: 'Humid',
      color: '#f59e0b',
      bg: 'rgba(245,158,11,0.18)',
    };
  }
  return {
    level: 'very-humid',
    label: 'Very Humid',
    color: '#f43f5e',
    bg: 'rgba(244,63,94,0.2)',
  };
}

/** Converts a wind azimuth angle in degrees (`0-360`) into a 16-point compass label. */
export function getCompassDirection(angle?: number): string {
  if (angle === undefined || angle < 0) return '';
  const dirs = [
    'N',
    'NNE',
    'NE',
    'ENE',
    'E',
    'ESE',
    'SE',
    'SSE',
    'S',
    'SSW',
    'SW',
    'WSW',
    'W',
    'WNW',
    'NW',
    'NNW',
  ];
  return dirs[Math.round(angle / 22.5) % 16];
}

/** Maps a Netatmo hardware `ModuleType` code to a human-readable English product label. */
export function getModuleTypeLabel(type: ModuleType): string {
  switch (type) {
    case 'NAMain':
      return 'Indoor Base Station';
    case 'NAModule1':
      return 'Outdoor Module';
    case 'NAModule2':
      return 'Smart Anemometer';
    case 'NAModule3':
      return 'Smart Rain Gauge';
    case 'NAModule4':
      return 'Smart Indoor Module';
    case 'NHC':
      return 'Healthy Home Coach';
  }
}

/** Interprets a Netatmo Wi-Fi RSSI value into a signal quality label and indicator color. */
export function getWifiQualityLabel(wifiStatus?: number): {
  label: string;
  color: string;
} {
  if (wifiStatus === undefined) return { label: 'N/A', color: '#94a3b8' };
  // Netatmo official doc: <=56 Good, <=71 Average, >=86 Bad
  if (wifiStatus <= 56) return { label: `Good (${wifiStatus} dB)`, color: '#10b981' };
  if (wifiStatus <= 71) return { label: `Average (${wifiStatus} dB)`, color: '#f59e0b' };
  return { label: `Weak (${wifiStatus} dB)`, color: '#f43f5e' };
}

/** Interprets a Netatmo sub-GHz RF link value into a signal quality label and indicator color. */
export function getRfQualityLabel(rfStatus?: number): {
  label: string;
  color: string;
} {
  if (rfStatus === undefined) return { label: 'N/A', color: '#94a3b8' };
  // Netatmo official doc: <=60 Highest, <=70 High, <=80 Medium, >=90 Low
  if (rfStatus <= 65) return { label: `Strong (${rfStatus} dB)`, color: '#10b981' };
  if (rfStatus <= 78) return { label: `Good (${rfStatus} dB)`, color: '#38bdf8' };
  if (rfStatus <= 86) return { label: `Medium (${rfStatus} dB)`, color: '#f59e0b' };
  return { label: `Low (${rfStatus} dB)`, color: '#f43f5e' };
}
