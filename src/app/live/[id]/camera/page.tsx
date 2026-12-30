import type { Metadata } from "next";
import { BoardMark } from "@/components/board-mark";
import { tournamentSocketUrl } from "@/lib/tournament/server-api";
import { Camera } from "./camera";

export const metadata: Metadata = { title: "Tournament camera" };

/** No sign-in: the key in the link is the pass, and it's checked by the tournament server. */
export default async function Page({ params, searchParams }: PageProps<"/live/[id]/camera">) {
  const { id } = await params;
  const view = (await searchParams).view === "player" ? "player" : "board";
  // The logo is drawn on the server: its trig rounds differently in the browser and would break hydration.
  return <Camera id={id} view={view} server={tournamentSocketUrl()} logo={<BoardMark size={72} />} />;
}
