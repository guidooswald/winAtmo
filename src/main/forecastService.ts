/**
 * @module main/forecastService
 * Fetches and caches free 3-day daily weather forecasts from Open-Meteo for station coordinates.
 */
import { DailyForecastItem, StationForecastPayload } from '../renderer/types';
import { debugLogger } from './debugLogger';

const FORECAST_CACHE_TTL_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_CACHE_ENTRIES = 24;
const OPEN_METEO_ATTRIBUTION = 'Weather data by Open-Meteo.com (CC BY 4.0)';

interface ForecastCacheEntry {
  expiresAt: number;
  payload: StationForecastPayload;
}

interface OpenMeteoDailyResponse {
  daily?: {
    time?: string[];
    weather_code?: Array<number | null>;
    temperature_2m_max?: Array<number | null>;
    temperature_2m_min?: Array<number | null>;
    precipitation_probability_max?: Array<number | null>;
    precipitation_sum?: Array<number | null>;
  };
}

const forecastCache = new Map<string, ForecastCacheEntry>();
const inflightRequests = new Map<string, Promise<StationForecastPayload>>();

function getCoordCacheKey(lat: number, lon: number): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}`;
}

function setBoundedCache(key: string, entry: ForecastCacheEntry): void {
  if (forecastCache.size >= MAX_CACHE_ENTRIES && !forecastCache.has(key)) {
    const oldestKey = forecastCache.keys().next().value;
    if (oldestKey !== undefined) {
      forecastCache.delete(oldestKey);
    }
  }
  forecastCache.set(key, entry);
}

/**
 * Fetches and caches a 3-day daily weather forecast from Open-Meteo for the given coordinates.
 *
 * @param lat - Latitude in decimal degrees (`-90` to `90`).
 * @param lon - Longitude in decimal degrees (`-180` to `180`).
 * @param force - Bypass the 30-minute cache and fetch fresh data.
 * @returns Cached or freshly fetched 3-day forecast payload.
 */
export async function getStationForecast(
  lat: number,
  lon: number,
  force = false
): Promise<StationForecastPayload> {
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    lat < -90 ||
    lat > 90 ||
    lon < -180 ||
    lon > 180
  ) {
    return {
      provider: 'open-meteo',
      lat,
      lon,
      fetchedAt: Date.now(),
      days: [],
      attribution: OPEN_METEO_ATTRIBUTION,
      error: 'Invalid station coordinates',
    };
  }

  const key = getCoordCacheKey(lat, lon);
  const now = Date.now();
  const cached = forecastCache.get(key);
  if (!force && cached && cached.expiresAt > now) {
    return cached.payload;
  }

  const inflightKey = force ? `${key}:force` : key;
  const existing = inflightRequests.get(inflightKey);
  if (existing) {
    return existing;
  }

  const task = (async (): Promise<StationForecastPayload> => {
    const startedAt = Date.now();
    const params = new URLSearchParams({
      latitude: lat.toFixed(4),
      longitude: lon.toFixed(4),
      daily:
        'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum',
      timezone: 'auto',
      forecast_days: '3',
    });
    const url = `https://api.open-meteo.com/v1/forecast?${params.toString()}`;

    let status = 0;
    let bytesReceived = 0;
    try {
      const response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'winAtmo/0.6.0',
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      status = response.status;
      const bodyText = await response.text();
      bytesReceived = Buffer.byteLength(bodyText, 'utf8');

      if (!response.ok) {
        throw new Error(`Open-Meteo HTTP ${response.status}`);
      }

      const json = JSON.parse(bodyText) as OpenMeteoDailyResponse;
      const daily = json?.daily;
      const times = Array.isArray(daily?.time) ? daily.time : [];
      const codes = Array.isArray(daily?.weather_code) ? daily.weather_code : [];
      const maxTemps = Array.isArray(daily?.temperature_2m_max)
        ? daily.temperature_2m_max
        : [];
      const minTemps = Array.isArray(daily?.temperature_2m_min)
        ? daily.temperature_2m_min
        : [];
      const precipProbs = Array.isArray(daily?.precipitation_probability_max)
        ? daily.precipitation_probability_max
        : [];
      const precipSums = Array.isArray(daily?.precipitation_sum)
        ? daily.precipitation_sum
        : [];

      const days: DailyForecastItem[] = [];
      const count = Math.min(3, times.length);
      for (let i = 0; i < count; i += 1) {
        const date = times[i];
        const code = codes[i];
        const tempMax = maxTemps[i];
        const tempMin = minTemps[i];
        if (
          typeof date !== 'string' ||
          typeof code !== 'number' ||
          !Number.isFinite(code) ||
          typeof tempMax !== 'number' ||
          !Number.isFinite(tempMax) ||
          typeof tempMin !== 'number' ||
          !Number.isFinite(tempMin)
        ) {
          continue;
        }
        const prob = precipProbs[i];
        const sum = precipSums[i];
        days.push({
          date,
          weatherCode: Math.round(code),
          tempMaxC: tempMax,
          tempMinC: tempMin,
          precipProbability:
            typeof prob === 'number' && Number.isFinite(prob)
              ? Math.round(prob)
              : undefined,
          precipSumMm:
            typeof sum === 'number' && Number.isFinite(sum) ? sum : undefined,
        });
      }

      if (days.length === 0) {
        throw new Error('Open-Meteo returned no valid daily forecast entries');
      }

      const payload: StationForecastPayload = {
        provider: 'open-meteo',
        lat,
        lon,
        fetchedAt: Date.now(),
        days,
        attribution: OPEN_METEO_ATTRIBUTION,
      };
      setBoundedCache(key, {
        expiresAt: Date.now() + FORECAST_CACHE_TTL_MS,
        payload,
      });

      debugLogger.recordApiRequest({
        method: 'GET',
        endpoint: 'open-meteo/forecast',
        baseHost: 'api.open-meteo.com',
        url,
        source: 'weather',
        status,
        ok: true,
        durationMs: Date.now() - startedAt,
        bytesReceived,
        note: `Fetched 3-day forecast (${days.length}d) for ${key}`,
      });

      return payload;
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      debugLogger.recordApiRequest({
        method: 'GET',
        endpoint: 'open-meteo/forecast',
        baseHost: 'api.open-meteo.com',
        url,
        source: 'weather',
        status,
        ok: false,
        durationMs: Date.now() - startedAt,
        bytesReceived,
        error: errorMessage,
        note: `Forecast fetch failed for ${key}`,
      });

      if (cached) {
        return cached.payload;
      }

      return {
        provider: 'open-meteo',
        lat,
        lon,
        fetchedAt: Date.now(),
        days: [],
        attribution: OPEN_METEO_ATTRIBUTION,
        error: errorMessage,
      };
    } finally {
      inflightRequests.delete(inflightKey);
    }
  })();

  inflightRequests.set(inflightKey, task);
  return task;
}
