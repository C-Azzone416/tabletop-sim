import { test, expect } from "@playwright/test";
import { seedGame, cleanupGame, gameUrl } from "./helpers";

// #554 — with three players the captain (Dev) has two stands, sorted
// separately, and the others one each. Every stand must fit, and the captain's
// must stay apart, on a laptop and on the narrowest supported phone.
for (const [device, viewport] of [
  ["laptop", { width: 1280, height: 800 }],
  ["phone", { width: 360, height: 740 }],
] as const) {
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
