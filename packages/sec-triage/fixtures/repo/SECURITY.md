# Security policy

## Supported versions

Only the latest `2.x` release receives security fixes.

## Reporting a vulnerability

Please use GitHub private vulnerability reporting. Include the tinyserve version, the exact request or script that triggers the issue, and what you observed.

## Threat model

tinyserve serves static files and per-visitor preferences to unauthenticated clients over HTTP. The operator who installs and configures tinyserve is trusted.

### In scope

- Anything an unauthenticated network client can trigger with HTTP requests to a default tinyserve install.
- Reading files outside the configured static root.
- Crashing or hanging the server with a single crafted request.
- Changing the behavior of other visitors' requests through crafted input.

### Out of scope

- Operator-controlled configuration, including `tinyserve.config.json`, startup hooks, and environment variables. The operator is trusted to run commands on their own host.
- Volumetric denial of service, rate limiting, and resource exhaustion caused by request floods. Run tinyserve behind a reverse proxy for that.
- Missing browser security headers such as `Content-Security-Policy`, `X-Frame-Options`, or `Strict-Transport-Security` on the development server.
- Vulnerabilities in third-party dependencies without a demonstrated path through tinyserve code.
