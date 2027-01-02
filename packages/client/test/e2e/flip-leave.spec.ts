import { test, expect } from "@playwright/test";
import { seedFlipGame, flipGameUrl } from "./flip-helpers";

// Keep the host and guest in separate browser contexts to exercise both
// sides of a departure with independent sessions.

test("a non-host leaving a four-player game gets a plain confirm, play continues, and the departed seat shows Left live for everyone else", async ({
  page,
  browser,
}) => {
  const seed = await seedFlipGame(4);
  const dev = seed.players[0]!;
  const alice = seed.players[1]!;

  // Dev (the captain) stays on the original page/context.
  await page.goto(flipGameUrl(seed, dev.name, dev.profileId));
  await expect(page.getByTestId("play-surface")).toBeVisible({ timeout: 10_000 });

  // Alice (non-host) connects on a genuinely independent context.
  const aliceContext = await browser.newContext();
  const alicePage = await aliceContext.newPage();
  await alicePage.goto(flipGameUrl(seed, alice.name, alice.profileId));
  await expect(alicePage.getByTestId("play-surface")).toBeVisible({ timeout: 10_000 });

  try {
    // Clicking Leave opens the confirm rather than leaving immediately.
    await alicePage.getByRole("button", { name: "Leave" }).click();
    await expect(alicePage.getByRole("alertdialog")).toBeVisible();
    await expect(alicePage.getByText(/play continues for everyone else/i)).toBeVisible();

    // Cancel backs out — the table must still be live on both pages after.
    await alicePage.getByRole("button", { name: "Cancel" }).click();
    await expect(alicePage.getByRole("alertdialog")).toHaveCount(0);
    await expect(alicePage.getByTestId("play-surface")).toBeVisible();

    // Now the real thing: confirm. The dialog's own button shares the
    // "Leave" label with the trigger — scope to the dialog.
    await alicePage.getByRole("button", { name: "Leave" }).click();
    await alicePage.getByRole("alertdialog").getByRole("button", { name: "Leave" }).click();

    // Alice's own page never hears its own broadcast — same pattern as
    // Wire's leave (wire-leave.spec.ts): it navigates away regardless of
    // /play's own auth gate for this dev-seeded (no real session) context.
    await expect(alicePage).not.toHaveURL(/\/game\//, { timeout: 10_000 });

    // Dev's page: no interstitial at all (play continues — this is the
    // whole point of #434 being lighter than #432), just the live seat
    // rail update naming Alice as departed.
    await expect(page.getByText("Mission Ended")).toHaveCount(0);
    await expect(page.getByText("Room Closed")).toHaveCount(0);
    const rail = page.getByTestId("seat-rail");
    await expect(rail).toContainText("Left", { timeout: 10_000 });
    await expect(rail).toContainText(alice.name);

    // Dev can still act — the table genuinely continues, nobody was moved.
    await expect(page.getByTestId("play-surface")).toBeVisible();
  } finally {
    await aliceContext.close();
  }
});

test("a guest sees the closure warning before leaving a three-player game", async ({ page, browser }) => {
  const seed = await seedFlipGame(3, "flip7-ready");
  const host = seed.players[0]!;
  const guest = seed.players[1]!;
  await page.goto(flipGameUrl(seed, host.name, host.profileId));
  await expect(page.getByTestId("play-surface")).toBeVisible({ timeout: 10_000 });

  const context = await browser.newContext();
  try {
    const guestPage = await context.newPage();
    await guestPage.goto(flipGameUrl(seed, guest.name, guest.profileId));
    const leave = guestPage.getByRole("button", { name: "Leave", exact: true });
    const dialog = guestPage.getByRole("alertdialog");
    await leave.click();
    await expect(dialog).toContainText("Flip needs at least 3 players.");
    await expect(dialog).toContainText("close the room for everyone");
    await expect(dialog).not.toContainText("Play continues");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("play-surface")).toBeVisible();

    await leave.click();
    await dialog.getByRole("button", { name: "Close the Room" }).click();
    await expect(guestPage).not.toHaveURL(/\/game\//, { timeout: 10_000 });
    await expect(page.getByRole("heading", { name: "Room Closed" })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText(/not enough players remain/i)).toBeVisible();
  } finally {
    await context.close();
  }
});
