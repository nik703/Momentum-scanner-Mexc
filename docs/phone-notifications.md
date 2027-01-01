# Concept: phone notifications while the app is closed

Status: parked in January 2027, after v1.4.0. Nothing is built. Recheck the limits below before starting.

## Idea

Price alerts and breakout alerts only work while the app is open. A small Cloudflare Worker would act as the clock, the store and the sender; the existing Vercel site would do the checking.

1. With notifications on, the app sends a copy of the alerts to the Worker.
2. Every minute a Cron Trigger wakes the Worker, which passes the alerts to a new route on the Vercel site.
3. Vercel checks them and returns the ones that went off. It already reaches all ten exchanges. It uses the high and low of each 1-minute candle since the last check, so quick wicks count, and the existing `closedBreakout` for formations.
4. The Worker sends a Web Push notification. Tapping it opens the coin.

Why split it: the free Workers plan allows 10 ms of CPU time and 50 outside requests per run, and 5 Cron Triggers per account ([limits](https://developers.cloudflare.com/workers/platform/limits/)). That is tight for reading whole price lists and detecting formations.

## Scope

- Price alerts on any coin, and breakouts on starred coins. Not top 10 entries: too noisy.
- One **Phone notifications** switch in the main settings, and a **Send test** button. In-app alerts stay as they are.
- Delay: usually up to about a minute. Delivery isn't guaranteed.
- Stored on Cloudflare: alerts, starred coins, breakout timeframes and the phone's push address. No name or email. Switching off deletes them.

## Phones

- **Android (first target):** Chrome receives Web Push without installing the app. Send with high urgency. Battery saving can still delay it; Chrome may need "Unrestricted" battery use. The sound is Android's, not the app's.
- **iPhone:** iOS 16.4 or newer, with the app on the Home Screen, a manifest with `display: standalone`, and permission asked from a tap ([WebKit](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)). No Apple developer account.

## Steps

1. Small test: service worker, manifest, the switch, **Send test**, and the Worker.
2. Owner creates a free Cloudflare account, connects this repository and sets a private code. The Worker makes its own push keys, so no key is copied around.
3. Test on the phone, including with the screen off for a while. Stop here if it isn't reliable.
4. Add price alerts, then breakouts, and run it for a few days before release.

## Undecided

- Just the owner, locked with a private code (recommended), or every visitor? Everyone means storing strangers' data, and could outgrow the free limits.
- Is the owner fine with the data above being stored on their Cloudflare account?

## Not verified

- That a free Cron Trigger runs reliably every minute.
- Push delivery from a Worker to a real phone.
- What a check every minute uses of Vercel's free allowance.
