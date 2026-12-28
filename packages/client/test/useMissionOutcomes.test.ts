import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { useMissionOutcomes } from "../app/hooks/useMissionOutcomes";

vi.mock("../app/lib/gameTicket", () => ({
  fetchGameTicket: async () => ({ kind: "ok", ticket: "made-up-ticket", profileId: "p1" }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useMissionOutcomes (#170)", () => {
  it("fetches outcomes for the given profile and keys them by mission", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        outcomes: [
          { profileId: "p1", mission: 1, outcome: "won", updatedAt: "2026-07-25T00:00:00Z" },
          { profileId: "p1", mission: 2, outcome: "lost", updatedAt: "2026-07-25T00:00:00Z" },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useMissionOutcomes("p1"));

    await waitFor(() => {
      expect(result.current).toEqual({ 1: "won", 2: "lost" });
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/profiles/p1/mission-outcomes"),
      expect.any(Object),
    );
  });

  it("does not fetch when profileId is empty", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    renderHook(() => useMissionOutcomes(""));

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stays empty (does not throw) when the fetch fails", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useMissionOutcomes("p1"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    expect(result.current).toEqual({});
  });

  it("stays empty when the response is not ok", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useMissionOutcomes("p1"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    expect(result.current).toEqual({});
  });

  // #222 — the route is own-profile-gated; the client sends a ticket for the
  // signed-in player and handles both failure shapes.
  describe("credentialed requests (#222)", () => {
    it("sends the ticket as a header, with no identity in the URL", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ outcomes: [] }),
      });
      vi.stubGlobal("fetch", fetchMock);

      renderHook(() => useMissionOutcomes("p1"));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalled();
      });
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).not.toContain("?");
      expect(init.headers.Authorization).toBe("Bearer made-up-ticket");
      expect(init.redirect).toBe("error");
    });

    it("reads nothing when another account is now signed in", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      renderHook(() => useMissionOutcomes("somebody-else"));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("stays empty (does not throw) on a 401 — credentials didn't resolve", async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401 });
      vi.stubGlobal("fetch", fetchMock);

      const { result } = renderHook(() => useMissionOutcomes("p1"));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalled();
      });
      expect(result.current).toEqual({});
    });

    it("stays empty (does not throw) on a 403 — credentials resolved to a different profile", async () => {
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 403 });
      vi.stubGlobal("fetch", fetchMock);

      const { result } = renderHook(() => useMissionOutcomes("p1"));

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalled();
      });
      expect(result.current).toEqual({});
    });
  });
});
