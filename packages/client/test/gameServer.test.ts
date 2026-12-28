import { afterEach, describe, expect, it, vi } from "vitest";
import { gameServerUrl } from "../app/lib/gameServer";

describe("gameServerUrl — where sign-in details may be sent", () => {
  afterEach(() => vi.unstubAllEnvs());

  const at = (url: string, hosted: boolean) => {
    vi.stubEnv("NEXT_PUBLIC_SERVER_URL", url);
    vi.stubEnv("VERCEL", hosted ? "1" : "");
    return gameServerUrl();
  };

  it.each([
    ["https://games.example", true, "https://games.example"],
    ["https://games.example/", false, "https://games.example"],
    ["http://localhost:3001", false, "http://localhost:3001"],
    ["http://127.0.0.1:3001", false, "http://127.0.0.1:3001"],
    ["", false, "http://localhost:3001"],
  ])("allows %j (hosted: %s)", (url, hosted, expected) => {
    expect(at(url, hosted)).toBe(expected);
  });

  it.each([
    ["", true],
    ["http://games.example", true],
    ["http://games.example", false],
    ["http://localhost:3001", true],
    ["http://localhost.games.example", false],
    ["https://someone@games.example", true],
    ["ftp://games.example", false],
    ["games.example", false],
  ])("refuses %j (hosted: %s)", (url, hosted) => {
    expect(at(url, hosted)).toBeNull();
  });
});
