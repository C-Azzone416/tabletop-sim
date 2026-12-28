import { auth } from "../../../auth";
import { GameClient } from "./GameClient";
import { parseSeatOptions } from "./parseSeatOptions";

interface PageProps {
  params: Promise<{ joinCode: string }>;
  searchParams: Promise<{
    profileId?: string;
    playerName?: string;
    seatOptions?: string;
    followActingSeat?: string;
  }>;
}

export default async function GamePage({ params, searchParams }: PageProps) {
  const isDev = process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS === "true";
  const [{ joinCode }, resolvedSearch, session] = await Promise.all([params, searchParams, auth()]);
  // Dev tooling names a seat in the URL. The server allows that only for seats
  // of dev-seeded games, outside production.
  const devSeat = isDev && !!resolvedSearch.profileId;
  const profileId = (devSeat ? resolvedSearch.profileId : session?.user?.id) ?? "";
  const playerName = (devSeat ? resolvedSearch.playerName : session?.user?.name) ?? "";
  const seatOptions = isDev ? parseSeatOptions(resolvedSearch.seatOptions) : [];
  // #410: undefined leaves GameClient's own default (on for dev-seeded
  // games) untouched — this only exists so a driven client (the E2E suite)
  // can opt a session out of auto-follow for deterministic manual control.
  const initialFollowActingSeat =
    isDev && resolvedSearch.followActingSeat !== undefined
      ? resolvedSearch.followActingSeat !== "0"
      : undefined;
  return (
    <GameClient
      joinCode={joinCode}
      profileId={profileId}
      playerName={playerName}
      seatOptions={seatOptions}
      initialFollowActingSeat={initialFollowActingSeat}
      devSeat={devSeat}
    />
  );
}
