# MEXC Futures Momentum Scanner

A real-time scanner for **USDT perpetual futures**, on MEXC and nine other big exchanges. It ranks the biggest gainers and losers over the last 15 minutes, 30 minutes or hour, shows how each coin's volume compares with the period before, and opens any contract in a live chart with cross-exchange liquidations.

**Live:** https://momentum-scanner-mexc.vercel.app

- No accounts, API keys, database or environment variables to set up.
- Lists coins from ten exchanges, or just the ones you choose.
- Prices stream from the exchanges straight to your browser.
- Built with Next.js, React, TypeScript and Tailwind. The chart is hand-drawn on `<canvas>`, with no chart library.

**Contents:** [Using it](#using-it) · [Run it yourself](#run-it-yourself) · [How it works](#how-it-works) · [How the numbers are calculated](#how-the-numbers-are-calculated) · [Liquidation sources](#liquidation-sources) · [When MEXC's REST API is blocked](#when-mexcs-rest-api-is-blocked) · [Security](#security) · [Visitor statistics](#visitor-statistics) · [Code map](#code-map)

## Using it

### Leaderboards

Top Gainers and Top Losers cover the 150 MEXC contracts with the highest 24h turnover, and up to 100 coins more from nine other exchanges. See [which coins are listed](#which-coins-are-listed). A small grey name marks a coin that comes from another exchange.

| Control | What it does |
| --- | --- |
| **☆** | Adds the coin to your watchlist, or removes it. Also next to the coin's name on its page. |
| **★ WATCHLIST** (just ★ on smaller screens) | Shows your starred coins above the boards, biggest move first. Filters and search don't hide them. |
| **15M / 30M / 1H** | The window for price move, volume % and volume $. |
| **24H VOL** | Hides contracts below $1M, $5M or $25M of 24h turnover, then re-ranks the rest. |
| **FORM** | Shows only contracts inside a [chart formation](#chart-formations) on the current window that hasn't broken out. |
| **+VOL %** | Hides contracts whose volume % is negative on the current window, then re-ranks the rest. |
| **Vol % column header** | Sorts the rows shown in that table by volume change: highest first, lowest first, then back to price move. Rank numbers don't change. |
| **Search** | Filters the boards as you type, and looks up any active MEXC contract, including those outside the top 150, and coins only other exchanges list. Enter with no match tries the symbol as typed. Prices in the list are live; one that hasn't arrived yet is grey. |

Tap a row or a search result to open the contract.

A thin line under the top bar shows work in progress: green while data loads, gold while formations are scanned. It fills and fades when done, and appears on the contract page too. The routine once-a-minute refreshes don't show it.

**Top 10 alerts.** A chime plays and a `NEW` badge shows for 15 seconds when a contract enters the top 10 of either board. See [alert rules](#top-10-alerts) for what counts as an entry.

**Watchlist.** Up to 30 coins, saved in this browser.

### Which coins are listed

**Coins from** in the main page's settings decides it:

| Choice | Coins |
| --- | --- |
| **All** (default) | MEXC's top 150, plus up to 100 coins that aren't among them, from Binance, OKX, Bybit, Bitget, Gate.io, Hyperliquid, BingX, KuCoin and WEEX |
| **Several** | The same, from the exchanges you pick |
| **One** | That exchange's 150 most traded coins |

- Each coin is listed once. Outside MEXC's own, it comes from the first exchange in the order above that trades at least a third of what the most active one does, so an exchange with much more volume wins.
- Coins under $1M of 24h turnover there are left out. The turnover is what each exchange reports; nobody can check it independently.
- Prices, volumes, charts and alerts of a coin all come from its own exchange. Mark and index prices are only shown for MEXC's.
- An exchange that doesn't answer is skipped, and named in the settings.

### Contract page

- **Desktop (windows from 900px wide):** the right half of the page, with the leaderboards rearranged and still live in the left half. The button next to ✕ gives the coin the whole page: a large chart with everything else beside it. Your choice is kept for the next coin and the next visit.
- **Phones:** full screen. Smaller windows: a 520px side panel. The leaderboards pause meanwhile.

- **Header:** copy the symbol, search for another coin, or star it.
- **Price strip:** live price, 24h change, mark, index, funding and 24h turnover. A `HIST` tag names the exchange that supplied the coin's first load of history (hidden on very narrow screens).
- **Timeframes:** `1W 1D 12H 4H 1H 30M 15M 5M 3M 1M 10S 1S`. One choice drives the chart, the flow bias and formation detection. A gold button marks a timeframe where price is inside a formation that hasn't broken out; a faded gold glow marks one that has.
- **Flow bias:** a score from −50 (bearish) to +50 (bullish) over the last 15 candles of the chosen timeframe.
- **Formations:** detected wedges, triangles, channels and ranges, with an estimated breakout target, or `BROKE OUT ↑` / `↓` once price has left the pattern.
- **Chart:** drag in any direction to move around, including past the newest candle. Scroll, pinch or use `−` / `+` to zoom, and drag the price axis to stretch it (double-click it to undo). `Live ⇥` or `Auto ↕` returns to the normal view; `100%` also resets the zoom to 36 candles.
- **Crosshair:** dashed lines with the price and time. Move the mouse over the chart; on a phone, tap or press and hold the chart, then drag to move it, and tap again to hide it.
- **Indicators:** the button beside the zoom controls. EMA (9, 21), SMA (50, 200), Bollinger Bands (20, 2), [MACD](#macd-and-divergences), formations and liquidation bars, each with its own switch. Lengths can be changed once one is on. A warning shows from four on. The lines are drawn on 1M and longer.
- **Price alerts:** press the `+` on the price axis to be alerted once at the crosshair's price. See [Price alerts](#price-alerts).
- **Liquidations:** forced liquidations of the same coin on eight other exchanges. Longs are purple and shorts are yellow on the chart. The panel shows 15-minute totals (longs in red on the left, shorts in green on the right), a live list of events, and totals since you opened the coin.

Search inside the page jumps to another coin. Closing always returns to the leaderboards.

The flow bias and formations are rule-based estimates, not predictions.

### Little extras

Each has its own switch in the main page's settings, and is on at first.

- **Seasonal themes:** snow from 1 December to 7 January, rabbits and eggs from a week before to a week after Easter Sunday, and pumpkins, a scythe and bats from 24 October to 7 November, by your device's date. Figures stand in the empty part of the title bars; what moves is faint, behind the text, and fades around each number. It stands still if your device asks for less motion, and never shows on the coin page itself.
- **Market mood:** a word in the status bar for how the typical coin is moving in the current window: `ASLEEP`, `CALM`, `HEATING UP`, `ON FIRE`, or `BLEEDING` when at least 70% of coins are falling in a moving market. The levels come from three weeks of past prices: roughly the quietest quarter of the time is asleep, the busiest tenth on fire.
- **Big move shimmer:** a gold sweep over a row when its coin passes +10% in the current window. At most once per 15 minutes per coin.

There is also a hidden look. Try tapping the logo.

### Price alerts

An alert goes off the first time the coin's price reaches its level: a double ping three times, and a message that opens the coin when tapped. It is then deleted. Alerts show as dashed lines on the chart and in a list below it, where a tap deletes them. The same list shows how many you have on other coins, and opens to delete those too.

- They are saved in the browser (50 at most) and watched on every page of the app, whichever coin is open.
- With **Data saver** on they follow the price about every 2 seconds instead of every trade, so a very short wick can be missed.
- **They only work while the app is open.** Phones pause pages in the background. If price is past the level when you return, the alert goes off then; if it crossed and came back meanwhile, it was missed.
- When several go off together, the newest three show and the rest are counted.
- With the app open in two tabs, both show the message but only one plays the sound.
- The sound uses the alert volume. When muted, or before your first tap on the page, only the message shows.

### Breakout alerts

For starred coins, on the timeframes you pick in the main page's settings (15M, 30M, 1H, 4H; none at first). When a candle **closes** outside a [formation](#chart-formations) that was unbroken until then, you get the same sound and message as a price alert.

- A wick through the line doesn't count, and each formation alerts once.
- They only work while the app is open. A close more than 5 minutes ago when you return is skipped.
- They tell you what happened, not what to trade.

### Settings (⚙)

| Setting | Where | Default |
| --- | --- | --- |
| Theme | Both | Dark |
| Alert volume, mute and sound previews | Both | 75 |
| Liquidation sources | Both | All 8 on |
| Leaderboard rows (20–50) | Leaderboards | 25 |
| Coins from (exchanges) | Leaderboards | All |
| Data saver (boards refresh about once a minute instead of live; an open coin, starred coins that aren't on the boards and price alerts stay live) | Leaderboards | Off |
| Breakout alert timeframes | Leaderboards | None |
| Seasonal themes, market mood, big move shimmer | Leaderboards | On |
| Smoothing for 10S and 1S candles | Contract page | On |
| Background price | Contract page | On |
| EMA, SMA, Bollinger Bands, MACD | Indicators button | Off |
| Formations, liquidation bars, gold timeframe buttons | Indicators button | On |

Settings are saved in the browser, and so are the leaderboard window, the filters and the chart timeframe (15M at first). One volume level controls the top 10 chime, price alerts and liquidation pings. Browsers block sound until you interact with the page; the status bar shows `AUDIO LOCKED` until then.

### Install it as an app

It installs as **Momentum**, with its own icon and no browser bar. Nothing to download from a store, and it updates itself with every deploy.

- **Android and desktop (Chrome, Edge):** ⚙ on the main page → **Install app**. The row only shows when the browser can install it.
- **iPhone and iPad:** tap Share, then **Add to Home Screen**.

Android and desktop share the browser's saved settings, watchlist and alerts. Without a connection, a short offline page shows until you're back online. Alerts still only work while the app is open.

The back button or gesture closes the open settings panel, then the open coin, and only then leaves the app. This works in the browser too.

### Loading and coming back

On a first visit, a frosted cover with a progress bar sits over the leaderboards while they load, for 6 seconds at most. The top bar stays usable, so you can change settings or open a coin while the rest loads.

If you reload, or your phone drops the tab, the last leaderboards come back at once along with the coin you had open. They are dimmed and marked `UPDATING · PRICES FROM 19:02` until fresh data arrives. After 12 hours away you get a normal first load.

### Keyboard shortcuts

| Key | Action |
| --- | --- |
| `1` `2` `3` | Leaderboard window: 15M, 30M, 1H |
| `T` | Switch theme |
| `/` | Focus search |
| `↑` `↓` `Enter` | Pick and open a search result |
| `Esc` | Close whatever is on top: settings panel, search list, then the contract page. In a search box, a second press clears it |
| `+` `−` `←` `→` `End` | With the chart focused: zoom, pan, return to live |
| `↑` `↓` | With the chart focused: move up or down |

## Run it yourself

Needs Node.js 20.9 or newer. To run the tests, use 22.15 or newer.

```bash
npm install
npm run dev         # http://localhost:3000
```

| Command | What it does |
| --- | --- |
| `npm run build` / `npm start` | Production build and server |
| `npm test` | Unit tests: window metrics, alerts, flow bias, liquidations, formations, MACD, price alerts, reconnects, wrong device clocks, exchange fallback, request pacing, session resume |
| `npm run verify` | Checks of the bias engine, liquidation parsers and data handling |
| `npm run typecheck` | TypeScript |
| `npm run lint` | ESLint, no warnings allowed |

**Deploying.** Import the repository at [vercel.com/new](https://vercel.com/new), or run `npx vercel --prod`. There is nothing to configure, apart from [visitor statistics](#visitor-statistics) if you want them. The live site is connected to this repository, so a push to the default branch deploys it.

The API runs in Frankfurt (`regions` in `vercel.json`), because Binance and Bybit, two of the fallbacks, refuse US addresses.

## How it works

```
Browser ── GET /api/scanner ──► Vercel function ──► MEXC REST
   │        (CDN-cached 12s)     top 150 contracts, 24 × 5-minute candles each
   │
   └── wss://contract.mexc.com/edge ──► ScannerStore ── every 250ms ──► React
            live tickers
```

1. `/api/scanner` supplies the candle history. See [MEXC's request limit](#mexcs-request-limit) for how it is collected. It is fetched again every 60 seconds, when the tab becomes visible or the device comes back online, and after a reconnect. If the server didn't have every contract yet, it is asked again after 5 seconds.
2. The browser's MEXC WebSocket supplies live prices and turnover in between. With **Data saver** on it doesn't, and the boards show each refresh's prices.
3. Metrics for all three windows are computed together, so switching windows only re-sorts data already in memory.

Coins of other exchanges come the same way: `/api/listings/{exchanges}` supplies their candles, and the browser connects to each of those exchanges for live prices (`lib/venueStreams.ts`), which are passed on in MEXC's message format. Binance's and Bybit's servers refuse some regions; their coins then come from the next exchange.

The app uses **one** MEXC WebSocket (`lib/mexcSocket.ts`), with a heartbeat, reconnect backoff, and automatic resubscription. An attempt that hasn't connected after 10 seconds is dropped and tried again.

### MEXC's request limit

MEXC allows about 20 candle requests per 2 seconds from one address, and a full board needs 150. So:

- **Paced:** every candle request goes through one queue (`lib/server/pacer.ts`). A coin someone just opened goes first, then the leaderboards, then the formation scan. If MEXC still answers "too frequent" (code 510), the queue pauses for a moment and retries.
- **Remembered:** the server keeps each contract's last candles (`lib/server/seriesPool.ts`). It answers from those and carries on refreshing after the response, oldest first. A full pass takes about 20 seconds.
- **Gaps filled:** contracts without candles, as after a cold start, use another exchange's until MEXC's arrive. Those are scaled to MEXC's price and turnover, and skipped if the price differs by more than 3%.

The `X-Bootstrap-Stats` response header shows where the candles came from; the page itself doesn't mark filled gaps. The queue, stored candles and rate limits live in each server instance's memory and aren't shared between instances.

### One coin at a time

On phones and in small windows, opening a contract puts the scanner on hold so all live data goes to that coin:

- The socket swaps the market-wide ticker stream for the coin's own ticker, candle and trade streams.
- The leaderboards freeze and show `Paused`. The 60-second refresh stops, except that a first load still in progress finishes in the background.
- Each enabled liquidation source gets its own WebSocket. Exchanges that don't list the coin are dropped.

Closing switches back, and refreshes the leaderboards at once if their last sync is more than 45 seconds old.

On desktop the coin's streams are added to the market-wide one instead. The leaderboards and their Top 10 alerts carry on, also behind a coin that has the whole page (`hooks/useCoinView.ts`).

### Live chart

Every trade, ticker or candle message updates the newest candle of every active timeframe in the same step. The chart and headline price then repaint on the next animation frame, without waiting for React. Slower work, such as the flow bias, runs every 250ms.

The header price, the price line and the live candle always use the same price: the one with the newest exchange timestamp. Smoothing (gap-free Heikin-Ashi) changes only how 10S and 1S candles are drawn; the readout shows exact values.

| Timeframe | Candles | Source |
| --- | --- | --- |
| 1W to 3M | Up to 300 | `/api/contract/{symbol}?tf=`, kept live by the stream |
| 1M | Up to 300 | Contract history plus the live candle stream |
| 10S | Up to 90 (15 minutes) | Built from trades |
| 1S | Up to 180 (3 minutes) | Built from trades |

10S and 1S start from MEXC's last 100 trades (from nothing for other exchanges' coins), so a busy coin opens with only a few candles and fills in from there. MEXC has no 3m or 12h candles, so those are folded from 1m and 4h.

### API routes

| Route | Returns |
| --- | --- |
| `GET /api/scanner` | Top 150 contracts with 24 five-minute candles each |
| `GET /api/formations` | Contracts in the top 150 with an unbroken formation on 15M, 30M or 1H, and its lines. Requested only while **FORM** is on |
| `GET /api/listings/{exchanges}` | Coins of other exchanges with 24 five-minute candles each. `exchanges` is a fixed-order list such as `mexc-okx-weex` |
| `GET /api/listing-formations/{exchanges}` | Their formations, while **FORM** is on |
| `GET /api/kucoin-stream` | The public token KuCoin's live prices need |
| `GET /api/symbols` | Every active MEXC perpetual and the coins only others list, for search |
| `GET /api/contract/{symbol}` | 1m candles, ticker, contract details and recent trades |
| `GET /api/contract/{symbol}?tf=4h` | Up to 300 candles (`{symbol}` can name an exchange: `XMR_USDT.OKX`); `tf` is one of `1m 3m 5m 15m 30m 1h 4h 12h 1d 1w` (`1m` returns the full response above) |

## How the numbers are calculated

### Price move and volume %

Both use 5-minute candles, where `L` is the one still forming.

| Window | Move measured from | Current turnover | Baseline |
| --- | --- | --- | --- |
| 15M | open of `L−2` | last 3 candles | average 15 minutes over the 9 candles before |
| 30M | open of `L−5` | last 6 candles | the 6 before |
| 1H | open of `L−11` | last 12 candles | the 12 before |

`Volume % = (current − baseline) / baseline × 100`

Between syncs, new turnover is taken from the increase in MEXC's 24h figure.

### Top 10 alerts

- An alert fires when a contract reaches ranks 1–10 and wasn't already in the top 15. A coin bouncing between 9th and 13th doesn't repeat.
- Changing the window or a filter resets the list silently. So do a first load, a resumed session and closing a contract.
- A contract whose data goes missing for less than 5 minutes doesn't alert again when it returns.
- With **+VOL %** on, a coin hidden while its volume % is between −10% and 0 doesn't alert again when it returns. The same goes for a coin that leaves its formation and comes back while **FORM** is on.
- Chimes are at least 1.5 seconds apart. None play while the feed is disconnected or a contract is open, or for the first few seconds after closing one.
- Alerts use the full ranking, whatever the row count or search.

**Liquidation pings** play for the open contract: rising for a short liquidation, falling for a long one. Only events received after you opened it count. Pings are spaced 90ms apart, and the excess in a large cascade is dropped.

### Flow bias

The score is the sum of three parts, always over the **last 15 candles of the chosen timeframe**. That means 15 minutes on 1M and 15 days on 1D.

| Part | Range | Measures |
| --- | --- | --- |
| **CVD** | ±20 | Net taker buying or selling as a share of turnover, times volume pace (0.65–1.5) |
| **VWAP** | ±15 | `15 · tanh(0.45·move + 0.35·distance from VWAP + 0.30·position in range)`, with move and distance in ATRs scaled to 15 candles (ATR × √15) |
| **LIQ** | ±15 | Short minus long liquidations, over the larger of their total, $5k and 0.05% of 24h turnover |

- **CVD source.** 1M, 10S and 1S use real trades. Trades that open positions count ×1.25 and those that close them ×0.75. On 1M, minutes the known trades don't cover are estimated from candles. 3M and longer estimate flow from where each candle closed within its range.
- **LIQ covers only what the app has received since you opened the coin**, because exchanges don't provide the history. On long timeframes it reflects the most recent events of this session, not the whole window.
- **LIQ is cut to a fifth** when price has already recovered above a long flush or fallen back below a short squeeze.
- A dash is shown until the timeframe has candles.

The label is the first rule that matches:

| Label | Rule |
| --- | --- |
| Short squeeze | LIQ ≥ 10 and VWAP ≥ 5 |
| Long cascade | LIQ ≤ −10 and VWAP ≤ −5 |
| Bear flow divergence | VWAP ≥ 6, CVD ≤ −6, at least 14 apart |
| Bull flow divergence | VWAP ≤ −6, CVD ≥ 6, at least 14 apart |
| Bull trend | Score ≥ 12, with VWAP and CVD both positive |
| Bear trend | Score ≤ −12, with VWAP and CVD both negative |
| Chop | Anything else |

### Chart formations

Formations are detected on 1M and longer; 10S and 1S are too noisy.

1. Find swing highs and lows in the last 50 candles.
2. Fit an upper and a lower line through them. At least 75% of candle bodies must sit between the lines.
3. Classify the slopes, measured in ATRs per candle, as a wedge, triangle, channel or horizontal range.
4. Estimate the breakout. The flow bias sets the direction when it is ±5 or stronger; otherwise the pattern's usual direction does. Symmetrical triangles, channels and ranges have none, so they follow the sign of VWAP + CVD. The target is 0.75 × the pattern's starting height from the trigger, kept between 1.2 and 4.5 ATRs.

Confidence is **high** when the pattern and the bias agree and the bias is at least 14, **moderate** when the bias is at least 8, and **low** otherwise. The thresholds are in `lib/formations.ts`.

**Breakouts.** A formation counts as broken out once a candle has closed outside its lines since the pattern formed, or while the live price is outside them. Wicks don't count, and there is a margin of 0.1 ATR. The chart then keeps the lines but drops the estimate.

- **FORM** uses a scan of 15-minute candles, folded to the three windows. The server repeats it about every 2 minutes, so a new pattern can take around 5 minutes to appear. Live prices are checked continuously, so a breakout removes a coin at once. After more than 3 minutes away, the old scan is dropped and a new one starts as soon as you return.
- **Gold buttons** (and the faded glow after a breakout) are checked every second. The timeframes you aren't viewing load in the background after the page opens; turning the setting off stops that.

### MACD and divergences

The histogram of a standard MACD (12, 26, 9) on 1M and longer; the MACD and signal lines aren't drawn. Divergences compare the last two swings in price with the histogram:

| Label | Price | Histogram | Line |
| --- | --- | --- | --- |
| `BEAR DIV` | Higher high | Lower positive peak | Solid |
| `BULL DIV` | Lower low | Shallower negative peak | Solid |
| `HIDDEN BEAR` | Lower high | Higher positive peak, MACD line below zero | Dashed |
| `HIDDEN BULL` | Higher low | Deeper negative peak, MACD line above zero | Dashed |

- The histogram line joins two separate peaks on the same side of zero: positive with positive for the bearish ones, negative with negative for the bullish ones. The bars must shrink by half or cross zero in between, and the smaller peak must be at least a quarter of the larger.
- A swing needs two closed candles after it, so a signal comes slightly late but doesn't change with the next tick. The swings are 5 to 40 candles apart.
- Only the newest bearish and newest bullish one are shown. Each goes when price passes its last swing, or after 30 candles.
- **They haven't shown an edge.** Over 2,000 past candles of 18 coins on 5M, 15M, 1H and 4H (about 3,200 signals), price was further in the expected direction 10 candles later about half the time, much like after any other swing. Treat them as something to look at, not a signal to trade.
- They don't affect the flow bias and make no sound.

## Liquidation sources

Every source is a public feed of forced liquidations. Venues that publish only ordinary trades are left out. Your browser connects to each one directly.

| Exchange | Channel | Meaning a long was liquidated | USD value |
| --- | --- | --- | --- |
| Binance | `…@forceOrder` (on `/market/stream`) | order side `SELL` | `ap × q` |
| OKX | `liquidation-orders` | order side `sell` | linear `sz × bkPx × ctVal`, inverse `sz × ctVal` |
| Bybit | `allLiquidation.{BASE}USDT` | **position** side `Buy` | `p × v` |
| Bitget | `liquidation` | **position** side `buy` | `amount` |
| Gate.io | `futures.public_liquidates` | negative order size | `\|size\| × quanto_multiplier × price` |
| Kraken | `trade`, type `liquidation` | taker side `sell` | `qty × price` |
| HTX | `public.{BASE}-USDT.liquidation_orders` | direction `sell` | `trade_turnover` |
| dYdX v4 | `v4_trades`, type `LIQUIDATED` or `DELEVERAGED` | order side `SELL` | `size × price` |

Things to know when changing this code (`lib/liqSources.ts`, `lib/liquidations.ts`):

- Bybit and Bitget report the side of the **position**, not the order. Reversing it flips every event.
- OKX can't filter this channel by coin, so the browser does it. The app connects on port 443 first, then 8443, which many firewalls block.
- Coins that Bybit lists only with a `1000` prefix, such as `1000PEPEUSDT`, get no Bybit events.
- Listings priced per 1,000 or more coins are converted to the MEXC contract's price.
- Each event is kept for 15 minutes, then as per-minute totals for the chart's bars.
- Bitget sends at most the largest long and the largest short per coin each second, so its totals can be low.
- Binance accepts connections from some blocked regions but sends nothing. After 120 seconds of silence, its row in Settings says so in a tooltip.

## When MEXC's REST API is blocked

MEXC sometimes refuses requests from cloud servers with HTTP 403. The live WebSocket runs from your browser and isn't affected, so only history needs a substitute.

| Data | Fallback order |
| --- | --- |
| **Contract history** | Bybit → Binance → OKX → Gate.io from the server, then the same order from your browser, then live data only, while history is tried again (after 10 seconds, then less often, up to every 2 minutes) |
| **Leaderboards, whole list** | A MEXC snapshot under 3 minutes old, then Binance → Bybit → OKX → Gate.io |
| **Formation scan, whole list** | Binance → Bybit → OKX → Gate.io |
| **Search list** | Binance → Bybit → OKX → Gate.io |

- **It is labelled.** The contract page shows `HIST: BYBIT` or similar, or `MEXC LIVE ONLY`. The status bar shows `BASELINE BINANCE` or similar when the whole leaderboard comes from another exchange.
- **Volumes stay comparable.** Contract history is converted to MEXC contract units. Leaderboard turnover is rescaled to MEXC's on each coin's first live tick, and coins MEXC never ticks are hidden.

The app doesn't imitate a browser to get around a block.

## Security

- **Headers** (`next.config.ts`): a Content Security Policy that lists every host the browser may contact, plus HSTS and protection against framing and content sniffing. A new exchange must be added to `CONNECT_SRC`, or the browser will block it.
- **API input:** symbols must match `^[A-Z0-9]{1,20}_USDT$`, with one of nine exchange names after a dot for other exchanges' coins, and be on that exchange's active list when it is available. Any query string other than a valid `tf` gets a 400, so junk parameters can't be used to get around the cache.
- **Load limits:** responses are CDN-cached, simultaneous requests share one upstream fetch, and each client is rate-limited per server instance (contract requests: 120 at once, then 5 a second).
- **Upstream requests:** time and size limits, and no redirects.
- **Exchange data is untrusted:** prices, sizes and timestamps are range-checked (by the server's clock when the device's is minutes off), oversized messages are dropped, and every buffer has a fixed limit.
- **Saved browser data is untrusted too:** it is validated when read, and bad values fall back to defaults.

## Visitor statistics

The live site counts page views with [Vercel Web Analytics](https://vercel.com/docs/analytics). See them in the Vercel dashboard: open the project, then **Analytics**.

- **What it records:** page, referrer, country and approximate location, device type, operating system and browser. It sets no cookies, and visitor IDs are discarded after 24 hours. Which coins people open is not recorded, because the app is a single page.
- **Where it runs:** only in builds made on Vercel (`app/layout.tsx`). The script and its data go through the site's own domain, so `CONNECT_SRC` needs no entry for it.
- **Setting up your own copy:** turn on Web Analytics once in the project's **Analytics** tab, then deploy. The free Hobby plan includes 50,000 events a month and shows the last month; past the limit, collection pauses and nothing is charged.
- **To remove it:** delete `<Analytics />` from `app/layout.tsx` and uninstall `@vercel/analytics`.

## Code map

| Path | Contents |
| --- | --- |
| `app/api/` | The API routes |
| `app/layout.tsx` | Theme and session resume before first paint, and visitor statistics |
| `components/Scanner.tsx` | Main page: filters, ranking and shortcuts |
| `components/LeaderboardTable.tsx`, `components/ContractLookup.tsx` | One leaderboard; the symbol search |
| `components/ContractDrawer.tsx` | Contract page |
| `components/MicroChart.tsx`, `lib/chartViewport.ts` | Canvas chart: touch, mouse and state, and its zoom and pan |
| `components/chart/` | The chart's drawing: candles and axes, formations, indicators and MACD, shared sizes and colours |
| `components/LazyDrawer.tsx` | Loads the coin page after the boards |
| `components/DirectionalBiasBar.tsx`, `components/LiquidationsPanel.tsx` | Flow bias gauge; liquidations panel |
| `components/StartupOverlay.tsx` | First-load cover |
| `components/LoadingLine.tsx` | Progress line under the top bars |
| `components/SettingsPopover.tsx` | Both settings panels |
| `hooks/useScanner.ts` | Leaderboard data, syncing and the hold while a coin is open |
| `hooks/useAppSettings.ts` | Saved settings |
| `lib/mexcSocket.ts` | The single MEXC WebSocket |
| `lib/store.ts`, `lib/calculator.ts` | Leaderboard state and window metrics |
| `lib/priceAlerts.ts`, `hooks/usePriceAlerts.ts`, `components/PriceAlertBanner.tsx` | Price alerts: storage, watching, message |
| `lib/alerts.ts`, `hooks/useLeaderboardAlerts.ts`, `lib/audio.ts` | Top 10 alert rules and sounds |
| `lib/contractFeed.ts`, `lib/candles.ts` | Live data for the open contract and candle building |
| `lib/timeframes.ts`, `lib/tfCandles.ts` | Timeframes, exchange intervals and the candle cache |
| `lib/searchPrices.ts`, `hooks/useSearchPrices.ts` | Live prices in the search list |
| `lib/macd.ts`, `lib/indicators.ts`, `components/IndicatorsPanel.tsx` | MACD and divergences; EMA, SMA, Bollinger Bands; the indicators panel |
| `lib/coinId.ts`, `lib/server/markets.ts`, `lib/venueStreams.ts`, `components/MarketsSection.tsx` | Coins of other exchanges: names, lists and candles, live prices, the setting |
| `lib/watchlist.ts`, `components/StarButton.tsx`, `hooks/useWatchExtras.ts` | Watchlist |
| `lib/breakoutAlerts.ts`, `hooks/useBreakoutAlerts.ts` | Breakout alerts |
| `lib/biasScore.ts`, `lib/formations.ts` | Flow bias and formation detection |
| `lib/formationScan.ts`, `lib/server/formations.ts`, `hooks/useFormationHighlights.ts` | Formation filter and gold timeframe buttons |
| `lib/liqSources.ts`, `lib/liquidations.ts`, `lib/liquidationFeed.ts` | Liquidation connections, parsing and totals |
| `app/manifest.ts`, `public/icons/`, `components/InstallSection.tsx`, `lib/install.ts` | The installable app |
| `public/sw.js`, `public/offline.html` | Offline page; nothing else is cached |
| `lib/season.ts`, `components/SeasonBackdrop.tsx`, `components/SeasonArt.tsx` | Seasonal themes |
| `lib/mood.ts`, `lib/bigMoves.ts`, `hooks/useBigMoves.ts`, `components/FunSection.tsx` | Market mood, big move shimmer, and the switches |
| `lib/backLayers.ts` | What the back button closes |
| `lib/resume.ts` | Saving and restoring a session |
| `lib/server/pacer.ts`, `lib/server/seriesPool.ts`, `lib/server/scannerPool.ts` | Paced MEXC requests and the stored leaderboard candles |
| `lib/server/`, `lib/contractHistory.ts`, `lib/clientContractFallback.ts` | Upstream requests and fallbacks |
| `lib/sanitize.ts` | Validation of outside data |
| `scripts/verify-features.ts` | The `npm run verify` checks |
