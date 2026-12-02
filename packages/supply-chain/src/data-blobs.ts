const SOURCE_MAP_KEYS = new Set([
  "version",
  "file",
  "sourceRoot",
  "sources",
  "sourcesContent",
  "names",
  "mappings",
  "sections",
  "ignoreList",
]);

function isSourceMapSection(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const sec = value as Record<string, unknown>;
  if (typeof sec.offset !== "object" || sec.offset === null || Array.isArray(sec.offset)) return false;
  return isSourceMapObject(sec.map);
}

function isSourceMapObject(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.version !== 3) return false;
  for (const key of Object.keys(obj)) {
    if (!SOURCE_MAP_KEYS.has(key) && !key.startsWith("x_")) return false;
  }
  if (obj.names !== undefined && (!Array.isArray(obj.names) || !obj.names.every((n) => typeof n === "string"))) return false;
  if (
    obj.sourcesContent !== undefined &&
    (!Array.isArray(obj.sourcesContent) || !obj.sourcesContent.every((s) => s === null || typeof s === "string"))
  ) {
    return false;
  }
  if (typeof obj.mappings === "string") {
    return Array.isArray(obj.sources) && obj.sources.every((s) => typeof s === "string");
  }
  if (Array.isArray(obj.sections) && obj.sections.length > 0) {
    return obj.sections.every(isSourceMapSection);
  }
  return false;
}

export function isValidSourceMap(text: string): boolean {
  try {
    return isSourceMapObject(JSON.parse(text));
  } catch {
    return false;
  }
}
