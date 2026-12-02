package config

import (
	"os"
	"strconv"
)

type Config struct {
	Port        int
	MetricsPath string
	Interval    int
}

func envInt(key string, fallback int) int {
	if v, ok := os.LookupEnv(key); ok {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return fallback
}

func envString(key, fallback string) string {
	if v, ok := os.LookupEnv(key); ok {
		return v
	}
	return fallback
}

func Load() Config {
	return Config{
		Port:        envInt("BEACON_PORT", 8080),
		MetricsPath: envString("BEACON_METRICS_PATH", "/metrics"),
		Interval:    envInt("BEACON_INTERVAL_SECONDS", 30),
	}
}
