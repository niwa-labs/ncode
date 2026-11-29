import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { McpOAuthError } from './types.js';

export type DnsLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<{ readonly address: string; readonly family?: number }>>;

const DEFAULT_DNS_LOOKUP: DnsLookupFn = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results;
};

const MAX_REDIRECTS = 5;

function parseIpv4Octets(address: string): [number, number, number, number] | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) return undefined;
  const nums = parts.map((part) => {
    if (!/^\d{1,3}$/u.test(part)) return NaN;
    return Number(part);
  });
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return nums as [number, number, number, number];
}

function isPrivateIpv4(address: string): boolean {
  const octets = parseIpv4Octets(address);
  if (!octets) return true;
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // 224.0.0.0/3 (multicast + reserved)
  return false;
}

function expandIpv6(raw: string): number[] | undefined {
  const withoutZone = raw.split('%')[0] ?? raw;
  const lowered = withoutZone.toLowerCase();
  const hasDoubleColon = lowered.includes('::');
  if (hasDoubleColon && lowered.indexOf('::') !== lowered.lastIndexOf('::')) {
    return undefined;
  }

  const parseSegmentGroup = (group: string): number[] | undefined => {
    if (!group) return [];
    const tokens = group.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return undefined;
        const octets = parseIpv4Octets(token);
        if (!octets) return undefined;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(token)) return undefined;
        out.push(parseInt(token, 16));
      }
    }
    return out;
  };

  if (!hasDoubleColon) {
    const groups = parseSegmentGroup(lowered);
    return groups && groups.length === 8 ? groups : undefined;
  }

  const [leftRaw, rightRaw] = lowered.split('::');
  const left = parseSegmentGroup(leftRaw ?? '');
  const right = parseSegmentGroup(rightRaw ?? '');
  if (!left || !right || left.length + right.length > 8) return undefined;
  const fill = new Array<number>(8 - left.length - right.length).fill(0);
  return [...left, ...fill, ...right];
}

function isPrivateIpv6(address: string): boolean {
  const groups = expandIpv6(address);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // :: (unspecified) and ::1 (loopback)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0) {
    if (g7 === 0 || g7 === 1) return true;
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const ipv4 = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
    return isPrivateIpv4(ipv4);
  }
  // fc00::/7 (unique local)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local)
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (multicast)
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

/**
 * Returns true if `address` is a private, loopback, link-local, CGNAT, multicast,
 * unspecified, or unparseable IP address.
 */
export function isPrivateIpAddress(address: string): boolean {
  const trimmed = address.trim().replace(/^\[|\]$/gu, '');
  const withoutZone = trimmed.split('%')[0] ?? trimmed;
  const ipVersion = isIP(withoutZone);
  if (ipVersion === 4) return isPrivateIpv4(withoutZone);
  if (ipVersion === 6) return isPrivateIpv6(withoutZone);
  return true;
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.trim().replace(/\.$/u, '').toLowerCase();
  if (!normalized) return true;
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true;
  if (normalized.endsWith('.local')) return true;
  return false;
}

/**
 * Ensure the URL targets a public network address (never private/loopback/link-local).
 * Throws `McpOAuthError('MCP_OAUTH_PRIVATE_NETWORK_BLOCKED')` when blocked.
 */
export async function assertPublicOAuthUrl(
  urlInput: string | URL,
  lookup: DnsLookupFn = DEFAULT_DNS_LOOKUP,
): Promise<void> {
  let url: URL;
  try {
    url = urlInput instanceof URL ? urlInput : new URL(urlInput);
  } catch {
    throw new McpOAuthError('MCP_OAUTH_METADATA_INVALID', undefined, 400);
  }
  const rawHost = url.hostname.replace(/^\[|\]$/gu, '');
  if (isBlockedHostname(rawHost)) {
    throw new McpOAuthError('MCP_OAUTH_PRIVATE_NETWORK_BLOCKED', undefined, 403);
  }
  const literalVersion = isIP(rawHost.split('%')[0] ?? rawHost);
  if (literalVersion !== 0) {
    if (isPrivateIpAddress(rawHost)) {
      throw new McpOAuthError('MCP_OAUTH_PRIVATE_NETWORK_BLOCKED', undefined, 403);
    }
    return;
  }
  let addresses: ReadonlyArray<{ readonly address: string }>;
  try {
    addresses = await lookup(rawHost);
  } catch {
    // Let the underlying fetch report DNS failure normally (or treat empty as blocked).
    return;
  }
  if (addresses.length === 0) return;
  if (addresses.some((entry) => isPrivateIpAddress(entry.address))) {
    throw new McpOAuthError('MCP_OAUTH_PRIVATE_NETWORK_BLOCKED', undefined, 403);
  }
}

/**
 * Wrap `fetch` so every request and every HTTP redirect hop is verified against
 * private-network ranges before sending.
 */
export function createPrivateNetworkGuardedFetch(
  baseFetch: typeof fetch = globalThis.fetch,
  lookup: DnsLookupFn = DEFAULT_DNS_LOOKUP,
): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    let currentUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    let currentInit: RequestInit | undefined = init;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      await assertPublicOAuthUrl(currentUrl, lookup);
      const response = await baseFetch(currentUrl, {
        ...currentInit,
        redirect: 'manual',
      });
      if (
        response.status >= 300 &&
        response.status < 400 &&
        response.headers.has('location')
      ) {
        if (hop === MAX_REDIRECTS) {
          throw new McpOAuthError('MCP_OAUTH_DISCOVERY_FAILED', 'Too many redirects.', 502);
        }
        const location = response.headers.get('location')!;
        const nextUrl = new URL(location, currentUrl).toString();
        currentUrl = nextUrl;
        if (response.status === 303) {
          currentInit = { ...currentInit, method: 'GET', body: undefined };
        }
        continue;
      }
      return response;
    }
    throw new McpOAuthError('MCP_OAUTH_DISCOVERY_FAILED', 'Too many redirects.', 502);
  }) as typeof fetch;
}
