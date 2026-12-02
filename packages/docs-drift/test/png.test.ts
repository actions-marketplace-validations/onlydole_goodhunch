import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { fixtureScreens } from "../src/fixture-screens.ts";
import { diffImages, regionStats } from "../src/image-diff.ts";
import { Canvas, decodePng, encodePng, isPng, readPngHeader, validatePng } from "../src/png.ts";
import { CASES, rawPng, rawPng as png } from "./helpers.ts";

describe("png codec", () => {
  test("round-trips RGBA pixels through encode and decode", () => {
    const canvas = new Canvas(7, 5, "#102030");
    canvas.fillRect(2, 1, 3, 2, [250, 10, 20, 255]);
    canvas.setPixel(6, 4, [1, 2, 3, 128]);
    const bytes = encodePng(canvas);
    expect(isPng(bytes)).toBe(true);
    expect(readPngHeader(bytes)).toMatchObject({ width: 7, height: 5, bitDepth: 8, colorType: 6 });
    const decoded = decodePng(bytes);
    expect(decoded.width).toBe(7);
    expect(Array.from(decoded.data)).toEqual(Array.from(canvas.data));
  });

  test("decodes Sub and Paeth filtered rows written by other encoders", () => {
    // 3x2 RGB. Row 0 uses Sub (1), row 1 uses Paeth (4).
    const raw = Uint8Array.of(1, 10, 20, 30, 5, 5, 5, 5, 5, 5, 4, 1, 1, 1, 2, 2, 2, 3, 3, 3);
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    view.setUint32(0, 3);
    view.setUint32(4, 2);
    header[8] = 8;
    header[9] = 2;
    const rgb = decodeHandBuilt(header, deflateSync(raw));
    expect(rgb.slice(0, 9)).toEqual([10, 20, 30, 15, 25, 35, 20, 30, 40]);
    expect(rgb.slice(9, 12)).toEqual([11, 21, 31]);
  });

  test("rejects non-PNG bytes and unsupported bit depths", () => {
    expect(() => readPngHeader(new Uint8Array([1, 2, 3]))).toThrow(/signature/);
    const sixteen = rawPng(2, 2, 16, 6, new Uint8Array(2 * (2 * 8 + 1)));
    expect(() => decodePng(sixteen)).toThrow(/bit depth 16/);
  });

  test("committed fixture PNGs match the generator pixel for pixel", () => {
    for (const [path, expected] of Object.entries(fixtureScreens())) {
      const actual = decodePng(new Uint8Array(readFileSync(join(CASES, path))));
      expect(actual.width).toBe(expected.width);
      expect(actual.height).toBe(expected.height);
      expect(Buffer.from(actual.data).equals(Buffer.from(expected.data))).toBe(true);
    }
  });

  test("tRNS makes the matching gray or RGB sample transparent", () => {
    // 2x1 grayscale: pixel 0 is the transparent gray 0x40, pixel 1 is not.
    const gray = decodePng(rawPng(2, 1, 8, 0, new Uint8Array([0, 0x40, 0x80]), 0, [["tRNS", new Uint8Array([0, 0x40])]]));
    expect([gray.data[3], gray.data[7]]).toEqual([0, 255]);
    // 2x1 RGB: pixel 0 is the transparent color 10,20,30.
    const rgb = decodePng(rawPng(2, 1, 8, 2, new Uint8Array([0, 10, 20, 30, 10, 20, 31]), 0, [["tRNS", new Uint8Array([0, 10, 0, 20, 0, 30])]]));
    expect([rgb.data[3], rgb.data[7]]).toEqual([0, 255]);
  });

  test("tRNS on 8-bit images ignores the unused high byte of each key", () => {
    const gray = decodePng(rawPng(1, 1, 8, 0, new Uint8Array([0, 0x40]), 0, [["tRNS", new Uint8Array([0xff, 0x40])]]));
    expect(gray.data[3]).toBe(0);
    const rgb = decodePng(rawPng(1, 1, 8, 2, new Uint8Array([0, 10, 20, 30]), 0, [["tRNS", new Uint8Array([0x12, 10, 0x34, 20, 0x56, 30])]]));
    expect(rgb.data[3]).toBe(0);
  });

  test("an unsupported-format PNG with short pixel data is invalid", () => {
    const short = png(4, 4, 16, 2, new Uint8Array(10));
    expect(() => validatePng(short)).toThrow(/truncated/);
    const full = png(4, 4, 16, 2, new Uint8Array(4 * (4 * 6 + 1)));
    expect(validatePng(full).bitDepth).toBe(16);
    const interlacedFull = png(1, 1, 8, 6, new Uint8Array(5), 1);
    expect(validatePng(interlacedFull).interlace).toBe(1);
  });

  test("encodePng output still validates", () => {
    expect(() => validatePng(encodePng({ width: 3, height: 2, data: new Uint8Array(24) }))).not.toThrow();
  });
});

function decodeHandBuilt(ihdr: Uint8Array, idat: Uint8Array): number[] {
  const parts: Uint8Array[] = [Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)];
  const chunk = (type: string, body: Uint8Array) => {
    const out = new Uint8Array(12 + body.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, body.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(body, 8);
    // decodePng ignores CRCs, so a zero CRC is fine for this test.
    return out;
  };
  parts.push(chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array()));
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    bytes.set(p, o);
    o += p.length;
  }
  const img = decodePng(bytes);
  const rgb: number[] = [];
  for (let i = 0; i < img.width * img.height; i++) rgb.push(img.data[i * 4]!, img.data[i * 4 + 1]!, img.data[i * 4 + 2]!);
  return rgb;
}

describe("pixel diff", () => {
  test("identical images have no regions and noise under tolerance is ignored", () => {
    const a = new Canvas(40, 30, "#ffffff");
    a.drawText(2, 2, "OK", "#000000", 2);
    const b = Canvas.from(a);
    for (let i = 0; i < b.data.length; i += 4) b.data[i] = Math.max(0, b.data[i]! - 5);
    const diff = diffImages(a, b);
    expect(diff.changedPixels).toBe(0);
    expect(diff.regions).toHaveLength(0);
  });

  test("clusters changed glyphs into one region with fractional coordinates", () => {
    const a = new Canvas(100, 50, "#ffffff");
    const b = new Canvas(100, 50, "#ffffff");
    a.drawText(10, 10, "SAVE", "#000000", 2);
    b.drawText(10, 10, "SEND", "#000000", 2);
    const diff = diffImages(a, b);
    expect(diff.regions).toHaveLength(1);
    const r = diff.regions[0]!;
    expect(r.box.left).toBeCloseTo(r.pixelBox.x / 100, 6);
    expect(r.box.bottom).toBeCloseTo((r.pixelBox.y + r.pixelBox.height) / 50, 6);
    expect(r.pixelBox.x).toBeGreaterThanOrEqual(10);
  });

  test("size changes report one full-frame region", () => {
    const diff = diffImages(new Canvas(10, 10), new Canvas(12, 10));
    expect(diff.sameDimensions).toBe(false);
    expect(diff.regions[0]!.box).toEqual({ top: 0, bottom: 1, left: 0, right: 1 });
  });

  test("region stats separate ink from background", () => {
    const c = new Canvas(20, 20, "#ffffff");
    c.fillRect(5, 5, 4, 4, "#000000");
    const stats = regionStats(c, { x: 0, y: 0, width: 20, height: 20 });
    expect(stats.inkPixels).toBe(16);
    expect(stats.lumRange).toBeGreaterThan(200);
  });
});
