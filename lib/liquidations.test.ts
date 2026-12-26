import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDydxLiquidation, parseKrakenLiquidation } from "./liquidations.ts";

const row = (uid: string, over: object = {}) => ({
  feed: "trade", product_id: "PF_XBTUSD", uid, side: "sell", type: "liquidation", seq: 1, time: Date.now(), qty: 0.5, price: 60_000, ...over,
});
const snapshot = (...trades: object[]) => JSON.stringify({ feed: "trade_snapshot", product_id: "PF_XBTUSD", trades });

test("Kraken: live liquidations count, the trade_snapshot sent on subscribing does not", () => {
  assert.deepEqual(parseKrakenLiquidation(snapshot(row("a"), row("b", { side: "buy" })), "BTC"), []);
  const [e] = parseKrakenLiquidation(JSON.stringify(row("c")), "BTC");
  assert.deepEqual([e.id, e.side, e.usd], ["KRK:PF_XBTUSD:c", "LONG", 30_000]);
  assert.deepEqual(parseKrakenLiquidation(JSON.stringify(row("d", { type: "fill" })), "BTC"), []);
  assert.deepEqual(parseKrakenLiquidation(JSON.stringify(row("e")), "ETH"), []);
});

test("dYdX: the history in the subscribed message is not replayed", () => {
  const trades = [{ id: "1", side: "SELL", size: "0.1", price: "60000", type: "LIQUIDATED", createdAt: new Date().toISOString() }];
  const frame = (type: string) => JSON.stringify({ type, channel: "v4_trades", id: "BTC-USD", contents: { trades } });
  assert.deepEqual(parseDydxLiquidation(frame("subscribed"), "BTC"), []);
  assert.equal(parseDydxLiquidation(frame("channel_data"), "BTC").length, 1);
});
