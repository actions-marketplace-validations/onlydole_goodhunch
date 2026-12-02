#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const CHROME_CANDIDATES = [
  process.env.CHROME_BIN,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "google-chrome",
  "chromium",
].filter((x): x is string => Boolean(x));

function findChrome(): string {
  for (const bin of CHROME_CANDIDATES) {
    const res = spawnSync(bin, ["--version"], { stdio: "pipe" });
    if (res.status === 0) return bin;
  }
  throw new Error("Could not find Chrome/Chromium binary. Set CHROME_BIN to your browser path.");
}

const BASE_CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0f172a;
    color: #e2e8f0;
    width: 960px;
    height: 600px;
    overflow: hidden;
    display: flex;
  }
  .sidebar {
    width: 220px;
    background: #111c33;
    border-right: 1px solid #1e293b;
    padding: 20px 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .brand {
    font-size: 16px;
    font-weight: 700;
    color: #f8fafc;
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 16px;
    padding: 4px 8px;
  }
  .brand-dot { width: 10px; height: 10px; border-radius: 50%; background: #38bdf8; }
  .nav-item {
    padding: 9px 12px;
    border-radius: 8px;
    font-size: 14px;
    color: #94a3b8;
    font-weight: 500;
    white-space: nowrap;
  }
  .nav-item.active {
    background: #1d4ed8;
    color: #ffffff;
  }
  .main {
    flex: 1;
    padding: 28px 32px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    border-bottom: 1px solid #1e293b;
    padding-bottom: 16px;
  }
  .title { font-size: 22px; font-weight: 700; color: #f8fafc; }
  .subtitle { font-size: 13px; color: #94a3b8; margin-top: 4px; }
  .btn-primary {
    background: #2563eb;
    color: #ffffff;
    border: none;
    border-radius: 8px;
    padding: 10px 18px;
    font-size: 14px;
    font-weight: 600;
  }
  .btn-secondary {
    background: #1e293b;
    color: #e2e8f0;
    border: 1px solid #334155;
    border-radius: 8px;
    padding: 10px 16px;
    font-size: 14px;
    font-weight: 500;
  }
  .cards {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 16px;
  }
  .card {
    background: #111c33;
    border: 1px solid #1e293b;
    border-radius: 10px;
    padding: 16px;
  }
  .card-label { font-size: 12px; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.04em; }
  .card-value { font-size: 24px; font-weight: 700; color: #f8fafc; margin-top: 6px; }
  .card-meta { font-size: 12px; color: #38bdf8; margin-top: 4px; }
  .panel {
    background: #111c33;
    border: 1px solid #1e293b;
    border-radius: 10px;
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .field { display: flex; flex-direction: column; gap: 6px; }
  .field label { font-size: 13px; font-weight: 600; color: #cbd5e1; }
  .input {
    background: #0b1220;
    border: 1px solid #334155;
    border-radius: 6px;
    padding: 10px 12px;
    color: #f8fafc;
    font-size: 14px;
  }
  .actions { display: flex; gap: 12px; justify-content: flex-end; margin-top: 8px; }
  .banner {
    background: #172554;
    border: 1px solid #1d4ed8;
    border-radius: 8px;
    padding: 12px 16px;
    font-size: 13px;
    color: #bfdbfe;
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .badge {
    background: #065f46;
    color: #a7f3d0;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
  }
`;

function renderPage(body: string, extraCss = ""): string {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${BASE_CSS}\n${extraCss}</style></head><body>${body}</body></html>`;
}

interface ScreenCase {
  readonly id: string;
  readonly filename: string;
  readonly beforeHtml: string;
  readonly afterHtml: string;
}

const CASES: readonly ScreenCase[] = [
  {
    id: "button-rename",
    filename: "docs/img/cluster-settings.png",
    beforeHtml: renderPage(`
      <aside class="sidebar">
        <div class="brand"><span class="brand-dot"></span>KubeDeck</div>
        <div class="nav-item">Overview</div>
        <div class="nav-item">Workloads</div>
        <div class="nav-item active">Cluster Settings</div>
        <div class="nav-item">Audit Log</div>
      </aside>
      <main class="main">
        <div class="header">
          <div>
            <div class="title">Cluster Settings</div>
            <div class="subtitle">Manage API cache limits and OIDC session policy</div>
          </div>
          <span class="badge">Healthy</span>
        </div>
        <div class="panel">
          <div class="field"><label>Max cached clientsets</label><div class="input">256</div></div>
          <div class="field"><label>OIDC session TTL (seconds)</label><div class="input">3600</div></div>
          <div class="field"><label>Namespace discovery mode</label><div class="input">auto-detect</div></div>
          <div class="actions">
            <button class="btn-secondary">Reset defaults</button>
            <button class="btn-primary">Save settings</button>
          </div>
        </div>
      </main>
    `),
    afterHtml: renderPage(`
      <aside class="sidebar">
        <div class="brand"><span class="brand-dot"></span>KubeDeck</div>
        <div class="nav-item">Overview</div>
        <div class="nav-item">Workloads</div>
        <div class="nav-item active">Cluster Settings</div>
        <div class="nav-item">Audit Log</div>
      </aside>
      <main class="main">
        <div class="header">
          <div>
            <div class="title">Cluster Settings</div>
            <div class="subtitle">Manage API cache limits and OIDC session policy</div>
          </div>
          <span class="badge">Healthy</span>
        </div>
        <div class="panel">
          <div class="field"><label>Max cached clientsets</label><div class="input">256</div></div>
          <div class="field"><label>OIDC session TTL (seconds)</label><div class="input">3600</div></div>
          <div class="field"><label>Namespace discovery mode</label><div class="input">auto-detect</div></div>
          <div class="actions">
            <button class="btn-secondary">Discard draft</button>
            <button class="btn-primary" style="background:#059669">Apply &amp; Reload</button>
          </div>
        </div>
      </main>
    `),
  },
  {
    id: "layout-and-banner-shift",
    filename: "docs/img/overview.png",
    beforeHtml: renderPage(`
      <aside class="sidebar">
        <div class="brand"><span class="brand-dot"></span>KubeDeck</div>
        <div class="nav-item active">Overview</div>
        <div class="nav-item">Workloads</div>
        <div class="nav-item">Cluster Settings</div>
        <div class="nav-item">Audit Log</div>
      </aside>
      <main class="main">
        <div class="header">
          <div>
            <div class="title">Cluster Overview</div>
            <div class="subtitle">us-east-prod-01 · Kubernetes v1.32</div>
          </div>
          <button class="btn-primary">Deploy workload</button>
        </div>
        <div class="cards">
          <div class="card"><div class="card-label">Nodes</div><div class="card-value">24</div><div class="card-meta">All ready</div></div>
          <div class="card"><div class="card-label">Pods</div><div class="card-value">418</div><div class="card-meta">99.5% healthy</div></div>
          <div class="card"><div class="card-label">API Latency</div><div class="card-value">14 ms</div><div class="card-meta">p95 steady</div></div>
        </div>
        <div class="panel">
          <div class="card-label">Recent Events</div>
          <div style="font-size:14px;color:#cbd5e1">Scaled ingress-controller from 3 to 5 replicas</div>
          <div style="font-size:14px;color:#cbd5e1">Rotated TLS certificate for api.prod.internal</div>
        </div>
      </main>
    `),
    afterHtml: renderPage(
      `
      <aside class="sidebar">
        <div class="brand"><span class="brand-dot"></span>KubeDeck</div>
        <div class="nav-item active">Overview</div>
        <div class="nav-item">Workloads</div>
        <div class="nav-item">Cluster Settings</div>
        <div class="nav-item">Audit Log</div>
      </aside>
      <main class="main">
        <div class="banner" style="background:#7c2d12;border-color:#ea580c;color:#ffedd5">
          <strong>Maintenance window scheduled Sunday 02:00 UTC</strong>
          <span>Cluster upgrade v1.32 -&gt; v1.33</span>
        </div>
        <div class="header">
          <div>
            <div class="title">Cluster Overview</div>
            <div class="subtitle">us-east-prod-01 · Kubernetes v1.32</div>
          </div>
          <button class="btn-primary">Deploy workload</button>
        </div>
        <div class="cards" style="grid-template-columns: 1fr;">
          <div class="card"><div class="card-label">Nodes</div><div class="card-value">24</div><div class="card-meta">All ready</div></div>
          <div class="card"><div class="card-label">Pods</div><div class="card-value">418</div><div class="card-meta">99.5% healthy</div></div>
        </div>
      </main>
    `,
    ),
  },
  {
    id: "truncated-contrast",
    filename: "docs/img/deploy-form.png",
    beforeHtml: renderPage(`
      <aside class="sidebar">
        <div class="brand"><span class="brand-dot"></span>KubeDeck</div>
        <div class="nav-item">Overview</div>
        <div class="nav-item active">Deployments</div>
        <div class="nav-item">Cluster Settings</div>
      </aside>
      <main class="main">
        <div class="header">
          <div>
            <div class="title">Deploy Service</div>
            <div class="subtitle">Roll out a verified container digest</div>
          </div>
          <span class="badge">Production</span>
        </div>
        <div class="panel">
          <div class="field"><label>Container image digest</label><div class="input">ghcr.io/kubedeck/api@sha256:9f84b1c2</div></div>
          <div class="field"><label>Replica count</label><div class="input">4</div></div>
          <div class="actions">
            <button class="btn-primary">Start rolling deployment</button>
          </div>
        </div>
      </main>
    `),
    afterHtml: renderPage(
      `
      <aside class="sidebar">
        <div class="brand"><span class="brand-dot"></span>KubeDeck</div>
        <div class="nav-item">Overview</div>
        <div class="nav-item active">Deployments</div>
        <div class="nav-item">Cluster Settings</div>
      </aside>
      <main class="main">
        <div class="header">
          <div>
            <div class="title">Deploy Service</div>
            <div class="subtitle" style="color:#1e293b">Roll out a verified container digest</div>
          </div>
          <span class="badge">Production</span>
        </div>
        <div class="panel">
          <div class="field"><label style="color:#1e293b">Container image digest</label><div class="input">ghcr.io/kubedeck/api@sha256:9f84b1c2</div></div>
          <div class="field"><label>Replica count</label><div class="input">4</div></div>
          <div class="actions">
            <button class="btn-primary" style="width:128px;overflow:hidden;white-space:nowrap;text-overflow:clip;text-align:left">Start rolling deployment</button>
          </div>
        </div>
      </main>
    `,
    ),
  },
  {
    id: "unchanged-control",
    filename: "docs/img/audit-log.png",
    beforeHtml: renderPage(`
      <aside class="sidebar">
        <div class="brand"><span class="brand-dot"></span>KubeDeck</div>
        <div class="nav-item">Overview</div>
        <div class="nav-item">Workloads</div>
        <div class="nav-item active">Audit Log</div>
      </aside>
      <main class="main">
        <div class="header">
          <div>
            <div class="title">Audit Log</div>
            <div class="subtitle">Immutable record of cluster policy events</div>
          </div>
          <span class="badge">Streaming</span>
        </div>
        <div class="panel">
          <div style="font-size:14px;color:#cbd5e1">01:14:02 UTC · policy.updated · actor=ci-bot · status=ok</div>
          <div style="font-size:14px;color:#cbd5e1">01:12:48 UTC · secret.rotated · actor=cert-manager · status=ok</div>
        </div>
      </main>
    `),
    afterHtml: renderPage(`
      <aside class="sidebar">
        <div class="brand"><span class="brand-dot"></span>KubeDeck</div>
        <div class="nav-item">Overview</div>
        <div class="nav-item">Workloads</div>
        <div class="nav-item active">Audit Log</div>
      </aside>
      <main class="main">
        <div class="header">
          <div>
            <div class="title">Audit Log</div>
            <div class="subtitle">Immutable record of cluster policy events</div>
          </div>
          <span class="badge">Streaming</span>
        </div>
        <div class="panel">
          <div style="font-size:14px;color:#cbd5e1">01:14:02 UTC · policy.updated · actor=ci-bot · status=ok</div>
          <div style="font-size:14px;color:#cbd5e1">01:12:48 UTC · secret.rotated · actor=cert-manager · status=ok</div>
        </div>
      </main>
    `),
  },
];

function screenshot(chrome: string, htmlPath: string, outPng: string): void {
  const res = spawnSync(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      "--window-size=960,600",
      `--screenshot=${outPng}`,
      `file://${htmlPath}`,
    ],
    { stdio: "pipe" },
  );
  if (res.status !== 0) {
    throw new Error(`Chrome screenshot failed for ${outPng}: ${res.stderr.toString()}`);
  }
}

const chrome = findChrome();
const root = resolve(import.meta.dir, "ui-drift");
const beforeDir = join(root, "repo");
const afterDir = join(root, "fresh");
const scratch = mkdtempSync(join(tmpdir(), "jev-ui-drift-"));

try {
  mkdirSync(join(beforeDir, "docs/img"), { recursive: true });
  mkdirSync(join(afterDir, "docs/img"), { recursive: true });

  for (const c of CASES) {
    const bHtml = join(scratch, `${c.id}-before.html`);
    const aHtml = join(scratch, `${c.id}-after.html`);
    writeFileSync(bHtml, c.beforeHtml);
    writeFileSync(aHtml, c.afterHtml);
    screenshot(chrome, bHtml, join(beforeDir, c.filename));
    screenshot(chrome, aHtml, join(afterDir, c.filename));
    console.log(`Captured ${c.id}: ${c.filename}`);
  }

  writeFileSync(
    join(beforeDir, "docs/ui-guide.md"),
    [
      "# KubeDeck UI guide",
      "",
      "## Cluster settings",
      "",
      "Edit cache limits and click **Save settings** to apply changes.",
      "",
      "![Cluster settings](img/cluster-settings.png)",
      "",
      "## Cluster overview",
      "",
      "The overview displays three status cards side by side above recent events.",
      "",
      "![Cluster overview](img/overview.png)",
      "",
      "## Deploy service",
      "",
      "Click **Start rolling deployment** to roll out a verified digest.",
      "",
      "![Deploy service](img/deploy-form.png)",
      "",
      "## Audit log",
      "",
      "![Audit log](img/audit-log.png)",
      "",
    ].join("\n"),
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
