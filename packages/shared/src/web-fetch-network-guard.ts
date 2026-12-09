import dns from 'node:dns';
import net from 'node:net';

export type WebFetchNetworkClassification =
  | 'forwardable'
  | 'literal'
  | 'learned'
  | 'dns'
  | 'dns_notfound'
  | 'dns_error';

export interface WebFetchNetworkGuardOptions {
  isLearnedIntranetHost?: (hostname: string) => boolean;
  lookupTimeoutMs?: number;
  dnsCacheTtlMs?: number;
  lookupImpl?: (hostname: string) => Promise<string[]>;
  now?: () => number;
}

const DEFAULT_LOOKUP_TIMEOUT_MS = 300;
const DEFAULT_DNS_CACHE_TTL_MS = 60_000;

const PRIVATE_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.corp',
  '.home.arpa',
] as const;

const IPV4_MAPPED_DOTTED_RE = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/u;
const IPV4_MAPPED_HEX_RE = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u;
const EXPANDED_IPV4_MAPPED_PREFIX_RE = /^(?:0{1,4}:){5}ffff:/u;
const EXPANDED_IPV6_UNSPECIFIED_RE = /^(?:0{1,4}:){7}0{1,4}$/u;
const EXPANDED_IPV6_LOOPBACK_RE = /^(?:0{1,4}:){7}0{0,3}1$/u;
const IPV6_ULA_RE = /^f[cd][0-9a-f]{2}:/u;
const IPV6_LINK_LOCAL_RE = /^fe[89ab][0-9a-f]:/u;

export function isPrivateClassification(classification: WebFetchNetworkClassification): boolean {
  return (
    classification === 'literal' ||
    classification === 'learned' ||
    classification === 'dns'
  );
}

function isPrivateIpv4Octets(octets: readonly number[]): boolean {
  if (octets.length !== 4) return true;
  for (const octet of octets) {
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return true;
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  return false;
}

function isPrivateIpv4String(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return true;
    const value = Number.parseInt(part, 10);
    if (Number.isNaN(value) || value < 0 || value > 255) return true;
    octets.push(value);
  }
  return isPrivateIpv4Octets(octets);
}

export function isPrivateIp(ip: string): boolean {
  let normalized = ip.trim().toLowerCase();
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1);
  }
  const zoneIndex = normalized.indexOf('%');
  if (zoneIndex !== -1) {
    normalized = normalized.slice(0, zoneIndex);
  }
  if (!normalized) return true;

  if (EXPANDED_IPV4_MAPPED_PREFIX_RE.test(normalized)) {
    normalized = normalized.replace(EXPANDED_IPV4_MAPPED_PREFIX_RE, '::ffff:');
  }

  const dottedMapped = IPV4_MAPPED_DOTTED_RE.exec(normalized);
  if (dottedMapped?.[1]) {
    return isPrivateIpv4String(dottedMapped[1]);
  }

  const hexMapped = IPV4_MAPPED_HEX_RE.exec(normalized);
  if (hexMapped?.[1] && hexMapped[2]) {
    const hi = Number.parseInt(hexMapped[1], 16);
    const lo = Number.parseInt(hexMapped[2], 16);
    if (Number.isNaN(hi) || Number.isNaN(lo)) return true;
    return isPrivateIpv4Octets([
      (hi >>> 8) & 0xff,
      hi & 0xff,
      (lo >>> 8) & 0xff,
      lo & 0xff,
    ]);
  }

  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) {
    return isPrivateIpv4String(normalized);
  }
  if (ipVersion === 6) {
    if (
      normalized === '::' ||
      normalized === '::1' ||
      EXPANDED_IPV6_UNSPECIFIED_RE.test(normalized) ||
      EXPANDED_IPV6_LOOPBACK_RE.test(normalized)
    ) {
      return true;
    }
    if (IPV6_ULA_RE.test(normalized) || IPV6_LINK_LOCAL_RE.test(normalized)) {
      return true;
    }
    return false;
  }

  // Malformed / unrecognized IP fails closed.
  return true;
}

function defaultLookupImpl(hostname: string): Promise<string[]> {
  return dns.promises
    .lookup(hostname, { all: true, verbatim: true })
    .then((entries) => entries.map((entry) => entry.address));
}

interface DnsCacheEntry {
  readonly classification: WebFetchNetworkClassification;
  readonly expiresAtMs: number;
}

export class WebFetchNetworkGuard {
  private readonly isLearnedIntranetHost: ((hostname: string) => boolean) | undefined;
  private readonly lookupTimeoutMs: number;
  private readonly dnsCacheTtlMs: number;
  private readonly lookupImpl: (hostname: string) => Promise<string[]>;
  private readonly now: () => number;
  private readonly dnsCache = new Map<string, DnsCacheEntry>();

  constructor(options: WebFetchNetworkGuardOptions = {}) {
    this.isLearnedIntranetHost = options.isLearnedIntranetHost;
    this.lookupTimeoutMs = options.lookupTimeoutMs ?? DEFAULT_LOOKUP_TIMEOUT_MS;
    this.dnsCacheTtlMs = options.dnsCacheTtlMs ?? DEFAULT_DNS_CACHE_TTL_MS;
    this.lookupImpl = options.lookupImpl ?? defaultLookupImpl;
    this.now = options.now ?? (() => Date.now());
  }

  async classify(rawUrl: string): Promise<WebFetchNetworkClassification> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return 'literal';
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return 'literal';
    }
    if (url.username || url.password) {
      return 'literal';
    }

    let hostname = url.hostname.toLowerCase();
    if (hostname.startsWith('[') && hostname.endsWith(']')) {
      hostname = hostname.slice(1, -1);
    }
    if (hostname.endsWith('.')) {
      hostname = hostname.slice(0, -1);
    }
    if (!hostname || hostname.endsWith('.')) {
      return 'literal';
    }

    if (net.isIP(hostname) !== 0) {
      return isPrivateIp(hostname) ? 'literal' : 'forwardable';
    }

    if (
      hostname === 'localhost' ||
      PRIVATE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
      !hostname.includes('.')
    ) {
      return 'literal';
    }

    if (this.isLearnedIntranetHost?.(hostname)) {
      return 'learned';
    }

    return this.classifyByDns(hostname);
  }

  private async classifyByDns(hostname: string): Promise<WebFetchNetworkClassification> {
    if (this.dnsCacheTtlMs > 0) {
      const cached = this.dnsCache.get(hostname);
      if (cached && cached.expiresAtMs > this.now()) {
        return cached.classification;
      }
      if (cached) {
        this.dnsCache.delete(hostname);
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let addresses: string[];
    try {
      const lookupPromise = this.lookupImpl(hostname);
      if (this.lookupTimeoutMs > 0 && Number.isFinite(this.lookupTimeoutMs)) {
        // Attach a no-op rejection handler so a late DNS failure after timeout
        // never triggers an unhandledRejection.
        void lookupPromise.catch(() => undefined);
        addresses = await Promise.race([
          lookupPromise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              reject(new Error(`DNS lookup timed out after ${this.lookupTimeoutMs}ms`));
            }, this.lookupTimeoutMs);
            timer.unref?.();
          }),
        ]);
      } else {
        addresses = await lookupPromise;
      }
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code)
          : undefined;
      const message = error instanceof Error ? error.message : String(error);
      const classification: WebFetchNetworkClassification =
        code === 'ENOTFOUND' || code === 'ENODATA' || /\bENOTFOUND\b/u.test(message)
          ? 'dns_notfound'
          : 'dns_error';
      if (classification !== 'dns_error' && this.dnsCacheTtlMs > 0) {
        this.dnsCache.set(hostname, {
          classification,
          expiresAtMs: this.now() + this.dnsCacheTtlMs,
        });
      }
      return classification;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    const classification: WebFetchNetworkClassification =
      addresses.length === 0
        ? 'dns_notfound'
        : addresses.some((address) => isPrivateIp(address))
          ? 'dns'
          : 'forwardable';

    if (this.dnsCacheTtlMs > 0) {
      this.dnsCache.set(hostname, {
        classification,
        expiresAtMs: this.now() + this.dnsCacheTtlMs,
      });
    }
    return classification;
  }
}
