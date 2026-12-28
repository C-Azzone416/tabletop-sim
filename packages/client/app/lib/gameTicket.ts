export type TicketResult =
  | { kind: "ok"; ticket: string; profileId: string }
  | { kind: "signed-out" }
  | { kind: "unavailable" };

/** Asks this web app for a ticket for whoever is signed in right now. */
export async function fetchGameTicket(): Promise<TicketResult> {
  try {
    const res = await fetch("/api/game-ticket", { method: "POST", cache: "no-store" });
    if (res.status === 401) return { kind: "signed-out" };
    if (!res.ok) return { kind: "unavailable" };
    const { ticket, profileId } = await res.json();
    return { kind: "ok", ticket, profileId };
  } catch {
    return { kind: "unavailable" };
  }
}
