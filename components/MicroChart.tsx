"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { buildDisplayCandles, gridPhase } from "@/lib/candles";
import {
  barsSince,
  capacityFor,
  clampBars,
  DEFAULT_BARS,
  isLive,
  LIVE_PAN,
  MIN_BARS,
  offsetOf,
  panRange,
  panTo,
  RIGHT_MARGIN_PX,
  scaleRange,
  zoomBars,
  type PanState,
  type PriceRange,
} from "@/lib/chartViewport";
import type { LiveView } from "@/lib/contractFeed";
import { fmtPrice, fmtUsd } from "@/lib/format";
import type { Formation } from "@/lib/formations";
import type { ActiveOverlays } from "@/lib/indicators";
import { bucketLiquidations, type LiqBucket } from "@/lib/liqBuckets";
import type { LiqPoint } from "@/lib/liquidations";
import type { PriceAlert } from "@/lib/priceAlerts";
import type { Candle } from "@/lib/types";
import { paintChart } from "./chart/paintChart";
import {
  bucketMsFor,
  chartTfLabel,
  DRAG_THRESHOLD_PX,
  fmtTime,
  FORMATION_FUTURE_BARS,
  FREE_PX,
  indexOfTime,
  LONG_PRESS_MS,
  MACD_H,
  PLUS_PX,
  PLUS_REACH,
  plusAt,
  priceAt,
  stamp,
  TIME_H,
  ZOOM_STEP,
  type ChartTimeframe,
  type Hover,
  type Painted,
} from "./chart/shared";
import { cx } from "./ui/primitives";

/** What the chart needs from a live feed (lib/contractFeed.ts ContractFeed implements it). */
export interface LiveCandleSource {
  onTick: (fn: () => void) => () => void;
  live: () => LiveView;
}

const EMPTY: readonly Candle[] = [];
const NO_OVERLAYS: ActiveOverlays = {};
const NO_ALERTS: readonly PriceAlert[] = [];

interface ViewState extends PanState {
  /** null = as many as the chart's size shows at 100%. */
  bars: number | null;
  /** Future slots that were reserved when the pan began, kept so candles don't change width. */
  pad: number;
  /** Price range set by hand; null = fit the visible candles. */
  range: PriceRange | null;
}
/** Following live, auto-scaled. */
/** Height, candles shown at 100% and the most that fit, per size of the coin page. */
const SIZE = {
  sheet: { height: "min(240px, max(150px, 45vh))", bars: DEFAULT_BARS, max: 60 }, // shorter on a phone held sideways: the page has to stay scrollable around it
  half: { height: "clamp(240px, 42dvh, 480px)", bars: 54, max: 120 },
  full: { height: "max(260px, 100dvh - 180px)", bars: 110, max: 200 }, // all that the bars around it leave
} as const;
const HOME = { ...LIVE_PAN, pad: 0, range: null } as const;

type Gesture =
  | { kind: "none" }
  | {
      kind: "pending" | "pan";
      pointerId: number;
      startX: number;
      startY: number;
      slotW: number;
      pad: number;
      /** Where the sideways move began, the offset it moves and the newest candle then; null until it takes over. */
      side: { x: number; offset: number; newestT: number } | null;
      /** Where the vertical move began and the range it moves; null until it takes over. */
      free: { y: number; range: PriceRange } | null;
    }
  | { kind: "scale"; pointerId: number; startY: number; range: PriceRange; moved: boolean }
  /** Touch: a drag moves the crosshair instead of the chart. */
  | { kind: "cross"; pointerId: number; startX: number; startY: number; from: { x: number; y: number }; moved: boolean; opened: boolean }
  | { kind: "pinch"; startDist: number; startBars: number };

function ToolButton({
  children,
  onClick,
  label,
  disabled,
  active,
  testId,
}: {
  children: ReactNode;
  onClick: () => void;
  label: string;
  disabled?: boolean;
  active?: boolean;
  testId: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      aria-pressed={active}
      data-testid={testId}
      className={cx(
        "num inline-flex h-6 min-w-6 items-center justify-center px-1.5 text-[11px] tabular-nums transition-colors",
        "[&+&]:border-l [&+&]:border-line disabled:cursor-not-allowed disabled:text-fg-3 disabled:opacity-60",
        active ? "bg-row-hover text-fg" : "text-fg-2 hover:bg-row-hover hover:text-fg",
      )}
    >
      {children}
    </button>
  );
}

export function MicroChart({
  candles,
  timeframe,
  size = "sheet",
  emptyLabel,
  timeframeControl,
  livePrice,
  formatPrice = fmtPrice,
  bgPrice = true,
  smooth = true,
  liqOverlay = false,
  macd = false,
  overlays = NO_OVERLAYS,
  indicators,
  liquidations,
  live,
  tfIntervalMs = 60_000,
  formation = null,
  alerts = NO_ALERTS,
  onAddAlert,
}: {
  candles: readonly Candle[];
  timeframe: ChartTimeframe;
  /** Candle interval of the "TF" series (ms). */
  tfIntervalMs?: number;
  /** Detected formation on the displayed series (drawn when non-null). */
  formation?: Formation | null;
  /** Price alerts of this coin, drawn as lines. */
  alerts?: readonly PriceAlert[];
  /** Set an alert at the crosshair's price (the "+" on the price axis). `text` is the price as shown. */
  onAddAlert?: (price: number, text: string) => void;
  size?: keyof typeof SIZE;
  emptyLabel: string;
  /** The timeframe buttons, rendered in the toolbar after the zoom controls. */
  timeframeControl?: ReactNode;
  /** Live last price for the background watermark (falls back to the newest close). */
  livePrice?: number | null;
  /** Shared price formatter (same decimals as the drawer's price strip). */
  formatPrice?: (p: number) => string;
  /** Background price watermark (setting lives in the drawer's cog). */
  bgPrice?: boolean;
  /** Smooth candles on 10S/1S (setting lives in the drawer's cog). 1M and "TF" are exchange OHLC and stay raw. */
  smooth?: boolean;
  /** MACD strip with divergences (setting lives in the drawer's cog). */
  macd?: boolean;
  overlays?: ActiveOverlays;
  /** The indicators button, rendered in the toolbar after the zoom controls. */
  indicators?: ReactNode;
  /** Draw liquidation bars over the volume bars (setting lives in the drawer's cog). */
  liqOverlay?: boolean;
  /** Cross-exchange liquidation events for this coin (rolling window + session tape). */
  liquidations?: readonly LiqPoint[];
  /**
   * Live feed fast path. When given, the canvas reads the feed's own 1M / 10S / 1S buffers and
   * repaints on the next animation frame after every tick, independently of React renders.
   */
  live?: LiveCandleSource | null;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hoverRef = useRef<Hover | null>(null);
  const sizeRef = useRef({ w: 0, h: 240, dpr: 1 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<Gesture>({ kind: "none" });
  /** The candle under the crosshair, as last painted: it changes with the pointer, but also with new candles and zoom. */
  const [hoverT, setHoverT] = useState<number | null>(null);
  const hoverTRef = useRef<number | null>(null);
  // Axis width measured during draw (canvas text metrics). Kept in state so the Live pill and
  // the pointer math line up with the drawn plot. Only updated when it actually changes.
  const [axisW, setAxisW] = useState(58);
  const [views, setViews] = useState<Record<ChartTimeframe, ViewState>>({
    "1M": { bars: null, ...HOME },
    "10S": { bars: null, ...HOME },
    "1S": { bars: null, ...HOME },
    TF: { bars: null, ...HOME },
  });
  // Another timeframe starts live and auto-scaled; its zoom is kept.
  const viewKey = `${timeframe}:${tfIntervalMs}`;
  const [shownKey, setShownKey] = useState(viewKey);
  if (shownKey !== viewKey) {
    setShownKey(viewKey);
    setViews((all) => ({ ...all, [timeframe]: { ...all[timeframe], ...HOME } }));
  }
  const plusRef = useRef<HTMLSpanElement>(null);
  /** The pointer went down on the "+". */
  const plusDown = useRef(false);
  const paintedRef = useRef<Painted | null>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Smoothing targets the fast trade-built charts. 1M and bias-timeframe candles are exchange OHLC and stay raw.
  const smoothActive = smooth && (timeframe === "10S" || timeframe === "1S");
  // Liquidations summed per candle bucket, on the candles' own grid (weekly ones open on Monday).
  const bucketMs = bucketMsFor(timeframe, tfIntervalMs);
  const bucketPhase = candles.length ? gridPhase(candles[candles.length - 1].t, bucketMs) : 0;
  const liqByBucket = useMemo(
    () => (liqOverlay && liquidations?.length ? bucketLiquidations(liquidations, bucketMs, bucketPhase) : null),
    [liqOverlay, liquidations, bucketMs, bucketPhase],
  );

  // ---- derived viewport (render scope: plain values, no refs) ----
  const capacity = timeframe === "TF" ? SIZE[size].max : capacityFor(timeframe);
  const homeBars = clampBars(SIZE[size].bars, capacity);
  const view = views[timeframe];
  const visibleBars = clampBars(view.bars ?? homeBars, capacity);
  const times = candles.map((c) => c.t);
  const rightOffset = offsetOf(times, view, visibleBars);
  const following = isLive(view);
  const n = candles.length;
  const zoomPct = Math.round((homeBars / visibleBars) * 100);

  const setView = useCallback(
    (fn: (v: ViewState) => ViewState) => setViews((all) => ({ ...all, [timeframe]: fn(all[timeframe]) })),
    [timeframe],
  );

  // ---- Tick-to-canvas engine ----
  // Everything the frame needs lives in refs, so a live tick repaints the canvas on the next
  // animation frame without a React render. React renders (every 250ms flush, zoom, pan, settings)
  // only refresh these refs and schedule the same frame.
  const candles1mRef = useRef<readonly Candle[]>(timeframe === "1M" ? candles : EMPTY);
  const candles10sRef = useRef<readonly Candle[]>(timeframe === "10S" ? candles : EMPTY);
  const candles1sRef = useRef<readonly Candle[]>(timeframe === "1S" ? candles : EMPTY);
  // The bias-timeframe series is owned by the drawer's cache; the live feed mutates it in place on every tick.
  const candlesTfRef = useRef<readonly Candle[]>(timeframe === "TF" ? candles : EMPTY);
  const formationRef = useRef<Formation | null>(formation);
  const livePriceRef = useRef<number | null>(livePrice ?? null);
  const liqBucketsRef = useRef<ReadonlyMap<number, LiqBucket> | null>(liqByBucket);
  const alertsRef = useRef(alerts);
  const liveRef = useRef<LiveCandleSource | null>(live ?? null);
  const rafIdRef = useRef<number | null>(null);
  const frameSeqRef = useRef(0);
  const axisWRef = useRef(axisW);
  const paramsRef = useRef({
    timeframe,
    visibleBars,
    view,
    smoothActive,
    emptyLabel,
    formatPrice,
    bgPrice,
    macd,
    overlays,
    legend: liqOverlay,
    tfIntervalMs,
  });

  const drawCanvas = useCallback(() => {
    rafIdRef.current = null;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const L = liveRef.current;
    if (L) {
      // Read the feed's buffers at paint time: the freshest data, whatever happened since the tick.
      const v = L.live();
      candles1mRef.current = v.min1;
      candles10sRef.current = v.sec10;
      candles1sRef.current = v.sec1;
      livePriceRef.current = v.price;
    }
    const P = paramsRef.current;
    const candles =
      P.timeframe === "1M"
        ? candles1mRef.current
        : P.timeframe === "10S"
          ? candles10sRef.current
          : P.timeframe === "TF"
            ? candlesTfRef.current
            : candles1sRef.current;
    const n = candles.length;
    const rightOffset = offsetOf(
      candles.map((c) => c.t),
      P.view,
      P.visibleBars,
    );
    const wp = livePriceRef.current ?? candles[n - 1]?.c ?? null;
    let painted: Painted | null = null;
    try {
      painted = paintChart(
        canvas,
        sizeRef.current,
        {
          candles,
          display: buildDisplayCandles(candles, P.smoothActive),
          smoothActive: P.smoothActive,
          liqByBucket: liqBucketsRef.current,
          timeframe: P.timeframe,
          emptyLabel: P.emptyLabel,
          visibleBars: P.visibleBars,
          rightOffset,
          live: isLive(P.view),
          pad: P.view.pad,
          range: P.view.range,
          alerts: alertsRef.current,
          watermarkText: P.bgPrice && wp !== null && wp > 0 ? P.formatPrice(wp) : "",
          formatPrice: P.formatPrice,
          axisW: axisWRef.current,
          intervalMs: P.tfIntervalMs,
          macd: P.macd,
          overlays: P.overlays,
          legend: P.legend,
          formation: formationRef.current,
        },
        hoverRef.current,
        (w) => {
          if (w === axisWRef.current) return;
          axisWRef.current = w;
          setAxisW(w);
        },
      );
    } catch (e) {
      // A bad frame must not kill the render loop; the next tick redraws from scratch.
      if (process.env.NODE_ENV !== "production") console.warn("[MicroChart] draw failed", e);
    }
    if (painted) paintedRef.current = painted;
    const under = painted?.hoverT ?? null;
    if (under !== hoverTRef.current) {
      hoverTRef.current = under;
      setHoverT(under);
    }
    // The "+" is moved directly: no render per pointer move.
    const plus = plusRef.current;
    if (plus) {
      const hover = hoverRef.current;
      const at = plusAt(hover, painted);
      plus.style.visibility = at ? "visible" : "hidden";
      if (at) plus.style.transform = `translate(${at.x - PLUS_PX / 2}px, ${at.y - PLUS_PX / 2}px)`;
      const hot = !!at && !!hover && !hover.touch && Math.abs(hover.x - at.x) <= PLUS_REACH.mouse;
      if (plus.dataset.hot !== String(hot)) {
        plus.dataset.hot = String(hot);
        canvas.title = hot ? "Alert me once at this price" : "";
      }
    }
    // Instrumentation for latency / live-candle checks: which frame, the live candle, when.
    canvas.dataset.frame = String(++frameSeqRef.current);
    canvas.dataset.lastClose = n ? String(candles[n - 1].c) : "";
    canvas.dataset.lastOpen = n ? String(candles[n - 1].o) : "";
    canvas.dataset.lastHigh = n ? String(candles[n - 1].h) : "";
    canvas.dataset.lastLow = n ? String(candles[n - 1].l) : "";
    canvas.dataset.lastT = n ? String(candles[n - 1].t) : "";
    canvas.dataset.prevClose = n > 1 ? String(candles[n - 2].c) : "";
    canvas.dataset.drawnAt = stamp();
  }, []);

  /** Coalesces any number of ticks into one paint on the next animation frame. */
  const scheduleDraw = useCallback(() => {
    if (!rafIdRef.current) rafIdRef.current = requestAnimationFrame(drawCanvas);
  }, [drawCanvas]);
  const schedule = scheduleDraw;

  // Every React render refreshes the frame inputs (before paint) and queues a frame.
  useLayoutEffect(() => {
    alertsRef.current = alerts;
    paramsRef.current = { timeframe, visibleBars, view, smoothActive, emptyLabel, formatPrice, bgPrice, macd, overlays, legend: liqOverlay, tfIntervalMs };
    formationRef.current = formation;
    if (timeframe === "TF") candlesTfRef.current = candles;
    liqBucketsRef.current = liqByBucket;
    liveRef.current = live ?? null;
    axisWRef.current = axisW;
    if (!live) {
      if (timeframe === "1M") candles1mRef.current = candles;
      else if (timeframe === "10S") candles10sRef.current = candles;
      else candles1sRef.current = candles;
      livePriceRef.current = livePrice ?? null;
    }
    scheduleDraw();
  });

  // Live ticks (push.deal / push.ticker / push.kline) go straight to the canvas.
  useEffect(() => (live ? live.onTick(scheduleDraw) : undefined), [live, scheduleDraw]);

  // Backing store = CSS size × devicePixelRatio, so text and lines stay sharp on HiDPI screens.
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const resize = () => {
      const dpr = Math.min(3, window.devicePixelRatio || 1);
      const w = Math.floor(wrap.clientWidth);
      const h = Math.floor(wrap.clientHeight);
      const cur = sizeRef.current;
      if (cur.w === w && cur.h === h && cur.dpr === dpr && canvas.width === Math.round(w * dpr)) return;
      sizeRef.current = { w, h, dpr };
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      // Setting the size clears the canvas: paint now, or it stays blank until the next frame.
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
      drawCanvas();
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(wrap);
    // Redraw on theme change (colors and watermark come from the theme) and once web fonts load.
    const mo = new MutationObserver(schedule);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    void document.fonts?.ready.then(schedule);
    // Matches one zoom level only, so it is renewed after every change.
    let mq: MediaQueryList | null = null;
    const watchDpr = () => {
      mq?.removeEventListener("change", onDpr);
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      mq.addEventListener("change", onDpr);
    };
    const onDpr = () => {
      resize();
      watchDpr();
    };
    watchDpr();
    return () => {
      ro.disconnect();
      mo.disconnect();
      mq?.removeEventListener("change", onDpr);
    };
  }, [schedule, drawCanvas]);

  useEffect(
    () => () => {
      clearTimeout(pressTimer.current);
      if (rafIdRef.current !== null) cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    },
    [],
  );

  // ---- interactions ----
  // A drag belongs to the timeframe it began on.
  useEffect(() => {
    gesture.current = { kind: "none" };
    pointers.current.clear();
    clearTimeout(pressTimer.current);
  }, [viewKey]);

  // Same geometry as the frame: future slots are reserved while a formation projection follows live.
  const reserving = !!formation && candles.some((c) => c.t === formation.times[0]);
  const pad = following ? (reserving ? FORMATION_FUTURE_BARS : 0) : view.pad;
  const slotWidth = () => Math.max(10, Math.max(10, sizeRef.current.w - axisW) - RIGHT_MARGIN_PX) / (visibleBars + pad);

  const zoomBy = (factor: number) => setView((v) => ({ ...v, bars: zoomBars(clampBars(v.bars ?? homeBars, capacity), factor, capacity) }));
  const zoomTo = (bars: number) => setView((v) => ({ ...v, bars: clampBars(bars, capacity) }));
  const panBy = (bars: number) =>
    setView((v) => {
      const from = offsetOf(times, v, visibleBars);
      const to = panTo(times, from + bars, visibleBars);
      // Small steps away from live add up instead of snapping back to it.
      const next = isLive(to) && Math.abs(from + bars) > Math.abs(from) ? { anchorT: null, shift: from + bars } : to;
      return { ...v, ...next, pad };
    });
  const setRange = (range: PriceRange | null) => setView((v) => ({ ...v, range }));
  const goLive = () => setView((v) => ({ ...v, ...HOME }));
  const resetZoom = () => setView(() => ({ bars: null, ...HOME }));

  // Wheel / trackpad: vertical = zoom (follow mode keeps the newest bar anchored right),
  // horizontal = pan. A native non-passive listener, so the page doesn't scroll.
  const wheelRef = useRef<(e: WheelEvent) => void>(() => {});
  useEffect(() => {
    wheelRef.current = (e: WheelEvent) => {
      if (n === 0) return;
      e.preventDefault();
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        panBy(-e.deltaX / slotWidth());
        return;
      }
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1; // lines / pages -> px
      const factor = Math.exp((e.deltaY * unit) / 300);
      // Fractions of a bar add up: a trackpad sends many small steps.
      setView((v) => ({ ...v, bars: Math.min(capacity, Math.max(MIN_BARS, Math.min(v.bars ?? homeBars, capacity) * factor)) }));
    };
  });
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const onWheel = (e: WheelEvent) => wheelRef.current(e);
    wrap.addEventListener("wheel", onWheel, { passive: false });
    return () => wrap.removeEventListener("wheel", onWheel);
  }, []);

  const localPoint = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onAxis = (x: number) => x > sizeRef.current.w - axisW;

  const updateHover = (pt: { x: number; y: number } | null, touch = false) => {
    hoverRef.current = pt && { x: pt.x, y: pt.y, touch };
    schedule();
  };
  const overPlus = (pt: { x: number; y: number }, touch: boolean) => {
    const at = onAddAlert ? plusAt(hoverRef.current, paintedRef.current) : null;
    const reach = PLUS_REACH[touch ? "touch" : "mouse"];
    return at !== null && Math.abs(pt.x - at.x) <= reach && Math.abs(pt.y - at.y) <= reach;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const pt = localPoint(e);
    pointers.current.set(e.pointerId, pt);
    try {
      e.currentTarget.setPointerCapture(e.pointerId); // keep the drag even if the pointer leaves the canvas
    } catch {
      /* NotFoundError for pointers that are no longer active (e.g. synthetic or interrupted touches) */
    }
    clearTimeout(pressTimer.current);
    plusDown.current = false;
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = { kind: "pinch", startDist: Math.hypot(a.x - b.x, a.y - b.y) || 1, startBars: visibleBars };
      updateHover(null);
      return;
    }
    if (pointers.current.size !== 1 || n === 0) return;
    const pointerId = e.pointerId;
    const at = { pointerId, startX: pt.x, startY: pt.y };
    const touch = e.pointerType !== "mouse";
    if (!touch) updateHover(pt);
    plusDown.current = overPlus(pt, touch);
    if (onAxis(pt.x) && paintedRef.current) {
      gesture.current = { kind: "scale", pointerId, startY: pt.y, range: paintedRef.current.range, moved: false };
    } else if (touch && hoverRef.current) {
      gesture.current = { kind: "cross", ...at, from: hoverRef.current, moved: false, opened: false };
    } else {
      gesture.current = { kind: "pending", ...at, slotW: slotWidth(), pad, side: null, free: null };
      if (touch) {
        pressTimer.current = setTimeout(() => {
          if (gesture.current.kind !== "pending") return;
          gesture.current = { kind: "cross", ...at, from: pt, moved: false, opened: true };
          updateHover(pt, true);
        }, LONG_PRESS_MS);
      }
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    const pt = localPoint(e);
    if (e.pointerType === "mouse" && e.buttons === 0 && gesture.current.kind !== "none") {
      gesture.current = { kind: "none" }; // the button came up where we couldn't see it
      pointers.current.delete(e.pointerId);
    }
    if (pointers.current.has(e.pointerId)) pointers.current.set(e.pointerId, pt);
    const g = gesture.current;
    const painted = paintedRef.current;
    if (g.kind === "pinch" && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      zoomTo(g.startBars * (g.startDist / dist)); // fingers apart -> fewer bars (zoom in)
      return;
    }
    if (g.kind !== "none" && g.kind !== "pinch" && g.pointerId === e.pointerId && painted) {
      if (g.kind === "scale") {
        const dy = pt.y - g.startY;
        if (!g.moved && Math.abs(dy) < DRAG_THRESHOLD_PX) return;
        g.moved = true;
        updateHover(null);
        setRange(scaleRange(g.range, dy, painted.priceH));
        return;
      }
      const dx = pt.x - g.startX;
      const dy = pt.y - g.startY;
      if (g.kind === "cross") {
        if (!g.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        g.moved = true;
        const { w, h } = sizeRef.current;
        updateHover({ x: Math.min(w - axisW - 1, Math.max(0, g.from.x + dx)), y: Math.min(h - TIME_H, Math.max(0, g.from.y + dy)) }, true);
        return;
      }
      if (g.kind === "pending") {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
        clearTimeout(pressTimer.current);
        g.kind = "pan";
        updateHover(null);
      }
      // Each direction leaves auto-scale, or live, only after a clear move that way; then it is free.
      const clear = FREE_PX[e.pointerType === "mouse" ? "mouse" : "touch"];
      if (!g.free) {
        const slack = view.range ? 0 : clear;
        if (Math.abs(dy) >= slack) g.free = { y: g.startY + Math.sign(dy) * slack, range: painted.range };
      }
      if (!g.side) {
        const slack = following ? clear : 0;
        if (Math.abs(dx) >= slack) g.side = { x: g.startX + Math.sign(dx) * slack, offset: rightOffset, newestT: times[n - 1] };
      }
      const range = g.free ? panRange(g.free.range, pt.y - g.free.y, painted.priceH) : null;
      // Drag right = pull older bars into view (offset grows). Drag left = toward live, and past it.
      // The candles stay under the pointer while new ones arrive.
      const pan = g.side ? panTo(times, g.side.offset + barsSince(times, g.side.newestT) + (pt.x - g.side.x) / g.slotW, visibleBars, false) : null;
      setView((v) => ({ ...v, ...pan, pad: g.pad, range: range ?? v.range }));
      return;
    }
    if (e.pointerType === "mouse") {
      updateHover(pt);
      e.currentTarget.style.cursor = overPlus(pt, false) ? "pointer" : onAxis(pt.x) ? "ns-resize" : "";
    }
  };

  const endPointer = (e: ReactPointerEvent<HTMLCanvasElement>) => {
    clearTimeout(pressTimer.current);
    const g = gesture.current;
    const up = e.type === "pointerup";
    pointers.current.delete(e.pointerId);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
    if (pointers.current.size === 0 || g.kind === "pinch") gesture.current = { kind: "none" }; // lifting one finger ends the pinch
    if (g.kind === "pan") setView((v) => ({ ...v, ...panTo(times, offsetOf(times, v, visibleBars), visibleBars) })); // next to live: follow it
    if (!up) return;
    if (plusDown.current && (g.kind === "pending" || ((g.kind === "scale" || g.kind === "cross") && !g.moved))) addAlertHere();
    else if (e.pointerType === "mouse") updateHover(localPoint(e));
    // Touch: a tap shows the crosshair, the next one hides it.
    else if (g.kind === "pending") updateHover(localPoint(e), true);
    else if (g.kind === "cross" && !g.moved && !g.opened) updateHover(null);
  };

  const onPointerLeave = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.pointerType === "mouse" && gesture.current.kind === "none") updateHover(null);
  };

  const addAlertHere = () => {
    const at = hoverRef.current;
    if (!at || !paintedRef.current) return;
    const text = formatPrice(priceAt(paintedRef.current, at.y));
    const price = Number(text.replace(/,/g, "")); // exactly what the label says
    if (price > 0) onAddAlert?.(price, text);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLCanvasElement>) => {
    if (e.key === "+" || e.key === "=") zoomBy(1 / ZOOM_STEP);
    else if (e.key === "-" || e.key === "_") zoomBy(ZOOM_STEP);
    else if (e.key === "ArrowLeft") panBy(Math.max(1, Math.round(visibleBars / 6)));
    else if (e.key === "ArrowRight") panBy(-Math.max(1, Math.round(visibleBars / 6)));
    else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && paintedRef.current) {
      const { range, priceH } = paintedRef.current;
      setRange(panRange(range, (e.key === "ArrowUp" ? 1 : -1) * priceH * 0.1, priceH));
    }
    else if (e.key === "End") goLive();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const shown = (hoverT !== null ? candles[indexOfTime(candles, hoverT)] : undefined) ?? candles[n - 1] ?? null;
  const up = shown ? shown.c >= shown.o : true;
  const shownLiq = shown && liqByBucket ? liqByBucket.get(shown.t) : undefined;

  return (
    <div className="min-w-0">
      {/* Toolbar: zoom, then the timeframes. One line on desktop; on phones the timeframes get their own full-width line. */}
      <div className="relative mb-1 flex flex-wrap items-center gap-x-2 gap-y-1.5" data-testid="chart-toolbar">
        <div className="inline-flex shrink-0 items-stretch overflow-hidden rounded-[3px] border border-line" role="group" aria-label="Chart zoom">
          <ToolButton label="Zoom out" testId="zoom-out" onClick={() => zoomBy(ZOOM_STEP)} disabled={visibleBars >= capacity}>
            −
          </ToolButton>
          <ToolButton label="Zoom in" testId="zoom-in" onClick={() => zoomBy(1 / ZOOM_STEP)} disabled={visibleBars <= 10}>
            +
          </ToolButton>
          <ToolButton label="Reset zoom to 100% and follow live" testId="zoom-reset" onClick={resetZoom} active={zoomPct !== 100}>
            <span className="w-[4ch] text-center">{zoomPct}%</span>
          </ToolButton>
        </div>
        {indicators}
        {timeframeControl}
      </div>

      {/* The usual number of lines is reserved, so the chart doesn't move as the crosshair does. */}
      <div
        className={cx(
          "num flex flex-wrap content-center items-center gap-x-2.5 whitespace-nowrap text-[10.5px] leading-[14px] text-fg-3",
          liqByBucket ? "min-h-[46px] sm:min-h-8" : "min-h-8 sm:min-h-5",
        )}
        data-testid="chart-readout"
      >
        {shown ? (
          <>
            <span className="text-fg-2">{fmtTime(shown.t, timeframe, tfIntervalMs)}</span>
            <span>
              O <span className="text-fg">{formatPrice(shown.o)}</span>
            </span>
            <span>
              H <span className="text-fg">{formatPrice(shown.h)}</span>
            </span>
            <span>
              L <span className="text-fg">{formatPrice(shown.l)}</span>
            </span>
            <span>
              C <span className={up ? "text-gain" : "text-loss"}>{formatPrice(shown.c)}</span>
            </span>
            <span>
              V <span className="text-fg">{shown.a > 0 ? fmtUsd(shown.a) : shown.v.toLocaleString("en-US")}</span>
            </span>
            {shownLiq && shownLiq.longUsd > 0 && (
              <span data-testid="readout-long-liq">
                L-Liq: <span className="text-liq-long">{fmtUsd(shownLiq.longUsd)}</span>
              </span>
            )}
            {shownLiq && shownLiq.shortUsd > 0 && (
              <span data-testid="readout-short-liq">
                S-Liq: <span className="text-liq-short">{fmtUsd(shownLiq.shortUsd)}</span>
              </span>
            )}
            {smoothActive && (
              <span
                data-testid="smooth-tag"
                title="Bodies are smoothed. These OHLCV values are the exact market fills."
                className="rounded-[2px] border border-line px-1 text-[9px] uppercase leading-[12px] tracking-wider text-fg-2"
              >
                Smooth
              </span>
            )}
            {hoverT === null && <span className="hidden text-fg-3 sm:inline">{rightOffset <= 0 ? "live" : "history"}</span>}
          </>
        ) : (
          <span>—</span>
        )}
      </div>
      <div ref={wrapRef} className="relative w-full" style={{ height: size === "full" ? SIZE.full.height : `calc(${SIZE[size].height} + ${macd ? MACD_H : 0}px)` }}>
        <canvas
          ref={canvasRef}
          tabIndex={0}
          data-chart-timeframe={timeframe}
          data-visible-bars={visibleBars}
          data-right-offset={rightOffset}
          data-scale={view.range ? "manual" : "auto"}
          data-bg-price={bgPrice ? "on" : "off"}
          data-liq-overlay={liqOverlay ? "on" : "off"}
          data-smooth={smoothActive ? "on" : "off"}
          data-tf-interval={bucketMs}
          role="img"
          aria-label={`${chartTfLabel(timeframe, tfIntervalMs)} candlestick chart, ${n} candles, ${visibleBars} visible${rightOffset > 0 ? `, ${Math.round(rightOffset)} bars back` : ", following live"}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onPointerLeave={onPointerLeave}
          onDoubleClick={(e) => onAxis(localPoint(e).x) && setRange(null)}
          onContextMenu={(e) => hoverRef.current && pointers.current.size > 0 && e.preventDefault()}
          onKeyDown={onKeyDown}
          className={cx(
            "block touch-none select-none focus-visible:outline-1 focus-visible:outline-offset-[-1px]",
            n ? "cursor-crosshair active:cursor-grabbing" : "",
          )}
        />
        {liqOverlay && n > 0 && (
          <div
            data-testid="liq-legend"
            aria-label="Liquidation overlay legend: purple bars are long liquidations, yellow bars are short liquidations"
            className="num pointer-events-none absolute left-1 top-1 z-10 inline-flex h-4 items-center gap-1.5 rounded-[2px] border border-line bg-panel px-1 text-[9px] uppercase leading-none tracking-wider text-fg-2"
          >
            <span className="inline-flex items-center gap-0.5">
              <span aria-hidden className="h-1.5 w-1.5 bg-liq-long" />
              Long Liq
            </span>
            <span className="inline-flex items-center gap-0.5">
              <span aria-hidden className="h-1.5 w-1.5 bg-liq-short" />
              Short Liq
            </span>
          </div>
        )}
        {onAddAlert && (
          // Only drawn here: the canvas takes its clicks, so drags and the wheel work on it like next to it.
          <span
            ref={plusRef}
            aria-hidden
            data-testid="chart-add-alert"
            className="num pointer-events-none absolute left-0 top-0 z-10 flex select-none items-center justify-center rounded-[2px] border border-alert bg-panel text-[13px] leading-none text-alert data-[hot=true]:bg-alert data-[hot=true]:text-panel"
            style={{ width: PLUS_PX, height: PLUS_PX, visibility: "hidden" }}
          >
            +
          </span>
        )}
        {(!following || view.range) && (
          <button
            type="button"
            onClick={goLive}
            data-testid="chart-live"
            title={following ? "Fit the price scale to the candles again" : "Jump back to the live bar (End)"}
            className="num absolute z-10 inline-flex h-5 items-center gap-1 rounded-[2px] border border-line-strong bg-panel px-1.5 text-[10px] font-medium uppercase tracking-wider text-fg hover:bg-row-hover"
            style={{ right: axisW + RIGHT_MARGIN_PX + 4, bottom: TIME_H + 4 + (macd ? MACD_H : 0) }}
          >
            {following ? "Auto" : "Live"} <span aria-hidden>{following ? "↕" : "⇥"}</span>
          </button>
        )}
      </div>
    </div>
  );
}
