import * as profilesDb from '../db/profiles.js';
import type { PlayerSession } from '../auth/session-proof.js';

export interface AuthenticatedUser {
  profileId: string;
  name: string;
  /** Absent only for a dev fixture seat. */
  session?: PlayerSession;
  /** A seat in a dev-seeded room, outside production. It can reach nothing else. */
  devSeat?: boolean;
}

/**
 * Checks that the profile exists under exactly this name. It proves nothing
 * about the caller: identity comes from a verified proof (or, for a dev
 * fixture seat, from the checks in the upgrade handler).
 */
export async function authenticateProfile(profileId: string | null | undefined, name: string | null | undefined): Promise<AuthenticatedUser | null> {
  if (!profileId || !name) {
    return null;
  }

  const profile = await profilesDb.getProfileById(profileId);
  if (!profile) {
    return null;
  }

  if (profile.name !== name) {
    return null;
  }

  return { profileId: profile.id, name: profile.name };
}
