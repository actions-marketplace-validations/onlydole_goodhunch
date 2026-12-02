# beacon

Beacon is a tiny uptime monitor. It probes HTTP endpoints on an interval and exposes
Prometheus metrics.

## Run

```sh
go run ./cmd/beacon --config beacon.yaml
```

| Flag | Default | Purpose |
| --- | --- | --- |
| `--config` | `beacon.yaml` | Path to the probe config file |
| `--port` | from `BEACON_PORT` | Override the listen port |

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `BEACON_PORT` | `8080` | Listen port for the status page and API |
| `BEACON_METRICS_PATH` | `/metrics` | Prometheus scrape path |
| `BEACON_INTERVAL_SECONDS` | `30` | Seconds between probes |
