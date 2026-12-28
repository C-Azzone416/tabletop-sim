import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { isSupportedName, MAX_PASSPHRASE_LENGTH, PROOF_LIFETIME_SECONDS } from "@tabletop/shared";
import { apiHeaders } from "./app/lib/serverApi";
import { gameServerUrl } from "./app/lib/gameServer";

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [
    Credentials({
      name: "Player Name",
      credentials: {
        name: { label: "Name", type: "text", placeholder: "Enter your name" },
        passphrase: { label: "Passphrase", type: "password" },
      },
      async authorize(credentials) {
        // Both are used exactly as typed: invitations are matched exactly.
        const name = credentials?.name;
        const passphrase = credentials?.passphrase;
        if (!isSupportedName(name)) return null;
        if (
          typeof passphrase !== "string" ||
          !passphrase ||
          passphrase.length > MAX_PASSPHRASE_LENGTH
        ) {
          return null;
        }
        const server = gameServerUrl();
        if (!server) return null;
        // The game server verifies the invitation and finds or creates the profile.
        try {
          const res = await fetch(`${server}/profiles`, {
            method: "POST",
            headers: apiHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({ name, passphrase }),
            redirect: "error",
          });
          if (!res.ok) return null;
          const { profile, session } = await res.json();
          if (!session?.token) return null;
          return {
            id: profile.id,
            name: profile.name,
            gameSession: session.token,
            gameSessionExpiresAt: session.expiresAt,
          };
        } catch {
          return null;
        }
      },
    }),
  ],
  callbacks: {
    jwt({ token, user }) {
      if (user?.id) {
        const { gameSession, gameSessionExpiresAt } = user as {
          gameSession?: string;
          gameSessionExpiresAt?: number;
        };
        token.sub = user.id;
        token.gameSession = gameSession;
        token.gameSessionExpiresAt = gameSessionExpiresAt;
      }
      // A cookie with no live game session is not signed in.
      if (!token.gameSession || Date.now() >= Number(token.gameSessionExpiresAt)) return null;
      return token;
    },
    // Only the profile id reaches the browser, never the game session.
    session({ session, token }) {
      if (session.user && token.sub) {
        session.user.id = token.sub;
      }
      return session;
    },
    // #182: `auth` used as middleware only populates req.auth WITHOUT this
    // callback — it doesn't actually gate anything. Required for the
    // /game/:path* matcher in middleware.ts to redirect unauthenticated
    // requests to `pages.signIn`.
    //
    // Dev-tools carve-out is narrow and mirrors page.tsx's own fallback
    // contract (`isDev ? resolvedSearch.profileId : undefined`): a request
    // only slips through unauthenticated if BOTH the build has dev tools on
    // (never true in prod — same NEXT_PUBLIC_ENABLE_DEV_TOOLS flag gating
    // every other dev affordance) AND it's carrying the dev seat's
    // `profileId` query param, i.e. it's actually the dev harness, not a
    // bare unauthenticated hit. This keeps the whole existing E2E suite
    // (which drives seats via that query param, not real sign-in) working
    // unchanged while still closing the real gap: a plain unauthenticated
    // `/game/:code` request — including the negative-path test below —
    // gets redirected regardless of the dev-tools build flag.
    authorized({ auth, request }) {
      if (auth?.user) return true;
      const devToolsOn = process.env.NEXT_PUBLIC_ENABLE_DEV_TOOLS === "true";
      return devToolsOn && request.nextUrl.searchParams.has("profileId");
    },
  },
  pages: {
    signIn: "/",
  },
  session: {
    strategy: "jwt",
    maxAge: PROOF_LIFETIME_SECONDS["player-session"],
  },
});
