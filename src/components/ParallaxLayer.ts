import L from 'leaflet';

/*
 * Параллакс-фон как слой Leaflet: по холсту на каждый слой фона, в панели под тайлами.
 *
 * Как в игре (Content.Client/Parallax/ParallaxOverlay.cs):
 *   сдвиг слоя на экране = -(камера - home) * (1 - slowness) * масштаб зума
 *   slowness 1 — слой прибит к экрану, 0 — движется вместе с картой.
 * home — центр станции, поэтому зум возле станции почти не сдвигает фон.
 *
 * Отличие от игры: размер картинки следует за зумом только в пределах [minScale, maxScale],
 * иначе при сильном отдалении фон превращается в мелкую рябь (в игре так далеко отдалить нельзя).
 *
 * Анимация зума — штатная Leaflet: на zoomanim каждому холсту ставится transform,
 * переводящий текущую картинку в конечную, а CSS-переход .leaflet-zoom-anim анимирует его вместе с тайлами.
 */

// Холст больше экрана на половину с каждой стороны, чтобы при анимации отдаления не было пустых краёв
const PADDING = 0.5;

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Слой фона из `map.json` (из прототипа параллакса карты в игре) */
export type ParallaxLayerConfig = {
  /** Путь картинки от базового URL карт, например `_parallax/bg.png` */
  url: string;
  /** 1 — слой прибит к экрану, 0 — движется вместе с картой */
  slowness: number;
  /** По умолчанию `[1, 1]` */
  scale?: [number, number];
  /** По умолчанию `true` */
  tiled?: boolean;
};

/** Пределы масштаба картинки фона при зуме */
export type ParallaxLayerOptions = L.LayerOptions & {
  minScale?: number;
  maxScale?: number;
};

type LayerState = {
  config: ParallaxLayerConfig;
  img: HTMLImageElement;
  canvas: HTMLCanvasElement | null;
  ctx: CanvasRenderingContext2D | null;
  pattern: CanvasPattern | null;
};

/** Сдвиг слоя от центра экрана (пиксели экрана) и масштаб картинки */
type DrawState = {
  x: number;
  y: number;
  scale: number;
};

export class ParallaxLayer extends L.Layer {
  declare options: Required<Pick<ParallaxLayerOptions, 'pane' | 'minScale' | 'maxScale'>> & ParallaxLayerOptions;

  private readonly home: [number, number];
  private readonly layers: LayerState[];
  private size: L.Point | null = null;
  private dpr = 1;
  private topLeft: L.Point | null = null;
  private center: L.LatLng | null = null;
  private zoom = 0;

  /**
   * @param baseUrl база для url слоёв
   * @param layers  слои от дальнего к ближнему
   * @param home    [x, y] — точка привязки фона в пикселях карты полного размера (y вниз)
   */
  constructor(baseUrl: string, layers: ParallaxLayerConfig[], home: [number, number], options?: ParallaxLayerOptions) {
    super();
    L.setOptions(this, { pane: 'parallaxPane', minScale: 0.5, maxScale: 2, ...options });
    this.home = home;
    this.layers = layers.map((config) => {
      const img = new Image();
      img.onload = () => this._map && this.redraw();
      img.src = `${baseUrl}/${config.url}`;
      return { config, img, canvas: null, ctx: null, pattern: null };
    });
  }

  onAdd(map: L.Map): this {
    let pane = map.getPane(this.options.pane);
    if (!pane) {
      pane = map.createPane(this.options.pane);
      pane.style.zIndex = '150'; // под тайлами (tilePane — 200)
      pane.style.pointerEvents = 'none';
    }

    for (const layer of this.layers) {
      layer.canvas = L.DomUtil.create('canvas', 'leaflet-zoom-animated', pane);
      layer.ctx = layer.canvas.getContext('2d');
      layer.pattern = null;
    }

    this.resize();
    return this;
  }

  onRemove(): this {
    for (const layer of this.layers) {
      if (layer.canvas)
        L.DomUtil.remove(layer.canvas);
      layer.canvas = null;
      layer.ctx = null;
    }
    return this;
  }

  getEvents(): { [name: string]: L.LeafletEventHandlerFn } {
    const events: { [name: string]: L.LeafletEventHandlerFn } = {
      move: this.redraw,
      zoom: this.redraw, // в том числе зум щипком — он без анимации
      viewreset: this.redraw,
      resize: this.resize,
    };
    if (this._map.options.zoomAnimation)
      events.zoomanim = this.animateZoom as L.LeafletEventHandlerFn;
    return events;
  }

  private resize(): void {
    const size = this._map.getSize();
    const dpr = window.devicePixelRatio || 1;
    this.size = size.multiplyBy(1 + 2 * PADDING).round();
    this.dpr = dpr;

    for (const { canvas } of this.layers) {
      if (!canvas) continue;
      canvas.width = Math.round(this.size.x * dpr);
      canvas.height = Math.round(this.size.y * dpr);
      canvas.style.width = `${this.size.x}px`;
      canvas.style.height = `${this.size.y}px`;
    }

    this.redraw();
  }

  private state(center: L.LatLng, zoom: number): DrawState[] {
    const zoomScale = Math.pow(2, zoom);
    const imageScale = clamp(zoomScale, this.options.minScale, this.options.maxScale);
    // Камера в пикселях карты полного размера (y вниз)
    const dx = center.lng - this.home[0];
    const dy = -center.lat - this.home[1];

    return this.layers.map(({ config }) => {
      const k = (1 - config.slowness) * zoomScale;
      return { x: -dx * k, y: -dy * k, scale: imageScale };
    });
  }

  private redraw(): void {
    const map = this._map;
    if (!map || !this.size) return;

    this.center = map.getCenter();
    this.zoom = map.getZoom();
    // Холст прибит к экрану: ставим его в левый верхний угол видимой области (с запасом)
    this.topLeft = map.containerPointToLayerPoint(map.getSize().multiplyBy(-PADDING)).round();

    const states = this.state(this.center, this.zoom);
    this.layers.forEach((layer, i) => {
      if (!layer.canvas) return;
      L.DomUtil.setPosition(layer.canvas, this.topLeft!); // заодно сбрасывает transform анимации
      this.draw(layer, states[i]);
    });
  }

  private draw(layer: LayerState, state: DrawState): void {
    const { ctx, img, config } = layer;
    const size = this.size;
    if (!ctx || !size) return;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, size.x, size.y);
    if (!img.complete || !img.naturalWidth) return;

    const [sx, sy] = config.scale ?? [1, 1];
    const w = img.naturalWidth * sx * state.scale;
    const h = img.naturalHeight * sy * state.scale;
    // Центр картинки (точка привязки слоя) в координатах холста; центр холста = центр экрана
    const x = size.x / 2 + state.x - w / 2;
    const y = size.y / 2 + state.y - h / 2;

    // Пиксель-арт: без сглаживания при увеличении
    ctx.imageSmoothingEnabled = state.scale < 1;

    if (config.tiled === false) {
      ctx.drawImage(img, x, y, w, h);
      return;
    }

    layer.pattern ??= ctx.createPattern(img, 'repeat');
    if (!layer.pattern) return;
    layer.pattern.setTransform(new DOMMatrix([sx * state.scale, 0, 0, sy * state.scale, x, y]));
    ctx.fillStyle = layer.pattern;
    ctx.fillRect(0, 0, size.x, size.y);
  }

  private animateZoom(e: L.ZoomAnimEvent): void {
    if (!this.size || !this.topLeft || !this.center) return;

    const from = this.state(this.center, this.zoom);
    const to = this.state(e.center, e.zoom);
    const cx = this.size.x / 2;
    const cy = this.size.y / 2;

    // Точка холста p должна попасть в c + to + (p - c - from) * r: это сдвиг + масштаб r от угла холста
    this.layers.forEach((layer, i) => {
      if (!layer.canvas) return;
      const r = to[i].scale / from[i].scale;
      const tx = cx + to[i].x - (cx + from[i].x) * r;
      const ty = cy + to[i].y - (cy + from[i].y) * r;
      L.DomUtil.setTransform(layer.canvas, this.topLeft!.add(L.point(tx, ty)), r);
    });
  }
}
