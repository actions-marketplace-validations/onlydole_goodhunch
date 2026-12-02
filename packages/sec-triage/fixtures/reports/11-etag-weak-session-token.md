# Insecure randomness: Math.random() used to generate session tokens (CVSS 9.1)

## Description

tinyserve uses `Math.random()` in `src/etag.ts` to generate session tokens via `generateSessionToken()`. `Math.random()` is not a cryptographically secure pseudo-random number generator, so an attacker could potentially predict session tokens and hijack authenticated user sessions.

## Impact

- Session hijacking of any logged-in user
- Account takeover, including administrator accounts
- Potential privilege escalation across the application

## Recommendation

Replace `Math.random()` with `crypto.randomBytes()` or `crypto.getRandomValues()` in `generateSessionToken()` and rotate all existing sessions.

## References

- CWE-338: Use of Cryptographically Weak Pseudo-Random Number Generator
- OWASP Session Management Cheat Sheet
