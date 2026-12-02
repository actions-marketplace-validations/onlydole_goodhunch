type Prefs = Record<string, unknown>;

export function parseQuery(qs: string): Prefs {
  const out: Prefs = {};
  for (const pair of qs.split("&")) {
    if (pair.length === 0) {
      continue;
    }
    const [rawKey = "", rawValue = ""] = pair.split("=");
    const keys = decodeURIComponent(rawKey).split(/[[\]]+/).filter(Boolean);
    assignPath(out, keys, decodeURIComponent(rawValue));
  }
  return out;
}

function assignPath(target: Prefs, keys: string[], value: string): void {
  const [head, ...rest] = keys;
  if (head === undefined) {
    return;
  }
  if (rest.length === 0) {
    target[head] = value;
    return;
  }
  const next = (target[head] ??= {}) as Prefs;
  assignPath(next, rest, value);
}

export function mergePrefs(target: Prefs, source: Prefs): Prefs {
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (value !== null && typeof value === "object") {
      const existing = (target[key] ??= {}) as Prefs;
      mergePrefs(existing, value as Prefs);
    } else {
      target[key] = value;
    }
  }
  return target;
}
