import { expect, it, vi } from "vitest";
import { buildFlipGameState, flipCards } from "@tabletop/game-flip";
import { executeFlipAction } from "../src/ws/flip-actions.js";
import { gameAction, sql } from "../src/db/client.js";

// Keep the actual SQL accessors and replace only the connection provider.
const { connect, pool } = await vi.hoisted(async () => ({
  connect: vi.fn(),
  pool: new (await import("node:events")).EventEmitter(),
}));
vi.mock("pg", () => ({ Pool: class { connect = connect; on = pool.on.bind(pool); } }));

it("handles idle pool errors without logging driver details", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    pool.emit("error", new Error("private connection details"));
    expect(log).toHaveBeenCalledExactlyOnceWith("[db] idle connection lost");
  } finally {
    log.mockRestore();
  }
});

it("locks before reading and rolls back the state and first score if the second score fails", async () => {
  const state = buildFlipGameState({
    players: [{ id: "a", name: "A" }, { id: "b", name: "B" }],
    hands: { a: flipCards(["4"]), b: flipCards(["5"]) },
    statuses: { b: "frozen" },
    turnPlayerId: "a",
  });
  const calls: string[] = [];
  const release = vi.fn();
  const query = async (text: string, values: unknown[] = []) => {
    const statement = text.trim().replace(/\s+/g, " ");
    calls.push(statement);
    if (statement.includes("FOR UPDATE")) expect(values).toEqual(["g"]);
    if (statement.startsWith("INSERT INTO flip_round_scores") && values[2] === "b") {
      throw new Error("second score failed");
    }
    return { rows: [{ state }] };
  };
  connect.mockResolvedValueOnce({ query, release });
  await expect(executeFlipAction("g", "a", { kind: "freeze" })).rejects.toThrow("second score failed");
  expect(calls).toEqual([
    "BEGIN", expect.stringContaining("statement_timeout"),
    "SELECT id FROM games WHERE id = $1 FOR UPDATE",
    expect.stringContaining("SELECT state FROM flip_games"),
    expect.stringContaining("INSERT INTO flip_games"),
    expect.stringContaining("INSERT INTO flip_round_scores"),
    expect.stringContaining("INSERT INTO flip_round_scores"),
    "ROLLBACK",
  ]);
  expect(release).toHaveBeenCalledExactlyOnceWith(false);
});

it("uses different leases across rooms and discards a lease with a failed rollback", async () => {
  const first = { query: vi.fn(async (text: string) => {
    if (text === "ROLLBACK") throw new Error("connection lost");
    return { rows: [], command: text };
  }), release: vi.fn() };
  const second = { query: vi.fn(async (text: string) => ({ rows: [], command: text })), release: vi.fn() };
  connect.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const write = gameAction(async (id) => {
    await sql`UPDATE games SET status = ${"active"} WHERE id = ${id}`;
    if (id === "one") throw new Error("failed action");
  });
  const [a, b] = await Promise.allSettled([write("one"), write("two")]);
  expect(a).toMatchObject({ status: "rejected", reason: new Error("failed action") });
  expect(b.status).toBe("fulfilled");
  expect(first.query).toHaveBeenCalledWith("UPDATE games SET status = $1 WHERE id = $2", ["active", "one"]);
  expect(second.query).toHaveBeenCalledWith("UPDATE games SET status = $1 WHERE id = $2", ["active", "two"]);
  expect(first.release).toHaveBeenCalledExactlyOnceWith(true);
  expect(second.query).toHaveBeenLastCalledWith("COMMIT");
  expect(second.release).toHaveBeenCalledExactlyOnceWith(false);
});
