import { grantOf, tick, type GrantResult } from "./enrollment";
import type {
  AlertChannels, AlertEvent, AvailabilityHistory, DurationRange, EventPage, HistoryRange, HubState,
  LatencyHistory, LatencyRange, QualityHistory, NodeEvent, NodeHistoryResponse
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

export const verificationCancelled = (e: unknown) =>
  e instanceof ApiError && e.code === "verification_cancelled";

type Verify = (factor: boolean) => Promise<boolean>;
let verifier: Verify | undefined;
export function installVerifier(handler: Verify) {
  // Reverification confirms the current session for five minutes. Requests
  // challenged together on this page share that one decision.
  let pending: { factor: boolean; result: Promise<boolean> } | undefined;
  const verify: Verify = factor => {
    if (pending && pending.factor !== factor) return Promise.reject(new ApiError(403, "session_changed"));
    pending ??= { factor, result: handler(factor).finally(() => { pending = undefined; }) };
    return pending.result;
  };
  verifier = verify;
  return () => { if (verifier === verify) verifier = undefined; };
}

export interface SecurityInventory {
  sessions: { ref: number; created: number; seen: number; expires: number; device: string; current: boolean }[];
  events: { ts: number; kind: string; device: string; attempts?: number }[];
  notify: boolean;
  available: boolean;
}

type RequestOptions = RequestInit & { timeoutMs?: number; onAttempt?: () => void };

/** A JSON request. Headers the caller passes are added to, never instead of, the JSON content type. */
async function jsonResponse(url: string, init?: RequestOptions, retry = true): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  // A network deadline belongs to a single request, never to the time spent
  // entering a password or second factor. Caller cancellation still spans both.
  const handler = verifier;
  const { timeoutMs, onAttempt, ...request } = init ?? {};
  if (timeoutMs) {
    const deadline = AbortSignal.timeout(timeoutMs);
    request.signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline;
  }
  onAttempt?.();
  const res = await fetch(url, { credentials: "same-origin", ...request, headers });
  if (!res.ok) {
    let code = `HTTP ${res.status}`, factor = false;
    try {
      const err = (await res.json()) as { error?: string; factor?: boolean };
      factor = err.factor === true;
      if (err.error) code = err.error;
    } catch {
      /* ignore */
    }
    if (res.status === 401 && url.startsWith("/api/admin/")) window.dispatchEvent(new Event("culse:expired"));
    // The server answers this challenge *before* performing the operation.
    // Never replay a network error, a timed out request, or another 403.
    if (res.status === 403 && code === "verify_required" && retry && handler && url.startsWith("/api/admin/")) {
      if (verifier === handler && !request.signal?.aborted && await handler(factor) &&
          verifier === handler && !init?.signal?.aborted)
        return jsonResponse(url, init, false);
      throw new ApiError(403, "verification_cancelled");
    }
    throw new ApiError(res.status, code);
  }
  return res;
}

export async function jsonReq<T>(url: string, init?: RequestOptions): Promise<T> {
  return (await jsonResponse(url, init)).json() as Promise<T>;
}

/** A rejected attempt cannot issue a grant. Only time the request that actually did. */
async function grantRequest<T extends GrantResult>(url: string, init: RequestOptions) {
  let start: ReturnType<typeof tick> | undefined;
  const result = await jsonReq<T>(url, { ...init, onAttempt: () => { start = tick(); } });
  return { ...result, grant: start ? grantOf(result, start) : null };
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

// A delta can replace existing node fields only. Full snapshots are the only
// messages allowed to change visibility, configuration or node membership.
function applyLiveDelta(prev: HubState | undefined, delta: Record<string, unknown>): HubState | null {
  const { base_ts, server_ts, changes } = delta;
  if (!prev || base_ts !== prev.server_ts || typeof server_ts !== "number" || !(server_ts > prev.server_ts)
      || !Array.isArray(changes) || changes.length !== prev.nodes.length) return null;
  const nodes: HubState["nodes"] = [];
  for (const [i, old] of prev.nodes.entries()) {
    const next = changes[i];
    if (!next || typeof next !== "object" || next.id !== old.id) return null;
    const keys = Object.keys(next);
    if (keys.some(k => !Object.hasOwn(old, k) || k === "__proto__" || k === "constructor")) return null;
    nodes.push(keys.length === 1 ? old : { ...old, ...next });
  }
  const state = { ...prev, server_ts, nodes };
  return isHubState(state) ? state : null;
}

export async function downloadBackup(): Promise<void> {
  const res = await jsonResponse("/api/admin/backup", { cache: "no-store", redirect: "error" });
  if (res.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/octet-stream") throw new Error("bad_backup");
  const blob = await res.blob();
  if (await blob.slice(0, 16).text() !== "SQLite format 3\0") throw new Error("bad_backup");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "culse-backup.db";
  try { a.click(); } finally { window.setTimeout(() => URL.revokeObjectURL(a.href), 1000); }
}

type WindowData = AvailabilityHistory | LatencyHistory | NodeHistoryResponse;

function reuseRows<T>(before: T[], next: T[], span: unknown): T[] {
  if (!Array.isArray(span) || span.length !== 3 || !span.every(n => Number.isSafeInteger(n) && n >= 0))
    throw new Error("invalid_history_span");
  const [at, from, length] = span;
  if (at > next.length || from + length > before.length) throw new Error("invalid_history_span");
  return [...next.slice(0, at), ...before.slice(from, from + length), ...next.slice(at)];
}

// Only named arrays in the requested history can be patched. A range switch
// or a cache miss always receives an ordinary full window (also on old hubs).
function rebuildHistory(prev: WindowData, next: WindowData, spans: unknown): WindowData {
  if (Array.isArray(spans)) {
    if ("metrics" in next && "metrics" in prev && next.node_id === prev.node_id && next.range === prev.range)
      return { ...next, metrics: reuseRows(prev.metrics, next.metrics, spans[0]) };
    if ("buckets" in next && "buckets" in prev)
      return { ...next, buckets: reuseRows(prev.buckets, next.buckets, spans[0]) };
    if ("series" in next && "series" in prev && spans.length === next.series.length) {
      return { ...next, series: next.series.map((line, i) => {
        const old = prev.series[i];
        if (old?.carrier !== line.carrier) throw new Error("invalid_history_carrier");
        return { ...line, points: reuseRows(old.points, line.points, spans[i]) };
      }) };
    }
  }
  throw new Error("invalid_history_patch");
}

function historyReader<T extends WindowData>() {
  // One base per chart type. Never reuse data based on a timestamp alone.
  let saved: { url: string; revision: string; value: T } | undefined;
  let generation = 0;
  const read = async (url: string, signal?: AbortSignal): Promise<T> => {
    const seq = ++generation;
    const base = saved?.url === url ? saved : undefined;
    const res = await jsonResponse(base ? url + "&since=" + base.revision : url, { signal, cache: "no-store" });
    const revision = res.headers.get("X-Culse-Revision") || "";
    const body = await res.json();
    let value: T;
    try {
      if (body?.unchanged === true) {
        if (!base || base.revision !== revision) throw new Error("invalid_history_revision");
        value = base.value;
      } else if (body && "_reuse" in body) {
        if (!base) throw new Error("missing_history_base");
        const { _reuse, ...next } = body;
        value = rebuildHistory(base.value, next, _reuse) as T;
      } else value = body;
    } catch (err) {
      if (seq === generation) saved = undefined;
      throw err;
    }
    if (!signal?.aborted && seq === generation)
      saved = /^[0-9a-f]{16}$/i.test(revision) ? { url, revision, value } : undefined;
    return value;
  };
  return Object.assign(read, { clear: () => { ++generation; saved = undefined; } });
}

const metrics = historyReader<NodeHistoryResponse>();
const availability = historyReader<AvailabilityHistory>();
const latency = historyReader<LatencyHistory>();

export const api = {
  security: () => jsonReq<SecurityInventory>("/api/admin/security", { cache: "no-store", redirect: "error", timeoutMs:15000 }),
  securityAction: (body: { action:"verify"; password:string; code?:string } |
      { action:"revoke"; ref:number } | { action:"others" } | { action:"notify"; enabled:boolean }) =>
    jsonResponse("/api/admin/security", {
      method:"POST", redirect:"error", cache:"no-store", body:JSON.stringify(body), timeoutMs:15000
    }, body.action !== "verify").then(res => res.json() as Promise<{ok:boolean}>),
  clearHistory() {
    metrics.clear();
    availability.clear();
    latency.clear();
  },
  getState: async (signal?: AbortSignal) => {
    const st = await jsonReq<unknown>("/api/state", { signal });
    if (!isHubState(st)) throw new Error("invalid_state");
    return st;
  },
  getHistory: (nodeId: string, range: HistoryRange, signal?: AbortSignal) =>
    metrics(`/api/nodes/${encodeURIComponent(nodeId)}/history?range=m${range}`, signal),
  getAvailability: (id: string, range: DurationRange, signal?: AbortSignal) =>
    availability(`/api/nodes/${encodeURIComponent(id)}/history?range=up${range}`, signal),
  getLatency: (id: string, range: LatencyRange, signal?: AbortSignal) =>
    latency(`/api/nodes/${encodeURIComponent(id)}/history?range=p${range}`, signal),
  getQuality: (id: string, range: LatencyRange, signal?: AbortSignal) =>
    jsonReq<QualityHistory>(`/api/nodes/${encodeURIComponent(id)}/history?range=q${range}`, { signal }),
  getEvents: (node: string, range: DurationRange, kind: NodeEvent["kind"] | "", before: number, signal?: AbortSignal) =>
    jsonReq<EventPage>("/api/admin/nodes/events?" + new URLSearchParams({ node, kind, range, before: String(before) }), { signal }),
  batchLabels: (payload: { if_revision?: number; ids: string[]; group?: string; add_tags?: string[]; remove_tags?: string[] }) =>
    jsonReq<{ ok: boolean }>("/api/admin/nodes/batch", { method: "POST", body: JSON.stringify(payload) }),
  login: (username: string, password: string, code?: string) =>
    jsonReq<{ ok: boolean }>("/api/login", { method: "POST", redirect: "error", body: JSON.stringify({ username, password, code }) }),
  factor: (signal?: AbortSignal) =>
    jsonReq<{ enabled: boolean; supported: boolean; remaining: number }>("/api/admin/mfa",
      { signal, cache: "no-store", redirect: "error" }),
  updateFactor: (action: "begin" | "enable" | "renew" | "disable" | "cancel", password?: string, code?: string, signal?: AbortSignal) =>
    jsonReq<{ secret?: string; codes?: string[] }>("/api/admin/mfa", {
      method: "POST", cache: "no-store", redirect: "error", signal, body: JSON.stringify({ action, password, code })
    }),
  logout: () => jsonReq<{ ok: boolean }>("/api/logout", { method: "POST", body: "{}" }),
  previewNode: (body: string, signal: AbortSignal) =>
    jsonReq<HubState>("/api/admin/nodes/preview", { method:"POST", redirect:"error", cache:"no-store", body, signal }),
  nodeOperation: (id: string, if_revision: number | undefined, operation: { mute_until:number } | { pause:true } | { archive:boolean }) =>
    jsonReq<{ ok: boolean; revision?: number }>(`/api/admin/nodes/${encodeURIComponent(id)}/operations`, {
      method: "POST", redirect: "error", body: JSON.stringify({ ...operation, if_revision })
    }),
  upsertNode: (payload: Record<string, unknown>) =>
    grantRequest<GrantResult & { ok: boolean; id: string; token?: string; revision?: number }>("/api/admin/nodes", {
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
  enrollment: (id: string, signal: AbortSignal) =>
    jsonReq<{ ref: string; expires_in: number }>(`/api/admin/nodes/${encodeURIComponent(id)}/enrollment`, {
      cache: "no-store", signal
    }),
  issueEnrollment: (id: string, signal?: AbortSignal) =>
    grantRequest<GrantResult>(`/api/admin/nodes/${encodeURIComponent(id)}/enrollment`, {
      method: "POST", body: "{}", cache: "no-store", signal, timeoutMs: 15000
    }),
  revokeEnrollment: (id: string, ref: string, signal?: AbortSignal) =>
    jsonReq<{ ok: boolean }>(`/api/admin/nodes/${encodeURIComponent(id)}/enrollment`, {
      method: "DELETE", body: JSON.stringify({ ref }), cache: "no-store", signal, timeoutMs: 15000
    }),
  /** Replaces a node's token: the old one stops working at once and the node's agent is disconnected. */
  reissueToken: (id: string) =>
    jsonReq<{ ok: boolean; token: string }>(`/api/admin/nodes/${encodeURIComponent(id)}/token`, { method: "POST", body: "{}" }),
  deleteNode: (id: string) =>
    jsonReq<{ ok: boolean }>(`/api/admin/nodes/${encodeURIComponent(id)}`, { method: "DELETE" }),
  savePings: (targets: Array<Record<string, unknown>>, if_revision?: number) =>
    jsonReq<{ ok: boolean }>("/api/admin/pings", {
      method: "POST",
      body: JSON.stringify({ targets, if_revision })
    }),
  saveSettings: (payload: Record<string, unknown>) =>
    jsonReq<{ ok: boolean; revision?: number }>("/api/admin/settings", {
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
    try { ws = new WebSocket(proto + "//" + location.host + "/ws/live?delta=1"); }
    catch { retry(attempt); return; }
    let lastStamp = -Infinity;
    let baseline: HubState | undefined; // never share a baseline across sockets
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
      if (data && typeof data === "object" && "base_ts" in data) {
        const next = applyLiveDelta(baseline, data as Record<string, unknown>);
        if (!next) { retry(nextAttempt()); ws.close(); return; }
        data = next;
      }
      if (!isHubState(data)) return;
      // A resync can land in the same second as the handshake snapshot.
      baseline = data;
      if (data.server_ts <= lastStamp) return;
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
