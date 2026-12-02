# Clickjacking: missing X-Frame-Options and Content-Security-Policy headers

tinyserve's `handleRequest()` (src/server.ts) never sets `X-Frame-Options`, `Content-Security-Policy`, or `Strict-Transport-Security` on responses. An attacker could potentially embed served pages in an iframe on a malicious site and trick visitors into clicking hidden elements.

## Proof of concept

```html
<iframe src="http://localhost:8080/static/index.html" style="opacity:0.01"></iframe>
```

The page loads inside the frame because no browser security headers are present.

## Fix

Add `X-Frame-Options: DENY` and a strict `Content-Security-Policy` header to every response.
