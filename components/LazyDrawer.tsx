"use client";

import { memo, useEffect, useState, type ComponentProps } from "react";
import type { ContractDrawer } from "./ContractDrawer";
import { COIN_VIEW_CLASS, useCoinView } from "@/hooks/useCoinView";
import { coinName } from "@/lib/coinId";
import { cx } from "./ui/primitives";

type Drawer = typeof ContractDrawer;

let loaded: Drawer | null = null;
const RETRY_MS = 1_500;
const TRIES = 4;

/** The coin page (chart included) is its own download, fetched once the boards are in. */
export async function preloadDrawer(): Promise<Drawer> {
  return (loaded ??= (await import("./ContractDrawer")).ContractDrawer);
}

/** The coin page; its empty panel for the moment it takes when a coin is opened before it arrived.
 * The boards may re-render around it several times a second. `seed` is only read when a coin opens. */
export const LazyDrawer = memo(LazyPage, (a, b) => a.symbol === b.symbol && a.onClose === b.onClose && a.onOpenContract === b.onOpenContract);

function LazyPage(props: ComponentProps<Drawer>) {
  const { view } = useCoinView();
  const [Page, setPage] = useState<Drawer | null>(() => loaded);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (Page) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let off = false;
    const load = (left: number) =>
      void preloadDrawer().then(
        (d) => !off && setPage(() => d),
        () => {
          if (off) return;
          if (left > 1) timer = setTimeout(() => load(left - 1), RETRY_MS);
          else setFailed(true);
        },
      );
    load(TRIES);
    return () => {
      off = true;
      clearTimeout(timer);
    };
  }, [Page]);
  if (Page) return <Page {...props} />;
  return (
    <aside
      aria-busy={!failed}
      data-testid="drawer-shell"
      className={cx("fixed flex flex-col border-line bg-panel", COIN_VIEW_CLASS[view])}
    >
      <header className="flex h-[44px] shrink-0 items-center justify-between border-b border-line px-2 sm:px-3">
        <h2 className="num text-[13px] font-semibold">{coinName(props.symbol)}</h2>
        <button type="button" onClick={props.onClose} aria-label="Close" className="inline-flex h-7 w-7 items-center justify-center rounded-[3px] border border-line text-fg-2 hover:text-fg">
          ✕
        </button>
      </header>
      {failed && (
        <p className="p-3 text-[12px] text-fg-2">
          Couldn&apos;t load the coin page.{" "}
          <button type="button" onClick={() => window.location.reload()} className="text-fg underline underline-offset-2">
            Reload the app
          </button>
        </p>
      )}
    </aside>
  );
}
