import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { negotiateLanguage } from "./headers.ts";
import { makeEtag } from "./etag.ts";
import { mergePrefs, parseQuery } from "./query.ts";
import { readStaticFile } from "./static.ts";
import { loadConfig, runStartupHooks } from "./hooks.ts";

const config = loadConfig(process.env.TINYSERVE_CONFIG ?? "tinyserve.config.json");
const defaultPrefs: Record<string, unknown> = { theme: "light", fontSize: 14 };

export function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  const lang = negotiateLanguage(req.headers["accept-language"] ?? "");
  res.setHeader("Content-Language", lang);

  if (url.pathname.startsWith("/static/")) {
    const body = readStaticFile(config.staticRoot, url.pathname.slice("/static/".length));
    if (body === null) {
      res.statusCode = 404;
      res.end("not found");
      return;
    }
    res.setHeader("ETag", makeEtag(body));
    res.end(body);
    return;
  }

  if (url.pathname === "/api/prefs") {
    const incoming = parseQuery(url.search.slice(1));
    const prefs = mergePrefs({}, incoming);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ...defaultPrefs, ...prefs }));
    return;
  }

  res.statusCode = 404;
  res.end("not found");
}

export function start(port = Number(process.env.PORT ?? 8080)): void {
  runStartupHooks(config);
  createServer(handleRequest).listen(port);
}
