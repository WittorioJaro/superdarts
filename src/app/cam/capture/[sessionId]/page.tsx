import type { Metadata } from "next";
import { BoardMark } from "@/components/board-mark";
import { CaptureClient } from "./capture-client";

export const metadata: Metadata = { title: "Superdarts dataset camera" };

/** Opened on a phone by scanning the Capture QR code during local play/practice. No sign-in required. */
export default async function CaptureCameraPage({ params }: PageProps<"/cam/capture/[sessionId]">) {
  const { sessionId } = await params;
  return <CaptureClient sessionId={sessionId} logo={<BoardMark size={72} />} />;
}
