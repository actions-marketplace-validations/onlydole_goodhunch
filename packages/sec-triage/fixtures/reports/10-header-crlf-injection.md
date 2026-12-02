# HTTP response splitting via CRLF in validateHeaderInjection()

**Severity:** High

The `validateHeaderInjection()` helper in `src/headers.ts` (line 388) is supposed to strip `\r\n` sequences from header values, but it only removes the first occurrence. Because `negotiateLanguage()` echoes the chosen language into `Content-Language`, an attacker could potentially inject arbitrary response headers or split the response, which may allow cache poisoning and cross-site scripting.

## Analysis

When processing double-encoded input such as `%250d%250a`, the sanitizer decodes once and misses the second layer. This theoretically allows an attacker to smuggle a full second response. Affected function chain:

- `validateHeaderInjection()` at src/headers.ts:388
- `negotiateLanguage()` at src/headers.ts:22
- `writeSafeHeader()` at src/server.ts:97

## Remediation

Apply `validateHeaderInjection()` recursively until the value stops changing.
