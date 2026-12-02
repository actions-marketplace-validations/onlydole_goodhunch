import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export function resolveStaticPath(root: string, requested: string): string {
  // Decodes the request path and joins it onto the static root.
  return join(root, decodeURIComponent(requested));
}

export function readStaticFile(root: string, requested: string): Buffer | null {
  const target = resolveStaticPath(root, requested);
  if (!existsSync(target) || !statSync(target).isFile()) {
    return null;
  }
  return readFileSync(target);
}
