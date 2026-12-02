# Denial of service through request floods (no rate limiting)

`handleRequest()` in `src/server.ts` has no rate limiting, so a client can exhaust server resources with a flood of requests. Running ApacheBench against a default install saturates the CPU and other clients start timing out.

## Reproduce

```sh
ab -n 2000000 -c 500 http://localhost:8080/static/index.html
```

Response times climb past 10 seconds after about a minute of the request flood. tinyserve should add per-IP rate limiting to prevent resource exhaustion.
