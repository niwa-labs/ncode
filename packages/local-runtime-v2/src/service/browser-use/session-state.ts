import { createHash } from 'node:crypto';

import type { LocalBrowserSkillSessionStore } from '@mavis/agent-tools/desktop';

import type {
  BrowserTurnContextCapability,
  BrowserTurnContextRecordInput,
  InAppBrowserSurfaceState,
  InAppBrowserTabSummary,
} from './contracts.js';

const MAX_TURN_CONTEXT_TABS = 12;
const MAX_TAB_TITLE_LENGTH = 120;
const MAX_TAB_URL_LENGTH = 300;
const VALID_TAB_OWNERS = new Set(['user', 'agent']);
const VALID_TAB_RETENTIONS = new Set(['temporary', 'carryover', 'deliverable']);
const VALID_TAB_SURFACE_KINDS = new Set(['web', 'miniapp']);

export class BrowserSkillSessionStore implements LocalBrowserSkillSessionStore {
  private readonly loadedContentDigests = new Map<string, string | undefined>();

  hasLoaded(sessionId: string, expectedContent?: string): boolean {
    return (
      this.loadedContentDigests.has(sessionId) &&
      (expectedContent === undefined ||
        this.loadedContentDigests.get(sessionId) === contentDigest(expectedContent))
    );
  }

  markLoaded(sessionId: string, content?: string): void {
    this.loadedContentDigests.set(
      sessionId,
      content === undefined ? undefined : contentDigest(content),
    );
  }

  clearSession(sessionId: string): void {
    this.loadedContentDigests.delete(sessionId);
  }

  clear(): void {
    this.loadedContentDigests.clear();
  }
}

function contentDigest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

interface StoredBrowserTurnContext {
  readonly turnId: string;
  readonly inAppBrowser: InAppBrowserSurfaceState;
}

export class BrowserTurnContextStore implements BrowserTurnContextCapability {
  private readonly records = new Map<string, StoredBrowserTurnContext>();

  record(input: BrowserTurnContextRecordInput): void {
    if (!input.sessionId.trim()) throw new TypeError('sessionId must be a non-empty string');
    if (!input.turnId.trim()) throw new TypeError('turnId must be a non-empty string');
    assertInAppBrowserSurfaceState(input.inAppBrowser);
    const limited = limitTurnContextTabs(input.inAppBrowser.tabs);
    const omitted = (limited?.omitted ?? 0) + normalizeOmittedCount(input.inAppBrowser.tabsOmitted);
    this.records.set(input.sessionId, {
      turnId: input.turnId,
      inAppBrowser: {
        visible: input.inAppBrowser.visible,
        selectedTab: input.inAppBrowser.selectedTab,
        ...(limited ? { tabs: limited.tabs } : {}),
        ...(omitted > 0 ? { tabsOmitted: omitted } : {}),
      },
    });
  }

  read(sessionId: string, turnId: string | undefined): InAppBrowserSurfaceState | undefined {
    if (!turnId) return undefined;
    const record = this.records.get(sessionId);
    if (!record || record.turnId !== turnId) return undefined;
    return { ...record.inAppBrowser };
  }

  clearSession(sessionId: string): void {
    this.records.delete(sessionId);
  }

  clear(): void {
    this.records.clear();
  }
}

function assertInAppBrowserSurfaceState(value: unknown): asserts value is InAppBrowserSurfaceState {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('inAppBrowser must be an object');
  }
  const state = value as Record<string, unknown>;
  if (typeof state.visible !== 'boolean') {
    throw new TypeError('inAppBrowser.visible must be a boolean');
  }
  if (typeof state.selectedTab !== 'boolean') {
    throw new TypeError('inAppBrowser.selectedTab must be a boolean');
  }
}

function limitTurnContextTabs(
  rawTabs: unknown,
): { readonly tabs: readonly InAppBrowserTabSummary[]; readonly omitted: number } | undefined {
  if (!Array.isArray(rawTabs)) return undefined;
  const list = rawTabs
    .map(normalizeTurnContextTab)
    .filter((tab): tab is InAppBrowserTabSummary => tab !== undefined);
  if (list.length <= MAX_TURN_CONTEXT_TABS) {
    return { tabs: list, omitted: 0 };
  }
  const current = list.find((tab) => tab.visible === true);
  const rest = list.filter((tab) => tab !== current);
  const keep = new Set(rest.slice(-(MAX_TURN_CONTEXT_TABS - (current ? 1 : 0))));
  if (current) keep.add(current);
  return {
    tabs: list.filter((tab) => keep.has(tab)),
    omitted: list.length - keep.size,
  };
}

function normalizeOmittedCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function normalizeTurnContextTab(raw: unknown): InAppBrowserTabSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const tabId = record.tabId;
  if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0) {
    return undefined;
  }
  const title = readBoundedString(record.title, MAX_TAB_TITLE_LENGTH);
  const url = readBoundedString(record.url, MAX_TAB_URL_LENGTH);
  const owner =
    typeof record.owner === 'string' && VALID_TAB_OWNERS.has(record.owner)
      ? (record.owner as 'user' | 'agent')
      : undefined;
  const retention =
    typeof record.retention === 'string' && VALID_TAB_RETENTIONS.has(record.retention)
      ? (record.retention as 'temporary' | 'carryover' | 'deliverable')
      : undefined;
  const surfaceKind =
    typeof record.surfaceKind === 'string' && VALID_TAB_SURFACE_KINDS.has(record.surfaceKind)
      ? (record.surfaceKind as 'web' | 'miniapp')
      : undefined;
  return {
    tabId,
    ...(title !== undefined ? { title } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(owner !== undefined ? { owner } : {}),
    ...(retention !== undefined ? { retention } : {}),
    ...(surfaceKind !== undefined ? { surfaceKind } : {}),
    ...(typeof record.visible === 'boolean' ? { visible: record.visible } : {}),
    ...(typeof record.asleep === 'boolean' ? { asleep: record.asleep } : {}),
  };
}

function readBoundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed;
}
