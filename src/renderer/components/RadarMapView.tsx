/**
 * @module renderer/components/RadarMapView
 * Interactive Leaflet weather map displaying DWD and RainViewer precipitation radar timelines and station pins.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import {
  Check,
  ChevronDown,
  CloudRain,
  Compass,
  Layers,
  LocateFixed,
  Pause,
  Play,
  RefreshCw,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import {
  MetricType,
  RadarFrame,
  RadarMetadataPayload,
  RadarProvider,
  UserSettings,
  WeatherStation,
} from '../types';
import { formatMetricValue } from '../utils/metrics';
import { getThemeDefinition } from '../utils/themes';

/** Props for {@link RadarMapView}. */
interface RadarMapViewProps {
  stations: WeatherStation[];
  settings: UserSettings;
  onOpenInChart?: (moduleId: string, metric: MetricType) => void;
}

type BaseMapMode = 'auto' | 'dark' | 'light' | 'osm-dark' | 'osm' | 'topo';

const BASE_MAP_OPTIONS: Array<{ value: BaseMapMode; label: string }> = [
  { value: 'auto', label: 'Map: Auto (Theme)' },
  { value: 'dark', label: 'Map: Dark Gray' },
  { value: 'light', label: 'Map: Light Gray' },
  { value: 'osm-dark', label: 'Map: OSM Dark' },
  { value: 'osm', label: 'Map: OpenStreetMap' },
  { value: 'topo', label: 'Map: OpenTopoMap' },
];

// DWD DE1200 1x1km composite footprint (Germany & Central European border regions)
const DWD_BOUNDS = {
  minLat: 45.65,
  maxLat: 55.90,
  minLon: 1.45,
  maxLon: 18.75,
};

/** Returns true when geographic coordinates lie within the DWD Central European radar footprint. */
function isInsideDwdBounds(lat: number, lon: number): boolean {
  return (
    lat >= DWD_BOUNDS.minLat &&
    lat <= DWD_BOUNDS.maxLat &&
    lon >= DWD_BOUNDS.minLon &&
    lon <= DWD_BOUNDS.maxLon
  );
}

/** Escapes HTML special characters before interpolating station labels into Leaflet popup markup. */
function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Extracts valid `[lat, lon]` coordinates from a station's GeoJSON `[lon, lat]` place tuple. */
function getStationCoordinates(station?: WeatherStation): [number, number] | null {
  const loc = station?.place?.location;
  if (!Array.isArray(loc) || loc.length < 2) return null;
  const lon = Number(loc[0]);
  const lat = Number(loc[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return [lat, lon];
}

/** Formats a radar frame timestamp into a relative offset badge (`NOW`, `-20m`, `+1h Forecast`). */
function formatFrameOffset(timestampSec: number): {
  label: string;
  tone: 'past' | 'now' | 'forecast';
} {
  const diffMin = Math.round((timestampSec - Date.now() / 1000) / 60);
  if (Math.abs(diffMin) <= 3) {
    return { label: 'NOW', tone: 'now' };
  }
  const absMin = Math.abs(diffMin);
  const h = Math.floor(absMin / 60);
  const m = absMin % 60;
  const duration = h > 0 ? `${h}h${m > 0 ? ` ${m}m` : ''}` : `${m}m`;
  if (diffMin > 0) {
    return { label: `+${duration} Forecast`, tone: 'forecast' };
  }
  return { label: `-${duration}`, tone: 'past' };
}

/** Resolves tile URL template, attribution, and CSS filter options for the chosen base map style. */
function getBaseTileConfig(mode: BaseMapMode, themeId: string): {
  url: string;
  labelsUrl?: string;
  attribution: string;
  maxZoom: number;
  darkOsmFilter?: boolean;
} {
  const isLightTheme = getThemeDefinition(themeId).mode === 'light';
  const resolvedMode =
    mode === 'auto' ? (isLightTheme ? 'light' : 'dark') : mode;

  if (resolvedMode === 'osm' || resolvedMode === 'osm-dark') {
    return {
      url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      attribution: '&copy; OpenStreetMap contributors',
      maxZoom: 19,
      darkOsmFilter: resolvedMode === 'osm-dark',
    };
  }

  if (resolvedMode === 'topo') {
    return {
      url: 'https://tile.opentopomap.org/{z}/{x}/{y}.png',
      attribution: '&copy; OpenStreetMap contributors &copy; OpenTopoMap (CC-BY-SA)',
      maxZoom: 17,
    };
  }

  if (resolvedMode === 'dark') {
    return {
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
      labelsUrl:
        'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
      attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
      maxZoom: 16,
    };
  }

  return {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    labelsUrl:
      'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Tiles &copy; Esri &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors',
    maxZoom: 16,
  };
}

const DWD_PREFETCH_STEPS = 12;
const DWD_LATLNG_BOUNDS = L.latLngBounds(
  [DWD_BOUNDS.minLat, DWD_BOUNDS.minLon],
  [DWD_BOUNDS.maxLat, DWD_BOUNDS.maxLon]
);

/** Produces a stable frame cache key combining provider and ISO timestamp. */
function getRadarFrameKey(provider: RadarProvider, frame: RadarFrame): string {
  return `${provider}:${frame.isoTime}`;
}

/** Rewrites an external tile URL to route through the local main-process tile cache proxy when available. */
function toProxyTileUrl(
  rawUrl: string,
  cacheProxyUrl?: string,
  cacheProxyToken?: string
): string {
  if (!cacheProxyUrl) return rawUrl;
  if (rawUrl.startsWith(cacheProxyUrl)) return rawUrl;
  if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
    const tokenPart = cacheProxyToken
      ? `token=${encodeURIComponent(cacheProxyToken)}&`
      : '';
    return `${cacheProxyUrl}/tile?${tokenPart}u=${encodeURIComponent(rawUrl)}`;
  }
  return rawUrl;
}

let activeCacheProxyUrl: string | undefined;
let activeCacheProxyToken: string | undefined;

const ProxiedTileLayer = L.TileLayer.extend({
  getTileUrl(coords: L.Coords): string {
    const raw = L.TileLayer.prototype.getTileUrl.call(this, coords);
    return toProxyTileUrl(raw, activeCacheProxyUrl, activeCacheProxyToken);
  },
});

const ProxiedWmsTileLayer = L.TileLayer.WMS.extend({
  getTileUrl(coords: L.Coords): string {
    const raw = L.TileLayer.WMS.prototype.getTileUrl.call(this, coords);
    return toProxyTileUrl(raw, activeCacheProxyUrl, activeCacheProxyToken);
  },
});

/** Instantiates a Leaflet `TileLayer` that routes XYZ tile requests through the local cache proxy. */
function createProxiedTileLayer(
  urlTemplate: string,
  options: L.TileLayerOptions
): L.TileLayer {
  return new (ProxiedTileLayer as any)(urlTemplate, options);
}

/** Instantiates a Leaflet `TileLayer.WMS` that routes WMS requests through the local cache proxy. */
function createProxiedWmsLayer(
  baseUrl: string,
  options: L.WMSOptions & Record<string, unknown>
): L.TileLayer.WMS {
  return new (ProxiedWmsTileLayer as any)(baseUrl, options);
}

/** Enumerates XYZ tile coordinates visible in the current map viewport at the clamped native zoom level. */
function getVisibleTileCoords(
  map: L.Map,
  maxNativeZoom: number,
  tileSize = 256,
  restrictBounds?: L.LatLngBounds
): L.Coords[] {
  const size = map.getSize();
  if (!size || size.x <= 0 || size.y <= 0) return [];
  const bounds = map.getPixelBounds();
  if (!bounds?.min || !bounds?.max) return [];

  const tileZoom = Math.max(0, Math.min(Math.round(map.getZoom()), maxNativeZoom));
  const scale = Math.pow(2, tileZoom - map.getZoom());
  const minX = Math.floor((bounds.min.x * scale) / tileSize);
  const maxX = Math.ceil((bounds.max.x * scale) / tileSize) - 1;
  const minY = Math.floor((bounds.min.y * scale) / tileSize);
  const maxY = Math.ceil((bounds.max.y * scale) / tileSize) - 1;
  const maxIndex = Math.max(1, Math.floor((256 * Math.pow(2, tileZoom)) / tileSize));

  const coords: L.Coords[] = [];
  const seenCoords = new Set<string>();
  for (let y = minY; y <= maxY; y++) {
    if (y < 0 || y >= maxIndex) continue;
    for (let x = minX; x <= maxX; x++) {
      const wrappedX = ((x % maxIndex) + maxIndex) % maxIndex;
      const coordKey = `${tileZoom}/${wrappedX}/${y}`;
      if (seenCoords.has(coordKey)) continue;
      if (restrictBounds) {
        const nw = map.unproject(L.point(x * tileSize, y * tileSize), tileZoom);
        const se = map.unproject(
          L.point((x + 1) * tileSize, (y + 1) * tileSize),
          tileZoom
        );
        if (!restrictBounds.overlaps(L.latLngBounds(se, nw))) {
          continue;
        }
      }
      seenCoords.add(coordKey);
      const c = new L.Point(wrappedX, y) as L.Coords;
      c.z = tileZoom;
      coords.push(c);
    }
  }
  return coords;
}

/** Computes all raw upstream tile URLs needed to prefetch the current viewport for a radar frame. */
function getRawFrameTileUrls(
  map: L.Map,
  meta: RadarMetadataPayload,
  frame: RadarFrame
): string[] {
  if (frame.imageUrl) {
    return [frame.imageUrl];
  }

  const maxNative = meta.maxNativeZoom || (meta.provider === 'dwd' ? 12 : 7);
  const tileSizePx = meta.provider === 'dwd' ? 512 : 256;
  const restrictBounds = meta.provider === 'dwd' ? DWD_LATLNG_BOUNDS : undefined;
  const coords = getVisibleTileCoords(map, maxNative, tileSizePx, restrictBounds);
  if (coords.length === 0) return [];

  const layerName = frame.wmsLayer || meta.wmsLayer;
  if (meta.provider === 'dwd' && meta.wmsUrl && layerName) {
    const crs = map.options.crs || L.CRS.EPSG3857;
    const tileSize = L.point(tileSizePx, tileSizePx);
    const scratchWms = L.tileLayer.wms(meta.wmsUrl, {
      layers: layerName,
      format: 'image/png',
      transparent: true,
      version: '1.3.0',
      tileSize: tileSizePx,
      TIME: frame.isoTime,
    } as L.WMSOptions & { TIME: string });
    const wmsParams: Record<string, unknown> = {
      ...(scratchWms as any).wmsParams,
      crs: crs.code,
    };
    const paramStr = L.Util.getParamString(wmsParams, meta.wmsUrl, false);

    return coords.map((c) => {
      const nwPoint = c.scaleBy(tileSize);
      const sePoint = nwPoint.add(tileSize);
      const nw = map.unproject(nwPoint, c.z);
      const se = map.unproject(sePoint, c.z);
      const bounds = L.bounds(crs.project(nw), crs.project(se));
      const min = bounds.min!;
      const max = bounds.max!;
      const bbox = (
        crs === L.CRS.EPSG4326
          ? [min.y, min.x, max.y, max.x]
          : [min.x, min.y, max.x, max.y]
      ).join(',');
      return `${meta.wmsUrl}${paramStr}&bbox=${bbox}`;
    });
  }

  if (meta.provider === 'rainviewer' && meta.host && frame.tilePath) {
    return coords.map(
      (c) =>
        `${meta.host}${frame.tilePath}/256/${c.z}/${c.x}/${c.y}/2/1_1.png`
    );
  }

  return [];
}

/** Builds an outward-expanding list of adjacent frame indices for seamless radar animation preloading. */
function buildSurroundingIndices(
  total: number,
  centerIndex: number,
  maxSteps: number
): number[] {
  if (total <= 0) return [];
  const seen = new Set<number>([centerIndex]);
  const order: number[] = [];
  for (let step = 1; step <= maxSteps; step++) {
    const forward = centerIndex + step;
    if (forward >= 0 && forward < total && !seen.has(forward)) {
      seen.add(forward);
      order.push(forward);
    }
    const past = centerIndex - step;
    if (past >= 0 && past < total && !seen.has(past)) {
      seen.add(past);
      order.push(past);
    }
  }
  return order;
}

/** Interactive precipitation radar map with animated playback, frame preloading, and station overlays. */
export const RadarMapView: React.FC<RadarMapViewProps> = ({
  stations,
  settings,
  onOpenInChart,
}) => {
  const primaryStation = stations[0];
  const primaryCoords = useMemo(
    () => getStationCoordinates(primaryStation),
    [primaryStation]
  );

  const [provider, setProvider] = useState<RadarProvider>(() => {
    try {
      const saved = localStorage.getItem('winatmo_radar_provider_v2');
      if (saved === 'dwd' || saved === 'rainviewer') {
        return saved;
      }
    } catch {}
    return 'rainviewer';
  });
  const [baseMapMode, setBaseMapMode] = useState<BaseMapMode>(() => {
    try {
      const saved = localStorage.getItem('winatmo_radar_basemap_v2');
      if (
        saved === 'auto' ||
        saved === 'dark' ||
        saved === 'light' ||
        saved === 'osm-dark' ||
        saved === 'osm' ||
        saved === 'topo'
      ) {
        return saved;
      }
    } catch {}
    return 'topo';
  });
  const [baseMapMenuOpen, setBaseMapMenuOpen] = useState(false);
  const baseMapMenuRef = useRef<HTMLDivElement | null>(null);
  const [opacity, setOpacity] = useState<number>(() => {
    try {
      const raw = Number(localStorage.getItem('winatmo_radar_opacity'));
      if (Number.isFinite(raw) && raw >= 0.2 && raw <= 1) return raw;
    } catch {}
    return 0.72;
  });

  const [metadata, setMetadata] = useState<RadarMetadataPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [frameIndex, setFrameIndex] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [mapCenter, setMapCenter] = useState<[number, number]>(
    primaryCoords || [50.1109, 8.6821]
  );
  const [downloadedKeys, setDownloadedKeys] = useState<Record<string, true>>({});
  const [prefetchingKey, setPrefetchingKey] = useState<string | null>(null);
  const [frameReadySeq, setFrameReadySeq] = useState<number>(0);

  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<L.Map | null>(null);
  const baseLayerRef = useRef<L.TileLayer | null>(null);
  const refLabelsLayerRef = useRef<L.TileLayer | null>(null);
  const radarLayerRef = useRef<L.TileLayer | L.TileLayer.WMS | L.ImageOverlay | null>(
    null
  );
  const pendingRadarLayerRef = useRef<
    L.TileLayer | L.TileLayer.WMS | L.ImageOverlay | null
  >(null);
  const activeLayerHadErrorRef = useRef<boolean>(false);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);
  const cacheProxyUrlRef = useRef<string | undefined>(undefined);
  const cacheProxyTokenRef = useRef<string | undefined>(undefined);
  const metadataRef = useRef<RadarMetadataPayload | null>(null);
  const activeFrameRef = useRef<{ frame: RadarFrame; idx: number } | null>(null);
  const abortPrefetchRef = useRef<AbortController | null>(null);
  const prefetchDoneKeyRef = useRef<string>('');
  const viewportPrefetchTimerRef = useRef<number | null>(null);
  const timelineTrackRef = useRef<HTMLDivElement | null>(null);
  const isScrubbingRef = useRef<boolean>(false);

  const refreshDownloadedStatus = useCallback(
    async (meta: RadarMetadataPayload | null) => {
      const map = mapRef.current;
      if (
        !map ||
        !meta ||
        meta.frames.length === 0 ||
        typeof window.winatmo?.checkCachedRadarUrls !== 'function'
      ) {
        return;
      }
      const frameUrlPairs = meta.frames.map((frame) => ({
        key: getRadarFrameKey(meta.provider, frame),
        urls: getRawFrameTileUrls(map, meta, frame),
      }));
      const uniqueUrls = Array.from(
        new Set(frameUrlPairs.flatMap((pair) => pair.urls))
      );
      if (uniqueUrls.length === 0) return;

      try {
        const cachedList = await window.winatmo.checkCachedRadarUrls(uniqueUrls);
        const cachedSet = new Set(cachedList);
        const prefix = `${meta.provider}:`;
        setDownloadedKeys((prev) => {
          const next: Record<string, true> = {};
          // Preserve cached flags for the inactive provider
          for (const [k, v] of Object.entries(prev)) {
            if (!k.startsWith(prefix)) {
              next[k] = v;
            }
          }
          for (const pair of frameUrlPairs) {
            if (pair.urls.length > 0 && pair.urls.every((u) => cachedSet.has(u))) {
              next[pair.key] = true;
            }
          }
          const prevKeys = Object.keys(prev);
          const nextKeys = Object.keys(next);
          if (
            prevKeys.length === nextKeys.length &&
            nextKeys.every((k) => prev[k] === next[k])
          ) {
            return prev;
          }
          return next;
        });
      } catch {
        // Ignore transient cache check failures
      }
    },
    []
  );

  const loadSeqRef = useRef<number>(0);

  const loadMetadata = useCallback(
    async (targetProvider: RadarProvider, force = false) => {
      if (typeof window.winatmo?.getRadarMetadata !== 'function') {
        setErrorMsg(
          'Restart Electron (npm run dev) to enable the Rain Radar map backend.'
        );
        setLoading(false);
        return;
      }
      const seq = ++loadSeqRef.current;
      abortPrefetchRef.current?.abort();
      prefetchDoneKeyRef.current = '';
      setPrefetchingKey(null);
      setLoading(true);
      setErrorMsg(null);
      setMetadata((prev) =>
        prev && prev.provider !== targetProvider
          ? {
              ...prev,
              provider: targetProvider,
              frames: [],
              defaultFrameIndex: 0,
              coverageNote:
                targetProvider === 'dwd'
                  ? 'Loading DWD radar composite & forecast timestamps...'
                  : 'Loading RainViewer Europe radar timestamps...',
              error: undefined,
            }
          : prev
      );
      try {
        const res = await window.winatmo.getRadarMetadata({
          provider: targetProvider,
          force,
        });
        if (seq !== loadSeqRef.current) return;
        activeCacheProxyUrl = res.cacheProxyUrl;
        activeCacheProxyToken = res.cacheProxyToken;
        cacheProxyUrlRef.current = res.cacheProxyUrl;
        cacheProxyTokenRef.current = res.cacheProxyToken;
        metadataRef.current = res;
        setMetadata(res);
        if (res.error) {
          setErrorMsg(res.error);
        }
        if (res.frames.length > 0) {
          setFrameIndex(
            Math.max(0, Math.min(res.frames.length - 1, res.defaultFrameIndex))
          );
        } else {
          setFrameIndex(0);
        }
        void refreshDownloadedStatus(res);
      } catch (err: any) {
        if (seq !== loadSeqRef.current) return;
        setErrorMsg(err?.message || 'Failed to load radar frames.');
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [refreshDownloadedStatus]
  );

  useEffect(() => {
    setIsPlaying(false);
    void loadMetadata(provider, false);
    try {
      localStorage.setItem('winatmo_radar_provider_v2', provider);
    } catch {}
  }, [provider, loadMetadata]);

  useEffect(() => {
    try {
      localStorage.setItem('winatmo_radar_basemap_v2', baseMapMode);
    } catch {}
  }, [baseMapMode]);

  useEffect(() => {
    if (!baseMapMenuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (
        baseMapMenuRef.current &&
        !baseMapMenuRef.current.contains(event.target as Node)
      ) {
        setBaseMapMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setBaseMapMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [baseMapMenuOpen]);

  useEffect(() => {
    try {
      localStorage.setItem('winatmo_radar_opacity', String(opacity));
    } catch {}
  }, [opacity]);

  const isPlayingRef = useRef<boolean>(isPlaying);
  isPlayingRef.current = isPlaying;

  const opacityRef = useRef<number>(opacity);
  opacityRef.current = opacity;

  const prefetchFramesForMeta = useCallback(
    async (
      meta: RadarMetadataPayload,
      indices: number[],
      signal: AbortSignal
    ) => {
      const map = mapRef.current;
      const proxyBase = meta.cacheProxyUrl || cacheProxyUrlRef.current;
      const proxyToken = meta.cacheProxyToken || cacheProxyTokenRef.current;
      if (!map || !proxyBase || indices.length === 0) return;

      for (const idx of indices) {
        if (signal.aborted) return;
        const frame = meta.frames[idx];
        if (!frame) continue;
        const key = getRadarFrameKey(meta.provider, frame);
        const rawUrls = getRawFrameTileUrls(map, meta, frame);
        if (rawUrls.length === 0) continue;

        let missingUrls = rawUrls;
        if (typeof window.winatmo?.checkCachedRadarUrls === 'function') {
          try {
            const already = await window.winatmo.checkCachedRadarUrls(rawUrls);
            const alreadySet = new Set(already);
            if (rawUrls.every((u) => alreadySet.has(u))) {
              setDownloadedKeys((prev) =>
                prev[key] ? prev : { ...prev, [key]: true }
              );
              continue;
            }
            missingUrls = rawUrls.filter((u) => !alreadySet.has(u));
          } catch {
            // Proceed to fetch via local proxy cache
          }
        }

        if (signal.aborted) return;
        if (meta.provider === metadataRef.current?.provider) {
          setPrefetchingKey(key);
        }

        let nextCursor = 0;
        let allSucceeded = true;
        const workerCount =
          meta.provider === 'dwd'
            ? Math.min(4, missingUrls.length)
            : Math.min(2, missingUrls.length);
        const workers = Array.from({ length: workerCount }, async () => {
          while (!signal.aborted) {
            const i = nextCursor++;
            if (i >= missingUrls.length) break;
            const url = missingUrls[i];
            try {
              const resp = await fetch(
                toProxyTileUrl(url, proxyBase, proxyToken),
                { signal }
              );
              if (!resp.ok) {
                allSucceeded = false;
              }
            } catch {
              allSucceeded = false;
            }
          }
        });

        await Promise.all(workers);

        if (signal.aborted) return;
        if (allSucceeded) {
          setDownloadedKeys((prev) =>
            prev[key] ? prev : { ...prev, [key]: true }
          );
        }
      }
    },
    []
  );

  const handleActiveFrameLoaded = useCallback(
    async (
      meta: RadarMetadataPayload,
      loadedFrame: RadarFrame,
      loadedIdx: number,
      hadError = false
    ) => {
      const map = mapRef.current;
      if (!map) return;

      const loadedKey = getRadarFrameKey(meta.provider, loadedFrame);
      if (!hadError) {
        setDownloadedKeys((prev) =>
          prev[loadedKey] ? prev : { ...prev, [loadedKey]: true }
        );
      }
      void refreshDownloadedStatus(meta);

      if (isPlayingRef.current) return;

      const center = map.getCenter();
      const queueKey = `${meta.provider}:${meta.fetchedAt}:${loadedIdx}:${Math.round(
        map.getZoom()
      )}:${center.lat.toFixed(2)},${center.lng.toFixed(2)}`;
      if (prefetchDoneKeyRef.current === queueKey) return;

      abortPrefetchRef.current?.abort();
      const controller = new AbortController();
      abortPrefetchRef.current = controller;
      prefetchDoneKeyRef.current = queueKey;

      const surrounding =
        meta.provider === 'dwd'
          ? buildSurroundingIndices(
              meta.frames.length,
              loadedIdx,
              meta.frames.length
            )
          : buildSurroundingIndices(
              meta.frames.length,
              loadedIdx,
              meta.frames.length
            );

      try {
        await prefetchFramesForMeta(meta, surrounding, controller.signal);
      } finally {
        if (abortPrefetchRef.current === controller) {
          setPrefetchingKey(null);
        }
      }
    },
    [prefetchFramesForMeta, refreshDownloadedStatus]
  );

  // Initialize Leaflet Map instance once on mount
  useEffect(() => {
    const el = mapContainerRef.current;
    if (!el || mapRef.current) return;

    let isDisposed = false;
    const initialCenter: [number, number] = primaryCoords || [50.1109, 8.6821];
    const initialZoom = primaryCoords ? 9 : 7;

    const map = L.map(el, {
      center: initialCenter,
      zoom: initialZoom,
      zoomControl: true,
      attributionControl: true,
      minZoom: 3,
      maxZoom: 16,
    });

    const markersGroup = L.layerGroup().addTo(map);
    const radarPane = map.createPane('radarPane');
    radarPane.style.zIndex = '350';
    radarPane.style.pointerEvents = 'none';
    const labelsPane = map.createPane('labelsOverlayPane');
    labelsPane.style.zIndex = '375';
    labelsPane.style.pointerEvents = 'none';
    mapRef.current = map;
    markersLayerRef.current = markersGroup;

    map.on('movestart zoomstart', () => {
      if (isDisposed) return;
      abortPrefetchRef.current?.abort();
      prefetchDoneKeyRef.current = '';
      if (viewportPrefetchTimerRef.current !== null) {
        window.clearTimeout(viewportPrefetchTimerRef.current);
        viewportPrefetchTimerRef.current = null;
      }
      setPrefetchingKey(null);
    });

    map.on('moveend', () => {
      if (isDisposed || !mapRef.current) return;
      const c = map.getCenter();
      setMapCenter([c.lat, c.lng]);
      prefetchDoneKeyRef.current = '';
      void refreshDownloadedStatus(metadataRef.current);

      if (viewportPrefetchTimerRef.current !== null) {
        window.clearTimeout(viewportPrefetchTimerRef.current);
      }
      viewportPrefetchTimerRef.current = window.setTimeout(() => {
        viewportPrefetchTimerRef.current = null;
        if (isDisposed || !mapRef.current) return;
        const meta = metadataRef.current;
        const cur = activeFrameRef.current;
        if (meta && cur && !isPlayingRef.current) {
          void handleActiveFrameLoaded(
            meta,
            cur.frame,
            cur.idx,
            activeLayerHadErrorRef.current
          );
        }
      }, 180);
    });

    map.on('zoomend', () => {
      if (isDisposed || !mapRef.current) return;
      const curLayer = radarLayerRef.current;
      if (
        curLayer &&
        !(curLayer instanceof L.ImageOverlay) &&
        activeLayerHadErrorRef.current
      ) {
        activeLayerHadErrorRef.current = false;
        (curLayer as L.TileLayer).redraw();
      }
    });

    const ro = new ResizeObserver(() => {
      if (isDisposed || !mapRef.current) return;
      try {
        map.invalidateSize({ animate: false });
      } catch {}
    });
    ro.observe(el);

    return () => {
      isDisposed = true;
      abortPrefetchRef.current?.abort();
      if (viewportPrefetchTimerRef.current !== null) {
        window.clearTimeout(viewportPrefetchTimerRef.current);
        viewportPrefetchTimerRef.current = null;
      }
      ro.disconnect();
      try {
        map.remove();
      } catch {}
      mapRef.current = null;
      baseLayerRef.current = null;
      refLabelsLayerRef.current = null;
      radarLayerRef.current = null;
      pendingRadarLayerRef.current = null;
      markersLayerRef.current = null;
    };
  }, [refreshDownloadedStatus, handleActiveFrameLoaded]);

  const baseTileConfig = useMemo(
    () => getBaseTileConfig(baseMapMode, settings?.theme || 'fluent-dark'),
    [baseMapMode, settings?.theme]
  );

  const cacheProxyUrl = metadata?.cacheProxyUrl;

  // Sync Base Map Layer with app theme or explicit user selection (routed via 24h proxy cache)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!cacheProxyUrl && loading) return;

    try {
      if (baseLayerRef.current) {
        if (map.hasLayer(baseLayerRef.current)) {
          map.removeLayer(baseLayerRef.current);
        }
        baseLayerRef.current = null;
      }
      if (refLabelsLayerRef.current) {
        if (map.hasLayer(refLabelsLayerRef.current)) {
          map.removeLayer(refLabelsLayerRef.current);
        }
        refLabelsLayerRef.current = null;
      }

      const layer = createProxiedTileLayer(baseTileConfig.url, {
        attribution: baseTileConfig.attribution,
        maxZoom: 19,
        maxNativeZoom: baseTileConfig.maxZoom,
        zIndex: 1,
        keepBuffer: 2,
        updateWhenIdle: true,
        updateWhenZooming: false,
      });
      layer.addTo(map);
      baseLayerRef.current = layer;

      if (baseTileConfig.labelsUrl) {
        const labels = createProxiedTileLayer(baseTileConfig.labelsUrl, {
          pane: 'labelsOverlayPane',
          maxZoom: 19,
          maxNativeZoom: baseTileConfig.maxZoom,
          keepBuffer: 2,
          updateWhenIdle: true,
          updateWhenZooming: false,
        });
        labels.addTo(map);
        refLabelsLayerRef.current = labels;
      }
    } catch (err: any) {
      console.warn('[RadarMapView] Failed to switch base map layer:', err);
      setErrorMsg(err?.message || 'Failed to switch map theme.');
    }
  }, [baseTileConfig, cacheProxyUrl, loading]);

  // Update Radar Overlay Layer cleanly when metadata or frameIndex changes
  const clampedFrameIndex =
    metadata && metadata.frames.length > 0
      ? Math.min(frameIndex, metadata.frames.length - 1)
      : 0;
  const activeFrame =
    metadata && metadata.frames.length > 0
      ? metadata.frames[clampedFrameIndex]
      : null;

  activeFrameRef.current = activeFrame
    ? { frame: activeFrame, idx: clampedFrameIndex }
    : null;

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !metadata || !activeFrame) {
      if (map && pendingRadarLayerRef.current) {
        map.removeLayer(pendingRadarLayerRef.current);
        pendingRadarLayerRef.current = null;
      }
      if (map && radarLayerRef.current) {
        map.removeLayer(radarLayerRef.current);
        radarLayerRef.current = null;
      }
      return;
    }

    let cancelled = false;
    let swapped = false;
    let hadError = false;
    let safetyTimer: number | null = null;
    let incomingLayer: L.TileLayer | L.TileLayer.WMS | L.ImageOverlay | null = null;

    if (pendingRadarLayerRef.current) {
      try {
        map.removeLayer(pendingRadarLayerRef.current);
      } catch {}
      pendingRadarLayerRef.current = null;
    }

    const finalizeSwap = () => {
      if (cancelled || swapped || !incomingLayer) return;
      swapped = true;
      if (safetyTimer !== null) {
        window.clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      try {
        incomingLayer.setOpacity(opacityRef.current);
      } catch {}
      const prevLayer = radarLayerRef.current;
      if (prevLayer && prevLayer !== incomingLayer) {
        try {
          if (map.hasLayer(prevLayer)) {
            map.removeLayer(prevLayer);
          }
        } catch {}
      }
      radarLayerRef.current = incomingLayer;
      pendingRadarLayerRef.current = null;
      activeLayerHadErrorRef.current = hadError;
      setFrameReadySeq((s) => s + 1);
      void handleActiveFrameLoaded(metadata, activeFrame, clampedFrameIndex, hadError);
    };

    const onLayerLoad = () => {
      finalizeSwap();
    };
    const onLayerError = () => {
      hadError = true;
    };

    if (activeFrame.imageUrl) {
      const overlayUrl = toProxyTileUrl(
        activeFrame.imageUrl,
        metadata.cacheProxyUrl,
        metadata.cacheProxyToken
      );
      const bounds = metadata.overlayBounds
        ? L.latLngBounds(metadata.overlayBounds[0], metadata.overlayBounds[1])
        : DWD_LATLNG_BOUNDS;
      const overlay = L.imageOverlay(overlayUrl, bounds, {
        pane: 'radarPane',
        opacity: 0,
        zIndex: 10,
        attribution: metadata.attribution,
      });
      incomingLayer = overlay;
      pendingRadarLayerRef.current = overlay;
      overlay.on('load', onLayerLoad);
      overlay.on('error', () => {
        hadError = true;
        finalizeSwap();
      });
      overlay.addTo(map);
      safetyTimer = window.setTimeout(finalizeSwap, 4000);
    } else if (
      metadata.provider === 'dwd' &&
      metadata.wmsUrl &&
      (activeFrame.wmsLayer || metadata.wmsLayer)
    ) {
      const activeWmsLayer = activeFrame.wmsLayer || metadata.wmsLayer!;
      const wms = createProxiedWmsLayer(metadata.wmsUrl, {
        layers: activeWmsLayer,
        format: 'image/png',
        transparent: true,
        version: '1.3.0',
        tileSize: 512,
        keepBuffer: 2,
        updateWhenIdle: false,
        updateWhenZooming: false,
        bounds: DWD_LATLNG_BOUNDS,
        pane: 'radarPane',
        opacity: 0,
        zIndex: 10,
        attribution: metadata.attribution,
        TIME: activeFrame.isoTime,
      });
      incomingLayer = wms;
      pendingRadarLayerRef.current = wms;
      wms.on('load', onLayerLoad);
      wms.on('tileerror', onLayerError);
      wms.addTo(map);
      safetyTimer = window.setTimeout(finalizeSwap, 4500);
    } else if (
      metadata.provider === 'rainviewer' &&
      metadata.host &&
      activeFrame.tilePath
    ) {
      const tileUrl = `${metadata.host}${activeFrame.tilePath}/256/{z}/{x}/{y}/2/1_1.png`;
      const tl = createProxiedTileLayer(tileUrl, {
        tileSize: 256,
        maxNativeZoom: metadata.maxNativeZoom || 7,
        maxZoom: 16,
        keepBuffer: 2,
        updateWhenIdle: false,
        updateWhenZooming: false,
        pane: 'radarPane',
        opacity: 0,
        zIndex: 10,
        attribution: metadata.attribution,
      });
      incomingLayer = tl;
      pendingRadarLayerRef.current = tl;
      tl.on('load', onLayerLoad);
      tl.on('tileerror', onLayerError);
      tl.addTo(map);
      if (!(tl as any)._loading) {
        finalizeSwap();
      } else {
        safetyTimer = window.setTimeout(finalizeSwap, 3500);
      }
    }

    return () => {
      cancelled = true;
      if (safetyTimer !== null) {
        window.clearTimeout(safetyTimer);
      }
      if (incomingLayer) {
        incomingLayer.off('load', onLayerLoad);
        incomingLayer.off('error');
        incomingLayer.off('tileerror', onLayerError);
        if (!swapped && map.hasLayer(incomingLayer)) {
          try {
            map.removeLayer(incomingLayer);
          } catch {}
        }
      }
      if (pendingRadarLayerRef.current === incomingLayer) {
        pendingRadarLayerRef.current = null;
      }
    };
  }, [metadata, activeFrame, clampedFrameIndex, handleActiveFrameLoaded]);

  useEffect(() => {
    if (radarLayerRef.current) {
      radarLayerRef.current.setOpacity(opacity);
    }
  }, [opacity]);

  // Plot Weather Station Pins with live readings
  useEffect(() => {
    const group = markersLayerRef.current;
    if (!group) return;
    group.clearLayers();

    for (const st of stations) {
      const coords = getStationCoordinates(st);
      if (!coords) continue;

      const outdoor =
        st.modules.find((m) => m.type === 'NAModule1') ||
        st.modules.find((m) => m.type === 'NAMain') ||
        st.modules[0];
      const mainMod = st.modules.find((m) => m.type === 'NAMain') || st.modules[0];
      const rainMod = st.modules.find((m) => m.type === 'NAModule3');
      const windMod = st.modules.find((m) => m.type === 'NAModule2');

      const tempRaw = outdoor?.dashboard?.Temperature ?? mainMod?.dashboard?.Temperature;
      const tempLabel =
        tempRaw !== undefined
          ? formatMetricValue(tempRaw, 'temperature', settings)
          : '--';
      const rainNow = rainMod?.dashboard?.Rain;
      const isRaining = rainNow !== undefined && rainNow > 0;
      const rainLabel =
        rainNow !== undefined ? formatMetricValue(rainNow, 'rain', settings) : null;

      const badgeHtml = `
        <div class="radar-station-badge ${isRaining ? 'is-raining' : ''}">
          <span class="radar-pin-dot"></span>
          <span class="radar-pin-name">${escapeHtml(st.stationName)}</span>
          <span class="radar-pin-temp">${escapeHtml(tempLabel)}</span>
          ${
            isRaining && rainLabel
              ? `<span class="radar-pin-rain">${escapeHtml(rainLabel)}</span>`
              : ''
          }
        </div>
      `;

      const icon = L.divIcon({
        className: 'radar-station-divicon',
        html: badgeHtml,
        iconSize: undefined,
        iconAnchor: [16, 16],
      });

      const popupLines: string[] = [];
      popupLines.push(
        `<div class="radar-popup-title">${escapeHtml(st.stationName)}${
          st.place?.city ? ` <span>• ${escapeHtml(st.place.city)}</span>` : ''
        }</div>`
      );
      if (tempRaw !== undefined) {
        popupLines.push(
          `<div class="radar-popup-row"><span>Temperature</span><strong>${escapeHtml(
            formatMetricValue(tempRaw, 'temperature', settings)
          )}</strong></div>`
        );
      }
      const hum = outdoor?.dashboard?.Humidity ?? mainMod?.dashboard?.Humidity;
      if (hum !== undefined) {
        popupLines.push(
          `<div class="radar-popup-row"><span>Humidity</span><strong>${escapeHtml(
            formatMetricValue(hum, 'humidity', settings)
          )}</strong></div>`
        );
      }
      if (rainMod?.dashboard) {
        if (rainMod.dashboard.Rain !== undefined) {
          popupLines.push(
            `<div class="radar-popup-row"><span>Rain Intensity</span><strong>${escapeHtml(
              formatMetricValue(rainMod.dashboard.Rain, 'rain', settings)
            )}</strong></div>`
          );
        }
        if (rainMod.dashboard.sum_rain_24 !== undefined) {
          popupLines.push(
            `<div class="radar-popup-row"><span>Rain 24h</span><strong>${escapeHtml(
              formatMetricValue(rainMod.dashboard.sum_rain_24, 'sum_rain', settings)
            )}</strong></div>`
          );
        }
      }
      if (windMod?.dashboard?.WindStrength !== undefined) {
        popupLines.push(
          `<div class="radar-popup-row"><span>Wind</span><strong>${escapeHtml(
            formatMetricValue(windMod.dashboard.WindStrength, 'windstrength', settings)
          )}</strong></div>`
        );
      }
      if (mainMod?.dashboard?.Pressure !== undefined) {
        popupLines.push(
          `<div class="radar-popup-row"><span>Pressure</span><strong>${escapeHtml(
            formatMetricValue(mainMod.dashboard.Pressure, 'pressure', settings)
          )}</strong></div>`
        );
      }

      const marker = L.marker(coords, { icon });
      marker.bindPopup(`<div class="radar-popup-card">${popupLines.join('')}</div>`, {
        className: 'radar-leaflet-popup',
      });
      if (onOpenInChart && (rainMod || outdoor || mainMod)) {
        marker.on('dblclick', () => {
          const targetMod = rainMod || outdoor || mainMod;
          if (targetMod) {
            onOpenInChart(
              targetMod.id,
              rainMod ? 'rain' : 'temperature'
            );
          }
        });
      }
      marker.addTo(group);
    }
  }, [stations, settings, onOpenInChart]);

  // Frame animation playback loop (waits until current frame finishes loading so slow zoom levels don't skip blank frames)
  useEffect(() => {
    if (!isPlaying || !metadata || metadata.frames.length <= 1) return;
    const isStillLoading = pendingRadarLayerRef.current !== null;
    const delayMs = isStillLoading
      ? 4200
      : metadata.provider === 'dwd'
      ? 350
      : 700;
    const timer = window.setTimeout(() => {
      setFrameIndex((prev) =>
        metadata.frames.length > 0 ? (prev + 1) % metadata.frames.length : 0
      );
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [isPlaying, clampedFrameIndex, frameReadySeq, metadata]);

  const handleCenterOnStation = () => {
    const map = mapRef.current;
    if (!map) return;
    if (primaryCoords) {
      map.setView(primaryCoords, 9, { animate: true });
    } else {
      map.setView([50.1109, 8.6821], 7, { animate: true });
    }
  };

  const handleJumpToNow = () => {
    if (!metadata || metadata.frames.length === 0) return;
    setIsPlaying(false);
    setFrameIndex(metadata.defaultFrameIndex);
  };

  const frames = metadata?.frames || [];
  const isOutsideDwd =
    provider === 'dwd' && !isInsideDwdBounds(mapCenter[0], mapCenter[1]);
  const offsetInfo = activeFrame
    ? formatFrameOffset(activeFrame.timestampSec)
    : null;
  const activePct =
    frames.length > 0
      ? ((clampedFrameIndex + 0.5) / frames.length) * 100
      : 0;
  const nowMarkerPct =
    frames.length > 0 && metadata
      ? ((metadata.defaultFrameIndex + 0.5) / frames.length) * 100
      : 0;
  const selectFrameFromClientX = useCallback(
    (clientX: number) => {
      const el = timelineTrackRef.current;
      if (!el || frames.length === 0) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.max(
        0,
        Math.min(0.999999, (clientX - rect.left) / rect.width)
      );
      const nextIdx = Math.floor(ratio * frames.length);
      setIsPlaying(false);
      setFrameIndex(nextIdx);
    },
    [frames.length]
  );
  const cachedFrameCount = frames.reduce((acc, frame) => {
    const key = metadata ? getRadarFrameKey(metadata.provider, frame) : '';
    return acc + (key && downloadedKeys[key] ? 1 : 0);
  }, 0);
  const isPrefetchingCurrentProvider = Boolean(
    prefetchingKey &&
      metadata &&
      prefetchingKey.startsWith(`${metadata.provider}:`)
  );

  return (
    <div className="radar-map-view">
      {/* Top Toolbar */}
      <div className="radar-toolbar">
        <div className="radar-toolbar-left">
          <div className="radar-title-group">
            <CloudRain size={17} className="accent-icon" />
            <div>
              <h2>European Rain Radar Map</h2>
              <span className="radar-subtitle">
                {metadata?.coverageNote ||
                  'Loading live radar composite timestamps...'}
              </span>
            </div>
          </div>

          <div className="radar-provider-pills" role="group" aria-label="Radar Source">
            <button
              type="button"
              className={`pill-btn ${provider === 'rainviewer' ? 'active' : ''}`}
              onClick={() => setProvider('rainviewer')}
              title="RainViewer Public API (All of Europe, Past 2h, max native zoom 7)"
            >
              RainViewer Europe (2h Past)
            </button>
            <button
              type="button"
              className={`pill-btn ${provider === 'dwd' ? 'active' : ''}`}
              onClick={() => setProvider('dwd')}
              title="Deutscher Wetterdienst 1km Radar + 2h Future Forecast (Germany & Central Europe)"
            >
              DWD 1km + 2h Nowcast
            </button>
          </div>
        </div>

        <div className="radar-toolbar-right">
          <div
            className="radar-basemap-dropdown"
            ref={baseMapMenuRef}
            title="Base map style"
          >
            <button
              type="button"
              className="radar-basemap-trigger"
              aria-haspopup="listbox"
              aria-expanded={baseMapMenuOpen}
              onClick={() => setBaseMapMenuOpen((open) => !open)}
            >
              <Layers size={13} />
              <span>
                {BASE_MAP_OPTIONS.find((opt) => opt.value === baseMapMode)
                  ?.label ?? 'Map: Auto (Theme)'}
              </span>
              <ChevronDown
                size={13}
                className={`radar-basemap-chevron ${baseMapMenuOpen ? 'open' : ''}`}
              />
            </button>
            {baseMapMenuOpen && (
              <div
                className="radar-basemap-menu"
                role="listbox"
                aria-label="Base map style"
              >
                {BASE_MAP_OPTIONS.map((opt) => {
                  const isSelected = opt.value === baseMapMode;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={`radar-basemap-option ${isSelected ? 'active' : ''}`}
                      onClick={() => {
                        setBaseMapMode(opt.value);
                        setBaseMapMenuOpen(false);
                      }}
                    >
                      <span>{opt.label}</span>
                      {isSelected && (
                        <Check size={13} className="radar-basemap-check" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <button
            type="button"
            className="action-btn"
            onClick={handleCenterOnStation}
            title={
              primaryCoords
                ? `Center map on ${primaryStation?.stationName || 'Station'}`
                : 'Center map on Central Europe'
            }
          >
            <LocateFixed size={14} />
            <span>{primaryCoords ? 'My Station' : 'Europe'}</span>
          </button>

          <button
            type="button"
            className="action-btn primary"
            onClick={() => loadMetadata(provider, true)}
            disabled={loading}
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
            <span>{loading ? 'Updating...' : 'Refresh'}</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="radar-error-banner">
          <span>{errorMsg}</span>
          {provider === 'rainviewer' && (
            <button
              type="button"
              className="pill-btn"
              onClick={() => setProvider('dwd')}
            >
              Try DWD Radar
            </button>
          )}
        </div>
      )}

      {/* Map Viewport */}
      <div className="radar-map-stage">
        <div
          ref={mapContainerRef}
          className={`radar-leaflet-container ${
            baseTileConfig.darkOsmFilter ? 'is-osm-dark' : ''
          }`}
        />

        {isOutsideDwd && (
          <div className="radar-coverage-hint">
            <Compass size={14} />
            <span>Outside DWD Central Europe radar bounds.</span>
            <button
              type="button"
              className="pill-btn active"
              onClick={() => setProvider('rainviewer')}
            >
              Switch to RainViewer (All Europe)
            </button>
          </div>
        )}

        {/* Rain Intensity Legend */}
        <div className="radar-legend-card">
          <span className="radar-legend-title">Rain Intensity</span>
          <div className="radar-legend-bar" />
          <div className="radar-legend-labels">
            <span>Light</span>
            <span>Moderate</span>
            <span>Heavy</span>
            <span>Intense</span>
          </div>
        </div>
      </div>

      {/* Bottom Timeline & Playback Controls */}
      <div className="radar-playback-bar">
        <div className="radar-playback-buttons">
          <button
            type="button"
            className="action-btn radar-icon-btn"
            onClick={() => {
              setIsPlaying(false);
              setFrameIndex((i) =>
                frames.length > 0 ? (i - 1 + frames.length) % frames.length : 0
              );
            }}
            disabled={frames.length === 0}
            title="Previous frame"
          >
            <SkipBack size={14} />
          </button>

          <button
            type="button"
            className="action-btn primary radar-play-btn"
            onClick={() => setIsPlaying((p) => !p)}
            disabled={frames.length <= 1}
            title={isPlaying ? 'Pause radar animation' : 'Play radar animation'}
          >
            {isPlaying ? <Pause size={14} /> : <Play size={14} />}
            <span>{isPlaying ? 'Pause' : 'Play'}</span>
          </button>

          <button
            type="button"
            className="action-btn radar-icon-btn"
            onClick={() => {
              setIsPlaying(false);
              setFrameIndex((i) =>
                frames.length > 0 ? (i + 1) % frames.length : 0
              );
            }}
            disabled={frames.length === 0}
            title="Next frame"
          >
            <SkipForward size={14} />
          </button>

          <button
            type="button"
            className="pill-btn"
            onClick={handleJumpToNow}
            disabled={frames.length === 0}
            title="Jump to current live radar frame"
          >
            Now
          </button>
        </div>

        <div className="radar-timeline-track-wrap">
          <div
            ref={timelineTrackRef}
            className={`radar-unified-timeline ${
              frames.length <= 1 ? 'is-disabled' : ''
            }`}
            role="slider"
            tabIndex={frames.length > 1 ? 0 : -1}
            aria-label="Radar timeline and cached frames"
            aria-valuemin={0}
            aria-valuemax={Math.max(0, frames.length - 1)}
            aria-valuenow={clampedFrameIndex}
            onPointerDown={(e) => {
              if (frames.length <= 1 || e.button !== 0) return;
              isScrubbingRef.current = true;
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {}
              selectFrameFromClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (!isScrubbingRef.current || frames.length <= 1) return;
              selectFrameFromClientX(e.clientX);
            }}
            onPointerUp={(e) => {
              isScrubbingRef.current = false;
              try {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
              } catch {}
            }}
            onPointerCancel={() => {
              isScrubbingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (frames.length <= 1) return;
              if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
                e.preventDefault();
                setIsPlaying(false);
                setFrameIndex((i) => Math.max(0, i - 1));
              } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
                e.preventDefault();
                setIsPlaying(false);
                setFrameIndex((i) => Math.min(frames.length - 1, i + 1));
              } else if (e.key === 'Home') {
                e.preventDefault();
                setIsPlaying(false);
                setFrameIndex(0);
              } else if (e.key === 'End') {
                e.preventDefault();
                setIsPlaying(false);
                setFrameIndex(frames.length - 1);
              }
            }}
          >
            <div className="radar-unified-track">
              <div className="radar-unified-segments">
                {frames.map((frame, idx) => {
                  const key = metadata
                    ? getRadarFrameKey(metadata.provider, frame)
                    : String(idx);
                  const isCached = Boolean(downloadedKeys[key]);
                  const isPrefetching = prefetchingKey === key;
                  const isActive = idx === clampedFrameIndex;
                  const isElapsed = idx <= clampedFrameIndex;
                  const isNow =
                    Boolean(metadata) && idx === metadata?.defaultFrameIndex;
                  const timeText = new Date(
                    frame.timestampSec * 1000
                  ).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  });
                  const statusLabel = isCached
                    ? 'Cached (24h)'
                    : isPrefetching
                    ? 'Downloading...'
                    : 'Not cached yet';
                  const kindLabel =
                    frame.kind === 'forecast'
                      ? 'Forecast'
                      : frame.kind === 'now'
                      ? 'Now'
                      : 'Past';
                  return (
                    <span
                      key={key}
                      className={`radar-unified-segment ${
                        isCached ? 'is-cached' : ''
                      } ${isPrefetching ? 'is-prefetching' : ''} ${
                        frame.kind === 'forecast' ? 'is-forecast' : ''
                      } ${isElapsed ? 'is-elapsed' : ''} ${
                        isNow ? 'is-now' : ''
                      } ${isActive ? 'is-active' : ''}`}
                      title={`${timeText} (${kindLabel}) — ${statusLabel}`}
                    />
                  );
                })}
              </div>

              {frames.length > 1 && metadata && metadata.defaultFrameIndex > 0 && (
                <div
                  className="radar-now-tick"
                  style={{ left: `${nowMarkerPct}%` }}
                  title="Current time"
                />
              )}
            </div>

            {frames.length > 0 && (
              <div
                className={`radar-unified-thumb ${
                  offsetInfo ? `is-${offsetInfo.tone}` : ''
                }`}
                style={{ left: `${activePct}%` }}
              />
            )}
          </div>

          <div className="radar-frame-status">
            <span className="radar-frame-time">
              {activeFrame
                ? new Date(activeFrame.timestampSec * 1000).toLocaleTimeString(
                    [],
                    {
                      hour: '2-digit',
                      minute: '2-digit',
                    }
                  )
                : '--:--'}
            </span>
            <span
              className={`radar-offset-pill ${offsetInfo ? offsetInfo.tone : 'past'}`}
            >
              {offsetInfo ? offsetInfo.label : '--'}
            </span>
            <span
              className={`radar-cache-pill ${
                isPrefetchingCurrentProvider ? 'is-downloading' : ''
              }`}
              title="Radar and map tiles are cached locally for up to 24 hours. Highlighted track segments show frames ready for instant playback."
            >
              {cachedFrameCount}/{frames.length} cached
            </span>
          </div>
        </div>

        <div className="radar-opacity-control" title="Radar layer opacity">
          <span>Opacity</span>
          <input
            type="range"
            min={0.25}
            max={1}
            step={0.05}
            value={opacity}
            onChange={(e) => setOpacity(Number(e.target.value))}
          />
          <span className="radar-opacity-value">
            {Math.round(opacity * 100)}%
          </span>
        </div>
      </div>
    </div>
  );
};
