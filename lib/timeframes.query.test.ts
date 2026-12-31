import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTimeframeQuery } from "./timeframes.ts";

test("only the exact ?tf= spelling is accepted, so nobody can sidestep the CDN cache", () => {
  const q = (s: string) => parseTimeframeQuery(`https://x.test/api/contract/SOL_USDT${s}`);
  assert.equal(q(""), "1m");
  assert.equal(q("?tf=15m"), "15m");
  for (const s of ["?tf=15m&", "?tf=%315m", "?&tf=15m", "?tf=15m&tf=15m", "?tf=15m&cb=1", "?tf=", "?tf=2m", "?TF=15m", "?tf=15m+"]) assert.equal(q(s), null, s);
});
