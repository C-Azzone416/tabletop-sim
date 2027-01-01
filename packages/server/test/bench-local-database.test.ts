import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const lean = path.resolve(__dirname, "../../../scripts/lean");

// Every address here is made up, and a refused one is never connected to.
const refused = [
  ["a remote host", "postgres://user:pw@db.example.com:55433/app"],
  ["a remote host with a local-looking user", "postgres://localhost:55433@db.example.com:55433/app"],
  ["a remote host with a local-looking database name", "postgres://user@db.example.com:55433/localhost:55433"],
  ["a host that only starts like a local one", "postgres://user@localhost.example.com:55433/app"],
  ["an option that changes the host", "postgres://user@localhost:55433/app?host=db.example.com"],
  ["an option that changes the port", "postgres://user@localhost:55433/app?port=5432"],
  ["the shared local port", "postgres://user@localhost:5432/app"],
  ["a port that is not written out", "postgres://user@localhost/app"],
  ["a space in front, which the driver reads differently", " postgres://user@localhost:55433/app"],
  ["a tab inside", "postgres://user@local\thost:55433/app"],
  ["something that is not an address", "localhost:55433"],
] as const;

const run = (command: string, args: string[], address: string) =>
  spawnSync(command, args, { encoding: "utf8", timeout: 10_000, env: { ...process.env, DATABASE_URL: address } });

describe("the speed scripts' database check", () => {
  it.each(refused)("refuses %s, without printing it", (_, address) => {
    const result = run("node", [path.join(lean, "check-local-database.mjs")], address);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("needs postgres://");
    expect(result.stderr).not.toContain(address);
  });

  it.each(["localhost", "127.0.0.1"])("accepts a disposable database on %s", (host) => {
    expect(run("node", [path.join(lean, "check-local-database.mjs")], `postgresql://user:pw@${host}:55433/app`).status).toBe(0);
  });

  it.each(["its own folder", "a linked folder"])("stops the server-start script, run from %s, before it does anything", (from) => {
    const temp = mkdtempSync(path.join(tmpdir(), "lean-link-"));
    try {
      const link = path.join(temp, "lean");
      symlinkSync(lean, link);
      const script = path.join(from === "a linked folder" ? link : lean, "bench-boot.sh");
      const result = run("bash", [script, "/no/such/checkout", "39412"], refused[1][1]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("needs postgres://");
      expect(result.stderr).not.toContain("/no/such/checkout");
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
