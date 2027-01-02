import { test, expect } from "@playwright/test";
import { seedGame, cleanupGame, gameUrl, findDualCutOpportunity } from "./helpers";

// #554 — with three players the captain (Dev) has two stands, sorted
// separately, and the others one each. Every stand must fit, and the captain's
// must stay apart, on a laptop and on the narrowest supported phone.
const devices = [
  ["laptop", { width: 1280, height: 800 }],
  ["phone", { width: 360, height: 740 }],
] as const;

for (const [device, viewport] of devices) {
  for (const fastForward of [false, true]) {
    const screen = fastForward ? "board" : "setup screen";
    test(`Given three players on a ${device}, When the ${screen} opens, Then the captain has two separate sorted stands and every hand fits`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const seed = await seedGame(5, { players: 3, fastForward });
      try {
        await page.goto(gameUrl(seed));
        const racks = page.getByTestId("player-rack");
        await expect(racks).toHaveCount(3, { timeout: 10_000 });

        const captain = racks.filter({ has: page.getByText("Stand 2") });
        await expect(captain).toHaveCount(1);
        await expect(captain.getByText("Stand 1")).toBeVisible();
        const own = captain.getByTestId("rack-stand");
        await expect(own).toHaveCount(2);
        const [first, second] = [(await own.nth(0).boundingBox())!, (await own.nth(1).boundingBox())!];
        expect(second.y).toBeGreaterThan(first.y + first.height);

        // The captain's two stands, then the other players' single ones.
        const others = racks.filter({ hasNot: page.getByText("Stand 2") });
        await expect(others).toHaveCount(2);
        for (const [stand, count, isOwn] of [
          [own.nth(0), 13, true], [own.nth(1), 12, true], [others.nth(0), 13, false], [others.nth(1), 12, false],
        ] as const) {
          const wires = stand.locator("button[data-wire-position]");
          await expect(wires).toHaveCount(count);
          for (const wire of await wires.all()) {
            const box = (await wire.boundingBox())!;
            expect(box.width).toBeGreaterThanOrEqual(44);
            expect(box.height).toBeGreaterThanOrEqual(44);
            expect(box.x).toBeGreaterThanOrEqual(0);
            expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
          }
          const values = (await wires.evaluateAll((all) => all.map((w) => w.getAttribute("data-wire-value"))))
            .filter((value) => value !== null).map(Number);
          // Before any tokens are placed, only your own hand shows values.
          expect(values).toHaveLength(isOwn || fastForward ? count : 0);
          expect(values).toEqual([...values].sort((a, b) => a - b));
        }
      } finally {
        await cleanupGame(seed.joinCode);
      }
    });
  }
}

// The captain can have 25 wires to pick from. They all show at once, except on
// a screen as short as a phone on its side, where the list scrolls.
const sideways = ["phone on its side", { width: 740, height: 360 }] as const;
for (const [device, viewport] of [...devices, sideways]) {
  test(`Given the captain's guess was right on a ${device}, When they pick their matching wire, Then the popup fits the screen and every wire can be reached`, async ({ page, browser }) => {
    await page.setViewportSize(viewport);
    const seed = await seedGame(5, { players: 3 });
    const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
    try {
      const [alice, bob] = await Promise.all(["Alice", "Bob"].map(async (name, i) => {
        const { profileId } = seed.players.find((p) => p.name === name)!;
        const own = await contexts[i].newPage();
        await own.goto(gameUrl({ ...seed, profileId, playerName: name }));
        await expect(own.getByTestId("player-rack")).toHaveCount(3, { timeout: 10_000 });
        return own;
      }));
      await page.goto(gameUrl(seed));
      await expect(page.getByText("Your turn — choose an action")).toBeVisible({ timeout: 10_000 });
      // Every value is dealt four times and the captain holds half the wires.
      const cut = (await findDualCutOpportunity(page, ["Alice", "Bob"]))!;
      await page.getByRole("button", { name: "Dual Cut" }).click();
      await cut.targetWire.click();
      await page.getByPlaceholder("Enter value…").fill(cut.value);
      await page.getByRole("button", { name: "Propose Cut" }).click();
      await (cut.targetPlayerName === "Alice" ? alice : bob).getByRole("button", { name: "Yes" }).click();

      await expect(page.getByText("Correct Guess!")).toBeInViewport({ ratio: 1 });
      const choices = page.getByRole("button", { name: /^Stand [12], wire #\d+$/ });
      await expect(choices).toHaveCount(25);
      for (const choice of await choices.all()) {
        if (device === sideways[0]) await choice.scrollIntoViewIfNeeded();
        await expect(choice).toBeInViewport({ ratio: 1 });
      }
      await expect(page.getByText("Correct Guess!")).toBeInViewport({ ratio: 1 });

      const [stand, number] = cut.ownWireRackPosition > 13 ? [2, cut.ownWireRackPosition - 13] : [1, cut.ownWireRackPosition];
      await page.getByRole("button", { name: `Stand ${stand}, wire #${number}`, exact: true }).click();
      await expect(page.getByText("Wire cut successfully!")).toBeVisible({ timeout: 10_000 });
      await expect(cut.ownWire).toHaveAttribute("data-wire-status", "cut");
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
      await cleanupGame(seed.joinCode);
    }
  });
}
