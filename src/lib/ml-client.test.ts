import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCaptureQrUrl,
  drainVisitOutbox,
  enqueueVisitOutbox,
  normalizeServerUrl,
  parseCaptureHash,
  readVisitOutbox,
} from "./ml-client";

describe("ml-client helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("normalizes trailing slashes and whitespace from server URLs", () => {
    expect(normalizeServerUrl("  https://homeserver.ts.net:8445///  ")).toBe("https://homeserver.ts.net:8445");
  });

  it("round-trips capture QR URLs through hash fragments without exposing token in path or query", () => {
    const url = buildCaptureQrUrl("https://superdarts.example.com", "https://hs.ts.net:8445/", "sess123", "tok_abc");
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/cam/capture/sess123");
    expect(parsed.search).toBe("");

    const hashData = parseCaptureHash(parsed.hash);
    expect(hashData).toEqual({ serverUrl: "https://hs.ts.net:8445", token: "tok_abc" });
  });

  it("returns null on malformed or incomplete hashes", () => {
    expect(parseCaptureHash("")).toBeNull();
    expect(parseCaptureHash("#s=https://hs.ts.net:8445")).toBeNull();
    expect(parseCaptureHash("#t=onlytoken")).toBeNull();
  });

  it("drains visit outbox strictly in FIFO order and stops on transient network errors", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
      dispatchEvent: vi.fn(),
    });

    const calls: string[] = [];
    let failSecond = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init?: RequestInit) => {
        const key = `${init?.method ?? "GET"} ${input}`;
        calls.push(key);
        if (calls.length === 2 && failSecond) {
          failSecond = false;
          throw new Error("network down");
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }),
    );

    enqueueVisitOutbox({ kind: "delete", sessionId: "s1", gameId: "g1", turnIndex: 0 });
    enqueueVisitOutbox({
      kind: "submit",
      sessionId: "s1",
      body: {
        game_id: "g1",
        turn_index: 0,
        darts: [{ s: 20, m: 3 }],
        is_bust: false,
        is_checkout: false,
        is_total_entry: false,
        exclude_from_training: false,
      },
    });
    enqueueVisitOutbox({
      kind: "submit",
      sessionId: "s1",
      body: {
        game_id: "g1",
        turn_index: 1,
        darts: [{ s: 5, m: 1 }],
        is_bust: false,
        is_checkout: false,
        is_total_entry: false,
        exclude_from_training: true,
      },
    });

    const cfg = { url: "https://hs.ts.net:8445", apiKey: "secret", enabled: true };
    // First drain sends delete (ok), fails submit #0, and stops before submit #1 so order stays intact.
    expect(await drainVisitOutbox(cfg)).toBe(2);
    expect(readVisitOutbox()).toHaveLength(2);
    expect(calls).toEqual([
      "DELETE https://hs.ts.net:8445/api/sessions/s1/visits/g1/0",
      "POST https://hs.ts.net:8445/api/sessions/s1/visits",
    ]);

    // Retry drains the remaining two in exact order.
    expect(await drainVisitOutbox(cfg)).toBe(0);
    expect(readVisitOutbox()).toHaveLength(0);
  });
});
