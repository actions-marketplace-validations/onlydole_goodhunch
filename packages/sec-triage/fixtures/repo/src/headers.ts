const SUPPORTED = ["en", "en-us", "de", "fr", "ja"];

const LANGUAGE_RANGE = /^((?:[a-z]+-?)+)+(?:;q=(0(?:\.\d{1,3})?|1(?:\.0{1,3})?))?$/i;

export interface LanguageRange {
  readonly tag: string;
  readonly quality: number;
}

export function parseAcceptLanguage(header: string): LanguageRange[] {
  const ranges: LanguageRange[] = [];
  for (const part of header.split(",")) {
    const match = LANGUAGE_RANGE.exec(part.trim());
    if (!match || match[1] === undefined) {
      continue;
    }
    ranges.push({ tag: match[1].toLowerCase(), quality: match[2] ? Number(match[2]) : 1 });
  }
  return ranges.sort((a, b) => b.quality - a.quality);
}

export function negotiateLanguage(header: string): string {
  for (const range of parseAcceptLanguage(header)) {
    if (SUPPORTED.includes(range.tag)) {
      return range.tag;
    }
  }
  return "en";
}
