import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Canvas, encodePng, measureText, type RgbaImage } from "./png.ts";

const W = 480;
const H = 300;

function settingsScene(options: { buttonLabel: string; banner: boolean }): Canvas {
  const c = new Canvas(W, H, "#f3f4f6");
  c.fillRect(0, 0, W, 36, "#111827");
  c.drawText(14, 11, "LANTERN", "#ffffff", 2);
  c.drawText(W - 50, 15, "ADMIN", "#9ca3af", 1);
  c.fillRect(0, 36, 110, H - 36, "#e5e7eb");
  c.fillRect(0, 50, 110, 20, "#d1d5db");
  c.drawText(14, 57, "GENERAL", "#111827", 1);
  c.drawText(14, 81, "TOKENS", "#374151", 1);
  c.drawText(14, 105, "WEBHOOKS", "#374151", 1);
  const off = options.banner ? 30 : 0;
  if (options.banner) {
    c.fillRect(124, 46, 344, 22, "#fef3c7");
    c.strokeRect(124, 46, 344, 22, "#f59e0b");
    c.drawText(132, 54, "BETA: NEW SETTINGS LAYOUT", "#92400e", 1);
  }
  c.fillRect(124, 48 + off, 344, 200, "#ffffff");
  c.strokeRect(124, 48 + off, 344, 200, "#d1d5db");
  c.drawText(140, 62 + off, "DEPLOY SETTINGS", "#111827", 2);
  c.drawText(140, 96 + off, "TARGET REGION", "#4b5563", 1);
  c.strokeRect(140, 108 + off, 300, 26, "#9ca3af");
  c.drawText(148, 114 + off, "US-EAST-1", "#111827", 2);
  c.drawText(140, 146 + off, "RETRY LIMIT", "#4b5563", 1);
  c.strokeRect(140, 158 + off, 100, 26, "#9ca3af");
  c.drawText(148, 164 + off, "3", "#111827", 2);
  const bw = measureText(options.buttonLabel, 2) + 24;
  c.fillRect(140, 200 + off, bw, 30, "#2563eb");
  c.drawText(152, 208 + off, options.buttonLabel, "#ffffff", 2);
  return c;
}

function statusScene(options: { muted: string }): Canvas {
  const c = new Canvas(W, H, "#ffffff");
  c.fillRect(0, 0, W, 36, "#0f172a");
  c.drawText(14, 11, "BEACON", "#ffffff", 2);
  c.drawText(16, 54, "SERVICE STATUS", "#0f172a", 2);
  const rows: [string, string][] = [
    ["API", "UPTIME 99.98%  P95 120MS"],
    ["WORKER", "UPTIME 99.91%  QUEUE 14"],
    ["WEBHOOKS", "UPTIME 100.00%  RETRIES 2"],
  ];
  rows.forEach(([name, detail], i) => {
    const y = 92 + i * 62;
    c.strokeRect(16, y - 8, W - 32, 52, "#e2e8f0");
    c.fillRect(30, y + 4, 10, 10, "#16a34a");
    c.drawText(52, y + 2, name, "#0f172a", 2);
    c.drawText(52, y + 24, detail, options.muted, 1);
  });
  return c;
}

function quickstartScene(): Canvas {
  const c = new Canvas(W, H, "#ffffff");
  c.drawText(16, 18, "TIDEPOOL QUICKSTART", "#0b3b5c", 2);
  c.fillRect(16, 52, W - 32, 120, "#0f172a");
  c.drawText(30, 68, "$ NPM INSTALL TIDEPOOL", "#e2e8f0", 2);
  c.drawText(30, 94, "$ NODE EXAMPLE.JS", "#e2e8f0", 2);
  c.drawText(30, 120, "ALLOWED 10/10  WAIT 0MS", "#86efac", 2);
  c.drawText(30, 146, "LIMITED 1/11  RETRY IN 1000MS", "#fca5a5", 2);
  c.drawText(16, 196, "TOKEN BUCKET: 10 PER SECOND", "#334155", 1);
  return c;
}

function overviewScene(): Canvas {
  const c = new Canvas(W, H, "#f8fafc");
  c.fillRect(0, 0, W, 36, "#111827");
  c.drawText(14, 11, "LANTERN", "#ffffff", 2);
  const cards: [string, string][] = [
    ["DEPLOYS", "128"],
    ["FAILED", "3"],
    ["P95", "41S"],
  ];
  cards.forEach(([label, value], i) => {
    const x = 16 + i * 152;
    c.fillRect(x, 56, 140, 96, "#ffffff");
    c.strokeRect(x, 56, 140, 96, "#e5e7eb");
    c.drawText(x + 14, 72, label, "#6b7280", 1);
    c.drawText(x + 14, 96, value, "#111827", 4);
  });
  c.drawText(16, 176, "RECENT ACTIVITY", "#111827", 2);
  for (let i = 0; i < 3; i++) {
    c.fillRect(16, 204 + i * 26, W - 32, 20, i % 2 === 0 ? "#ffffff" : "#f1f5f9");
    c.drawText(24, 211 + i * 26, `DEPLOY #${412 - i} TO PRODUCTION`, "#374151", 1);
  }
  return c;
}

function withNoise(src: Canvas): Canvas {
  const c = Canvas.from(src);
  for (let i = 0; i < c.width * c.height; i++) {
    const delta = (i * 7919) % 7 - 3;
    for (let ch = 0; ch < 3; ch++) {
      const j = i * 4 + ch;
      c.data[j] = Math.max(0, Math.min(255, c.data[j]! + delta));
    }
  }
  c.fillRect(240, 250, 2, 2, "#111827");
  return c;
}

function deployFormScene(options: { inputWidth: number }): Canvas {
  const c = new Canvas(W, H, "#ffffff");
  c.fillRect(0, 0, W, 36, "#111827");
  c.drawText(14, 11, "LANTERN", "#ffffff", 2);
  c.drawText(24, 56, "NEW DEPLOYMENT", "#111827", 2);
  c.drawText(24, 88, "DEPLOYMENT TARGET", "#4b5563", 1);
  c.strokeRect(24, 100, options.inputWidth, 30, "#9ca3af");
  c.drawText(32, 108, "PRODUCTION-US-EAST-1", "#111827", 2, { right: 24 + options.inputWidth - 6 });
  c.drawText(24, 150, "BRANCH", "#4b5563", 1);
  c.strokeRect(24, 162, 180, 30, "#9ca3af");
  c.drawText(32, 170, "MAIN", "#111827", 2);
  c.fillRect(24, 214, measureText("DEPLOY", 2) + 24, 30, "#16a34a");
  c.drawText(36, 222, "DEPLOY", "#ffffff", 2);
  return c;
}

export function fixtureScreens(): Record<string, RgbaImage> {
  const quickstart = quickstartScene();
  const overview = overviewScene();
  return {
    "lantern-settings-label/repo/docs/img/settings.png": settingsScene({ buttonLabel: "SAVE CHANGES", banner: false }),
    "lantern-settings-label/fresh/docs/img/settings.png": settingsScene({ buttonLabel: "APPLY", banner: true }),
    "beacon-muted-contrast/repo/docs/img/status.png": statusScene({ muted: "#4b5563" }),
    "beacon-muted-contrast/fresh/docs/img/status.png": statusScene({ muted: "#c9ced6" }),
    "tidepool-docs-identical/repo/docs/img/quickstart.png": quickstart,
    "tidepool-docs-identical/fresh/docs/img/quickstart.png": quickstart,
    "lantern-capture-noise/repo/docs/img/overview.png": overview,
    "lantern-capture-noise/fresh/docs/img/overview.png": withNoise(overview),
    "lantern-region-truncated/repo/docs/img/deploy-form.png": deployFormScene({ inputWidth: 300 }),
    "lantern-region-truncated/fresh/docs/img/deploy-form.png": deployFormScene({ inputWidth: 180 }),
    "lantern-image-moved/repo/docs/assets/dashboard.png": overview,
  };
}

export function writeFixtureScreens(casesDir: string): string[] {
  const written: string[] = [];
  for (const [path, img] of Object.entries(fixtureScreens())) {
    const out = join(casesDir, path);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, encodePng(img));
    written.push(path);
  }
  return written;
}

if (import.meta.main) {
  const casesDir = join(import.meta.dir, "..", "fixtures", "cases");
  for (const path of writeFixtureScreens(casesDir)) console.log(`wrote fixtures/cases/${path}`);
}
