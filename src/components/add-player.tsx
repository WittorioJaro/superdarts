"use client";

import { useState, useTransition } from "react";
import { addGuest } from "@/app/actions";
import { Sheet } from "@/components/ui";
import type { GamePlayer } from "@/lib/game-store";

/** Adds a friend without an account, for a match or a tournament. */
export function AddPlayerSheet({ open, onClose, onAdded }: { open: boolean; onClose: () => void; onAdded: (p: GamePlayer) => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [adding, startAdding] = useTransition();

  function add() {
    startAdding(async () => {
      const res = await addGuest(name).catch(() => ({ ok: false as const, error: "Couldn't reach the server. Try again." }));
      if (!res.ok) return setError(res.error);
      onAdded(res.player);
      setName("");
      setError(null);
      onClose();
    });
  }

  return (
    <Sheet open={open} onClose={onClose} label="Add player">
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          add();
        }}
      >
        <h2 className="font-display text-3xl font-bold">Add player</h2>
        <p className="text-dim">
          For a friend without an account. They play under this name for now but won&apos;t join the player list. To stay on it, they sign in with Google.
        </p>
        <label className="flex flex-col gap-2">
          <span className="text-sm font-medium text-dim">Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={40}
            autoFocus
            className="h-14 rounded-xl border border-wire bg-ink px-4 text-xl outline-none focus:border-chalk"
          />
        </label>
        {error && <p className="text-double">{error}</p>}
        <button type="submit" disabled={adding || !name.trim()} className="h-14 rounded-xl bg-chalk font-display text-xl font-bold text-ink disabled:opacity-40">
          {adding ? "Adding…" : "Add player"}
        </button>
      </form>
    </Sheet>
  );
}
