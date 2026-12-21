/**
 * Private-network / SSRF / DNS-rebinding guard for remote project MCP transports.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { McpPrivateNetworkPolicy } from '../types.js';

export type HostResolver = (hostname: string) => Promise<string[]>;

export class McpPrivateNetworkError extends Error {
  override readonly name = 'McpPrivateNetworkError';
  readonly code = 'MCP_PRIVATE_NETWORK_BLOCKED' as const;

  constructor(message = 'Connections to private or local network addresses are blocked for this MCP server.') {
    super(message);
  }
}

const resolveWithDns: HostResolver = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/** `[::1]` -> `::1`; URL.hostname retains brackets for IPv6 literals. */
export function stripHostBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/**
 * Classifies an IP literal: `'loopback'`, `'private'` (RFC 1918 / ULA / link-local / CGNAT /
 * unspecified / multicast), or `false` for public addresses. IPv6 forms embedding an IPv4 address
 * (mapped `::ffff:0:0/96`, compatible `::/96`, NAT64 `64:ff9b::/96`) are classified by the
 * embedded IPv4 address.
 */
export function isPrivateAddress(address: string): 'loopback' | 'private' | false {
  const ip = stripHostBrackets(address).toLowerCase();
  const version = isIP(ip);
  if (version === 4) return classifyIpv4(ip);
  return version === 6 ? classifyIpv6(expandIpv6(ip)) : false;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = stripHostBrackets(hostname).toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  return isIP(host) !== 0 && isPrivateAddress(host) === 'loopback';
}

/**
 * Project `.mcp.json` policy:
 * - If the initial URL is loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`), allow ONLY
 *   that exact origin (and require DNS to resolve solely to loopback addresses).
 * - Otherwise deny all loopback, private, link-local, CGNAT, unspecified, and multicast targets.
 */
export function resolveProjectPrivateNetworkPolicy(url: string | URL): McpPrivateNetworkPolicy {
  const parsed = url instanceof URL ? url : new URL(url);
  return isLoopbackHost(parsed.hostname)
    ? { mode: 'deny', allowedLoopbackOrigin: parsed.origin }
    : { mode: 'deny' };
}

/**
 * Validates that `url` uses `http:` or `https:` without embedded credentials, and satisfies
 * `policy` (including DNS resolution and IPv4/IPv6 CIDR + mapped/NAT64 checks).
 */
export async function assertMcpUrlAllowed(
  url: string | URL,
  policy?: McpPrivateNetworkPolicy,
  resolveHost: HostResolver = resolveWithDns,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = url instanceof URL ? url : new URL(url);
  } catch {
    throw new TypeError('MCP URL must be HTTP or HTTPS.');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw new TypeError('MCP URL must be HTTP or HTTPS without embedded credentials.');
  }
  if (policy?.mode !== 'deny') return parsed;

  const host = stripHostBrackets(parsed.hostname);
  const loopbackHost = isLoopbackHost(host);
  const allowedExactLoopback =
    policy.allowedLoopbackOrigin !== undefined && parsed.origin === policy.allowedLoopbackOrigin;

  if (loopbackHost && !allowedExactLoopback) {
    throw new McpPrivateNetworkError();
  }

  let addresses: string[];
  if (isIP(host) !== 0) {
    addresses = [host];
  } else {
    try {
      addresses = await resolveHost(host);
    } catch (error) {
      throw new McpPrivateNetworkError(
        `DNS resolution failed for MCP server host (${error instanceof Error ? error.name : 'error'}).`,
      );
    }
  }
  if (addresses.length === 0) {
    throw new McpPrivateNetworkError('MCP server host resolved to no addresses.');
  }

  if (allowedExactLoopback) {
    if (addresses.some((address) => isPrivateAddress(address) !== 'loopback')) {
      throw new McpPrivateNetworkError(
        'Loopback MCP server host must resolve exclusively to loopback addresses.',
      );
    }
    return parsed;
  }

  if (addresses.some((address) => isPrivateAddress(address) !== false)) {
    throw new McpPrivateNetworkError();
  }
  return parsed;
}

const IPV6_NON_PUBLIC_PREFIXES: ReadonlyArray<readonly [number, number]> = [
  [0xfc00, 0xfe00], // ULA fc00::/7
  [0xfe80, 0xffc0], // link-local fe80::/10
  [0xfec0, 0xffc0], // site-local fec0::/10
  [0xff00, 0xff00], // multicast ff00::/8
];

function classifyIpv6(h: readonly number[]): 'loopback' | 'private' | false {
  const last = h[7] ?? 0;
  if (h.slice(0, 7).every((hextet) => hextet === 0) && last <= 1) {
    return last === 1 ? 'loopback' : 'private';
  }
  const embedded = embeddedIpv4(h);
  if (embedded) return classifyIpv4(embedded);
  const first = h[0] ?? 0;
  return IPV6_NON_PUBLIC_PREFIXES.some(([value, mask]) => (first & mask) === value)
    ? 'private'
    : false;
}

function embeddedIpv4(h: readonly number[]): string | undefined {
  const zero = (from: number, to: number) => h.slice(from, to).every((hextet) => hextet === 0);
  const mappedOrCompatible = zero(0, 5) && (h[5] === 0xffff || h[5] === 0);
  const nat64 = h[0] === 0x64 && h[1] === 0xff9b && zero(2, 6);
  if (!mappedOrCompatible && !nat64) return undefined;
  const [high = 0, low = 0] = [h[6], h[7]];
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

function expandIpv6(ip: string): number[] {
  let text = ip.split('%')[0] ?? ip;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const parse = (part: string) =>
    part ? part.split(':').map((hex) => Number.parseInt(hex, 16)) : [];
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  return [...left, ...Array<number>(Math.max(0, 8 - left.length - right.length)).fill(0), ...right];
}

const IPV4_RANGES: ReadonlyArray<readonly [string, number, 'loopback' | 'private']> = [
  ['127.0.0.0', 8, 'loopback'],
  ['0.0.0.0', 8, 'private'],
  ['10.0.0.0', 8, 'private'],
  ['100.64.0.0', 10, 'private'],
  ['169.254.0.0', 16, 'private'],
  ['172.16.0.0', 12, 'private'],
  ['192.168.0.0', 16, 'private'],
  ['224.0.0.0', 3, 'private'],
];

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((value, octet) => (value << 8) + Number(octet), 0) >>> 0;
}

function classifyIpv4(ip: string): 'loopback' | 'private' | false {
  const address = ipv4ToInt(ip);
  for (const [network, prefix, kind] of IPV4_RANGES) {
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    if ((address & mask) >>> 0 === ipv4ToInt(network)) return kind;
  }
  return false;
}
