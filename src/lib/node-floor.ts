/**
 * The Node releases this CLI supports: the first of each line whose TLS
 * offers the post-quantum hybrid key exchange (X25519MLKEM768) by default,
 * which thickethq.com accepts. Node 22.20.0 and 24.5.0 were the first built
 * on OpenSSL 3.5; before them a request carries its token over a classical
 * key exchange (measured 2026-12-04: Node 20.20 negotiated plain X25519).
 * Mirrors `engines.node` in package.json, and a test keeps the two in step.
 */
export const NODE_ENGINES = "^22.20.0 || >=24.5.0";
export const NODE_FLOOR = "22.20 or newer, and on Node 24, 24.5 or newer";

export function nodeMeetsFloor(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major === 22) return minor >= 20;
  if (major === 24) return minor >= 5;
  return major >= 25;
}
