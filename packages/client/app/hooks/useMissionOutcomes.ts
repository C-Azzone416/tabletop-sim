"use client";

import { useEffect, useState } from "react";
import type { MissionOutcome, MissionOutcomeResult } from "@tabletop/shared";
import { SERVER_URL, apiHeaders } from "../lib/serverApi";
import { fetchGameTicket } from "../lib/gameTicket";

// #170: missions absent from the server response were never played — the
// returned map only ever has entries for missions with a recorded outcome.
// `refreshKey` re-triggers the fetch without changing profileId — GameClient
// passes gameStatus so a win/loss transition picks up the outcome the
// server just wrote (#179's unlock gate needs this to not be stale).
//
// #222: this route is own-profile-gated (same #194 pattern as /profiles/:id
// and /games/:joinCode) and takes a ticket for the signed-in player. It can
// fail two distinct ways: 401 (no valid ticket) and 403 (a different profile
// than :id) — both leave the picker with no data, but they're not the same
// failure and are logged distinctly. An empty profileId skips the fetch.
export function useMissionOutcomes(
  profileId: string,
  refreshKey?: unknown,
): Record<number, MissionOutcomeResult> {
  const [outcomes, setOutcomes] = useState<
    Record<number, MissionOutcomeResult>
  >({});

  useEffect(() => {
    if (!profileId) return;
    let cancelled = false;

    fetchGameTicket()
      .then((result) => {
        if (cancelled || result.kind !== "ok" || result.profileId !== profileId) return null;
        return fetch(`${SERVER_URL}/profiles/${profileId}/mission-outcomes`, {
          headers: apiHeaders({ Authorization: `Bearer ${result.ticket}` }),
          redirect: "error",
        });
      })
      .then((res) => {
        if (!res) return null;
        if (res.ok) return res.json();
        if (res.status === 401) {
          console.error("useMissionOutcomes: 401 — credentials did not resolve to a profile");
        } else if (res.status === 403) {
          console.error("useMissionOutcomes: 403 — credentials resolved to a different profile");
        }
        return null;
      })
      .then((data: { outcomes: MissionOutcome[] } | null) => {
        if (cancelled || !data) return;
        const byMission: Record<number, MissionOutcomeResult> = {};
        for (const o of data.outcomes) {
          byMission[o.mission] = o.outcome;
        }
        setOutcomes(byMission);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [profileId, refreshKey]);

  return outcomes;
}
