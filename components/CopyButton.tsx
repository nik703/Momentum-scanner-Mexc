"use client";

import { useEffect, useState } from "react";
import { cx } from "./ui/primitives";

/** One-click copy. `what` names the text in the tooltip. */
export function CopyButton({ text, what, testId }: { text: string; what: string; testId: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      data-testid={testId}
      aria-label={copied ? `Copied ${text}` : `Copy ${text}`}
      title={copied ? "Copied" : `Copy ${what}`}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
        } catch {
          /* clipboard unavailable (insecure context / permission denied) */
        }
      }}
      className={cx("inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[2px]", copied ? "text-gain" : "text-fg-3 hover:text-fg")}
    >
      {copied ? (
        <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
          <path d="M3 8.5l3 3 7-7" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden>
          <rect x="5" y="5" width="8.5" height="8.5" rx="1" />
          <path d="M10.5 5V3a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v6.5a1 1 0 0 0 1 1h2" />
        </svg>
      )}
    </button>
  );
}
