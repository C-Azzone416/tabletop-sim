import { test, expect } from "@playwright/test";
import {
  seedGame,
  seedSoloCutLegalGame,
  cleanupGame,
  gameUrl,
} from "./helpers";

// ── Test: Solo cut — safe outcome ──────────────────────────────────────────
//
// Picking one wire picks every wire it covers (#265). /dev/seed-solo-cut-legal
// deterministically reassigns all 4 copies of one value to Dev server-side
// (mission 1 splits each value's 4 copies across 4 players, so a random
// /dev/seed deal gives this by chance with <1% probability), replacing the
// old 5-attempt retry+skip loop that mostly skipped instead of exercising
// the scenario.

test("solo cut on one of four matching wires cuts all four", async ({
  page,
}) => {
  const seed = await seedSoloCutLegalGame(1);
  await page.goto(gameUrl(seed));
  await expect(page.getByText("Your turn — choose an action")).toBeVisible({
    timeout: 10_000,
  });

  try {
    // No [data-wire-status="hidden"] in the selector itself: Playwright
    // locators re-evaluate their selector on every action, so a status
    // baked into the query would stop matching wireA/wireB the instant the
    // solo cut flips them to "cut" below, breaking the toBeDisabled/
    // data-wire-status assertions after that point (status here is only a
    // startup sanity check, done via a fresh query, not embedded in the
    // Locator we keep using).
    const rack = page.locator('[data-testid="player-rack"]').first();
    const matchingWires = rack
      .locator('button[data-wire-position]')
      .filter({ hasText: new RegExp(`^${seed.soloCutValue}$`) });
    await expect(matchingWires).toHaveCount(4, { timeout: 10_000 });
    await expect(
      rack.locator('button[data-wire-position][data-wire-status="hidden"]').filter({ hasText: new RegExp(`^${seed.soloCutValue}$`) }),
    ).toHaveCount(4);

    await page.getByRole("button", { name: "Solo Cut" }).click();
    await matchingWires.nth(1).click();
    for (const wire of await matchingWires.all()) await expect(wire).toHaveAttribute("aria-pressed", "true");

    const confirmBtn = page.getByRole("button", { name: "Confirm Solo Cut" });
    await expect(confirmBtn).toBeEnabled({ timeout: 5_000 });
    await confirmBtn.click();

    await expect(page.getByText("Wire cut successfully!")).toBeVisible({
      timeout: 10_000,
    });

    // Cut wires render disabled (Wire.tsx: disabled={!onSelect || isCut})
    // and expose data-wire-status="cut".
    for (const wire of await matchingWires.all()) {
      await expect(wire).toHaveAttribute("data-wire-status", "cut", { timeout: 5_000 });
      await expect(wire).toBeDisabled();
    }
  } finally {
    await cleanupGame(seed.joinCode);
  }
});

// ── Test: Solo cut — validation shows live for everyone (#254) ─────────────
//
// A solo cut used to send only the turn result, so the "Validated" list
// stayed stale until a reload or the next dual cut.

test("Given two players at the table, When one solo cuts a number, Then both see it validated without a reload", async ({
  page,
  browser,
}) => {
  const seed = await seedSoloCutLegalGame(1);
  const other = seed.players.find((p) => p.profileId !== seed.profileId)!;
  const otherContext = await browser.newContext();
  const otherPage = await otherContext.newPage();

  try {
    await page.goto(gameUrl(seed));
    await otherPage.goto(gameUrl({ ...seed, profileId: other.profileId, playerName: other.name }));
    const slots = [page, otherPage].map((p) => p.getByTitle(`blue ${seed.soloCutValue}`, { exact: true }));
    for (const slot of slots) await expect(slot).toHaveClass(/bg-game-table/, { timeout: 10_000 });

    const matching = page
      .locator('[data-testid="player-rack"]')
      .first()
      .locator("button[data-wire-position]")
      .filter({ hasText: new RegExp(`^${seed.soloCutValue}$`) });
    await page.getByRole("button", { name: "Solo Cut" }).click();
    await matching.nth(0).click();
    await page.getByRole("button", { name: "Confirm Solo Cut" }).click();

    for (const slot of slots) await expect(slot).toHaveClass(/bg-p4/, { timeout: 5_000 });
  } finally {
    await otherContext.close();
    await cleanupGame(seed.joinCode);
  }
});

// ── Test: Solo cut — refused while someone else holds more (#150) ─────────
//
// The screen can't see other hands, so only the server can refuse this.

test("Given someone else holds more of a number, When it is solo cut, Then the refusal is shown and the turn is kept", async ({
  page,
}) => {
  const seed = await seedGame(1);
  try {
    await page.goto(gameUrl(seed));
    const own = page.locator('[data-testid="player-rack"]').first().locator("button[data-wire-position]");
    await expect(own).toHaveCount(6, { timeout: 10_000 });
    // Six wires can't be all four of every number on the rack.
    const values = await own.evaluateAll((wires) => wires.map((w) => w.getAttribute("data-wire-value")));
    const index = values.findIndex((v) => values.filter((other) => other === v).length < 4);

    await page.getByRole("button", { name: "Solo Cut" }).click();
    await own.nth(index).click();
    await page.getByRole("button", { name: "Confirm Solo Cut" }).click();

    await expect(page.getByRole("alert").filter({ hasText: "You must hold all remaining uncut wires of that number" })).toBeVisible();
    await expect(page.getByText("Your turn — choose an action")).toBeVisible();
    await expect(page.locator('button[data-wire-status="cut"]')).toHaveCount(0);
  } finally {
    await cleanupGame(seed.joinCode);
  }
});
