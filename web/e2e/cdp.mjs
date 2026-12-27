import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Auto-discovers a local Chromium / Chrome / Edge binary across Windows, macOS and Linux. */
export function findChromium() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  const candidates = [];
  const home = os.homedir();
  const localApp = process.env.LOCALAPPDATA || "";

  // Playwright-managed Chromium installs
  const pwRoots = [
    path.join(localApp, "ms-playwright"),
    path.join(home, ".cache", "ms-playwright"),
    path.join(home, "Library", "Caches", "ms-playwright")
  ];
  for (const root of pwRoots) {
    if (!root || !fs.existsSync(root)) continue;
    const dirs = fs.readdirSync(root).filter((d) => d.startsWith("chromium-")).sort().reverse();
    for (const d of dirs) {
      candidates.push(
        path.join(root, d, "chrome-win64", "chrome.exe"),
        path.join(root, d, "chrome-win", "chrome.exe"),
        path.join(root, d, "chrome-linux", "chrome"),
        path.join(root, d, "chrome-linux64", "chrome"),
        path.join(root, d, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium")
      );
    }
  }

  // System browser fallbacks
  candidates.push(
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable"
  );

  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error("No Chromium/Chrome binary found. Set CHROME_BIN or install Playwright Chromium.");
}

/**
 * Zero-dependency headless Chromium CDP client built on Node 26 native WebSocket.
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function launchBrowser() {
  const bin = findChromium();
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "culse-e2e-"));
  const proc = spawn(
    bin,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      `--user-data-dir=${userDir}`,
      "about:blank"
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  // Chromium can start before the first tab is registered. A failed setup must
  // not keep the test runner alive through an orphaned browser and its pipes.
  const cleanup = async () => {
    if (proc.exitCode === null) proc.kill();
    await sleep(250);
    fs.rmSync(userDir, { recursive: true, force: true, maxRetries: 3 });
  };
  let ws;
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => reject(new Error(`Chromium launch timeout:\n${stderr}`)), 30000);
      const onData = (chunk) => {
        stderr += chunk.toString("utf8");
        const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      proc.stderr.on("data", onData);
      proc.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chromium exited (${code}) before DevTools ready:\n${stderr}`));
      });
    });

    const browserPort = new URL(wsUrl).port;
    let pageTarget;
    for (let attempt = 0; attempt < 60; attempt++) {
      // A cold browser may publish the debugging endpoint before it can serve the first tab.
      const targets = await fetch("http://127.0.0.1:" + browserPort + "/json/list", { signal: AbortSignal.timeout(5000) })
        .then(r => r.json()).catch(error => {
          if (attempt < 2 && (error.name === "TimeoutError" || error.cause?.code === "ECONNREFUSED")) return [];
          throw error;
        });
      pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (pageTarget) break;
      await sleep(100);
    }
    if (!pageTarget) throw new Error("No page target exposed by Chromium");

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP connection timeout")), 10000);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP connection failed")); }, { once: true });
    });
  } catch (error) {
    ws?.close();
    await cleanup().catch(() => {});
    throw error;
  }

  let nextId = 1;
  const pending = new Map();
  const errors = [];
  const listeners = new Map();

  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id) {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`CDP ${p.method}: ${msg.error.message}`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === "Runtime.exceptionThrown") {
      const ex = msg.params?.exceptionDetails;
      errors.push(`pageerror: ${ex?.exception?.description || ex?.text || "unknown"}`);
    } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
      const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
      errors.push(`console.error: ${txt}`);
    } else if (msg.method === "Page.javascriptDialogOpening") {
      // An unanswered dialog (a leave-page prompt included) blocks the page and every later call
      // forever: answer it so the run goes on, and record it so the suite fails instead of hanging.
      errors.push(`dialog: ${msg.params?.type} ${msg.params?.url || ""}`);
      ws.send(JSON.stringify({ id: nextId++, method: "Page.handleJavaScriptDialog", params: { accept: true } }));
    }
    const set = listeners.get(msg.method);
    if (set) for (const fn of set) fn(msg.params);
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("DOM.enable");

  const evalJs = async (expression) => {
    const res = await send("Runtime.evaluate", {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  };

  const setViewport = async (width, height, deviceScaleFactor = 2) => {
    await send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor,
      mobile: width <= 760
    });
  };

  const goto = async (url) => {
    await send("Page.navigate", { url });
    await waitFor("document.readyState === 'complete'");
  };

  const waitFor = async (expr, timeoutMs = 8000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const ok = await evalJs(`return Boolean(${expr});`);
      if (ok) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for: ${expr}`);
  };

  const mouseMove = async (x, y) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  };

  const clickAt = async (x, y) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };

  const click = async (selector) => {
    const pt = await evalJs(`
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error("Missing selector: " + ${JSON.stringify(selector)});
      el.scrollIntoView({ block: "center", inline: "nearest" });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    `);
    await clickAt(pt.x, pt.y);
  };

  const close = async () => {
    try { ws.close(); } catch { /* ignore */ }
    await cleanup().catch(() => {});
  };

  return { send, eval: evalJs, setViewport, goto, waitFor, mouseMove, clickAt, click, errors, close };
}
