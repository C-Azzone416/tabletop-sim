import { test, expect } from "@playwright/test";
import { seedGame, cleanupGame, gameUrl } from "./helpers";

// #554 — with two players, each hand is two stands, sorted separately. Both
// must stay apart and fit on a laptop and on the narrowest supported phone.
for (const [device, viewport] of [
  ["laptop", { width: 1280, height: 800 }],
  ["phone", { width: 360, height: 740 }],
] as const) {
  for (const fastForward of [false, true]) {
    const screen = fastForward ? "board" : "setup screen";
    test(`Given two players on a ${device}, When the ${screen} opens, Then every hand is two separate sorted stands that fit`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const seed = await seedGame(5, { players: 2, fastForward });
      try {
        await page.goto(gameUrl(seed));
        const racks = page.getByTestId("player-rack");
        await expect(racks).toHaveCount(2, { timeout: 10_000 });

        let handsWithValues = 0;
        for (const rack of await racks.all()) {
          const stands = rack.getByTestId("rack-stand");
          await expect(stands).toHaveCount(2);
          await expect(rack.getByText("Stand 1")).toBeVisible();
          await expect(rack.getByText("Stand 2")).toBeVisible();
          const [first, second] = [(await stands.nth(0).boundingBox())!, (await stands.nth(1).boundingBox())!];
          expect(second.y).toBeGreaterThan(first.y + first.height);

          for (const [i, count] of [13, 12].entries()) {
            const wires = stands.nth(i).locator("button[data-wire-position]");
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
            expect(values).toEqual([...values].sort((a, b) => a - b));
            if (values.length === count) handsWithValues += 0.5;
          }
        }
        // Before any tokens are placed, only your own hand shows values.
        expect(handsWithValues).toBe(fastForward ? 2 : 1);
      } finally {
        await cleanupGame(seed.joinCode);
      }
    });
  }
}
