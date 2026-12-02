import { deflateSync, inflateSync } from "node:zlib";

/** An 8-bit RGBA raster, row-major, four bytes per pixel. */
export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface PngHeader {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly interlace: number;
}

export type Rgba = readonly [number, number, number, number];

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);

export function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < SIGNATURE.length) return false;
  return SIGNATURE.every((b, i) => bytes[i] === b);
}

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>>
    0
  );
}

export function readPngHeader(bytes: Uint8Array): PngHeader {
  if (!isPng(bytes)) {
    throw new Error("Not a PNG file (bad signature)");
  }
  if (bytes.length < 33 || readUint32(bytes, 8) !== 13) {
    throw new Error("PNG is truncated before the end of its IHDR chunk");
  }
  const type = String.fromCharCode(...bytes.subarray(12, 16));
  if (type !== "IHDR") {
    throw new Error("PNG is missing its IHDR chunk");
  }
  return {
    width: readUint32(bytes, 16),
    height: readUint32(bytes, 20),
    bitDepth: bytes[24]!,
    colorType: bytes[25]!,
    interlace: bytes[28]!,
  };
}

export const MAX_PNG_PIXELS = 40_000_000;

/** A valid PNG this decoder does not handle (bit depth, interlacing, color type). */
export class UnsupportedPngError extends Error {}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface PngChunks {
  readonly header: PngHeader;
  readonly raw: Uint8Array;
  readonly palette: Uint8Array | undefined;
  readonly paletteAlpha: Uint8Array | undefined;
}

function readPngChunks(bytes: Uint8Array): PngChunks {
  const header = readPngHeader(bytes);
  if (header.width === 0 || header.height === 0) throw new Error("PNG has zero width or height");
  if (header.width * header.height > MAX_PNG_PIXELS) {
    throw new Error(`PNG is ${header.width}x${header.height}, over the ${MAX_PNG_PIXELS} pixel limit`);
  }
  const idat: Uint8Array[] = [];
  let palette: Uint8Array | undefined;
  let paletteAlpha: Uint8Array | undefined;
  let sawEnd = false;
  let offset = 8;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) throw new Error("PNG chunk header is truncated");
    const length = readUint32(bytes, offset);
    if (offset + 12 + length > bytes.length) throw new Error("PNG chunk runs past the end of the file");
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IDAT") idat.push(body);
    else if (type === "PLTE") palette = body;
    else if (type === "tRNS") paletteAlpha = body;
    offset += 12 + length;
    if (type === "IEND") {
      sawEnd = true;
      break;
    }
  }
  if (!sawEnd) throw new Error("PNG is missing its IEND chunk");
  if (idat.length === 0) throw new Error("PNG has no IDAT chunk");
  const compressed = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
  let cursor = 0;
  for (const c of idat) {
    compressed.set(c, cursor);
    cursor += c.length;
  }
  let raw: Uint8Array;
  try {
    // 8 bytes per pixel covers 16-bit RGBA. The slack covers filter bytes and Adam7 passes.
    raw = inflateSync(compressed, { maxOutputLength: header.height * (header.width * 8 + 8) + 1024 });
  } catch (err) {
    throw new Error(`PNG image data is corrupt (${err instanceof Error ? err.message : String(err)})`);
  }
  const expected = expectedRawLength(header);
  if (expected !== null && raw.length < expected) throw new Error("PNG image data is truncated");
  return { header, raw, palette, paletteAlpha };
}

const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

function expectedRawLength({ width, height, bitDepth, colorType, interlace }: PngHeader): number | null {
  const channels = CHANNELS[colorType];
  if (channels === undefined) return null;
  const rowBytes = (w: number) => Math.ceil((w * channels * bitDepth) / 8) + 1;
  if (interlace === 0) return height * rowBytes(width);
  let total = 0;
  for (const [x0, y0, dx, dy] of ADAM7) {
    const w = Math.ceil((width - x0) / dx);
    const h = Math.ceil((height - y0) / dy);
    if (w > 0 && h > 0) total += h * rowBytes(w);
  }
  return total;
}

/** Throws if the PNG is structurally damaged. Valid files in formats `decodePng` skips pass. */
export function validatePng(bytes: Uint8Array): PngHeader {
  return readPngChunks(bytes).header;
}

/**
 * Decodes a non-interlaced, 8-bit PNG (grayscale, RGB, palette, gray+alpha, or RGBA) to RGBA.
 * Throws UnsupportedPngError for valid files in other formats, and Error for damaged files.
 */
export function decodePng(bytes: Uint8Array): RgbaImage {
  const { header, raw, palette, paletteAlpha } = readPngChunks(bytes);
  const { width, height, bitDepth, colorType, interlace } = header;
  if (bitDepth !== 8) {
    throw new UnsupportedPngError(`Unsupported PNG bit depth ${bitDepth} (only 8-bit is decoded)`);
  }
  if (interlace !== 0) {
    throw new UnsupportedPngError("Interlaced PNGs are not decoded");
  }
  const channels = CHANNELS[colorType];
  if (channels === undefined) {
    throw new UnsupportedPngError(`Unsupported PNG color type ${colorType}`);
  }
  if (colorType === 3 && palette === undefined) {
    throw new Error("Palette PNG is missing its PLTE chunk");
  }
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) {
    throw new Error("PNG image data is truncated");
  }

  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[src + x]!;
      const left = x >= channels ? pixels[dst + x - channels]! : 0;
      const up = y > 0 ? pixels[dst - stride + x]! : 0;
      const upLeft = y > 0 && x >= channels ? pixels[dst - stride + x - channels]! : 0;
      let out: number;
      switch (filter) {
        case 0:
          out = value;
          break;
        case 1:
          out = value + left;
          break;
        case 2:
          out = value + up;
          break;
        case 3:
          out = value + ((left + up) >> 1);
          break;
        case 4:
          out = value + paeth(left, up, upLeft);
          break;
        default:
          throw new Error(`Unknown PNG filter type ${filter}`);
      }
      pixels[dst + x] = out & 0xff;
    }
  }

  // For gray and RGB, tRNS holds one 16-bit sample per channel that marks a fully transparent
  // color. This decoder is 8-bit only, so it reads the low byte and ignores the unused high one.
  const key = (k: number) => (paletteAlpha !== undefined && paletteAlpha.length >= 2 * (k + 1) ? paletteAlpha[2 * k + 1]! : -1);
  const transparent = colorType === 0 ? [key(0)] : colorType === 2 ? [key(0), key(1), key(2)] : [];
  const keyed = transparent.length > 0 && transparent.every((v) => v >= 0);
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * channels;
    const d = i * 4;
    switch (colorType) {
      case 0:
        data[d] = data[d + 1] = data[d + 2] = pixels[s]!;
        data[d + 3] = keyed && pixels[s] === transparent[0] ? 0 : 255;
        break;
      case 2:
        data[d] = pixels[s]!;
        data[d + 1] = pixels[s + 1]!;
        data[d + 2] = pixels[s + 2]!;
        data[d + 3] = keyed && pixels[s] === transparent[0] && pixels[s + 1] === transparent[1] && pixels[s + 2] === transparent[2] ? 0 : 255;
        break;
      case 3: {
        const index = pixels[s]!;
        data[d] = palette![index * 3] ?? 0;
        data[d + 1] = palette![index * 3 + 1] ?? 0;
        data[d + 2] = palette![index * 3 + 2] ?? 0;
        data[d + 3] = paletteAlpha?.[index] ?? 255;
        break;
      }
      case 4:
        data[d] = data[d + 1] = data[d + 2] = pixels[s]!;
        data[d + 3] = pixels[s + 1]!;
        break;
      default:
        data[d] = pixels[s]!;
        data[d + 1] = pixels[s + 1]!;
        data[d + 2] = pixels[s + 2]!;
        data[d + 3] = pixels[s + 3]!;
    }
  }
  return { width, height, data };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) {
    c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

export function encodePng(img: RgbaImage): Uint8Array {
  const { width, height, data } = img;
  if (data.length !== width * height * 4) {
    throw new Error(`RGBA buffer length ${data.length} does not match ${width}x${height}`);
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = 6;
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 9 });
  const parts = [SIGNATURE, chunk("IHDR", header), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let cursor = 0;
  for (const part of parts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

export function parseHexColor(hex: string): Rgba {
  const match = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(hex);
  if (!match) throw new Error(`Bad hex color ${hex}`);
  const n = Number.parseInt(match[1]!, 16);
  const a = match[2] === undefined ? 255 : Number.parseInt(match[2], 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff, a];
}

export class Canvas implements RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;

  constructor(width: number, height: number, background: Rgba | string = [255, 255, 255, 255]) {
    this.width = width;
    this.height = height;
    this.data = new Uint8Array(width * height * 4);
    this.fillRect(0, 0, width, height, background);
  }

  static from(img: RgbaImage): Canvas {
    const canvas = new Canvas(img.width, img.height);
    canvas.data.set(img.data);
    return canvas;
  }

  setPixel(x: number, y: number, color: Rgba): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const i = (y * this.width + x) * 4;
    const alpha = color[3] / 255;
    if (alpha >= 1) {
      this.data[i] = color[0];
      this.data[i + 1] = color[1];
      this.data[i + 2] = color[2];
      this.data[i + 3] = 255;
      return;
    }
    for (let c = 0; c < 3; c++) {
      this.data[i + c] = Math.round(color[c]! * alpha + this.data[i + c]! * (1 - alpha));
    }
    this.data[i + 3] = Math.max(this.data[i + 3]!, color[3]);
  }

  fillRect(x: number, y: number, w: number, h: number, color: Rgba | string): void {
    const rgba = typeof color === "string" ? parseHexColor(color) : color;
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.floor(x + w));
    const y1 = Math.min(this.height, Math.floor(y + h));
    for (let yy = y0; yy < y1; yy++) {
      for (let xx = x0; xx < x1; xx++) this.setPixel(xx, yy, rgba);
    }
  }

  strokeRect(x: number, y: number, w: number, h: number, color: Rgba | string, thickness = 1): void {
    this.fillRect(x, y, w, thickness, color);
    this.fillRect(x, y + h - thickness, w, thickness, color);
    this.fillRect(x, y, thickness, h, color);
    this.fillRect(x + w - thickness, y, thickness, h, color);
  }

  /** Draws text with the built-in 5x7 bitmap font. Returns the drawn width in pixels. */
  drawText(
    x: number,
    y: number,
    text: string,
    color: Rgba | string,
    scale = 1,
    clip?: { readonly right: number },
  ): number {
    const rgba = typeof color === "string" ? parseHexColor(color) : color;
    let cursor = x;
    for (const ch of text.toUpperCase()) {
      const glyph = FONT_5X7[ch] ?? FONT_5X7["?"]!;
      for (let row = 0; row < GLYPH_HEIGHT; row++) {
        const bits = glyph[row]!;
        for (let col = 0; col < GLYPH_WIDTH; col++) {
          if (bits[col] !== "#") continue;
          const px = cursor + col * scale;
          if (clip !== undefined && px + scale > clip.right) continue;
          this.fillRect(px, y + row * scale, scale, scale, rgba);
        }
      }
      cursor += (GLYPH_WIDTH + 1) * scale;
    }
    return cursor - x - scale;
  }
}

export const GLYPH_WIDTH = 5;
export const GLYPH_HEIGHT = 7;

export function measureText(text: string, scale = 1): number {
  return text.length === 0 ? 0 : text.length * (GLYPH_WIDTH + 1) * scale - scale;
}

const g = (...rows: string[]): readonly string[] => rows;

export const FONT_5X7: Readonly<Record<string, readonly string[]>> = {
  A: g(".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"),
  B: g("####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."),
  C: g(".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."),
  D: g("####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."),
  E: g("#####", "#....", "#....", "####.", "#....", "#....", "#####"),
  F: g("#####", "#....", "#....", "####.", "#....", "#....", "#...."),
  G: g(".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".####"),
  H: g("#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"),
  I: g(".###.", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."),
  J: g("..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."),
  K: g("#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"),
  L: g("#....", "#....", "#....", "#....", "#....", "#....", "#####"),
  M: g("#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"),
  N: g("#...#", "#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#"),
  O: g(".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."),
  P: g("####.", "#...#", "#...#", "####.", "#....", "#....", "#...."),
  Q: g(".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"),
  R: g("####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"),
  S: g(".####", "#....", "#....", ".###.", "....#", "....#", "####."),
  T: g("#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."),
  U: g("#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."),
  V: g("#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."),
  W: g("#...#", "#...#", "#...#", "#.#.#", "#.#.#", "#.#.#", ".#.#."),
  X: g("#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"),
  Y: g("#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."),
  Z: g("#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"),
  "0": g(".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."),
  "1": g("..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."),
  "2": g(".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"),
  "3": g("#####", "...#.", "..#..", "...#.", "....#", "#...#", ".###."),
  "4": g("...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."),
  "5": g("#####", "#....", "####.", "....#", "....#", "#...#", ".###."),
  "6": g("..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."),
  "7": g("#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."),
  "8": g(".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."),
  "9": g(".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."),
  " ": g(".....", ".....", ".....", ".....", ".....", ".....", "....."),
  ".": g(".....", ".....", ".....", ".....", ".....", ".##..", ".##.."),
  ",": g(".....", ".....", ".....", ".....", ".##..", "..#..", ".#..."),
  ":": g(".....", ".##..", ".##..", ".....", ".##..", ".##..", "....."),
  "-": g(".....", ".....", ".....", "#####", ".....", ".....", "....."),
  _: g(".....", ".....", ".....", ".....", ".....", ".....", "#####"),
  "/": g("....#", "...#.", "...#.", "..#..", ".#...", ".#...", "#...."),
  "%": g("##...", "##..#", "...#.", "..#..", ".#...", "#..##", "...##"),
  "(": g("...#.", "..#..", ".#...", ".#...", ".#...", "..#..", "...#."),
  ")": g(".#...", "..#..", "...#.", "...#.", "...#.", "..#..", ".#..."),
  "=": g(".....", ".....", "#####", ".....", "#####", ".....", "....."),
  "+": g(".....", "..#..", "..#..", "#####", "..#..", "..#..", "....."),
  ">": g(".#...", "..#..", "...#.", "....#", "...#.", "..#..", ".#..."),
  "<": g("...#.", "..#..", ".#...", "#....", ".#...", "..#..", "...#."),
  "#": g(".#.#.", ".#.#.", "#####", ".#.#.", "#####", ".#.#.", ".#.#."),
  "!": g("..#..", "..#..", "..#..", "..#..", "..#..", ".....", "..#.."),
  "?": g(".###.", "#...#", "....#", "...#.", "..#..", ".....", "..#.."),
  "'": g("..#..", "..#..", ".#...", ".....", ".....", ".....", "....."),
};
