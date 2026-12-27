import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { FlipLeaveConfirm } from "../../app/components/flip/FlipLeaveConfirm";

describe("FlipLeaveConfirm", () => {
  it("allows a guest to leave when three players will remain", () => {
    render(<FlipLeaveConfirm seatedCount={4} isCaptain={false} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText(/play continues for everyone else/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Leave" })).toBeInTheDocument();
    // Not the heavier captain copy.
    expect(screen.queryByText(/close the room for everyone/i)).not.toBeInTheDocument();
  });

  it("warns a guest when leaving would close a three-player room", () => {
    const onConfirm = vi.fn();
    render(<FlipLeaveConfirm seatedCount={3} isCaptain={false} onConfirm={onConfirm} onCancel={vi.fn()} />);
    expect(screen.getByRole("alertdialog")).toHaveTextContent(/Flip needs at least 3 players/);
    expect(screen.getByText(/close the room for everyone/i)).toBeInTheDocument();
    expect(screen.queryByText(/play continues/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close the Room" }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("shows the heavier room-closes copy for the captain", () => {
    render(<FlipLeaveConfirm seatedCount={4} isCaptain={true} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText(/close the room for everyone/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close the Room" })).toBeInTheDocument();
  });

  it("calls onConfirm and onCancel from their respective buttons", () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<FlipLeaveConfirm seatedCount={4} isCaptain={false} onConfirm={onConfirm} onCancel={onCancel} />);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Leave" }));
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("renders as a modal alertdialog", () => {
    render(<FlipLeaveConfirm seatedCount={4} isCaptain={false} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });
});
