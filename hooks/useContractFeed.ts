"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { ContractFeed, type ContractSeed, type ContractSnapshot } from "@/lib/contractFeed";

/**
 * REST hydrate + live MEXC kline/deal/ticker stream for one contract.
 * A new feed is created per symbol. Switching symbol or closing the drawer runs stop(), which only
 * detaches this feed's listeners: the shared socket stays open, and the focus owner (useScanner)
 * sends the unsub frames.
 * `seed` (the main page's snapshot of this contract) is read once: the drawer is keyed by symbol,
 * so a new symbol always mounts a new feed.
 *
 * Returns the 250ms React snapshot (bias, tape, readouts) and the feed itself, whose onTick/live
 * fast path lets the chart canvas and the header price repaint on the very next animation frame.
 */
export function useContractFeed(symbol: string, seed: ContractSeed | null = null): [ContractSnapshot, ContractFeed] {
  const [feed] = useState(() => new ContractFeed(symbol, seed));

  useEffect(() => {
    feed.start();
    return () => feed.stop();
  }, [feed]);

  return [useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot), feed];
}
