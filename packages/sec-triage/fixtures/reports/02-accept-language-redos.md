# ReDoS in Accept-Language parsing hangs the server with one request

**Version:** 2.3.1

The `LANGUAGE_RANGE` regex in `src/headers.ts` line 3 nests a quantified group inside another quantified group, `((?:[a-z]+-?)+)+`. When the input almost matches and then fails, V8 backtracks exponentially. `negotiateLanguage()` runs `parseAcceptLanguage()` on the raw `Accept-Language` header for every request in `handleRequest()` (src/server.ts:13), before routing, so any unauthenticated request can trigger it.

## Reproduction

```ts
import { parseAcceptLanguage } from "./src/headers.ts";

const payload = "a".repeat(32) + "!";
const start = performance.now();
parseAcceptLanguage(payload);
console.log(`took ${Math.round(performance.now() - start)} ms`);
```

On my laptop this prints `took 41873 ms` for 32 characters and doubles with each extra character. Against a running server:

```sh
curl -s -H "Accept-Language: $(printf 'a%.0s' {1..34})!" http://localhost:8080/
```

The event loop stops answering every other client until the regex finishes.

## Fix

Replace the nested group with `^([a-z]{1,8}(?:-[a-z0-9]{1,8})*)` which can't backtrack exponentially.
