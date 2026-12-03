/**
 * @module main/weathermapUrl
 * Resolves Netatmo Weathermap deep links (`?stationid=...&zoom=...`) using Netatmo's
 * public Weathermap API so both public and private/demo stations open at the right location.
 */

const WEATHERMAP_ORIGIN = 'https://weathermap.netatmo.com';
const WEATHERMAP_TOKEN_URL = 'https://auth.netatmo.com/weathermap/token';
const PUBLIC_MEASURE_URL = 'https://app.netatmo.net/api/getpublicmeasure';
const PUBLIC_MEASURES_URL = 'https://app.netatmo.net/api/getpublicmeasures';

const MAC_ADDRESS_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const TOKEN_TTL_MS = 10 * 60 * 1000;
const RESOLUTION_TTL_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 3000;

interface CachedToken {
  value: string;
  expiresAt: number;
}

interface CachedResolution {
  stationId: string | null;
  expiresAt: number;
}

let cachedToken: CachedToken | null = null;
const resolutionCache = new Map<string, CachedResolution>();

/** Validates and normalizes a Netatmo station MAC address. */
export function normalizeStationId(raw?: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return MAC_ADDRESS_RE.test(trimmed) ? trimmed : null;
}

/** Validates geographic latitude and longitude coordinates. */
export function normalizeCoords(
  lat?: number,
  lon?: number
): { lat: number; lon: number } | null {
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

/** Clamps the Weathermap zoom level to Netatmo's supported integer range. */
export function normalizeZoom(zoom?: number): number {
  if (typeof zoom !== 'number' || !Number.isFinite(zoom)) return 13;
  return Math.min(14, Math.max(3, Math.round(zoom)));
}

/** Builds a Netatmo Weathermap URL using only query parameters supported by Weathermap. */
export function buildWeathermapUrl(
  stationId: string | null,
  zoom = 13
): string {
  const validId = stationId ? normalizeStationId(stationId) : null;
  if (!validId) {
    return `${WEATHERMAP_ORIGIN}/`;
  }
  const z = normalizeZoom(zoom);
  return `${WEATHERMAP_ORIGIN}/?stationid=${validId}&zoom=${z}`;
}

async function getWeathermapPublicToken(forceRefresh = false): Promise<string | null> {
  const now = Date.now();
  if (!forceRefresh && cachedToken && cachedToken.expiresAt > now) {
    return cachedToken.value;
  }

  try {
    const res = await fetch(WEATHERMAP_TOKEN_URL, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { body?: unknown };
    if (typeof data?.body !== 'string' || !data.body.trim()) {
      return null;
    }
    const token = data.body.trim();
    cachedToken = { value: token, expiresAt: now + TOKEN_TTL_MS };
    return token;
  } catch {
    return null;
  }
}

async function isPublicStation(
  stationId: string,
  token: string
): Promise<{ status: number; isPublic: boolean }> {
  const res = await fetch(PUBLIC_MEASURE_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ device_id: stationId }),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    return { status: res.status, isPublic: false };
  }
  const json = (await res.json()) as { body?: unknown };
  return {
    status: res.status,
    isPublic: Array.isArray(json?.body) && json.body.length > 0,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

async function findNearestPublicStation(
  lat: number,
  lon: number,
  token: string
): Promise<string | null> {
  const searchBoxes = [
    { delta: 0.04, quality: 7 },
    { delta: 0.25, quality: 1 },
  ];
  const cosLat = Math.cos((lat * Math.PI) / 180);

  for (const box of searchBoxes) {
    const params = new URLSearchParams({
      limit: '5',
      divider: '7',
      quality: String(box.quality),
      zoom: '13',
      lat_ne: String(clamp(lat + box.delta, -85, 85)),
      lon_ne: String(clamp(lon + box.delta, -180, 180)),
      lat_sw: String(clamp(lat - box.delta, -85, 85)),
      lon_sw: String(clamp(lon - box.delta, -180, 180)),
      date_end: 'last',
      access_token: token,
    });

    const res = await fetch(`${PUBLIC_MEASURES_URL}?${params.toString()}`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) continue;

    const json = (await res.json()) as {
      body?: Array<{
        _id?: unknown;
        place?: { location?: unknown };
      }>;
    };
    const items = Array.isArray(json?.body) ? json.body : [];

    let bestId: string | null = null;
    let bestDistSq = Infinity;

    for (const item of items) {
      const candidateId =
        typeof item?._id === 'string' ? normalizeStationId(item._id) : null;
      if (!candidateId) continue;

      const loc = item?.place?.location;
      if (!Array.isArray(loc) || loc.length < 2) continue;
      const sLon = Number(loc[0]);
      const sLat = Number(loc[1]);
      if (!normalizeCoords(sLat, sLon)) continue;

      const dLat = sLat - lat;
      const dLon = (sLon - lon) * cosLat;
      const distSq = dLat * dLat + dLon * dLon;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        bestId = candidateId;
      }
    }

    if (bestId) {
      return bestId;
    }
  }

  return null;
}

/**
 * Resolves the best Netatmo Weathermap URL for a station or coordinate pair.
 * If the station is not public on Weathermap (private, NHC, or demo), falls back to
 * the nearest public Weathermap station so the map centers near the station's location.
 */
export async function resolveWeathermapUrl(options: {
  stationId?: string;
  lat?: number;
  lon?: number;
  zoom?: number;
}): Promise<string> {
  const stationId = normalizeStationId(options.stationId);
  const coords = normalizeCoords(options.lat, options.lon);
  const zoom = normalizeZoom(options.zoom);

  if (!stationId && !coords) {
    return buildWeathermapUrl(null, zoom);
  }

  const cacheKey = `${stationId ?? ''}|${
    coords ? `${coords.lat.toFixed(4)},${coords.lon.toFixed(4)}` : ''
  }`;
  const cached = resolutionCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return buildWeathermapUrl(cached.stationId, zoom);
  }

  let token = await getWeathermapPublicToken(false);
  if (!token) {
    return buildWeathermapUrl(stationId, zoom);
  }

  try {
    if (stationId) {
      let check = await isPublicStation(stationId, token);
      if (check.status === 401 || check.status === 403) {
        cachedToken = null;
        token = await getWeathermapPublicToken(true);
        if (!token) {
          return buildWeathermapUrl(stationId, zoom);
        }
        check = await isPublicStation(stationId, token);
      }

      if (check.isPublic) {
        resolutionCache.set(cacheKey, {
          stationId,
          expiresAt: Date.now() + RESOLUTION_TTL_MS,
        });
        return buildWeathermapUrl(stationId, zoom);
      }
    }

    if (coords) {
      const nearestId = await findNearestPublicStation(
        coords.lat,
        coords.lon,
        token
      );
      if (nearestId) {
        resolutionCache.set(cacheKey, {
          stationId: nearestId,
          expiresAt: Date.now() + RESOLUTION_TTL_MS,
        });
        return buildWeathermapUrl(nearestId, zoom);
      }
    }
  } catch {
    return buildWeathermapUrl(stationId, zoom);
  }

  return buildWeathermapUrl(stationId, zoom);
}
