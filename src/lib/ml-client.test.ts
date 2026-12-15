import { describe, expect, it } from "vitest";
import { buildCaptureQrUrl, normalizeServerUrl, parseCaptureHash } from "./ml-client";

describe("ml-client helpers", () => {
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
});
