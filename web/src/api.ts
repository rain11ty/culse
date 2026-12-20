import type { AlertChannels, AlertEvent, HistoryRange, HubState, NodeHistoryResponse } from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

/** A JSON request. Headers the caller passes are added to, never instead of, the JSON content type. */
export async function jsonReq<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await fetch(url, { credentials: "same-origin", ...init, headers });
  if (!res.ok) {
    let code = `HTTP ${res.status}`;
    try {
      const err = (await res.json()) as { error?: string };
      if (err.error) code = err.error;
    } catch {
      /* ignore */
    }
    if (res.status === 401 && url.startsWith("/api/admin/")) window.dispatchEvent(new Event("culse:expired"));
    throw new ApiError(res.status, code);
  }
  return (await res.json()) as T;
}

/** Check the shape of snapshots shared by HTTP and live charts. */
export function isHubState(value: unknown): value is HubState {
  if (!value || typeof value !== "object") return false;
  const st = value as Partial<HubState>;
  return typeof st.is_admin === "boolean" && Number.isFinite(st.server_ts)
    && !!st.site && typeof st.site.title === "string"
    && Array.isArray(st.ping_targets) && st.ping_targets.every((p) => p && Number.isInteger(p.id) && typeof p.name === "string")
    && Array.isArray(st.nodes) && st.nodes.every((n) => n && typeof n.id === "string" && typeof n.name === "string"
      && typeof n.online === "boolean" && (n.pings === undefined || (Array.isArray(n.pings)
        && n.pings.every((p) => p && Number.isInteger(p.target_id)))));
}

export async function downloadBackup(): Promise<void> {
  const res = await fetch("/api/admin/backup", { credentials: "same-origin", cache: "no-store", redirect: "error" });
  if (!res.ok) {
    if (res.status === 401) window.dispatchEvent(new Event("culse:expired"));
    const body = await res.json().catch(() => null);
    throw new ApiError(res.status, typeof body?.error === "string" ? body.error : "HTTP " + res.status);
  }
  if (res.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/octet-stream") throw new Error("bad_backup");
  const blob = await res.blob();
  if (await blob.slice(0, 16).text() !== "SQLite format 3\0") throw new Error("bad_backup");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "culse-backup.db";
  try { a.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(a.href), 1000); }
}

export const api = {
  getState: async (signal?: AbortSignal) => {
    const st = await jsonReq<unknown>("/api/state", { signal });
    if (!isHubState(st)) throw new Error("invalid_state");
    return st;
  },
  getHistory: (nodeId: string, range: HistoryRange, signal?: AbortSignal) =>
    jsonReq<NodeHistoryResponse>(`/api/nodes/${encodeURIComponent(nodeId)}/history?range=${range}`, { signal }),
  login: (username: string, password: string) =>
    jsonReq<{ ok: boolean }>("/api/login", { method: "POST", body: JSON.stringify({ username, password }) }),
  logout: () => jsonReq<{ ok: boolean }>("/api/logout", { method: "POST", body: "{}" }),
  upsertNode: (payload: Record<string, unknown>) =>
    jsonReq<{ ok: boolean; id: string; token?: string }>("/api/admin/nodes", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  /** Overwrites the current cycle's and the lifetime download/upload totals, in bytes. */
  correctTraffic: (id: string, v: { rx: number; tx: number; totalRx: number; totalTx: number }) =>
    jsonReq<{ ok: boolean }>(`/api/admin/nodes/${encodeURIComponent(id)}/traffic`, {
      method: "POST",
      body: JSON.stringify({
        rx_bytes: Math.round(v.rx),
        tx_bytes: Math.round(v.tx),
        total_rx_bytes: Math.round(v.totalRx),
        total_tx_bytes: Math.round(v.totalTx)
      })
    }),
  /** Starts a background download of an MMDB into the hub's data directory; progress arrives in site.mmdb_dl. */
  downloadMmdb: (url: string) =>
    jsonReq<{ ok: boolean }>("/api/admin/geoip/download", { method: "POST", body: JSON.stringify({ url }) }),
  /** Replaces a node's token: the old one stops working at once and the node's agent is disconnected. */
  reissueToken: (id: string) =>
    jsonReq<{ ok: boolean; token: string }>(`/api/admin/nodes/${encodeURIComponent(id)}/token`, { method: "POST", body: "{}" }),
  deleteNode: (id: string) =>
    jsonReq<{ ok: boolean }>(`/api/admin/nodes/${encodeURIComponent(id)}`, { method: "DELETE" }),
  savePings: (targets: Array<Record<string, unknown>>) =>
    jsonReq<{ ok: boolean }>("/api/admin/pings", {
      method: "POST",
      body: JSON.stringify({ targets })
    }),
  saveSettings: (payload: Record<string, unknown>) =>
    jsonReq<{ ok: boolean }>("/api/admin/settings", {
      method: "POST",
      body: JSON.stringify(payload)
    }),
  alertHistory: async (signal: AbortSignal) => {
    const rows = await jsonReq<AlertEvent[]>("/api/admin/alerts/history", { signal, cache: "no-store" });
    if (!Array.isArray(rows) || !rows.every((row) => row && Number.isSafeInteger(row.id)
      && Number.isSafeInteger(row.ts) && row.ts >= 0 && row.ts <= 8640000000000
      && typeof row.node === "string" && typeof row.kind === "string"
      && typeof row.detail === "string" && Number.isFinite(row.duration) && Number.isInteger(row.code)
      && ["telegram", "webhook", "none"].includes(row.channel)
      && ["queued", "sent", "failed", "rejected", "interrupted", "unconfigured", "retrying"].includes(row.state))) {
      throw new Error("invalid_history");
    }
    return rows;
  },
  /** Starts a test notification with the given channel values (omitted fields use the saved ones, empty targets turn off that channel); the outcome arrives in site.alert_test. */
  testAlert: (channels: AlertChannels, signal?: AbortSignal) =>
    jsonReq<{ ok: boolean }>("/api/admin/alerts/test", { method: "POST", body: JSON.stringify(channels), signal })
};

export type LiveSocketStatus = "connecting" | "open" | "reconnecting" | "delayed" | "paused";

type LiveConnState =
  | { kind: "connecting"; ws: WebSocket; attempt: number }
  | { kind: "open"; ws: WebSocket }
  | { kind: "backoff"; attempt: number; timerId: number }
  | { kind: "paused" }
  | { kind: "closed" };

const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 15000;

function retryDelay(attempt: number): number {
  const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.min(attempt, 4));
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.round(exp * jitter);
}

export function connectLiveStream(
  onState: (st: HubState) => void,
  onStatus: (status: LiveSocketStatus) => void,
  refresh?: () => void
): () => void {
  let state: LiveConnState = { kind: "closed" };
  let watchdog = 0, pauseTimer = 0;
  let hiddenSince: number | null = null;
  const pauseAfter = 5 * 60_000;
  const delayedAfter = 6_000;
  const reconnectAfter = 15_000;

  const isCurrent = (ws: WebSocket) =>
    (state.kind === "connecting" || state.kind === "open") && state.ws === ws;

  const retry = (attempt: number) => {
    clearTimeout(watchdog);
    const timerId = window.setTimeout(() => {
      if (state.kind === "backoff" && state.timerId === timerId) open(attempt + 1);
    }, retryDelay(attempt));
    state = { kind: "backoff", attempt: attempt + 1, timerId };
    onStatus("reconnecting");
  };

  const open = (attempt: number) => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    let ws: WebSocket;
    try { ws = new WebSocket(proto + "//" + location.host + "/ws/live"); }
    catch { retry(attempt); return; }
    let lastStamp = -Infinity;
    let firstFrameAt: number | undefined;
    let advancedAt = performance.now();
    // A single frame followed by disconnects must not keep retrying at the minimum delay.
    const nextAttempt = () => firstFrameAt !== undefined && advancedAt - firstFrameAt >= delayedAfter ? 0 : attempt;
    const watch = () => {
      if (!isCurrent(ws)) return;
      const age = performance.now() - advancedAt;
      if (age >= reconnectAfter) {
        retry(nextAttempt());
        ws.close();
        return;
      }
      if (age >= delayedAfter) onStatus("delayed");
      const deadline = age < delayedAfter ? delayedAfter : reconnectAfter;
      watchdog = window.setTimeout(watch, Math.ceil(deadline - age));
    };
    state = { kind: "connecting", ws, attempt };
    watch();
    onStatus(attempt === 0 ? "connecting" : "reconnecting");

    ws.onopen = () => {
      if (!isCurrent(ws)) { ws.close(); return; }
      // A completed handshake says nothing about how current the data is.
      state = { kind: "open", ws };
    };
    ws.onmessage = (ev) => {
      if (!isCurrent(ws)) return;
      let data: unknown;
      try { data = JSON.parse(String(ev.data)); } catch { return; }
      if (!isHubState(data) || data.server_ts <= lastStamp) return;
      lastStamp = data.server_ts;
      advancedAt = performance.now();
      firstFrameAt ??= advancedAt;
      clearTimeout(watchdog);
      watch();
      onStatus("open");
      onState(data);
    };
    ws.onclose = () => {
      if (isCurrent(ws)) retry(nextAttempt());
    };
    ws.onerror = () => {
      if (isCurrent(ws)) ws.close();
    };
  };

  const stop = (kind: "closed" | "paused") => {
    const prev = state;
    state = { kind };
    clearTimeout(watchdog);
    clearTimeout(pauseTimer);
    if (prev.kind === "backoff") clearTimeout(prev.timerId);
    else if (prev.kind === "connecting" || prev.kind === "open") prev.ws.close();
  };

  const wake = () => {
    if (document.hidden || state.kind !== "backoff") return;
    clearTimeout(state.timerId);
    open(state.attempt);
  };
  const visibility = () => {
    if (document.hidden) {
      if (hiddenSince !== null) return;
      hiddenSince = performance.now();
      pauseTimer = window.setTimeout(() => {
        if (!document.hidden || state.kind === "closed") return;
        stop("paused");
        onStatus("paused");
      }, pauseAfter);
      return;
    }
    clearTimeout(pauseTimer);
    // Frozen background tabs may not have been given a timer callback at all.
    const longSleep = hiddenSince !== null && performance.now() - hiddenSince >= pauseAfter;
    hiddenSince = null;
    if (state.kind === "closed") return;
    if (state.kind === "paused" || longSleep) {
      stop("paused");
      refresh?.();
      open(0);
    } else {
      wake();
    }
  };

  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", visibility);
  open(0);
  if (document.hidden) visibility();
  return () => {
    window.removeEventListener("online", wake);
    document.removeEventListener("visibilitychange", visibility);
    stop("closed");
  };
}
