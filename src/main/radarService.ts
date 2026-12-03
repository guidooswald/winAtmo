/**
 * @module main/radarService
 * Precipitation radar metadata discovery (DWD GeoServer WMS + RainViewer) and
 * authenticated localhost 24-hour tile cache proxy (`127.0.0.1`).
 */
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import zlib from 'zlib';
import { app } from 'electron';
import { debugLogger } from './debugLogger';
import {
  RadarFrame,
  RadarMetadataPayload,
  RadarProvider,
} from '../renderer/types';

const DWD_WMS_URL = 'https://maps.dwd.de/geoserver/dwd/wms';
const DWD_PAST_LAYER = 'RADOLAN-RY';
const DWD_FORECAST_LAYER = 'Radar_rv_product_1x1km_ger';
const BRIGHTSKY_RADAR_URL = 'https://api.brightsky.dev/radar';
const RAINVIEWER_API_URL = 'https://api.rainviewer.com/public/weather-maps.json';
const METADATA_CACHE_TTL_MS = 4 * 60 * 1000;
const TILE_CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours max
const TILE_CACHE_MAX_DISK_BYTES = 250 * 1024 * 1024;
const TILE_MEM_CACHE_MAX_ENTRIES = 320;
const TILE_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const TILE_MAX_REDIRECT_HOPS = 2;
const TILE_PROXY_SECRET = crypto.randomBytes(18).toString('hex');

const DWD_OVERLAY_WIDTH = 880;
const DWD_OVERLAY_HEIGHT = 960;
const DWD_OVERLAY_SOUTH = 45.65;
const DWD_OVERLAY_NORTH = 55.90;
const DWD_OVERLAY_WEST = 1.45;
const DWD_OVERLAY_EAST = 18.75;
const DWD_OVERLAY_BOUNDS: [[number, number], [number, number]] = [
  [DWD_OVERLAY_SOUTH, DWD_OVERLAY_WEST],
  [DWD_OVERLAY_NORTH, DWD_OVERLAY_EAST],
];
const DWD_DE1200_ROWS = 1200;
const DWD_DE1200_COLS = 1100;
const DWD_RAW_MAX_CACHE = 120;

const dwdRawFramesByKey = new Map<string, string>();
let dwdMercatorLut: Int32Array | null = null;
let crcTableCache: Uint32Array | null = null;

/** Computes the standard IEEE CRC32 lookup table used for PNG chunks. */
function getCrcTable(): Uint32Array {
  if (crcTableCache) return crcTableCache;
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[n] = c >>> 0;
  }
  crcTableCache = tbl;
  return tbl;
}

function crc32(buf: Buffer): number {
  const tbl = getCrcTable();
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = tbl[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

// 13-color precipitation ramp matching .radar-legend-bar (index 0 = transparent)
const RADAR_PALETTE_RGBA: ReadonlyArray<[number, number, number, number]> = [
  [0, 0, 0, 0],         // 0: Dry / No data
  [56, 189, 248, 120],  // 1: Trace (>=0.01 mm / 5min)
  [56, 189, 248, 165],  // 2: Light drizzle
  [14, 165, 233, 195],  // 3: Light rain
  [34, 197, 94, 210],   // 4: Light-moderate
  [34, 197, 94, 230],   // 5: Moderate
  [132, 204, 22, 238],  // 6: Moderate-plus
  [234, 179, 8, 242],   // 7: Heavy
  [249, 115, 22, 246],  // 8: Intense
  [239, 68, 68, 250],   // 9: Very heavy
  [220, 38, 38, 255],   // 10: Downpour
  [236, 72, 153, 255],  // 11: Extreme
  [192, 38, 211, 255],  // 12: Hail / Peak
];

/** Encodes raw 8-bit indexed scanlines (`(width + 1) * height`) into a transparent PNG buffer. */
function encodeIndexedPng(
  width: number,
  height: number,
  scanlines: Buffer
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // indexed color (palette)
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const plte = Buffer.allocUnsafe(RADAR_PALETTE_RGBA.length * 3);
  const trns = Buffer.allocUnsafe(RADAR_PALETTE_RGBA.length);
  for (let i = 0; i < RADAR_PALETTE_RGBA.length; i++) {
    const [r, g, b, a] = RADAR_PALETTE_RGBA[i];
    plte[i * 3] = r;
    plte[i * 3 + 1] = g;
    plte[i * 3 + 2] = b;
    trns[i] = a;
  }

  const idat = zlib.deflateSync(scanlines, { level: 1 });
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('PLTE', plte),
    pngChunk('tRNS', trns),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Lazily builds the Web Mercator -> DWD DE1200 polar stereographic pixel lookup table. */
function getDwdMercatorLut(): Int32Array {
  if (dwdMercatorLut) return dwdMercatorLut;

  const DEG = Math.PI / 180;
  const a = 6378137.0;
  const b = 6356752.3142451802;
  const e = Math.sqrt(1 - (b * b) / (a * a));
  const phi1 = 60 * DEG;
  const sinPhi1 = Math.sin(phi1);
  const t1 =
    Math.tan(Math.PI / 4 - phi1 / 2) /
    Math.pow((1 - e * sinPhi1) / (1 + e * sinPhi1), e / 2);
  const m1 = Math.cos(phi1) / Math.sqrt(1 - e * e * sinPhi1 * sinPhi1);
  const x0Km = -543.697;
  const y0Km = -3622.0885;
  const mercMax = 20037508.34;

  const mercMinX = (DWD_OVERLAY_WEST * mercMax) / 180;
  const mercMaxX = (DWD_OVERLAY_EAST * mercMax) / 180;
  const mercMinY =
    (Math.log(Math.tan(((90 + DWD_OVERLAY_SOUTH) * Math.PI) / 360)) * mercMax) /
    Math.PI;
  const mercMaxY =
    (Math.log(Math.tan(((90 + DWD_OVERLAY_NORTH) * Math.PI) / 360)) * mercMax) /
    Math.PI;

  const lut = new Int32Array(DWD_OVERLAY_WIDTH * DWD_OVERLAY_HEIGHT);
  for (let py = 0; py < DWD_OVERLAY_HEIGHT; py++) {
    const mercY =
      mercMaxY - ((py + 0.5) / DWD_OVERLAY_HEIGHT) * (mercMaxY - mercMinY);
    const lat =
      (2 * Math.atan(Math.exp((mercY / mercMax) * Math.PI)) - Math.PI / 2) / DEG;
    const phi = lat * DEG;
    const sinPhi = Math.sin(phi);
    const t =
      Math.tan(Math.PI / 4 - phi / 2) /
      Math.pow((1 - e * sinPhi) / (1 + e * sinPhi), e / 2);
    const rhoKm = (a * m1 * t) / (t1 * 1000);
    const rowOff = py * DWD_OVERLAY_WIDTH;

    for (let px = 0; px < DWD_OVERLAY_WIDTH; px++) {
      const mercX =
        mercMinX + ((px + 0.5) / DWD_OVERLAY_WIDTH) * (mercMaxX - mercMinX);
      const lon = (mercX / mercMax) * 180;
      const dLam = (lon - 10) * DEG;
      const col = Math.floor(rhoKm * Math.sin(dLam) - x0Km);
      const row = Math.floor(y0Km + rhoKm * Math.cos(dLam));
      lut[rowOff + px] =
        row >= 0 && row < DWD_DE1200_ROWS && col >= 0 && col < DWD_DE1200_COLS
          ? row * DWD_DE1200_COLS + col
          : -1;
    }
  }

  dwdMercatorLut = lut;
  return lut;
}

function storeDwdRawFrame(tsKey: string, compressedB64: string): void {
  const prevB64 = dwdRawFramesByKey.get(tsKey);
  if (prevB64 && prevB64 !== compressedB64) {
    // Invalidate previously rendered overlay (e.g. an older forecast replaced by observation)
    const hash = hashUrl(`dwd-overlay://${tsKey}`);
    memTileCache.delete(hash);
    try {
      const dir = getTileCacheDir();
      const metaPath = path.join(dir, `${hash}.json`);
      const binPath = path.join(dir, `${hash}.bin`);
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
      if (fs.existsSync(binPath)) fs.unlinkSync(binPath);
    } catch {}
  }
  if (dwdRawFramesByKey.has(tsKey)) {
    dwdRawFramesByKey.delete(tsKey);
  }
  dwdRawFramesByKey.set(tsKey, compressedB64);
  while (dwdRawFramesByKey.size > DWD_RAW_MAX_CACHE) {
    const oldest = dwdRawFramesByKey.keys().next().value;
    if (!oldest) break;
    dwdRawFramesByKey.delete(oldest);
  }
}

/** Renders (or returns from cache) a Web Mercator PNG overlay for a BrightSky DWD radar frame. */
function renderDwdOverlayPng(tsKey: string): CachedTileEntry | null {
  const cacheKey = `dwd-overlay://${tsKey}`;
  const cached = getFreshTileFromCache(cacheKey);
  if (cached) return cached;

  const b64 = dwdRawFramesByKey.get(tsKey);
  if (!b64) return null;

  try {
    const raw = zlib.inflateSync(Buffer.from(b64, 'base64'));
    const expectedLen = DWD_DE1200_ROWS * DWD_DE1200_COLS;
    if (raw.byteLength < expectedLen * 2) return null;

    const grid = new Uint16Array(raw.buffer, raw.byteOffset, expectedLen);
    const lut = getDwdMercatorLut();
    const stride = DWD_OVERLAY_WIDTH + 1;
    const scanlines = Buffer.alloc(stride * DWD_OVERLAY_HEIGHT);

    for (let py = 0; py < DWD_OVERLAY_HEIGHT; py++) {
      const scanOff = py * stride;
      scanlines[scanOff] = 0; // PNG filter type: None
      const lutOff = py * DWD_OVERLAY_WIDTH;
      for (let px = 0; px < DWD_OVERLAY_WIDTH; px++) {
        const srcIdx = lut[lutOff + px];
        if (srcIdx < 0) continue;
        const v = grid[srcIdx];
        if (v === 0 || v >= 65000) continue;

        let colorIdx = 1;
        if (v >= 500) colorIdx = 12;
        else if (v >= 250) colorIdx = 11;
        else if (v >= 120) colorIdx = 10;
        else if (v >= 60) colorIdx = 9;
        else if (v >= 35) colorIdx = 8;
        else if (v >= 20) colorIdx = 7;
        else if (v >= 12) colorIdx = 6;
        else if (v >= 7) colorIdx = 5;
        else if (v >= 4) colorIdx = 4;
        else if (v >= 2) colorIdx = 3;
        else if (v >= 1) colorIdx = 2;

        scanlines[scanOff + 1 + px] = colorIdx;
      }
    }

    const pngBuf = encodeIndexedPng(
      DWD_OVERLAY_WIDTH,
      DWD_OVERLAY_HEIGHT,
      scanlines
    );
    const entry: CachedTileEntry = {
      data: pngBuf,
      contentType: 'image/png',
      cachedAt: Date.now(),
    };
    writeTileToCache(cacheKey, entry);
    return entry;
  } catch {
    return null;
  }
}

/** Constant-time string comparison used to verify per-session tile proxy tokens. */
function safeTokenEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/** Permits CORS only for Electron `file://` (`origin === 'null'`) and localhost dev origins. */
function isValidLocalCorsOrigin(origin?: string): boolean {
  if (!origin) return false;
  if (origin === 'null') return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

const cachedByProvider = new Map<RadarProvider, RadarMetadataPayload>();
const inFlightByProvider = new Map<RadarProvider, Promise<RadarMetadataPayload>>();

interface CachedTileEntry {
  data: Buffer;
  contentType: string;
  cachedAt: number;
}

const memTileCache = new Map<string, CachedTileEntry>();
const inFlightTileFetches = new Map<string, Promise<CachedTileEntry | null>>();

let cacheServer: http.Server | null = null;
let cacheServerPort: number | null = null;
let cacheServerStartPromise: Promise<string> | null = null;
let lastPruneAt = 0;

function getTileCacheDir(): string {
  const dir = path.join(app.getPath('userData'), 'radar-cache');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function hashUrl(targetUrl: string): string {
  return crypto.createHash('sha1').update(targetUrl).digest('hex');
}

/** Enforces strict HTTPS-only allowlisting for permitted DWD, RainViewer, OSM, OpenTopoMap, and Esri hosts. */
function isAllowedRadarOrMapHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    return (
      h === 'maps.dwd.de' ||
      h === 'api.brightsky.dev' ||
      h === 'api.rainviewer.com' ||
      h === 'tilecache.rainviewer.com' ||
      h.endsWith('.rainviewer.com') ||
      h === 'tile.openstreetmap.org' ||
      h.endsWith('.tile.openstreetmap.org') ||
      h === 'tile.opentopomap.org' ||
      h.endsWith('.tile.opentopomap.org') ||
      h === 'server.arcgisonline.com' ||
      h === 'services.arcgisonline.com'
    );
  } catch {
    return false;
  }
}

function putMemTile(hash: string, entry: CachedTileEntry): void {
  if (memTileCache.has(hash)) {
    memTileCache.delete(hash);
  }
  memTileCache.set(hash, entry);
  while (memTileCache.size > TILE_MEM_CACHE_MAX_ENTRIES) {
    const oldestKey = memTileCache.keys().next().value;
    if (!oldestKey) break;
    memTileCache.delete(oldestKey);
  }
}

/** Returns a fresh (<24h) tile buffer from memory LRU or disk cache, pruning expired entries. */
function getFreshTileFromCache(targetUrl: string): CachedTileEntry | null {
  const now = Date.now();
  const hash = hashUrl(targetUrl);

  const memHit = memTileCache.get(hash);
  if (memHit) {
    if (now - memHit.cachedAt < TILE_CACHE_MAX_AGE_MS) {
      // Refresh LRU position
      putMemTile(hash, memHit);
      return memHit;
    }
    memTileCache.delete(hash);
  }

  try {
    const dir = getTileCacheDir();
    const metaPath = path.join(dir, `${hash}.json`);
    const binPath = path.join(dir, `${hash}.bin`);
    if (!fs.existsSync(metaPath) || !fs.existsSync(binPath)) {
      return null;
    }
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const cachedAt = Number(meta?.cachedAt || 0);
    if (!cachedAt || now - cachedAt >= TILE_CACHE_MAX_AGE_MS) {
      try {
        fs.unlinkSync(metaPath);
        fs.unlinkSync(binPath);
      } catch {}
      return null;
    }
    const data = fs.readFileSync(binPath);
    const entry: CachedTileEntry = {
      data,
      contentType: String(meta?.contentType || 'image/png'),
      cachedAt,
    };
    putMemTile(hash, entry);
    return entry;
  } catch {
    return null;
  }
}

function writeTileToCache(targetUrl: string, entry: CachedTileEntry): void {
  const hash = hashUrl(targetUrl);
  putMemTile(hash, entry);
  try {
    const dir = getTileCacheDir();
    fs.writeFileSync(path.join(dir, `${hash}.bin`), entry.data);
    fs.writeFileSync(
      path.join(dir, `${hash}.json`),
      JSON.stringify({
        contentType: entry.contentType,
        cachedAt: entry.cachedAt,
      })
    );
  } catch {}
  maybePruneDiskCache();
}

function maybePruneDiskCache(): void {
  const now = Date.now();
  if (now - lastPruneAt < 10 * 60 * 1000) return;
  lastPruneAt = now;

  setImmediate(() => {
    try {
      const dir = getTileCacheDir();
      const entries = fs.readdirSync(dir);
      const records: Array<{ hash: string; cachedAt: number; size: number }> = [];
      let totalSize = 0;

      for (const file of entries) {
        if (!file.endsWith('.json')) continue;
        const hash = file.slice(0, -5);
        const metaPath = path.join(dir, file);
        const binPath = path.join(dir, `${hash}.bin`);
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
          const cachedAt = Number(meta?.cachedAt || 0);
          if (!cachedAt || now - cachedAt >= TILE_CACHE_MAX_AGE_MS || !fs.existsSync(binPath)) {
            fs.unlinkSync(metaPath);
            if (fs.existsSync(binPath)) fs.unlinkSync(binPath);
            continue;
          }
          const st = fs.statSync(binPath);
          totalSize += st.size;
          records.push({ hash, cachedAt, size: st.size });
        } catch {
          try {
            fs.unlinkSync(metaPath);
            if (fs.existsSync(binPath)) fs.unlinkSync(binPath);
          } catch {}
        }
      }

      if (totalSize > TILE_CACHE_MAX_DISK_BYTES) {
        records.sort((a, b) => a.cachedAt - b.cachedAt);
        for (const rec of records) {
          if (totalSize <= TILE_CACHE_MAX_DISK_BYTES * 0.8) break;
          try {
            fs.unlinkSync(path.join(dir, `${rec.hash}.json`));
            fs.unlinkSync(path.join(dir, `${rec.hash}.bin`));
            memTileCache.delete(rec.hash);
            totalSize -= rec.size;
          } catch {}
        }
      }
    } catch {}
  });
}

/** Fetches a single radar/map tile via HTTPS (with retry, redirect validation & 8 MB cap) and caches it. */
async function fetchAndCacheTile(targetUrl: string): Promise<CachedTileEntry | null> {
  const cached = getFreshTileFromCache(targetUrl);
  if (cached) return cached;

  const existing = inFlightTileFetches.get(targetUrl);
  if (existing) return existing;

  const req = (async (): Promise<CachedTileEntry | null> => {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          let currentUrl = targetUrl;
          let res: Response | null = null;
          for (let hop = 0; hop <= TILE_MAX_REDIRECT_HOPS; hop++) {
            if (!isAllowedRadarOrMapHost(currentUrl)) {
              return null;
            }
            const candidate = await fetch(currentUrl, {
              method: 'GET',
              headers: {
                'User-Agent': 'winAtmo/0.5.0 (Desktop Weather Studio)',
              },
              redirect: 'manual',
              signal: AbortSignal.timeout(25000),
            });
            if (
              candidate.status >= 300 &&
              candidate.status < 400 &&
              hop < TILE_MAX_REDIRECT_HOPS
            ) {
              const loc = candidate.headers.get('location');
              if (!loc) {
                res = candidate;
                break;
              }
              currentUrl = new URL(loc, currentUrl).toString();
              continue;
            }
            res = candidate;
            break;
          }
          if (!res) {
            if (attempt === 0) {
              await new Promise((r) => setTimeout(r, 250));
              continue;
            }
            return null;
          }
          if (!res.ok) {
            if (attempt === 0 && (res.status === 429 || res.status >= 500)) {
              await new Promise((r) => setTimeout(r, 250));
              continue;
            }
            return null;
          }
          const ct = (res.headers.get('content-type') || 'image/png').toLowerCase();
          if (!ct.startsWith('image/')) {
            return null;
          }
          const clHeader = res.headers.get('content-length');
          if (clHeader) {
            const cl = Number(clHeader);
            if (Number.isFinite(cl) && cl > TILE_MAX_RESPONSE_BYTES) {
              return null;
            }
          }
          const ab = await res.arrayBuffer();
          const data = Buffer.from(ab);
          if (data.byteLength === 0 || data.byteLength > TILE_MAX_RESPONSE_BYTES) {
            return null;
          }

          const entry: CachedTileEntry = {
            data,
            contentType: ct.split(';')[0].trim(),
            cachedAt: Date.now(),
          };
          writeTileToCache(targetUrl, entry);
          return entry;
        } catch {
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          return null;
        }
      }
      return null;
    } finally {
      inFlightTileFetches.delete(targetUrl);
    }
  })();

  inFlightTileFetches.set(targetUrl, req);
  return req;
}

/** Starts (or reuses) the loopback HTTP tile cache proxy bound exclusively to `127.0.0.1`. */
export async function ensureRadarCacheServerStarted(): Promise<string> {
  if (cacheServer && cacheServerPort) {
    return `http://127.0.0.1:${cacheServerPort}`;
  }
  if (cacheServerStartPromise) {
    return cacheServerStartPromise;
  }

  cacheServerStartPromise = new Promise<string>((resolve, reject) => {
    const srv = http.createServer(async (req, res) => {
      try {
        const parsed = new URL(req.url || '/', 'http://127.0.0.1');
        const reqOrigin =
          typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        const corsHeaders: Record<string, string> = isValidLocalCorsOrigin(reqOrigin)
          ? {
              'Access-Control-Allow-Origin': reqOrigin!,
              Vary: 'Origin',
            }
          : {};

        if (parsed.pathname === '/dwd-overlay') {
          const suppliedToken = parsed.searchParams.get('token') || '';
          if (!safeTokenEquals(suppliedToken, TILE_PROXY_SECRET)) {
            res.writeHead(403, { 'Cache-Control': 'no-store' });
            res.end('Forbidden');
            return;
          }
          const tsKey = parsed.searchParams.get('ts') || '';
          if (!/^\d{9,11}$/.test(tsKey)) {
            res.writeHead(400, { 'Cache-Control': 'no-store', ...corsHeaders });
            res.end('Invalid timestamp');
            return;
          }
          const entry = renderDwdOverlayPng(tsKey);
          if (!entry) {
            res.writeHead(404, { 'Cache-Control': 'no-store', ...corsHeaders });
            res.end('Overlay unavailable');
            return;
          }
          res.writeHead(200, {
            'Content-Type': entry.contentType,
            'Content-Length': entry.data.byteLength,
            'Cache-Control': 'public, max-age=86400',
            ...corsHeaders,
          });
          res.end(entry.data);
          return;
        }

        if (parsed.pathname !== '/tile') {
          res.writeHead(404, { 'Cache-Control': 'no-store' });
          res.end('Not found');
          return;
        }
        const suppliedToken = parsed.searchParams.get('token') || '';
        if (!safeTokenEquals(suppliedToken, TILE_PROXY_SECRET)) {
          res.writeHead(403, { 'Cache-Control': 'no-store' });
          res.end('Forbidden');
          return;
        }
        const targetUrl = parsed.searchParams.get('u');
        if (!targetUrl || !isAllowedRadarOrMapHost(targetUrl)) {
          res.writeHead(403, { 'Cache-Control': 'no-store' });
          res.end('Forbidden tile host');
          return;
        }

        const cachedBefore = getFreshTileFromCache(targetUrl);
        const entry = cachedBefore || (await fetchAndCacheTile(targetUrl));
        if (!entry) {
          res.writeHead(404, { 'Cache-Control': 'no-store', ...corsHeaders });
          res.end('Tile unavailable');
          return;
        }

        res.writeHead(200, {
          'Content-Type': entry.contentType,
          'Content-Length': entry.data.byteLength,
          'Cache-Control': 'public, max-age=86400',
          'X-WinAtmo-Cache': cachedBefore ? 'HIT' : 'MISS',
          ...corsHeaders,
        });
        res.end(entry.data);
      } catch {
        if (!res.headersSent) {
          res.writeHead(500, { 'Cache-Control': 'no-store' });
          res.end('Proxy error');
        }
      }
    });

    srv.on('error', (err) => {
      cacheServerStartPromise = null;
      reject(err);
    });

    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        cacheServerStartPromise = null;
        reject(new Error('Failed to bind radar tile cache server'));
        return;
      }
      cacheServer = srv;
      cacheServerPort = addr.port;
      maybePruneDiskCache();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });

  return cacheServerStartPromise;
}

/** Shuts down the loopback radar tile cache server if currently running. */
export function stopRadarCacheServer(): void {
  if (cacheServer) {
    try {
      cacheServer.close();
    } catch {}
    cacheServer = null;
    cacheServerPort = null;
    cacheServerStartPromise = null;
  }
}

/**
 * Checks which of the supplied raw tile URLs already have a fresh (<24h) cached entry.
 */
export function checkCachedRadarUrls(rawUrls: string[]): string[] {
  const hits: string[] = [];
  for (const url of rawUrls) {
    if (!url) continue;
    if (url.includes('/dwd-overlay?')) {
      try {
        const tsKey = new URL(url).searchParams.get('ts') || '';
        if (
          /^\d{9,11}$/.test(tsKey) &&
          (dwdRawFramesByKey.has(tsKey) ||
            getFreshTileFromCache(`dwd-overlay://${tsKey}`))
        ) {
          hits.push(url);
        }
      } catch {}
      continue;
    }
    if (getFreshTileFromCache(url)) {
      hits.push(url);
    }
  }
  return hits;
}

function roundToFiveMinutesSec(sec: number): number {
  return Math.floor(sec / 300) * 300;
}

function buildDwdWmsImageUrl(layerName: string, isoTime: string): string {
  const mercMax = 20037508.34;
  const minX = ((DWD_OVERLAY_WEST * mercMax) / 180).toFixed(1);
  const maxX = ((DWD_OVERLAY_EAST * mercMax) / 180).toFixed(1);
  const minY = (
    (Math.log(Math.tan(((90 + DWD_OVERLAY_SOUTH) * Math.PI) / 360)) * mercMax) /
    Math.PI
  ).toFixed(1);
  const maxY = (
    (Math.log(Math.tan(((90 + DWD_OVERLAY_NORTH) * Math.PI) / 360)) * mercMax) /
    Math.PI
  ).toFixed(1);

  return (
    `${DWD_WMS_URL}?service=WMS&request=GetMap` +
    `&layers=${encodeURIComponent(layerName)}` +
    `&styles=&format=${encodeURIComponent('image/png8')}&transparent=true` +
    `&version=1.3.0&width=640&height=720&crs=${encodeURIComponent('EPSG:3857')}` +
    `&bbox=${minX},${minY},${maxX},${maxY}&TIME=${encodeURIComponent(isoTime)}`
  );
}

function buildDwdFrames(
  startSec: number,
  nowSec: number,
  endSec: number
): RadarFrame[] {
  const nowBucketSec = roundToFiveMinutesSec(nowSec);
  const twoHoursAgo = nowBucketSec - 2 * 3600;
  const effectiveStart = roundToFiveMinutesSec(Math.max(startSec, twoHoursAgo));
  const effectiveEnd = roundToFiveMinutesSec(endSec);

  const frames: RadarFrame[] = [];
  for (let ts = effectiveStart; ts <= effectiveEnd; ts += 300) {
    const kind: RadarFrame['kind'] =
      ts === nowBucketSec ? 'now' : ts > nowBucketSec ? 'forecast' : 'past';
    const wmsLayer = kind === 'forecast' ? DWD_FORECAST_LAYER : DWD_PAST_LAYER;
    const isoTime = new Date(ts * 1000).toISOString();
    frames.push({
      timestampSec: ts,
      isoTime,
      kind,
      wmsLayer,
      imageUrl: buildDwdWmsImageUrl(wmsLayer, isoTime),
    });
  }
  return frames;
}

function findNowFrameIndex(frames: RadarFrame[]): number {
  if (frames.length === 0) return 0;
  const nowIdx = frames.findIndex((f) => f.kind === 'now');
  if (nowIdx >= 0) return nowIdx;
  const nowSec = Math.floor(Date.now() / 1000);
  let bestIdx = frames.length - 1;
  let bestDiff = Infinity;
  for (let i = 0; i < frames.length; i++) {
    const diff = Math.abs(frames[i].timestampSec - nowSec);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Fetches DWD 1km radar + 2h nowcast via BrightSky OpenData compressed binary grid
 * (decoded on demand into fast Web Mercator PNG overlays), falling back to single-image
 * DWD GeoServer WMS frames if BrightSky is unreachable.
 */
async function fetchDwdMetadata(cacheProxyUrl: string): Promise<RadarMetadataPayload> {
  const nowMs = Date.now();
  const startIso = new Date(nowMs - 2 * 3600 * 1000).toISOString();
  const endIso = new Date(nowMs + 2 * 3600 * 1000).toISOString();
  const brightSkyUrl = `${BRIGHTSKY_RADAR_URL}?date=${encodeURIComponent(
    startIso
  )}&last_date=${encodeURIComponent(endIso)}&format=compressed&tz=UTC`;

  const bsStart = performance.now();
  try {
    const res = await fetch(brightSkyUrl, {
      method: 'GET',
      headers: {
        'User-Agent': 'winAtmo/0.5.0 (Desktop Weather Studio)',
      },
      signal: AbortSignal.timeout(12000),
    });
    const rawText = await res.text();
    const durationMs = Math.max(1, Math.round(performance.now() - bsStart));

    debugLogger.recordApiRequest({
      method: 'GET',
      endpoint: 'brightsky/radar',
      baseHost: 'api.brightsky.dev',
      url: brightSkyUrl,
      source: 'weather',
      status: res.status,
      ok: res.ok,
      durationMs,
      bytesReceived: Buffer.byteLength(rawText, 'utf8'),
      error: res.ok ? undefined : `HTTP ${res.status}`,
      note: 'DWD DE1200 1km past 2h + 2h nowcast binary frames',
    });

    if (res.ok) {
      const json = JSON.parse(rawText);
      const rawFrames: any[] = Array.isArray(json?.radar) ? json.radar : [];
      const currentFiveMin = roundToFiveMinutesSec(Math.floor(nowMs / 1000));
      const frames: RadarFrame[] = [];

      for (const item of rawFrames) {
        if (!item?.timestamp || typeof item?.precipitation_5 !== 'string') continue;
        const tsMs = Date.parse(String(item.timestamp));
        if (Number.isNaN(tsMs)) continue;
        const tsSec = Math.floor(tsMs / 1000);
        const tsKey = String(tsSec);
        storeDwdRawFrame(tsKey, item.precipitation_5);
        frames.push({
          timestampSec: tsSec,
          isoTime: new Date(tsSec * 1000).toISOString(),
          kind:
            tsSec > currentFiveMin
              ? 'forecast'
              : tsSec === currentFiveMin
              ? 'now'
              : 'past',
          imageUrl: `${cacheProxyUrl}/dwd-overlay?token=${encodeURIComponent(
            TILE_PROXY_SECRET
          )}&ts=${tsKey}`,
        });
      }

      if (frames.length > 0) {
        frames.sort((a, b) => a.timestampSec - b.timestampSec);
        const nowIdx = findNowFrameIndex(frames);
        if (frames[nowIdx] && frames[nowIdx].kind !== 'now') {
          frames[nowIdx].kind = 'now';
        }
        return {
          provider: 'dwd',
          fetchedAt: Date.now(),
          cacheProxyUrl,
          cacheProxyToken: TILE_PROXY_SECRET,
          overlayBounds: DWD_OVERLAY_BOUNDS,
          maxNativeZoom: 12,
          frames,
          defaultFrameIndex: nowIdx,
          attribution: 'Deutscher Wetterdienst (DWD • via Bright Sky)',
          coverageNote:
            'Germany & Central Europe • DWD 1km Past 2h + 2h Nowcast (5-min steps • Fast OpenData)',
        };
      }
    }
  } catch (err: any) {
    const durationMs = Math.max(1, Math.round(performance.now() - bsStart));
    debugLogger.recordApiRequest({
      method: 'GET',
      endpoint: 'brightsky/radar',
      baseHost: 'api.brightsky.dev',
      url: brightSkyUrl,
      source: 'weather',
      status: null,
      ok: false,
      durationMs,
      bytesReceived: 0,
      error: err?.message || String(err),
      note: 'BrightSky DWD radar fetch failed; falling back to DWD GeoServer WMS',
    });
  }

  // Fallback: single-image DWD GeoServer WMS overlay (covering all zoom levels in 1 request/frame)
  const capUrl = `https://maps.dwd.de/geoserver/dwd/${DWD_PAST_LAYER}/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetCapabilities`;
  const reqStart = performance.now();
  const fallbackNowSec = roundToFiveMinutesSec(Math.floor(Date.now() / 1000) - 300);

  try {
    const res = await fetch(capUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(12000),
    });
    const xml = await res.text();
    const durationMs = Math.max(1, Math.round(performance.now() - reqStart));

    debugLogger.recordApiRequest({
      method: 'GET',
      endpoint: 'dwd/GetCapabilities',
      baseHost: 'maps.dwd.de',
      url: capUrl,
      source: 'weather',
      status: res.status,
      ok: res.ok,
      durationMs,
      bytesReceived: Buffer.byteLength(xml, 'utf8'),
      error: res.ok ? undefined : `HTTP ${res.status}`,
      note: `Radar metadata (${DWD_PAST_LAYER})`,
    });

    if (!res.ok) {
      throw new Error(`DWD GeoServer returned HTTP ${res.status}`);
    }

    const layerIdx = xml.indexOf(`<Name>${DWD_PAST_LAYER}</Name>`);
    if (layerIdx >= 0) {
      const slice = xml.slice(layerIdx, layerIdx + 5000);
      const dimMatch = slice.match(
        /<Dimension[^>]*name="time"[^>]*>([^<]+)<\/Dimension>/i
      );
      if (dimMatch?.[1]) {
        const parts = dimMatch[1].trim().split('/');
        if (parts.length >= 2) {
          const parsedStart = Math.floor(Date.parse(parts[0]) / 1000);
          const parsedLatestObs = Math.floor(Date.parse(parts[1]) / 1000);
          if (
            !Number.isNaN(parsedStart) &&
            !Number.isNaN(parsedLatestObs) &&
            parsedLatestObs >= parsedStart
          ) {
            const frames = buildDwdFrames(
              parsedStart,
              parsedLatestObs,
              parsedLatestObs + 2 * 3600
            );
            return {
              provider: 'dwd',
              fetchedAt: Date.now(),
              cacheProxyUrl,
              cacheProxyToken: TILE_PROXY_SECRET,
              wmsUrl: DWD_WMS_URL,
              wmsLayer: DWD_PAST_LAYER,
              overlayBounds: DWD_OVERLAY_BOUNDS,
              maxNativeZoom: 12,
              frames,
              defaultFrameIndex: findNowFrameIndex(frames),
              attribution: 'Deutscher Wetterdienst (DWD • GeoNutzV)',
              coverageNote:
                'Germany & Central Europe • DWD WMS Past 2h + 2h Nowcast (5-min steps • 24h cache)',
              fallbackUsed: true,
            };
          }
        }
      }
    }

    throw new Error('Could not parse DWD radar time dimension');
  } catch (err: any) {
    const durationMs = Math.max(1, Math.round(performance.now() - reqStart));
    debugLogger.recordApiRequest({
      method: 'GET',
      endpoint: 'dwd/GetCapabilities',
      baseHost: 'maps.dwd.de',
      url: capUrl,
      source: 'weather',
      status: null,
      ok: false,
      durationMs,
      bytesReceived: 0,
      error: err?.message || String(err),
      note: 'DWD radar fallback time grid',
    });

    const frames = buildDwdFrames(
      fallbackNowSec - 2 * 3600,
      fallbackNowSec,
      fallbackNowSec + 115 * 60
    );
    return {
      provider: 'dwd',
      fetchedAt: Date.now(),
      cacheProxyUrl,
      cacheProxyToken: TILE_PROXY_SECRET,
      wmsUrl: DWD_WMS_URL,
      wmsLayer: DWD_PAST_LAYER,
      overlayBounds: DWD_OVERLAY_BOUNDS,
      maxNativeZoom: 12,
      frames,
      defaultFrameIndex: findNowFrameIndex(frames),
      attribution: 'Deutscher Wetterdienst (DWD • GeoNutzV)',
      coverageNote:
        'Germany & Central Europe • DWD WMS • Estimated 5-min schedule (24h cache)',
      fallbackUsed: true,
    };
  }
}

/** Queries RainViewer public weather-maps JSON for past and nowcast radar tile paths. */
async function fetchRainViewerMetadata(
  cacheProxyUrl: string
): Promise<RadarMetadataPayload> {
  const reqStart = performance.now();
  try {
    const res = await fetch(RAINVIEWER_API_URL, {
      method: 'GET',
      signal: AbortSignal.timeout(10000),
    });
    const rawText = await res.text();
    const durationMs = Math.max(1, Math.round(performance.now() - reqStart));

    debugLogger.recordApiRequest({
      method: 'GET',
      endpoint: 'rainviewer/weather-maps.json',
      baseHost: 'api.rainviewer.com',
      url: RAINVIEWER_API_URL,
      source: 'weather',
      status: res.status,
      ok: res.ok,
      durationMs,
      bytesReceived: Buffer.byteLength(rawText, 'utf8'),
      rawBody: rawText,
      error: res.ok ? undefined : `HTTP ${res.status}`,
      note: 'RainViewer European/Global radar frames',
    });

    if (!res.ok) {
      throw new Error(`RainViewer API returned HTTP ${res.status}`);
    }

    const json = JSON.parse(rawText);
    const host = String(json?.host || 'https://tilecache.rainviewer.com').replace(
      /\/+$/,
      ''
    );
    const pastRaw: any[] = Array.isArray(json?.radar?.past) ? json.radar.past : [];
    const nowcastRaw: any[] = Array.isArray(json?.radar?.nowcast)
      ? json.radar.nowcast
      : [];

    const frames: RadarFrame[] = [];
    for (let i = 0; i < pastRaw.length; i++) {
      const item = pastRaw[i];
      if (!item?.time || !item?.path) continue;
      frames.push({
        timestampSec: Number(item.time),
        isoTime: new Date(Number(item.time) * 1000).toISOString(),
        kind: i === pastRaw.length - 1 && nowcastRaw.length === 0 ? 'now' : 'past',
        tilePath: String(item.path),
      });
    }
    for (const item of nowcastRaw) {
      if (!item?.time || !item?.path) continue;
      frames.push({
        timestampSec: Number(item.time),
        isoTime: new Date(Number(item.time) * 1000).toISOString(),
        kind: 'forecast',
        tilePath: String(item.path),
      });
    }

    return {
      provider: 'rainviewer',
      fetchedAt: Date.now(),
      cacheProxyUrl,
      cacheProxyToken: TILE_PROXY_SECRET,
      host,
      maxNativeZoom: 7,
      frames,
      defaultFrameIndex: Math.max(0, pastRaw.length - 1),
      attribution: 'RainViewer Public API (Personal / Non-Commercial)',
      coverageNote:
        nowcastRaw.length > 0
          ? 'All Europe & Global • Past + Forecast • 24h image cache'
          : 'All Europe & Global • Past 2h (10-min steps) • Max native zoom 7 • 24h cache',
    };
  } catch (err: any) {
    const durationMs = Math.max(1, Math.round(performance.now() - reqStart));
    debugLogger.recordApiRequest({
      method: 'GET',
      endpoint: 'rainviewer/weather-maps.json',
      baseHost: 'api.rainviewer.com',
      url: RAINVIEWER_API_URL,
      source: 'weather',
      status: null,
      ok: false,
      durationMs,
      bytesReceived: 0,
      error: err?.message || String(err),
      note: 'RainViewer radar frame discovery failed',
    });

    return {
      provider: 'rainviewer',
      fetchedAt: Date.now(),
      cacheProxyUrl,
      cacheProxyToken: TILE_PROXY_SECRET,
      maxNativeZoom: 7,
      frames: [],
      defaultFrameIndex: 0,
      attribution: 'RainViewer Public API',
      coverageNote: 'All Europe & Global',
      error: err?.message || 'Failed to load RainViewer radar frames.',
    };
  }
}

/**
 * Fetches and caches live radar timestamps/layers for DWD GeoServer WMS or RainViewer,
 * ensuring the local 24h tile cache HTTP proxy is active and returned as `cacheProxyUrl`.
 */
export async function getRadarMetadata(
  provider: RadarProvider,
  force = false
): Promise<RadarMetadataPayload> {
  const cacheProxyUrl = await ensureRadarCacheServerStarted();

  if (!force) {
    const cached = cachedByProvider.get(provider);
    if (
      cached &&
      !cached.error &&
      Date.now() - cached.fetchedAt < METADATA_CACHE_TTL_MS
    ) {
      return { ...cached, cacheProxyUrl, cacheProxyToken: TILE_PROXY_SECRET };
    }
  }

  const existing = inFlightByProvider.get(provider);
  if (existing) {
    return existing;
  }

  const req = (
    provider === 'rainviewer'
      ? fetchRainViewerMetadata(cacheProxyUrl)
      : fetchDwdMetadata(cacheProxyUrl)
  )
    .then((payload) => {
      if (!payload.error) {
        cachedByProvider.set(provider, payload);
      }
      return payload;
    })
    .finally(() => {
      inFlightByProvider.delete(provider);
    });

  inFlightByProvider.set(provider, req);
  return req;
}
