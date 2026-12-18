/**
 * Client & localStorage store for talking to the self-hosted Superdarts ML homeserver
 * (over Tailscale HTTPS). Kept device-local so friends without Tailscale never see errors
 * or ML clutter.
 */

import { useSyncExternalStore } from "react";

export const DEFAULT_ML_SERVER_URL = (process.env.NEXT_PUBLIC_ML_SERVER_URL ?? "").trim();

const CONFIG_KEY = "sd-ml-config-v1";
const SESSION_KEY = "sd-ml-capture-session-v1";
const OUTBOX_KEY = "sd-ml-visit-outbox-v1";
const EVENT = "sd-ml-changed";

export type MlConfig = {
  url: string;
  apiKey: string;
  enabled: boolean;
};

export type ActiveCaptureSession = {
  id: string;
  token: string;
  onlyMine: boolean;
  angleTag: string;
  lightingTag: string;
  createdAt: number;
};

export type BoardWireframe = {
  width: number;
  height: number;
  rings: Record<string, [number, number][]>;
  spokes: [[number, number], [number, number]][];
  labels: { n: number; pos: [number, number] }[];
  center: [number, number];
};

export type BoardCalibration = {
  method: "opencv_auto" | "fallback";
  confidence: number;
  width: number;
  height: number;
  ellipse: {
    cx: number;
    cy: number;
    rx: number;
    ry: number;
    angle: number;
    board_rotation: number;
  };
  wireframe: BoardWireframe;
};

export type MlHealth = {
  ok: boolean;
  auth_required: boolean;
  paired_visits: number;
  active_model_id: string;
  torch: boolean;
  cuda: boolean;
  device: string;
  gpu_name: string | null;
};

export type SessionStatus = {
  id: string;
  created_at: number;
  ended_at: number | null;
  player_id: string | null;
  player_name: string | null;
  game_mode: string | null;
  angle_tag: string;
  lighting_tag: string;
  camera_label: string | null;
  zoom: number | null;
  active_state: string;
  phone_connected: boolean;
  calibrated: boolean;
  calibration: BoardCalibration | null;
  counts: {
    paired: number;
    awaiting_label: number;
    recording: number;
    discarded: number;
    awaiting_capture: number;
    suspect?: number;
  };
  shadow: {
    evaluated: number;
    exact: number;
  };
  recent_captures: {
    id: string;
    seq: number;
    status: string;
    dart_count: number;
    shadow_pred: { s: number; m: number }[] | null;
    created_at: number;
    completed_at: number | null;
  }[];
};

export type TrainingRun = {
  id: string;
  created_at: number;
  finished_at: number | null;
  status: "queued" | "running" | "completed" | "failed";
  trigger: "manual" | "milestone";
  milestone_visits: number | null;
  device: string | null;
  train_sessions: number;
  val_sessions: number;
  train_samples: number;
  val_samples: number;
  epochs: number;
  current_epoch: number;
  train_loss: number | null;
  val_loss: number | null;
  tip_error_mm: number | null;
  dart_accuracy: number | null;
  visit_accuracy: number | null;
  error: string | null;
  metrics: { split_mode?: string } | null;
};

export type MlDashboardData = {
  totals: {
    sessions: number;
    active_sessions: number;
    paired_visits: number;
    total_darts: number;
    unpaired_captures: number;
    discarded_captures: number;
    suspect_visits?: number;
    stacked_visits: number;
    bust_visits: number;
    checkout_visits: number;
    seen_beds: number;
    covered_beds: number;
    total_beds: number;
  };
  diversity: {
    angles: Record<string, number>;
    lightings: Record<string, number>;
    cameras: Record<string, number>;
  };
  milestone: {
    current_visits: number;
    prev_milestone: number;
    next_milestone: number;
    milestones: number[];
    auto_train: boolean;
    bed_target: number;
  };
  shadow: {
    active_model_id: string;
    evaluated_visits: number;
    exact_visits: number;
    visit_accuracy: number | null;
  };
  coverage: { s: number; m: number; bed: string; count: number; target: number }[];
  suggestions: {
    id: string;
    priority: "high" | "medium" | "low";
    title: string;
    detail: string;
    action_href: string | null;
    action_label: string | null;
  }[];
  training_runs: TrainingRun[];
  misses: {
    visit_id: string;
    capture_id: string;
    session_id: string;
    created_at: number;
    actual: string[];
    predicted: string[];
    model_id: string;
    angle_tag: string;
    lighting_tag: string;
    crops: { index: number; dart_number: number }[];
  }[];
  system: {
    torch: boolean;
    cuda: boolean;
    device: string;
    gpu_name: string | null;
    dataset_mb: number;
    disk_free_gb: number;
  };
};

const EMPTY_CONFIG: MlConfig = { url: "", apiKey: "", enabled: false };

let cachedConfigRaw: string | null | undefined;
let cachedConfig: MlConfig = EMPTY_CONFIG;
let cachedSessionRaw: string | null | undefined;
let cachedSession: ActiveCaptureSession | null = null;

function notify() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT));
}

function subscribe(cb: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener(EVENT, cb);
  window.addEventListener("storage", cb);
  return () => {
    window.removeEventListener(EVENT, cb);
    window.removeEventListener("storage", cb);
  };
}

export function normalizeServerUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function readMlConfig(): MlConfig {
  if (typeof window === "undefined") return EMPTY_CONFIG;
  const raw = window.localStorage.getItem(CONFIG_KEY);
  if (raw === cachedConfigRaw) return cachedConfig;
  cachedConfigRaw = raw;
  if (!raw) {
    cachedConfig = EMPTY_CONFIG;
    return cachedConfig;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<MlConfig>;
    cachedConfig = {
      url: typeof parsed.url === "string" ? normalizeServerUrl(parsed.url) : "",
      apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey.trim() : "",
      enabled: Boolean(parsed.enabled && parsed.url),
    };
  } catch {
    cachedConfig = EMPTY_CONFIG;
  }
  return cachedConfig;
}

export function saveMlConfig(next: MlConfig): void {
  if (typeof window === "undefined") return;
  const normalized: MlConfig = {
    url: normalizeServerUrl(next.url),
    apiKey: next.apiKey.trim(),
    enabled: Boolean(next.enabled && next.url.trim()),
  };
  const raw = JSON.stringify(normalized);
  window.localStorage.setItem(CONFIG_KEY, raw);
  cachedConfigRaw = raw;
  cachedConfig = normalized;
  notify();
}

export function useMlConfig(): MlConfig {
  return useSyncExternalStore(subscribe, readMlConfig, () => EMPTY_CONFIG);
}

export function readActiveCaptureSession(): ActiveCaptureSession | null {
  if (typeof window === "undefined") return null;
  const raw = window.localStorage.getItem(SESSION_KEY);
  if (raw === cachedSessionRaw) return cachedSession;
  cachedSessionRaw = raw;
  if (!raw) {
    cachedSession = null;
    return null;
  }
  try {
    cachedSession = JSON.parse(raw) as ActiveCaptureSession;
  } catch {
    cachedSession = null;
  }
  return cachedSession;
}

export function saveActiveCaptureSession(session: ActiveCaptureSession | null): void {
  if (typeof window === "undefined") return;
  if (!session) {
    window.localStorage.removeItem(SESSION_KEY);
    cachedSessionRaw = null;
    cachedSession = null;
  } else {
    const raw = JSON.stringify(session);
    window.localStorage.setItem(SESSION_KEY, raw);
    cachedSessionRaw = raw;
    cachedSession = session;
  }
  notify();
}

export function useActiveCaptureSession(): ActiveCaptureSession | null {
  return useSyncExternalStore(subscribe, readActiveCaptureSession, () => null);
}

/**
 * Builds the QR URL for the phone capture page. Uses the hash fragment for the homeserver URL
 * and session-scoped capture token so they never appear in HTTP server logs or Referer headers.
 */
export function buildCaptureQrUrl(origin: string, serverUrl: string, sessionId: string, token: string): string {
  const params = new URLSearchParams({ s: normalizeServerUrl(serverUrl), t: token });
  return `${origin}/cam/capture/${encodeURIComponent(sessionId)}#${params.toString()}`;
}

export function parseCaptureHash(hash: string): { serverUrl: string; token: string } | null {
  const clean = hash.startsWith("#") ? hash.slice(1) : hash;
  const params = new URLSearchParams(clean);
  const s = params.get("s");
  const t = params.get("t");
  if (!s || !t) return null;
  return { serverUrl: normalizeServerUrl(s), token: t };
}

async function mlFetch<T>(
  baseUrl: string,
  path: string,
  opts: RequestInit & { apiKey?: string; captureToken?: string } = {},
): Promise<T> {
  const { apiKey, captureToken, headers, ...rest } = opts;
  const h = new Headers(headers);
  if (apiKey) h.set("X-API-Key", apiKey);
  if (captureToken) h.set("X-Capture-Token", captureToken);
  const res = await fetch(`${normalizeServerUrl(baseUrl)}${path}`, { ...rest, headers: h });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { detail?: string };
      if (body?.detail) msg = body.detail;
    } catch {
      // Ignore non-JSON error bodies.
    }
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const mlApi = {
  health(url: string) {
    return mlFetch<MlHealth>(url, "/health");
  },
  dashboard(cfg: MlConfig) {
    return mlFetch<MlDashboardData>(cfg.url, "/api/dashboard", { apiKey: cfg.apiKey });
  },
  createSession(
    cfg: MlConfig,
    body: { player_id?: string; player_name?: string; game_mode?: string; angle_tag: string; lighting_tag: string },
  ) {
    return mlFetch<{ id: string; token: string; created_at: number }>(cfg.url, "/api/sessions", {
      method: "POST",
      apiKey: cfg.apiKey,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  },
  sessionStatus(url: string, sessionId: string, auth: { apiKey?: string; captureToken?: string }) {
    return mlFetch<SessionStatus>(url, `/api/sessions/${encodeURIComponent(sessionId)}`, auth);
  },
  endSession(cfg: MlConfig, sessionId: string) {
    return mlFetch<{ ok: boolean }>(cfg.url, `/api/sessions/${encodeURIComponent(sessionId)}/end`, {
      method: "POST",
      apiKey: cfg.apiKey,
    });
  },
  discardLastCapture(url: string, sessionId: string, auth: { apiKey?: string; captureToken?: string }) {
    return mlFetch<{ ok: boolean }>(url, `/api/sessions/${encodeURIComponent(sessionId)}/captures/discard-last`, {
      method: "POST",
      ...auth,
    });
  },
  submitVisit(
    cfg: MlConfig,
    sessionId: string,
    body: {
      game_id: string;
      turn_index: number;
      player_id?: string;
      darts: { s: number; m: number }[];
      is_bust: boolean;
      is_checkout: boolean;
      is_total_entry: boolean;
      exclude_from_training?: boolean;
    },
  ) {
    return mlFetch<{ ok: boolean; milestone_run_id: string | null }>(
      cfg.url,
      `/api/sessions/${encodeURIComponent(sessionId)}/visits`,
      {
        method: "POST",
        apiKey: cfg.apiKey,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
  },
  deleteVisit(cfg: MlConfig, sessionId: string, gameId: string, turnIndex: number) {
    return mlFetch<{ ok: boolean; removed: boolean }>(
      cfg.url,
      `/api/sessions/${encodeURIComponent(sessionId)}/visits/${encodeURIComponent(gameId)}/${turnIndex}`,
      {
        method: "DELETE",
        apiKey: cfg.apiKey,
      },
    );
  },
  heartbeat(
    url: string,
    sessionId: string,
    captureToken: string,
    body: { camera_label?: string; zoom?: number; active_state?: string },
  ) {
    return mlFetch<{ ok: boolean; calibrated: boolean }>(url, `/api/sessions/${encodeURIComponent(sessionId)}/heartbeat`, {
      method: "POST",
      captureToken,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  },
  calibrate(url: string, sessionId: string, captureToken: string, blob: Blob, cameraLabel?: string, zoom?: number) {
    const fd = new FormData();
    fd.append("image", blob, "calibration.jpg");
    if (cameraLabel) fd.append("camera_label", cameraLabel);
    if (zoom !== undefined) fd.append("zoom", String(zoom));
    return mlFetch<{ ok: boolean; calibration: BoardCalibration }>(
      url,
      `/api/sessions/${encodeURIComponent(sessionId)}/calibrate`,
      { method: "POST", captureToken, body: fd },
    );
  },
  rotateCalibration(url: string, sessionId: string, captureToken: string, steps: number) {
    return mlFetch<{ ok: boolean; calibration: BoardCalibration }>(
      url,
      `/api/sessions/${encodeURIComponent(sessionId)}/calibration/rotate`,
      {
        method: "POST",
        captureToken,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ steps }),
      },
    );
  },
  uploadFrame(
    url: string,
    sessionId: string,
    captureToken: string,
    kind: "empty_before" | "dart" | "empty_after",
    blob: Blob,
    extra: {
      clientCaptureId?: string;
      dartIndex?: number;
      motionMeta?: Record<string, unknown>;
      cameraLabel?: string;
      zoom?: number;
    } = {},
  ) {
    const fd = new FormData();
    fd.append("kind", kind);
    fd.append("image", blob, `${kind}.jpg`);
    if (extra.clientCaptureId) fd.append("client_capture_id", extra.clientCaptureId);
    if (extra.dartIndex !== undefined) fd.append("dart_index", String(extra.dartIndex));
    if (extra.motionMeta) fd.append("motion_meta", JSON.stringify(extra.motionMeta));
    if (extra.cameraLabel) fd.append("camera_label", extra.cameraLabel);
    if (extra.zoom !== undefined) fd.append("zoom", String(extra.zoom));
    return mlFetch<{ ok: boolean; capture: { id: string; seq: number; status: string } }>(
      url,
      `/api/sessions/${encodeURIComponent(sessionId)}/captures/frame`,
      { method: "POST", captureToken, body: fd },
    );
  },
  startTraining(cfg: MlConfig, epochs = 12) {
    return mlFetch<{ ok: boolean; run_id: string }>(cfg.url, "/api/training/start", {
      method: "POST",
      apiKey: cfg.apiKey,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ epochs }),
    });
  },
  updateSettings(
    cfg: MlConfig,
    patch: { auto_train_milestones?: boolean; bed_target?: number; milestones?: number[] },
  ) {
    return mlFetch<{ ok: boolean }>(cfg.url, "/api/settings", {
      method: "PATCH",
      apiKey: cfg.apiKey,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
  },
  async fetchCropBlob(cfg: MlConfig, captureId: string, index: number, signal?: AbortSignal): Promise<Blob> {
    const headers = new Headers();
    if (cfg.apiKey) headers.set("X-API-Key", cfg.apiKey);
    const res = await fetch(
      `${normalizeServerUrl(cfg.url)}/api/captures/${encodeURIComponent(captureId)}/crop/${index}`,
      { headers, signal },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.blob();
  },
};

// --- Persisted ordered visit outbox (prevents dropped labels & delete/submit races) ---

export type VisitOutboxInput =
  | {
      kind: "submit";
      sessionId: string;
      body: {
        game_id: string;
        turn_index: number;
        player_id?: string;
        darts: { s: number; m: number }[];
        is_bust: boolean;
        is_checkout: boolean;
        is_total_entry: boolean;
        exclude_from_training: boolean;
      };
    }
  | {
      kind: "delete";
      sessionId: string;
      gameId: string;
      turnIndex: number;
    };

export type VisitOutboxItem = VisitOutboxInput & { id: string };

export function readVisitOutbox(): VisitOutboxItem[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(OUTBOX_KEY);
    return raw ? (JSON.parse(raw) as VisitOutboxItem[]) : [];
  } catch {
    return [];
  }
}

function writeVisitOutbox(items: VisitOutboxItem[]): void {
  if (typeof window === "undefined") return;
  if (items.length === 0) window.localStorage.removeItem(OUTBOX_KEY);
  else window.localStorage.setItem(OUTBOX_KEY, JSON.stringify(items));
}

export function enqueueVisitOutbox(item: VisitOutboxInput): void {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const queue = readVisitOutbox();
  queue.push({ ...item, id });
  writeVisitOutbox(queue);
}

let drainingOutbox: Promise<number> | null = null;

/**
 * Drains the persisted visit outbox strictly in FIFO order. Stops on the first transient
 * network error so later items never overtake an earlier delete or submit.
 */
export function drainVisitOutbox(cfg: MlConfig): Promise<number> {
  if (drainingOutbox) return drainingOutbox;
  drainingOutbox = (async () => {
    if (!cfg.enabled || !cfg.url) return readVisitOutbox().length;
    while (true) {
      const queue = readVisitOutbox();
      const head = queue[0];
      if (!head) return 0;
      try {
        if (head.kind === "submit") {
          await mlApi.submitVisit(cfg, head.sessionId, head.body);
        } else {
          await mlApi.deleteVisit(cfg, head.sessionId, head.gameId, head.turnIndex);
        }
        // Re-read in case new items were enqueued while the request was in flight.
        const latest = readVisitOutbox().filter((it) => it.id !== head.id);
        writeVisitOutbox(latest);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        // Drop permanent 4xx errors (e.g. ended/deleted session) so they don't wedge the queue forever.
        if (/HTTP 40[04]|HTTP 410|not found|has ended/i.test(msg)) {
          const latest = readVisitOutbox().filter((it) => it.id !== head.id);
          writeVisitOutbox(latest);
          continue;
        }
        return readVisitOutbox().length;
      }
    }
  })().finally(() => {
    drainingOutbox = null;
  });
  return drainingOutbox;
}
