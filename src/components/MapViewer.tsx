import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import styles from './MapViewer.module.css';
import { MAPS_URL } from '../constants.js';
import { ParallaxLayer, type ParallaxLayerConfig } from './ParallaxLayer';

/** [x0, y0, x1, y1] в пикселях карты полного размера, y вниз */
type Bounds = [number, number, number, number];

/** `{MAPS_URL}/index.json` */
type MapIndex = {
  maps?: {
    /** Имя папки карты */
    id: string;
    name: string;
  }[];
};

/** `{MAPS_URL}/{maps.id}/map.json` */
type MapMeta = {
  id: string;
  name: string;
  tileSize: number;
  /** 0 — полный размер, каждый следующий в 2 раза меньше */
  levels: number;
  format: "webp" | "png";
  /** AABB всех гридов */
  bounds: Bounds;
  /**
   * Гриды карты. Тайлы должны лежать по пути: `{MAPS_URL}/{maps.id}/{grids.path}[/level]/{x}_{y}.{format}`,
   * x/y — индексы в общей системе координат карты.
   */
  grids: {
    id: string;
    /** Папка тайлов относительно папки карты */
    path: string;
    bounds: Bounds;
    /** У маленьких гридов уровней меньше, чем у карты; по умолчанию `MapMeta.levels` */
    levels?: number;
  }[];
  /** Слои фона от дальнего к ближнему; только при рендере с `--parallax` */
  parallax?: ParallaxLayerConfig[];
};

type MapViewerProps = {
  baseUrl?: string;
};

const TRANSPARENT_PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const MAX_ZOOM = 3;
// Пикселей на игровой тайл на уровне 0 (EyeManager.PixelsPerMeter)
const TILE_PX = 32;

// Центр экрана в игровых тайлах от левого верхнего угла станции
const tileAt = (latLng: L.LatLng) => ({ x: Math.floor(latLng.lng / TILE_PX), y: Math.floor(-latLng.lat / TILE_PX) });

// Пиксель карты (y вниз) <-> координаты Leaflet в CRS.Simple на зуме 0
const toLatLng = (x: number, y: number): L.LatLng => L.latLng(-y, x);
const toBounds = ([x0, y0, x1, y1]: Bounds): L.LatLngBounds => L.latLngBounds(toLatLng(x0, y0), toLatLng(x1, y1));

function parseHash(): { id: string | null; view: { x: number; y: number; z: number } | null } {
  let hash: string;
  try {
    hash = decodeURIComponent(window.location.hash.slice(1));
  } catch {
    return { id: null, view: null }; // битый хэш вроде `#%`
  }
  const [id, x, y, z] = hash.split('/');
  const view = [x, y, z].map(Number);
  return {
    id: id || null,
    // В ссылке — тайлы, в вьювере — пиксели (центр тайла)
    view: view.every(Number.isFinite) && z !== undefined
      ? { x: (view[0] + 0.5) * TILE_PX, y: (view[1] + 0.5) * TILE_PX, z: view[2] }
      : null,
  };
}

function writeHash(id: string, map: L.Map): void {
  const { x, y } = tileAt(map.getCenter());
  const hash = `#${encodeURIComponent(id)}/${x}/${y}/${map.getZoom()}`;
  if (window.location.hash !== hash)
    history.replaceState(null, '', hash);
}

function createGridLayer(baseUrl: string, meta: MapMeta, grid: MapMeta['grids'][number]): L.TileLayer {
  const levels = grid.levels ?? meta.levels;
  const layer = L.tileLayer(TRANSPARENT_PIXEL, {
    tileSize: meta.tileSize,
    minNativeZoom: -(levels - 1),
    maxNativeZoom: 0,
    minZoom: -meta.levels,
    maxZoom: MAX_ZOOM,
    bounds: toBounds(grid.bounds),
    noWrap: true,
    errorTileUrl: TRANSPARENT_PIXEL,
    keepBuffer: 4,
  });

  layer.getTileUrl = (coords: L.Coords) =>
    `${baseUrl}/${encodeURIComponent(meta.id)}/${grid.path}/${-coords.z}/${coords.x}_${coords.y}.${meta.format}`;

  return layer;
}

export default function MapViewer({ baseUrl = MAPS_URL }: MapViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const layersRef = useRef<L.Layer[]>([]);
  const pendingViewRef = useRef<ReturnType<typeof parseHash>['view']>(null);

  const [maps, setMaps] = useState<MapIndex['maps'] | null>(null);
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [copied, setCopied] = useState(false);
  const [position, setPosition] = useState<ReturnType<typeof tileAt> | null>(null);

  // Создание карты Leaflet
  useEffect(() => {
    if (!containerRef.current) return;
    const map = L.map(containerRef.current, {
      crs: L.CRS.Simple,
      zoomSnap: 0.5,
      zoomDelta: 0.5,
      wheelPxPerZoomLevel: 120,
      maxZoom: MAX_ZOOM,
      attributionControl: false,
    });
    // Leaflet падает при перетаскивании карты без вида, поэтому задаём его сразу
    map.setView([0, 0], 0);
    mapRef.current = map;

    // Пиксельная графика: без сглаживания при увеличении больше 100%
    const updatePixelated = () =>
      containerRef.current?.classList.toggle(styles.pixelated, map.getZoom() > 0);
    map.on('zoomend', updatePixelated);

    // Координаты на кнопке: перерисовка только при смене тайла
    const onPositionChange = () => {
      const tile = tileAt(map.getCenter());
      setPosition((p) => (p && p.x === tile.x && p.y === tile.y ? p : tile));
    };
    map.on('move', onPositionChange);

    return () => {
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Список карт + выбор из адреса
  useEffect(() => {
    let cancelled = false;
    fetch(`${baseUrl}/index.json`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.statusText))))
      .then((data: MapIndex) => {
        if (cancelled) return;
        const list = data.maps ?? [];
        setMaps(list);
        if (list.length === 0) {
          setStatus('error');
          return;
        }
        const { id, view } = parseHash();
        const initial = list.find((m) => m.id === id) ?? list[0];
        pendingViewRef.current = initial.id === id ? view : null;
        setCurrentId(initial.id);
      })
      .catch(() => !cancelled && setStatus('error'));
    return () => { cancelled = true; };
  }, [baseUrl]);

  // Переход по ссылке с другим хэшем без перезагрузки страницы
  useEffect(() => {
    if (!maps) return;
    const onHashChange = () => {
      const { id, view } = parseHash();
      if (!id || !maps.some((m) => m.id === id)) return;
      if (id !== currentId) {
        pendingViewRef.current = view;
        setCurrentId(id);
      } else if (view) {
        mapRef.current?.setView(toLatLng(view.x, view.y), view.z);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [maps, currentId]);

  // Загрузка выбранной карты
  useEffect(() => {
    const map = mapRef.current;
    if (!currentId || !map) return;

    let cancelled = false;
    setStatus('loading');

    fetch(`${baseUrl}/${encodeURIComponent(currentId)}/map.json`, { cache: 'no-cache' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.statusText))))
      .then((meta: MapMeta) => {
        if (cancelled) return;

        layersRef.current.forEach((layer) => layer.remove());
        layersRef.current = meta.grids.map((grid) => createGridLayer(baseUrl, meta, grid).addTo(map));

        // Фон привязан к центру станции, как в игре к её позиции
        if (meta.parallax?.length) {
          const [x0, y0, x1, y1] = meta.bounds;
          const home: [number, number] = [(x0 + x1) / 2, (y0 + y1) / 2];
          layersRef.current.push(new ParallaxLayer(baseUrl, meta.parallax, home).addTo(map));
        }

        const bounds = toBounds(meta.bounds);
        map.setMinZoom(-meta.levels);
        map.setMaxBounds(bounds.pad(0.5));

        const view = pendingViewRef.current;
        pendingViewRef.current = null;
        if (view)
          map.setView(toLatLng(view.x, view.y), view.z, { animate: false });
        else
          map.fitBounds(bounds, { animate: false });

        setStatus('ready');
      })
      .catch(() => !cancelled && setStatus('error'));

    const onMoveEnd = () => writeHash(currentId, map);
    map.on('moveend', onMoveEnd);

    return () => {
      cancelled = true;
      map.off('moveend', onMoveEnd);
    };
  }, [baseUrl, currentId]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      
    }
  };

  return (
    <div className={styles.wrapper}>
      <div className={styles.toolbar}>
        <div className={styles.mapList} role="tablist" aria-label="Выбор карты">
          {maps?.map((m) => (
            <button
              key={m.id}
              type="button"
              role="tab"
              aria-selected={m.id === currentId}
              className={`${styles.mapButton} ${m.id === currentId ? styles.active : ''}`}
              onClick={() => {
                pendingViewRef.current = null;
                setCurrentId(m.id);
              }}
            >
              {m.name}
            </button>
          ))}
        </div>

        <button
          type="button"
          className={`${styles.coordsCard} ${copied ? styles.copied : ''}`}
          onClick={handleCopy}
          disabled={status !== 'ready'}
          title="Нажмите, чтобы скопировать ссылку на это место"
        >
          <div className={styles.coordsGroup}>
            <span className={styles.coordsLabel}>x:</span>
            <span className={styles.coordsValue}>{position?.x ?? '—'}</span>
            <span className={styles.coordsLabel}>; y:</span>
            <span className={styles.coordsValue}>{position?.y ?? '—'}</span>
          </div>

          <div className={styles.copyBadge}>
            <span className={`${styles.badgeState} ${copied ? styles.badgeHidden : ''}`} aria-hidden={copied}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
              <span>Копировать</span>
            </span>
            <span className={`${styles.badgeState} ${copied ? '' : styles.badgeHidden}`} aria-hidden={!copied}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <span>Скопировано</span>
            </span>
          </div>
        </button>
      </div>

      <div className={styles.viewer}>
        <div ref={containerRef} className={styles.map} />

        {status === 'loading' && <div className={styles.overlay}>Загрузка карты…</div>}
        {status === 'error' && (
          <div className={styles.overlay}>
            Карты пока недоступны. Попробуйте позже.
          </div>
        )}
      </div>
    </div>
  );
}
