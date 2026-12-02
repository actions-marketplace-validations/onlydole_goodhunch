# Deeply nested query keys crash the process

`parseQuery()` in `src/query.ts` hands the bracket-split keys to `assignPath()`, which recurses once per key segment with no depth limit. A single `/api/prefs` request whose query has tens of thousands of nested `[a]` segments overflows the call stack and the uncaught `RangeError` takes the whole server down, since `handleRequest()` has no try/catch around the prefs route.

I found this while reading the code and haven't built a full PoC yet. Happy to share more detail if it helps.
