import { describe, expect, it } from "vitest";
import { assertDisposableDatabaseUrl } from "./migration-db-url.js";

describe("assertDisposableDatabaseUrl", () => {
  it.each([
    "postgresql://postgres@localhost:55439/postgres",
    "postgresql://postgres:postgres@127.0.0.1:5432/tabletop_test",
    "postgresql://postgres@localhost/postgres?port=55439",
  ])("accepts %s", (url) => {
    expect(() => assertDisposableDatabaseUrl(url)).not.toThrow();
  });

  it.each([
    "postgresql://postgres@localhost/postgres",
    "postgresql://localhost/tabletop",
    "postgresql://postgres@localhost:0/postgres",
    "postgresql://postgres@localhost/postgres?port=5432&port=",
  ])("rejects %s, which names no usable port", (url) => {
    expect(() => assertDisposableDatabaseUrl(url)).toThrow(/port/);
  });

  it.each([
    "postgresql://postgres@db.example.com:5432/postgres",
    "postgresql://postgres@localhost:55439/postgres?host=db.example.com",
  ])("rejects %s, which is not local", (url) => {
    expect(() => assertDisposableDatabaseUrl(url)).toThrow(/local/);
  });
});
