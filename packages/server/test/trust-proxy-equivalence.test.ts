import { describe, it, expect, afterEach } from "vitest";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { trustProxyHops, TRUST_PROXY_ONE_HOP } from "../src/trust-proxy.js";

// Equivalence suite for the `trustProxy: 1` -> predicate translation. The
// expected values below are the behaviour of Fastify 5.10.0 with the numeric
// option `trustProxy: 1`; this same file must pass unchanged on 5.10.0 and on
// >= 5.12 (where a numeric value fails closed). Loopback inject only.

let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

async function resolveIp(
  trustProxy: FastifyServerOptions["trustProxy"],
  peer: string,
  xff?: string | string[],
) {
  app = Fastify({ trustProxy });
  app.get("/ip", async (req) => ({ ip: req.ip, ips: req.ips }));
  const headers: Record<string, string | string[]> = {};
  if (xff !== undefined) headers["x-forwarded-for"] = xff;
  const res = await app.inject({ method: "GET", url: "/ip", remoteAddress: peer, headers });
  return res.json() as { ip: string; ips: string[] };
}

const PEER = "10.0.0.5";
const cases: Array<{ name: string; xff?: string | string[]; ip: string }> = [
  { name: "direct request, no X-Forwarded-For -> socket peer", ip: PEER },
  { name: "one proxy hop (single entry) -> that entry", xff: "203.0.113.42", ip: "203.0.113.42" },
  { name: "client-prepended leading value is not trusted (2 entries)", xff: "9.9.9.9, 203.0.113.42", ip: "203.0.113.42" },
  { name: "long spoofed chain (4 entries) -> rightmost only", xff: "1.1.1.1, 2.2.2.2, 3.3.3.3, 203.0.113.42", ip: "203.0.113.42" },
  { name: "header sent twice (joined) -> rightmost", xff: ["8.8.8.8", "203.0.113.42"], ip: "203.0.113.42" },
  { name: "direct client supplying its own XFF (peer trusted unconditionally, as before)", xff: "6.6.6.6", ip: "6.6.6.6" },
  { name: "IPv6 rightmost entry", xff: "9.9.9.9, 2001:db8::1", ip: "2001:db8::1" },
];

describe("trustProxy one-hop predicate (#264/#279 equivalence)", () => {
  for (const c of cases) {
    it(c.name, async () => {
      const r = await resolveIp(TRUST_PROXY_ONE_HOP, PEER, c.xff);
      expect(r.ip).toBe(c.ip);
    });
  }

  it("ips lists the socket peer first, then exactly one XFF hop (never the spoofed leading values)", async () => {
    const r = await resolveIp(TRUST_PROXY_ONE_HOP, PEER, "1.1.1.1, 2.2.2.2, 203.0.113.42");
    expect(r.ips).toEqual([PEER, "203.0.113.42"]);
  });

  it("hop counts are not widened: predicate is true for hop 0 and 1 hop only for N=1", () => {
    expect([0, 1, 2, 3].map((i) => TRUST_PROXY_ONE_HOP("10.0.0.5", i))).toEqual([true, false, false, false]);
    expect([0, 1, 2, 3].map((i) => trustProxyHops(2)("10.0.0.5", i))).toEqual([true, true, false, false]);
  });

  it("the key is stable under changes of the leading (client-controlled) entries and differs per proxy-appended entry", async () => {
    const a = await resolveIp(TRUST_PROXY_ONE_HOP, PEER, "9.9.9.9, 203.0.113.42");
    const b = await resolveIp(TRUST_PROXY_ONE_HOP, PEER, "1.1.1.1, 203.0.113.42");
    const c = await resolveIp(TRUST_PROXY_ONE_HOP, PEER, "9.9.9.9, 198.51.100.7");
    expect(a.ip).toBe(b.ip);
    expect(a.ip).not.toBe(c.ip);
  });
});
