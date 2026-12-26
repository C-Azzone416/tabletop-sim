import { vi } from "vitest";

// Placeholder so db/client.ts does not throw. A localhost URL gets a real pg
// pool there, so it names port 1: an unmocked query is refused instead of
// reaching a Postgres on the default port.
process.env.DATABASE_URL = "postgresql://test:test@localhost:1/test";

// Mock the neon sql client globally — all db modules import from db/client.ts
vi.mock("@neondatabase/serverless", () => ({
  neon: () => {
    // Returns a tagged template function mock
    const sqlMock = vi.fn().mockResolvedValue([]);
    return sqlMock;
  },
}));
