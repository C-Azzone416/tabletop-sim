// Fastify >= 5.12 treats a NUMERIC `trustProxy` as "fail closed": the hop
// count alone cannot validate the immediate peer, so the option now trusts
// nothing and `request.ip` becomes the socket peer (the load balancer),
// collapsing every caller behind it into ONE rate-limit key.
//
// Fastify <= 5.11 implemented `trustProxy: N` as exactly this predicate
// (`(addr, i) => i < N`, where i is the hop index counted inward from the
// socket peer, hop 0). Passing the predicate itself is accepted by every
// Fastify 5.x and keeps the pre-5.12 behaviour bit-for-bit: the socket peer
// plus N further hops are trusted, so with N = 1 `request.ip` is the
// rightmost X-Forwarded-For entry (or the socket peer when the header is
// absent). It is deliberately not broader than the old numeric option.
//
// Limitation preserved on purpose (not widened, not fixed here): like the
// old numeric option, the socket peer is trusted unconditionally. Narrowing
// that to the load balancer's address range needs deployment facts (the
// real proxy topology / source ranges) — see #264/#279.
export function trustProxyHops(hops: number): (address: string, hop: number) => boolean {
  return (_address: string, hop: number): boolean => hop < hops;
}

export const TRUST_PROXY_ONE_HOP = trustProxyHops(1);
