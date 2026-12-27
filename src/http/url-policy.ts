import { BlockList, isIP } from 'node:net';

export class UrlPolicyError extends Error {
  override name = 'UrlPolicyError';
}

/** Addresses never contacted: loopback, private, link-local, CGNAT, multicast, reserved, documentation. */
const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['2001:db8::', 32], ['64:ff9b::', 96],
] as const) blocked.addSubnet(net, prefix, 'ipv6');

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped?.[1] !== undefined) return blocked.check(mapped[1], 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return blocked.check(address, 'ipv4');
}

/**
 * Validate a URL against the source's approved host list before any network access.
 * Only http(s), no credentials in URL, default ports only, host must be exactly approved.
 */
export function assertAllowedUrl(raw: string, approvedHosts: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlPolicyError(`invalid URL: ${raw}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new UrlPolicyError(`protocol not allowed: ${url.protocol}`);
  if (url.username !== '' || url.password !== '') throw new UrlPolicyError('credentials in URL are not allowed');
  if (url.port !== '') throw new UrlPolicyError(`non-default port not allowed: ${url.port}`);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0) throw new UrlPolicyError(`IP-literal hosts are not allowed: ${host}`);
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new UrlPolicyError(`local host not allowed: ${host}`);
  }
  if (!approvedHosts.includes(host)) throw new UrlPolicyError(`host not approved for this source: ${host}`);
  return url;
}

export type HostResolver = (hostname: string) => Promise<string[]>;

/** Re-resolve the host and refuse if any address is private (DNS rebinding / internal aliasing). */
export async function assertPublicResolution(hostname: string, resolve: HostResolver): Promise<void> {
  const addresses = await resolve(hostname);
  if (addresses.length === 0) throw new UrlPolicyError(`host did not resolve: ${hostname}`);
  for (const address of addresses) {
    if (isBlockedAddress(address)) throw new UrlPolicyError(`host ${hostname} resolves to blocked address ${address}`);
  }
}
