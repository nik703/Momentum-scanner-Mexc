# MEXC Futures Momentum Scanner

Real-time scanner for **MEXC USDT-M perpetual futures**. It shows the top gainers and losers over rolling **15M / 30M / 1H** windows, along with volume-surge figures for the same window.

- No database and no environment variables. It deploys to Vercel as-is.
- Runtime dependencies are only `next`, `react` and `react-dom`, with no chart library or UI suite.
- On load it pulls a snapshot from a CDN-cached API route. Live prices then come straight from the MEXC WebSocket in the browser.

## Deploy

```bash
npm i -g vercel   # or import the repo at vercel.com/new
vercel --prod
```

No configuration is needed.

## Local development

```bash
npm install
npm run dev        # http://localhost:3000
npm test           # calc + hysteresis unit tests (node --test)
npm run verify     # bias engine + liquidation parser verification (tsx scripts/verify-features.ts)
npm run lint       # eslint, zero warnings allowed
npm run build
```

## Architecture

```
Browser ──GET /api/scanner (CDN: s-maxage=12, swr=24)──► Vercel fn ──► MEXC REST
   │                                                        ticker + 150× kline Min5 (15 concurrent)
   └──wss://contract.mexc.com/edge  sub.tickers ──► ScannerStore (mutable, O(1) per tick)
                                                       │ 250ms flush (only when dirty)
                                                       ▼
                                          React (useSyncExternalStore, memoized rows)
```

| File | Role |
| --- | --- |
| `app/api/scanner/route.ts` | Bootstrap endpoint. Picks the top 150 `*_USDT` contracts by `amount24` and loads 24×Min5 klines for each. Concurrent requests that reach the same warm instance share one upstream fetch. |
| `lib/mexc.ts` | MEXC fetch helpers, `mapLimit` concurrency helper, one retry per kline. |
| `lib/calculator.ts` | Live turnover delta, Min5 rollover, timeframe metrics (pure, unit-tested). |
| `lib/store.ts` | External store. Ticks change symbol state in place, and a 250ms flush rebuilds the rows. |
| `lib/mexcSocket.ts` | The app's **only** MEXC WebSocket: one 15s `ping` heartbeat, one reconnect loop with backoff, and a registry of the channels the current mode needs. That registry is re-sent after every reconnect. |
| `hooks/useScanner.ts` | Scanner data: bootstrap, then `sub.tickers`, then a silent re-sync every 60s and when the tab becomes visible or the connection returns. Pauses entirely in Single-Coin Focus Mode. |
| `hooks/useLeaderboardAlerts.ts` + `lib/alerts.ts` | Top 10 entry alerts with Top 15 hysteresis. |
| `lib/audio.ts` | Web Audio chime: 880Hz then 1320Hz sine, 180ms exponential envelope. |
| `components/TerminalHeader.tsx` | Sticky 44px control bar: timeframe, 24h volume filter, `+VOL %` toggle (hides contracts with a negative volume % on the active timeframe and re-ranks the rest), rows, search, theme, ping. |
| `components/LeaderboardTable.tsx` | 36px rows, sticky headers, magnitude bars on the move cell, Top 10 alert line. |
| `components/StartupOverlay.tsx` | Frosted cover on first load. Its bar counts four real startup steps: MEXC socket open, `/api/scanner` loaded, ticker subscription confirmed, symbol list loaded. Fades out when all are done, or after 6s regardless. The header bars and coin drawer stack above it and stay usable. |
| `lib/resume.ts` | Session resume. The boards (and the open coin, per tab) are saved when the tab is hidden. A reload or discarded tab within 12h shows them dimmed, marked `UPDATING · PRICES FROM …`, instead of the overlay, until the first sync lands. |
| `components/StatusBar.tsx` | Live status bar: socket state, tracked count, last tick, last sync. |

## Metrics

`L` is the index of the newest (still-forming) Min5 candle. Current turnover includes the live WebSocket delta, `max(0, ws.amount24 − snapshot.amount24)`.

| TF | Price move base | Current turnover | Baseline |
| --- | --- | --- | --- |
| 15M | open of `L-2` | Σ last 3 | Σ `L-11..L-3` ÷ 3 |
| 30M | open of `L-5` | Σ last 6 | Σ `L-11..L-6` |
| 1H | open of `L-11` | Σ last 12 | Σ `L-23..L-12` |

`Vol % = (current − baseline) / max(baseline, 1) × 100`

When the 5-minute bucket rolls over, the live delta is added to the closing candle and the snapshot point moves to the current 24h figures. A new empty candle then opens. Values for every timeframe are computed on each flush, so switching timeframes only re-sorts data already in memory.

## Single-Coin Focus Mode (drawer open)

Opening a contract switches the app to that one coin. `useScanner` sets the mode on the shared socket with `mexcSocket.setFocus(symbol)`, and each change sends its unsubscribes before its subscribes.

| Transition | Frames on the single MEXC socket |
| --- | --- |
| Open | `unsub.tickers` → `sub.ticker`, `sub.kline` (Min1), `sub.deal` (`compress:false, reduce:false`) for the symbol |
| Switch coin | `unsub.ticker/kline/deal` for the previous coin → `sub.ticker/kline/deal` for the next |
| Close | `unsub.ticker/kline/deal` → `sub.tickers` |

While a coin is open:

- **`/api/scanner` is not called**, except that a first load still in progress finishes in the background. The 60s interval is cleared, any sync already in flight is aborted, and the visibility, online and reconnect syncs are skipped.
- **The leaderboards are frozen.** The store's 250ms flush stops, and the board inputs (rows, timeframe, filter, search, row count) are held, so nothing re-sorts or re-renders. The boards show a `Paused` badge and the status bar shows `FOCUS … · SCANNER PAUSED`.
- **Only these requests and streams run:**
  - one `GET /api/contract/{symbol}`;
  - the coin's three MEXC channels;
  - one socket per enabled cross-exchange source, each scoped to the coin's base asset (see [Cross-exchange data sources](#cross-exchange-data-sources)). A venue that doesn't list the coin gets no socket.
- **Search makes no requests.** The lookup list is fetched once while the scanner is showing, and searching inside the drawer filters it in memory.

Closing the drawer resubscribes `sub.tickers`. If the last `/api/scanner` sync is more than 45s old, it runs one immediate sync, then restarts the 60s interval. For 3s after closing, and while that catch-up sync runs plus 1.5s after it lands, each new ranking frame silently re-seeds the known Top 15 sets, so closing never causes a burst of late Top 10 chimes.

Limits set by the exchanges, not by this app:

- **OKX.** The `liquidation-orders` channel only accepts `instType`; per-coin filters are ignored (checked live), so OKX events are filtered in the browser.
- **Bybit.** Subscribing to exactly one topic means coins Bybit lists only with a `1000` prefix (e.g. `1000PEPEUSDT`) get no Bybit events.

## Alert rules

Each board keeps a `Set<string>` of known Top 15 symbols for the active timeframe (`gainersKnownTop15` / `losersKnownTop15`).

1. **Silent reset.** On first load, and whenever the timeframe or a volume filter changes, each set is filled with the current Ranks 1–15. No sound plays.
2. **Live check.** Any symbol in Ranks 1–10 that is not in the set triggers a chime and gets a `NEW` badge for 15s. A symbol moving up from Ranks 11–15 is already in the set, so it stays silent. Chimes are spaced at least 1.5s apart, and entries that arrive inside that window share one follow-up chime.
3. **Hysteresis.** After each check, Ranks 1–15 are added to the set. A symbol is removed only when its rank goes above 15 or it gets filtered out, so a contract bouncing between Rank 9 and Rank 13 never re-triggers. A contract hidden by `+VOL %` stays in the set while its volume % is between −10% and 0, so hovering around zero doesn't re-trigger it either.

While the socket is not `CONNECTED`, the sets keep updating but no sound plays, so a reconnect doesn't cause a burst of chimes. Search and the row-count setting never affect rankings.

**Muted while the drawer is open.** While the Contract Inspection Drawer is open, the Top 10 chime is muted, including a trailing chime already queued in the 1.5s window. Both sets still update on every rank tick, and NEW badges still appear. When you close the drawer, contracts that entered during the inspection don't chime late; only new entries from outside the Top 15 do. The decision logic is in `LeaderboardAlertEngine` in `lib/alerts.ts`.

## Sounds

Every sound is synthesized with Web Audio: sine oscillators with click-free exponential envelopes, no audio files. All of them follow the top bar **Ping** toggle.

| Sound | Contour | When |
| --- | --- | --- |
| `playLeaderboardPing()` | 880 → 1320 Hz, upward, 180ms per tone | A contract enters the Top 10 from outside the Top 15 (drawer closed) |
| `playShortLiqPing()` | 880 → 1245 Hz, ascending, 160ms | A live SHORT liquidation (forced buy, bullish squeeze) for the contract open in the drawer |
| `playLongLiqPing()` | 740 → 554 Hz, descending, 160ms | A live LONG liquidation (forced sell, bearish flush) for the contract open in the drawer |

- **90ms spacing.** Liquidation pings are spaced at least 90ms apart, so simultaneous fills from several venues play in sequence instead of stacking. During a big cascade, at most about 0.72s of pings is queued and any extra are dropped.
- **Live events only.** Pings fire only for events the browser receives after the drawer opened. The check uses local receive time, not the exchange's timestamp, because exchange clocks differ from yours: a fill stamped just before you opened the drawer may arrive after it. Switching contracts remounts the drawer, which re-arms this check.
- **Preview buttons.** The `▼ Long` / `▲ Short` buttons in the drawer's Liquidations header play each ping; clicking one also unlocks browser audio.

## Theme

Colors are CSS variables switched by `data-theme="dark" | "light"` on `<html>`. Dark is the default. The choice is saved in `localStorage` and applied before first paint. Text uses Geist, and every number uses Geist Mono with `tabular-nums`.

## Contract Inspection Drawer

Click any leaderboard row, or look up **any** active MEXC USDT-M contract from the top bar (1,000+ contracts, not just the scanner's Top 150). Enter or a click opens the drawer. On desktop it is a 520px slide-over below the top bar; on mobile it is a full-screen sheet. `Esc` closes it. The scanner and its Top 10 alerts keep running underneath.

| Piece | File | Notes |
| --- | --- | --- |
| Contract API | `app/api/contract/[symbol]/route.ts` | Accepts only the canonical form (`SOL_USDT`). Fetches 60×Min1 klines, the ticker, contract detail (for contract size) and recent trades in parallel. If MEXC REST fails, falls back to Bybit, Binance, OKX and Gate.io (see [When MEXC REST is blocked](#when-mexc-rest-is-blocked-http-403)). Returns 400 for malformed input and 404 for unknown contracts. Cached with `s-maxage=5, stale-while-revalidate=10`. `?tf=` (see [Bias timeframes](#bias-timeframes-and-chart-formations)) returns only that timeframe's 60 candles. |
| Lookup list | `app/api/symbols/route.ts` | Every active `*_USDT` perpetual, cached for 60s. |
| Live contract feed | `lib/contractFeed.ts` | `sub.kline` (Min1), `sub.deal` (`compress:false`) and `sub.ticker`. Sends `unsub.*` on symbol change or close. |
| Chart | `components/MicroChart.tsx`, `lib/chartViewport.ts` | Plain `<canvas>` painted on the next animation frame after every live tick (see [Tick-to-canvas](#tick-to-canvas-latency)), backing store scaled by DPR, crosshair with OHLCV readout. **1M** = 60 live Min1 candles. **10S** = 10-second candles (up to 90, 15 minutes). **1S** = 1-second candles (up to 180, 3 minutes). Both come from the last 100 REST trades plus live `sub.deal` trades (`compress:false, reduce:false`), deduplicated by trade id. The **Smooth** toggle (`mexc_chart_smooth`, default on) applies to 10S and 1S. It anchors each candle to the previous close so there are no gaps, applies Heikin-Ashi smoothing, and draws bodies at least 3px tall. The live price line, axis tags and OHLCV readout always show the exact market fills, and the readout shows a `SMOOTH` tag while it is on. In both modes the rightmost (live) candle closes at the exact live price, so its tip meets the price line and the header price. Zoom shows 10 bars up to the buffer size (60 on 1M, 90 on 10S, 180 on 1S), default 36, using the wheel, pinch, `−`/`+`/`100%` buttons or the `+`/`-` keys. Drag, horizontal scroll or the arrow keys pan into history, and `Live ⇥` or `End` returns to live. In follow mode the newest bar stays in the rightmost slot, 8px from the price scale. While panned, the view stays on the same bars as new ones arrive. The price range and volume scale come from the visible bars only. The **BG Price** watermark (`mexc_chart_bg_price`, default on) is drawn on the canvas after the gridlines and before the volume, candles, price line and crosshair. |
| Liquidations | `hooks/useCrossExchangeLiquidations.ts`, `lib/liqSources.ts`, `lib/liquidations.ts`, `lib/liquidationFeed.ts` | 8 public forced-liquidation feeds (see below). Rolling 15-minute window plus a session tape. |
| Bias | `lib/biasScore.ts`, `components/DirectionalBiasBar.tsx` | A 4-factor orderflow model scored from −50 to +50, that follows the chart timeframe, with a regime label and a tug-of-war gauge (see below). |
| Formations | `lib/formations.ts`, `lib/timeframes.ts`, `lib/tfCandles.ts`, `hooks/useTfCandles.ts` | Wedge / triangle / channel detection on the bias timeframe, with a bias-weighted breakout estimate drawn on the chart (see below). |

Where this deliberately differs from the original spec, following exchange documentation and live data:

- **Bybit side mapping.** In `allLiquidation`, `S` is the *position* side. Bybit's docs say: "When you receive a `Buy` update, this means that a long position has been liquidated". So `Buy` maps to LONG LIQ. The spec had the reverse, which would have flipped the sign of every Bybit event.
- **OKX inverse swaps.** For `*-USD-SWAP` contracts, `ctVal` is already in USD, so notional is `sz × ctVal`. Applying `sz × bkPx × ctVal` would overstate BTC by about 60,000×. Linear swaps still use `sz × bkPx × ctVal`.
- **Flat-market CLV.** When the high–low range is zero, CLV is set to 0 (neutral). The raw formula returns −1 there, which would score a perfectly flat market as −5 bearish.
- **MEXC trade volume is in contracts.** For the 1S chart, turnover is computed as `p × v × contractSize`. The Min1 kline push sends volume as `q`, not `v`.
- **OKX connects on `:443` first** and falls back to `:8443`, because many firewalls block `:8443`.
- **One shared Binance connection.** The all-market stream is reused when you switch contracts and closes 1.5s after the drawer closes.
- **Binance silence warning.** Binance blocks some regions, including the US (HTTP 451). There the socket still opens but sends nothing, so after 120s of silence the Binance row in Settings gets an explanatory tooltip.
- **No sockets for unknown contracts.** A 404 contract never opens liquidation sockets, and its MEXC socket is closed as soon as the 404 arrives.

## Flow bias

`calculateBiasScore` is pure and deterministic. It always scores the trailing **15 candles of the timeframe picked above the chart** with three factors. On **1m** (a 15-minute window) they are fed from data the drawer already streams:

| Factor | Range | Inputs |
| --- | --- | --- |
| **CVD** (taker flow) | ±20 | Trailing-15m trades, kept with their MEXC side (`T`: 1 buy, 2 sell) and open/close intent (`O`). Notional = price × quantity × contract size, with the size derived from the candles as the median of turnover / (contracts × close). Trades that open positions count ×1.25 and trades that close them count ×0.75. Minutes before the first known trade are backfilled from intrabar close-location delta. The result is multiplied by a 15m-vs-60m volume pace factor, clamped to 0.65–1.5. |
| **VWAP** (price) | ±15 | `15·tanh(0.45·netZ + 0.35·vwapZ + 0.30·CLV)`. netZ and vwapZ are the net 15m move and the distance from the 15m VWAP, both divided by 15-minute ATR. |
| **LIQ** (liquidations) | ±15 | `15·(short − long) / max(short + long, max($5k, 0.05% of 24h turnover))`. Damped ×0.2 when price has reclaimed above the liquidation VWAP after a long flush, or rejected below it after a short squeeze. |

The net score is the sum of the rounded factors. The regime is the first rule that matches, in order: `SHORT SQUEEZE`, `LONG CASCADE`, `BEAR DIVERGENCE`, `BULL DIVERGENCE`, `BULL TREND`, `BEAR TREND`, `CHOP`.

**The gauge** has a center-zero track. Each positive factor stacks rightward from 0 and each negative factor stacks leftward, in CVD → VWAP → LIQ order, with 1 point = 1% of the track width. That keeps opposing forces visible instead of cancelling out: price up while takers sell shows both, plus a `BEAR DIVERGENCE` badge. A 2px needle marks the exact net.

**Two guards beyond the formulas:**

- When the 15m turnover is zero, VWAP is treated as equal to the current price. The `max(Σamount, 1)` floor would otherwise make VWAP 0 and score an untraded market +15 bullish.
- A perfectly flat 15m range gives CLV = 0. The raw formula gives −1.

On every other timeframe the same three factors use:

| Factor | Range | Inputs |
| --- | --- | --- |
| **CVD** | ±20 | **10s and 1s:** real trades inside the window, weighted by open/close intent as on 1m. **3m and up:** intrabar delta `Σ((c − o) / max(h − l, 1e-12) × turnover) / Σ turnover`, times volume pace (window turnover vs the average of up to 45 earlier candles, clamped 0.65–1.5). |
| **VWAP** | ±15 | The same tanh blend, with ATR from up to 60 candles of the timeframe (×√15) and a 15-bar rolling VWAP. |
| **LIQ** | ±15 | Liquidations from the session tape inside the 15-candle window, with the same floor and damping. |

## Bias timeframes and chart formations

**Buttons.** One row above the chart, after the zoom controls (on phones, on its own full-width line): `1W 1D 12H 4H 1H 30M 15M 5M 3M 1M 10S 1S` (`mexc_bias_timeframe`, default `15m`). The choice drives the chart, the flow bias and formation detection together. 10S and 1S candles are built from trades, and formations are not detected on them. Until a timeframe has candles the bias shows `—`.

**Candles per timeframe** (`GET /api/contract/{symbol}?tf=`). `tf` must be one of the ten values; any other query is still a `400`. No `tf` (or `tf=1m`) returns the drawer's normal detail payload. Otherwise the route returns `{symbol, tf, source, volumeUnit, klines}` with 60 candles, memoized per (symbol, tf) for 2s (≤ 15m) or 10s (≥ 30m) and CDN-cached for 5s / 30s.

| tf | MEXC | Bybit | Binance | OKX | Gate.io |
| --- | --- | --- | --- | --- | --- |
| 1m 5m 15m 30m | `Min1` `Min5` `Min15` `Min30` | `1` `5` `15` `30` | `1m` `5m` `15m` `30m` | `1m` `5m` `15m` `30m` | `1m` `5m` `15m` `30m` |
| 3m | `Min1` × 180, folded 3:1 | `3` | `3m` | `3m` | `1m` × 180, folded |
| 1h 4h | `Min60` `Hour4` | `60` `240` | `1h` `4h` | `1H` `4H` | `1h` `4h` |
| 12h | `Hour4` × 180, folded 3:1 | `720` | `12h` | `12Hutc` | `4h` × 180, folded |
| 1d 1w | `Day1` `Week1` | `D` `W` | `1d` `1w` | `1Dutc` `1Wutc` | `1d` `7d` |

Folded candles are aligned to UTC multiples of the interval, and a partial oldest bucket is dropped. The fallback order and price guard are the same as for the drawer's history.

**Client cache** (`lib/tfCandles.ts`). Keyed by (symbol, tf) and fresh for 30s (≤ 15m) or 120s (≥ 30m), so switching back and forth is instant and makes no duplicate requests; concurrent loads share one request. While a timeframe is selected it refreshes on its TTL, keeping the newer live tail. The selected series is attached to the drawer's live feed, which applies every deal, ticker and kline price to its newest candle in the same tick as the 1M/10S/1S buffers: close, high, low and fill volume, or a new candle opening at the previous close. The chart repaints it on the next frame. The bias and chart for 3m and up use this series; 1m, 10s and 1s use the live feed's own buffers and need no request.

**Formation detector** (`detectChartFormation(candles, bias, atr)`, pure, typically well under 0.1ms):

1. **Pivots.** The trailing 50 candles; the live candle is left out while less than 25% of its interval has elapsed. A swing high is `high[i] ≥ max(high[i−2..i+2])` (lows likewise); the last 3–5 of each are kept.
2. **Rails.** Least-squares lines through the pivot highs and lows, shifted so the upper rail bounds every pivot high and the lower rail every pivot low. Slopes are normalized per bar by ATR (`nu`, `nl`). The rails must not cross and at least 75% of candle bodies must sit between them.
3. **Classification** (first match): Falling Wedge (`nu < −0.035`, `nl < −0.015`, `nu < 1.15·nl`), Rising Wedge (mirror), Symmetrical Triangle (`nu < −0.03`, `nl > 0.03`, apex 2–24 bars ahead), Ascending Triangle (`|nu| ≤ 0.03`, `nl > 0.03`), Descending Triangle (`|nl| ≤ 0.03`, `nu < −0.03`), then Ascending / Descending Channel or Horizontal Range (`|nu − nl| ≤ 0.025`, at least 2 pivot touches per rail).
4. **Breakout estimate.** Direction is BULLISH at net bias ≥ +5 and BEARISH at ≤ −5. Otherwise it is the pattern's classical bias (falling wedge and ascending triangle up; rising wedge and descending triangle down; anything else by the sign of VWAP + CVD). The trigger is on the breakout-side rail at `min(last + 6, apex)`. Target = trigger ± clamp(0.75 × starting channel height, 1.2 ATR, 4.5 ATR); invalidation is the opposite rail now. Confidence is **HIGH** when the classical and flow-bias directions agree and |net| ≥ 14, **MODERATE** when |net| ≥ 8, **LOW** otherwise.

**On the chart** (drawer cog → **Chart Formations**, `mexc_chart_formations`, default on). Drawn right after the candles: a 5% tint between the rails (green bullish, red bearish), the upper rail in the loss color and the lower in the gain color (1.5px), 3px dots on the pivots, and a dashed projection from the trigger to the target with an arrowhead and a label such as `FALLING WEDGE · EST +3.2%`. While following live, 8 empty slots are kept right of the newest candle for the projection, and the price range includes trigger and target. A 28px strip under the gauge reads e.g. `SYMMETRICAL TRIANGLE · HIGH  EST BULL +2.85%  TRG … TGT …`, or `NO ACTIVE FORMATION ON 4H`.

## When MEXC REST is blocked (HTTP 403)

MEXC's REST API sometimes refuses datacenter IPs (HTTP 403), especially after bursts. The live WebSocket (`wss://contract.mexc.com/edge`) connects from the viewer's own browser and is unaffected, so the app keeps working in three tiers.

**Drawer (`/api/contract/[symbol]` → `lib/server/contractFallback.ts`, `lib/contractHistory.ts`, `lib/clientContractFallback.ts`)**

1. **Server cascade.** The server tries MEXC first, with a 3.5s budget; a 403 is never retried. If that fails it tries Bybit V5, then Binance USD-M, then OKX, then Gate.io, until one returns Min1 candles. Each venue supplies 60 Min1 candles, recent trades and a ticker.
   - **Instrument names.** Venues are tried as `{BASE}USDT`, `{BASE}-USDT-SWAP` or `{BASE}_USDT`. 1000-prefixed coins are tried both ways, with prices and quantities rescaled (`1000PEPE_USDT` ↔ `PEPE`).
   - **Units.** Every venue is normalized to base-coin volume and USDT turnover. OKX and Gate trades and candles are converted from contracts using `ctVal` and `quanto_multiplier`.
   - **Response.** The route returns the usual payload plus `source`, and an `X-History-Source` header. A definitive MEXC "contract not found" (1001) still returns 404.
2. **Browser cascade.** If `/api/contract` fails (502, 503 or network), the drawer runs the same Bybit → Binance → OKX → Gate waterfall from the viewer's own connection. Venues that refuse datacenter or US IPs usually accept that.
   - A venue that fails at the network level is skipped for the rest of the session.
   - Gate's "listed?" check uses the cached contract list, because its 404 has no CORS header.
3. **Live WebSocket only.** If no venue lists the coin (a MEXC-only micro-cap), the drawer still opens with no error.
   - The header is seeded from the main page's snapshot: last price, 24h turnover and contract volume, and 24h change. Mark and index show the last price until the first `push.ticker`.
   - The chart, 10S/1S candles and bias bar build up from `push.kline` and `push.deal`.

**Source tag.** A 10px monospace tag in the drawer header shows where the history came from: `HIST: MEXC`, `HIST: BYBIT`, `HIST: BINANCE`, `HIST: OKX`, `HIST: GATE`, or `MEXC LIVE ONLY` in amber. On narrow screens the `Perp` badge yields its slot to it.

**Contract units.** MEXC counts trade and candle volume in contracts. Fallback history arrives in base-coin units and is converted once MEXC's contract size is known.
- The size is `turnover ÷ (contracts × price)` from the first live `push.kline` or `push.ticker`, or from the main-page seed.
- It snaps to a power of ten, which is how MEXC sizes contracts (0.0001 BTC, 0.01 ETH, 10 PEPE).
- Until then (about a second), the history is applied immediately with a provisional size of 1, so the chart and the 10S/1S candles open populated. It is re-applied in MEXC contracts once the size is known. CVD, 10S/1S turnover and the bias pace then stay consistent between history and live data.

**Scanner (`/api/scanner` → `lib/server/scannerFallback.ts`).** If MEXC fails, a MEXC snapshot less than 3 minutes old is served first (marked stale). Otherwise the baseline Min5 candles come from Binance, then Bybit, then OKX, then Gate.io. Each venue's 150 most liquid USDT perpetuals are mapped onto MEXC names, and the payload is tagged with `source`. The client then:
- hides symbols that MEXC never ticks;
- on each symbol's first MEXC tick, rescales the venue's candle turnover by the ratio of MEXC to venue 24h turnover, and re-anchors on MEXC's own 24h figures, so Vol % never mixes two venues' volume;
- shows `BASELINE {VENUE}` in the status bar.

OKX and Gate run at concurrency 6 to respect their roughly 20 requests/s limits.

**Lookup list (`/api/symbols`).** If MEXC's list is unavailable, the list comes from the first venue that answers (`X-Universe-Source`). It is used for display only. The contract route's allowlist stays MEXC-only.

**Regions.** All three API routes set `preferredRegion = ["arn1", "fra1", "lhr1"]` (Stockholm, Frankfurt, London), because Binance Futures and Bybit refuse US IPs (HTTP 451 and a CloudFront 403).

MEXC requests identify themselves honestly: `Accept: application/json, text/plain, */*` and the runtime's default User-Agent. The app does not imitate a browser to get past a block. Resilience comes from the fallbacks.

## Cross-exchange data sources

The drawer streams forced liquidations for the open coin's base asset from 8 venues. Only venues with a public **forced-liquidation** stream are sources; venues that only publish trades (taker flow) are not, so every tape row, chart bar, ping and LIQ score is a real liquidation. No API keys are needed. BloFin was removed because its public WebSocket has trades only.

| Source | Endpoint | Channel | Side mapping | USD notional |
| --- | --- | --- | --- | --- |
| Binance | `wss://fstream.binance.com` | per-symbol `…@forceOrder` | order side: `SELL` = LONG LIQ | `ap × q` |
| OKX | `wss://ws.okx.com` (`:443`, falls back to `:8443`) | `liquidation-orders` (SWAP) | order side: `sell` = LONG LIQ | linear `sz × bkPx × ctVal`; inverse `sz × ctVal` |
| Bybit | `wss://stream.bybit.com` | `allLiquidation.{BASE}USDT` | **position** side: `Buy` = LONG LIQ | `p × v` |
| Bitget | `wss://ws.bitget.com/v3/ws/public` | UTA `liquidation` (`usdt-futures`) | **position** side: `buy` = LONG LIQ | `amount` (already USDT) |
| Gate.io | `wss://fx-ws.gateio.ws/v4/ws/usdt` | `futures.public_liquidates` | signed order size: `< 0` = LONG LIQ | `\|size\| × quanto_multiplier × price` |
| Kraken | `wss://futures.kraken.com/ws/v1` | `trade` (`PF_{BASE}USD`, BTC = `XBT`), `type: "liquidation"` only | taker side: `sell` = LONG LIQ | `qty × price` |
| HTX | `wss://api.hbdm.com/linear-swap-notification` (gzip) | `public.{BASE}-USDT.liquidation_orders` | order direction: `sell` = LONG LIQ | `trade_turnover` |
| dYdX v4 | `wss://indexer.dydx.trade/v4/ws` | `v4_trades`, `LIQUIDATED` / `DELEVERAGED` only | order side: `SELL` = LONG LIQ | `size × price` |

Contract sizes come from each venue's public REST API, cached per session:
- OKX `ctVal`.
- Gate `quanto_multiplier`, from the full contract list. Gate answers an unknown contract with a 404 that has no CORS header, which a browser can't tell apart from a network failure, so the per-contract endpoint isn't used. The list is about 1.3MB, so it is reduced to a compact map and cached in `mexc_gate_multipliers_v1` for 24h. It is refetched once if a coin is missing and the cache is more than 1h old.

Heartbeats:
- Bybit sends `op: ping`.
- OKX and Bitget send `"ping"`.
- Gate sends `futures.ping` every 15s.
- Kraken subscribes to its `heartbeat` feed.
- HTX answers the server's `{"op":"ping"}` with `{"op":"pong"}`.

**Where the sources live.** The drawer's Liquidations header shows only a compact `Sources (n/8)` button, which opens the drawer cog at its **Liquidation Sources (n/8)** section. Both cogs show that section:
- `All` / `None` buttons.
- One switch per source, each with a live status dot: green connected, amber connecting, red error, muted idle or off.

Both cogs end with a muted `GitHub ↗` link to the source repository (opens in a new tab).

The enabled set is stored in `mexc_liq_sources_v3` as a JSON array, and all 8 sources are on by default (a new key, so everyone starts at 8/8 after the BloFin removal). Turning a source off closes its socket at once and hides its events everywhere. Turning it on reconnects it straight away.

How each mapping was confirmed:
- Bitget's position-side `side` and USDT `amount` are from its UTA docs.
- HTX's `direction` and `trade_turnover` are from the USDT-swap docs.
- Gate's sign was verified by matching a live `public_liquidates` push against the same fill in `GET /futures/usdt/liq_orders`, which lists both the position size and the opposite-signed `order_size`.

## Settings (⚙)

All toggles live in a top-right cog: a 28px button that opens a 256px panel. Click outside to close it. **Escape closes the panel first**: it is caught in the capture phase, so it never also closes the drawer. A second Escape closes the drawer.

| Main page cog | Drawer cog (next to ×) |
| --- | --- |
| Theme (Dark / Light, `T`) | Theme (shared with the main page) |
| Alert volume + `Test` | The same alert volume + `▼ Long` / `▲ Short` previews |
| Leaderboard rows: typed 20–50 + `20` / `35` / `50` (`mexc_leaderboard_limit`, default 25) | Chart liquidation overlay (`mexc_chart_liq_overlay`, default on) |
| Liquidation Sources (shared with the drawer) | Candle smoothing (`mexc_chart_smooth`, default on) |
| | Background price (`mexc_chart_bg_price`, default on) |
| | Chart Formations (`mexc_chart_formations`, default on) |
| | Liquidation Sources (shared with the main page) |

The header keeps only the live filters (timeframe, 24h volume, `+VOL %`, search). The chart toolbar keeps only zoom and the timeframe buttons.

### Alert volume

Both cogs show one shared volume control. It is stored as `mexc_audio_volume` (0–100, default 75) and `mexc_audio_prev_volume` (the last non-zero level). The control has three parts:

- **Mute button.** Remembers the current level and sets 0; pressing it again restores the remembered level.
- **0–100 slider.** Any level above 0 also becomes the new remembered level.
- **Live number readout.**

The volume drives the Top 10 chime and the live liquidation pings. 0 plays nothing. Anything above 0 scales each tone's envelope peak by `(v/100)²` (perceptual), using the same click-free ramps. The `Test`, `Long` and `Short` previews still play while muted, at the remembered level. One upgrade case: if you had explicitly switched the old Top 10 ping off, you start muted.

### Leaderboard rows

`LEADERBOARD ROWS (20-50)` takes a typed number. Typing is free while the field is focused; **Enter** or leaving the field parses it, clamps it to 20–50 and stores it in `mexc_leaderboard_limit` (so `10` becomes 20 and `99` becomes 50; text that isn't a number reverts). The `20` / `35` / `50` buttons set it in one click. Both Top Gainers and Top Losers show exactly that many rows. Top 10 alerts are evaluated on the full ranking (entry into Ranks 1–10, hysteresis at 1–15), whatever the row count. An old `Top 50` / `All` choice carries over as 50.

### Leaderboard interactions

- **Row click.** The entire row opens the Contract Inspection Drawer. The main page has no external links; the MEXC link and copy button live in the drawer header.
- **Vol % sort.** The `Vol %` column header cycles: **↓** highest volume change first, **↑** lowest first, then back to the normal Price Move % order. Each board sorts independently. Contracts without enough history yet sort last. Rank numbers, Top 10 alerts and NEW badges always follow the Price Move % ranking, so re-sorting never triggers a chime.

### Tick-to-canvas latency

The drawer's chart and headline price don't wait for React:

1. **One fan-out per tick.** Every price event updates the newest candle of **every** timeframe in place, in the same synchronous tick: 1M, 10S, 1S and the selected bias timeframe (3m–1w, attached with `ContractFeed.attachSeries`).
   - **Timestamps.** Normalized to milliseconds at ingestion (`normalizeTimestampMs`): REST klines and `push.kline` send 10-digit seconds, while `push.deal` (`t` / `cts`) and tickers send 13-digit milliseconds. Buckets are `Math.floor(tsMs / intervalMs) * intervalMs`, and weekly candles keep their Monday anchor.
   - **Same bucket.** The close, high and low move, and a fill adds its volume and turnover.
   - **New bucket.** A candle is appended that opens at the previous close. Fills (`push.deal` arrays, single `deal` objects and batched `deals`, applied oldest first) and `push.ticker` `lastPrice` both count.
   - **One live price.** The header, the price line and every candle tip use the same price. The newest exchange time wins (deal `t`, ticker `timestamp`, kline frame `ts`), so a late frame never rolls it back.
   - **`push.kline`.** It reconciles the forming minute's high, low and volume, and moves the close only when it is fresher than the last deal or ticker.
   - **10S / 1S padding.** Quiet buckets are padded on the exchange clock, estimated from frame `ts`. A fill that arrives after its bucket was padded re-anchors the quiet buckets after it, so the rightmost candle always closes at the live price.
2. **Refs, not state.** `MicroChart` keeps `candles1mRef` / `candles10sRef` / `candles1sRef`, `livePriceRef` and `liqBucketsRef`. Each tick calls `scheduleDraw()`, which queues at most one `requestAnimationFrame`; the frame reads the feed's live buffers and repaints the candles, price line and watermark. A burst of 50 fills costs one paint.
3. **Header price in the DOM.** The headline price is a `priceTextRef` span whose `textContent` and up/down colour are written in the same kind of frame. React never re-renders its text, so the two paths can't fight. The flash restarts by alternating two identical keyframe classes (no forced layout).
4. **Heavy work off the frame.** `calculateBiasScore` runs on its own 250ms interval (only when its inputs changed), and the liquidation tape, OHLCV readout and 2x2 stats refresh on the feeds' 250ms flush.

Measured in headless Chromium with an injected `push.deal`: the price text and the canvas both change within one animation frame (well under 50ms) of the WebSocket message.

### Chart liquidation overlay

Forced liquidations from every enabled source, both from the rolling 15-minute window and from this session, are summed per candle in the chart's own buckets: `floor(ts / 60000)` on 1M, `/ 10000` on 10S, `/ 1000` on 1S. They are drawn on the canvas:

- **Volume bars** use a neutral fill: `max(4, floor(slot × 0.74))` wide, never wider than the candle slot.
- **Liquidation bars** are drawn on top of them and are thinner. A candle with only longs or only shorts gets one centred bar, `max(2, floor(volW × 0.32))` wide. A candle with both gets two bars side by side, each `max(2, floor(volW × 0.26))` wide with a 1px gap.
- **Colours:** purple is long positions liquidated (`#A855F7` dark / `#9333EA` light), yellow is short positions liquidated (`#FACC15` / `#CA8A04`).
- **Height** is scaled against the visible USD volume (minimum 3px), so a bar never reaches into the candle area.

A legend pill appears in the chart corner, and the OHLCV readout adds `L-Liq` / `S-Liq` for any bar that has liquidations.

## Security

**HTTP headers** (`next.config.ts`, every route):
- A strict CSP:
  - `default-src 'self'`.
  - `connect-src` lists only the endpoints the browser actually uses: MEXC's WebSocket, the 8 liquidation sources' WebSocket hosts, and the REST hosts used for contract metadata and the drawer's browser fallback (`www.okx.com`, `api.gateio.ws`, `api.bybit.com`, `fapi.binance.com`).
  - `'unsafe-inline'` is allowed for scripts and styles, because Next streams inline bootstrap scripts.
  - `'unsafe-eval'` is allowed only under `next dev`.
  - `object-src 'none'` and `frame-ancestors 'none'`.
- `X-Frame-Options: DENY`, `nosniff`, `strict-origin-when-cross-origin`, a locked-down `Permissions-Policy` and a 2-year HSTS with `preload`.

**API routes** (`app/api/*`, `lib/server/*`):
- **Symbols.**
  - `/api/contract/[symbol]` accepts only `^[A-Z0-9]{1,20}_USDT$`, exactly as given. It never lowercases, never accepts aliases, and never percent-decodes a second time.
  - Anything else gets a `400` before any outbound request.
  - Valid-looking symbols that MEXC doesn't list get a `404` from a cached allowlist of active contracts, so random symbols cost no upstream calls.
- **No query strings.** Every route rejects them with a `400`, so `?cb=N` cache-busting can't bypass the CDN cache. The one exception is a single `tf` on `/api/contract/[symbol]` whose value is one of the ten bias timeframes; repeats, other keys or other values are a `400`.
- **Coalescing.**
  - `/api/scanner` concurrent misses share one in-flight build, and that build is memoized for 10s.
  - Contract detail is memoized for 2s per symbol, and the symbol list for 60s.
- **Rate limits.** A per-client token bucket on each instance returns `429` with `Retry-After`.
- **Outbound fetches** (`lib/server/upstream.ts`):
  - A 5s `AbortSignal.timeout` that also covers the response body.
  - Redirects are not followed.
  - The response must have a JSON `Content-Type`.
  - The body is streamed with a 4MB cap.
  - The bootstrap as a whole has a 20s budget, well under the function's `maxDuration`.
- **Errors.** Error bodies contain only the app's own messages, never stack traces.

**Untrusted exchange data** (`lib/sanitize.ts`, all parsers):
- **Numbers.**
  - Prices must be finite and in `(0, 1e9]`.
  - A notional larger than $100B is dropped. This includes `1e200 × 1e200`.
  - Timestamps must fall between 2015 and 5 minutes in the future. Liquidations with absurd timestamps are re-stamped with the time they were received.
  - A future-dated kline or trade can no longer freeze the chart.
- **Parsing.**
  - Frames larger than 4MB and binary frames are dropped.
  - JSON is parsed with `__proto__`, `constructor` and `prototype` keys stripped.
  - A parser that throws can't stop the frames that follow it, and a crashed listener can't starve the others.
- **Bounded buffers**, so memory stays flat under a flood of 10k messages a second:

  | Buffer | Cap |
  | --- | --- |
  | Liquidations window (`MAX_LIQUIDATIONS`) | 500 |
  | Liquidation tape | 200 |
  | Raw trades (`MAX_DEALS`) | 2,000 |
  | 1S candles (`MAX_1S_CANDLES`) | 180 |
  | 10S candles | 90 |
  | Min1 candles | 60 |

  - Liquidation totals stay exact past the cap: they come from per-second buckets.
  - Trades evicted from the raw log are folded into 10-second aggregates, so 15-minute CVD stays exact.
- **Storage and rendering.**
  - Every `localStorage` value is checked against an allowlist when it is read. Corrupt or unexpected values fall back to defaults, and blocked storage falls back to memory.
  - All exchange strings render as React text or canvas `fillText`. There are no `eval` calls, `new Function` calls or `javascript:` URLs.
  - The only `dangerouslySetInnerHTML` is the constant pre-paint theme script.
  - Error boundaries contain render crashes: one around the drawer and one for the whole route (`app/error.tsx`).

## Keyboard shortcuts

`1` `2` `3` switch the timeframe · `T` toggles the theme · `/` focuses search · `Enter` opens the highlighted contract · `Esc` closes the lookup list, then clears search, then closes the drawer
