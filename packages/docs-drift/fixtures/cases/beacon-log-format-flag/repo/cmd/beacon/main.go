package main

import (
	"flag"
	"log"

	"example.com/beacon/internal/config"
	"example.com/beacon/internal/server"
)

func main() {
	configPath := flag.String("config", "beacon.yaml", "path to the probe config file")
	port := flag.Int("port", 0, "override the listen port")
	logFormat := flag.String("log-format", "text", "log output format: text or json")
	flag.Parse()

	cfg := config.Load()
	if *port != 0 {
		cfg.Port = *port
	}
	server.SetLogFormat(*logFormat)
	log.Fatal(server.Run(cfg, *configPath))
}
