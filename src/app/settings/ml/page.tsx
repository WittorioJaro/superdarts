import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { BackLink } from "@/components/ui";
import { getCurrentAdmin } from "@/lib/auth";
import { MlDashboard } from "./ml-dashboard";

export const metadata: Metadata = { title: "Autoscoring dataset · Superdarts" };

/** Admin-only settings page for connecting the homeserver ML container and tracking dataset/training progress. */
export default async function MlSettingsPage() {
  const admin = await getCurrentAdmin();
  if (!admin) redirect("/");

  return (
    <main className="safe-top safe-bottom mx-auto flex w-full max-w-6xl flex-1 flex-col gap-8 px-5 pb-12 sm:px-8">
      <header className="flex flex-col gap-3 pt-2">
        <BackLink href={`/players/${admin.id}`} label="Back to profile" />
        <div>
          <h1 className="font-display text-5xl font-extrabold tracking-tight">Autoscoring dataset</h1>
          <p className="mt-1 text-dim">
            Connect your Tailscale homeserver, track board coverage, see what&apos;s missing, and run GPU milestone training.
          </p>
        </div>
      </header>

      <MlDashboard />
    </main>
  );
}
