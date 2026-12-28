import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Home from "../app/page";

const mockPush = vi.fn();
const mockRefresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
}));

const mockSignIn = vi.fn();
const mockSignOut = vi.fn();
const mockUseSession = vi.fn();
vi.mock("next-auth/react", () => ({
  useSession: () => mockUseSession(),
  signIn: (...args: unknown[]) => mockSignIn(...args),
  signOut: (...args: unknown[]) => mockSignOut(...args),
}));

function setSession(user: { id: string; name: string } | null, status: string) {
  mockUseSession.mockReturnValue({
    data: user ? { user } : null,
    status,
  });
}

describe("Home (app/page.tsx)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("session loading state", () => {
    it("renders nothing while session status is loading", () => {
      setSession(null, "loading");
      const { container } = render(<Home />);
      expect(container).toBeEmptyDOMElement();
    });
  });

  describe("unauthenticated landing page", () => {
    beforeEach(() => {
      setSession(null, "unauthenticated");
    });

    it("shows the illustrated home page with a Join button, not the sign-in form", () => {
      render(<Home />);
      expect(screen.getByText("Tabletop Simulator")).toBeInTheDocument();
      expect(screen.getByTestId("game-room-scene")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Join" })).toBeInTheDocument();
      expect(screen.queryByPlaceholderText("Choose your name")).not.toBeInTheDocument();
    });

    it("expands the sign-in form when Join is clicked", () => {
      render(<Home />);
      fireEvent.click(screen.getByRole("button", { name: "Join" }));
      expect(screen.getByPlaceholderText("Choose your name")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Enter the Room" })).toBeInTheDocument();
    });

    it("disables the submit button until a name is entered", () => {
      render(<Home />);
      fireEvent.click(screen.getByRole("button", { name: "Join" }));
      const submit = screen.getByRole("button", { name: "Enter the Room" });
      expect(submit).toBeDisabled();

      fireEvent.change(screen.getByPlaceholderText("Choose your name"), {
        target: { value: "Alice" },
      });
      expect(submit).toBeDisabled();
      fireEvent.change(screen.getByPlaceholderText("Your passphrase"), {
        target: { value: "made-up" },
      });
      expect(submit).not.toBeDisabled();
    });

    it("signs in successfully and refreshes the router", async () => {
      mockSignIn.mockResolvedValue({ error: undefined });
      const user = userEvent.setup();
      render(<Home />);
      await user.click(screen.getByRole("button", { name: "Join" }));
      await user.type(screen.getByPlaceholderText("Choose your name"), "Alice");
      await user.type(screen.getByPlaceholderText("Your passphrase"), "made-up");
      await user.click(screen.getByRole("button", { name: "Enter the Room" }));

      expect(mockSignIn).toHaveBeenCalledWith("credentials", {
        name: "Alice",
        passphrase: "made-up",
        redirect: false,
      });
      expect(mockRefresh).toHaveBeenCalled();
      expect(screen.queryByText("Could not sign in. Check your invited name and passphrase, or try again shortly.")).not.toBeInTheDocument();
    });

    it("shows an error message when sign-in fails", async () => {
      mockSignIn.mockResolvedValue({ error: "CredentialsSignin" });
      const user = userEvent.setup();
      render(<Home />);
      await user.click(screen.getByRole("button", { name: "Join" }));
      await user.type(screen.getByPlaceholderText("Choose your name"), "Alice");
      await user.type(screen.getByPlaceholderText("Your passphrase"), "made-up");
      await user.click(screen.getByRole("button", { name: "Enter the Room" }));

      expect(
        await screen.findByText("Could not sign in. Check your invited name and passphrase, or try again shortly."),
      ).toBeInTheDocument();
      expect(mockRefresh).not.toHaveBeenCalled();
    });

    it("sends the name exactly as typed", async () => {
      mockSignIn.mockResolvedValue({ error: undefined });
      const user = userEvent.setup();
      render(<Home />);
      await user.click(screen.getByRole("button", { name: "Join" }));
      await user.type(screen.getByPlaceholderText("Choose your name"), " Alice ");
      await user.type(screen.getByPlaceholderText("Your passphrase"), "made-up");
      await user.click(screen.getByRole("button", { name: "Enter the Room" }));

      expect(mockSignIn).toHaveBeenCalledWith("credentials", {
        name: " Alice ",
        passphrase: "made-up",
        redirect: false,
      });
    });
  });

  describe("authenticated landing", () => {
    beforeEach(() => {
      setSession({ id: "profile-1", name: "Alice" }, "authenticated");
    });

    it("renders the landing with the player's name", () => {
      render(<Home />);
      expect(screen.getByText("Playing as")).toBeInTheDocument();
      expect(screen.getByText("Alice")).toBeInTheDocument();
    });

    // #425 — the illustrated shell used to be signed-out-only, so a live
    // session cookie (i.e. anyone who'd used the app before) never saw it.
    it("shows the same illustrated home page as the signed-out state", () => {
      render(<Home />);
      expect(screen.getByTestId("game-room-scene")).toBeInTheDocument();
    });

    // #425 — the unlabelled 1-8 mission strip read as a broken
    // player-count picker on a screen with no other context. Dropped from
    // the home screen entirely rather than labelled in place; #170's
    // mission-progress data and its own component/tests are untouched,
    // this just stops rendering it here.
    it("does not render the mission progress strip", () => {
      render(<Home />);
      expect(screen.queryByLabelText("Mission progress")).not.toBeInTheDocument();
      expect(screen.queryByTestId("mission-progress-1")).not.toBeInTheDocument();
    });

    it("signs out when Change name is clicked", () => {
      render(<Home />);
      fireEvent.click(screen.getByRole("button", { name: "Change name" }));
      expect(mockSignOut).toHaveBeenCalledWith({ callbackUrl: "/" });
    });

    it("routes to /play when Play is clicked (#318 cutover)", () => {
      render(<Home />);
      fireEvent.click(screen.getByRole("button", { name: "Play" }));
      expect(mockPush).toHaveBeenCalledWith("/play");
    });

    it("no longer offers inline create/join controls", () => {
      render(<Home />);
      expect(screen.queryByRole("button", { name: "Create New Game" })).not.toBeInTheDocument();
      expect(screen.queryByPlaceholderText("Enter code")).not.toBeInTheDocument();
    });
  });
});
