# Metrics

Beacon serves Prometheus metrics on the same listener as the status page. Scrape the port
set by `BEACON_PORT` at the path in `BEACON_METRICS_PATH`.

```yaml
scrape_configs:
  - job_name: beacon
    static_configs:
      - targets: ["beacon:PORT"]
```
