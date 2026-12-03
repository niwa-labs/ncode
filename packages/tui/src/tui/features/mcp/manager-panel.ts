import { Key, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth, wrapTextWithAnsi } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import { panelLayout } from '../../widgets/panel-frame.js';
import { isSshSession } from '../../platform/terminal-capabilities.js';
import type { TuiMcpAuthTarget, TuiMcpServer } from '../../../runtime/port.js';
import type { TuiMcpAuthEvent } from '../../../types/runtime-events.js';
import type { TuiTextClipboardWriter } from '../../../host/clipboard-text.js';
import type { TuiExternalTargetOpener } from '../../../host/open-external.js';
import {
  evaluateMcpAttemptStatus,
  evaluateMcpCompleteStatus,
  extractMcpOAuthErrorCode,
  formatMcpAuthStateDetail,
  formatMcpAuthStateLabel,
  formatMcpConfirmationLines,
  formatMcpManualRedirectRetryMessage,
  formatMcpOAuthError,
  formatMcpOAuthTarget,
  isMcpAuthDisconnectable,
  isSafeAuthorizationUrl,
  sameMcpOAuthTarget,
  type TuiMcpAuthCompleteResult,
  type TuiMcpAuthPanelConfirmation as TuiMcpAuthConfirmation,
  type TuiMcpAuthPanelStartResult as TuiMcpAuthStartResult,
  type TuiMcpAuthStartInput,
  type TuiMcpAuthTargetState,
} from './oauth-format.js';

const POLL_INTERVAL_MS = 2_000;

export interface TuiMcpManagerRuntime {
  listMcpServers(keyword?: string, sessionId?: string): Promise<TuiMcpServer[]>;
  listMcpAuthStates(options?: {
    readonly workspaceRoot?: string;
    readonly sessionId?: string;
  }): Promise<readonly TuiMcpAuthTargetState[]>;
  startMcpAuth(input: TuiMcpAuthStartInput): Promise<TuiMcpAuthStartResult>;
  cancelMcpAuth(attemptId: string): Promise<{ readonly cancelled: boolean }>;
  completeMcpAuth(attemptId: string, redirectUrl: string): Promise<TuiMcpAuthCompleteResult>;
  clearMcpAuth(target: TuiMcpAuthTarget): Promise<TuiMcpAuthTargetState>;
}

export interface TuiMcpManagerPanelOptions {
  readonly servers: readonly TuiMcpServer[];
  readonly authStates: readonly TuiMcpAuthTargetState[];
  readonly filter: string;
  readonly sessionId?: string;
  readonly workspaceRoot?: string;
  readonly runtime: TuiMcpManagerRuntime;
  readonly openExternalTarget?: TuiExternalTargetOpener;
  readonly writeClipboardText?: TuiTextClipboardWriter;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly maxRows?: number | (() => number);
  readonly requestRender: () => void;
  readonly onCancel: () => void;
}

type ManagerPhase = 'list' | 'busy' | 'confirm' | 'waiting';

interface McpManagerRow {
  readonly id: string;
  readonly group: 'Built-in' | 'User-configured' | 'Project · .mcp.json' | 'Local plugins' | 'Client session';
  readonly name: string;
  readonly transport: string;
  readonly statusLabel: string;
  readonly tone: 'neutral' | 'accent' | 'success' | 'warning' | 'error';
  readonly detail?: string;
  readonly authState?: TuiMcpAuthTargetState;
}

interface PendingConfirmContext {
  readonly target: TuiMcpAuthTarget;
  readonly forceReauth: boolean;
  readonly confirmation: TuiMcpAuthConfirmation;
}

interface PendingWaitingContext {
  readonly target: TuiMcpAuthTarget;
  readonly attemptId: string;
  readonly authorizationUrl: string;
  readonly redirectUrl: string;
  readonly manualMode: boolean;
}

export class TuiMcpManagerPanel implements Component, Focusable {
  readonly fullscreenViewport = true;
  readonly handlesViewportKeys = true;

  private _focused = false;
  private disposed = false;
  private phase: ManagerPhase = 'list';
  private servers: readonly TuiMcpServer[];
  private authStates: readonly TuiMcpAuthTargetState[];
  private rows: McpManagerRow[] = [];
  private selectedIndex = 0;
  private statusNotice: string | undefined;
  private statusTone: 'neutral' | 'success' | 'warning' | 'error' = 'neutral';
  private busyLabel = 'Working…';
  private confirmCtx: PendingConfirmContext | undefined;
  private waitingCtx: PendingWaitingContext | undefined;
  private pasteBuffer = '';
  private pollTimer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly options: TuiMcpManagerPanelOptions) {
    this.servers = options.servers;
    this.authStates = options.authStates;
    this.rebuildRows();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
  }

  get currentPhase(): ManagerPhase {
    return this.phase;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPolling();
  }

  handleAuthEvent(event: TuiMcpAuthEvent): void {
    if (this.disposed) return;
    if (event.type === 'mcp.auth_updated' || event.type === 'mcp.auth_required') {
      void this.pollAuthStates();
    }
  }

  handleInput(data: string): void {
    if (this.disposed) return;

    if (this.phase === 'busy') {
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c'))) {
        this.dispose();
        this.options.onCancel();
      }
      return;
    }

    if (this.phase === 'confirm') {
      this.handleConfirmInput(data);
      return;
    }

    if (this.phase === 'waiting') {
      this.handleWaitingInput(data);
      return;
    }

    this.handleListInput(data);
  }

  invalidate(): void {}

  render(width: number): string[] {
    const maxRows =
      typeof this.options.maxRows === 'function' ? this.options.maxRows() : this.options.maxRows;
    return this.renderViewport(width, maxRows);
  }

  renderViewport(width: number, height?: number): string[] {
    const footer = this.footerText();
    const layout = panelLayout(width, height, footer);
    const bodyWidth = Math.max(24, layout.contentWidth);
    const lines = this.renderBody(bodyWidth);
    const boundedHeight = Number.isFinite(layout.bodyHeight) ? Math.max(1, layout.bodyHeight) : undefined;
    const visible = boundedHeight === undefined ? lines : lines.slice(0, boundedHeight);
    const padCount =
      boundedHeight === undefined ? 0 : Math.max(0, boundedHeight - visible.length);
    const padded = [
      ...visible,
      ...Array.from({ length: padCount }, () => ''),
    ];
    const header = chalk.bold.hex(colors.signal)('MCP servers');
    const subtitleParts = [
      this.options.filter.trim()
        ? `Matching “${sanitizeTerminalText(this.options.filter.trim())}”`
        : 'Manage MCP servers and OAuth sign-in',
    ];
    const subtitle = paintMuted(truncateToWidth(subtitleParts.join(' · '), bodyWidth));
    const footerLine = paintMuted(truncateToWidth(footer, bodyWidth));
    return [header, subtitle, '', ...padded, '', footerLine].map((line) =>
      truncateToWidth(line, width),
    );
  }

  private handleListInput(data: string): void {
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c'))) {
      this.dispose();
      this.options.onCancel();
      return;
    }
    if (matchesKey(data, Key.up) || data === 'k') {
      if (this.rows.length > 0) {
        this.selectedIndex = (this.selectedIndex - 1 + this.rows.length) % this.rows.length;
        this.options.requestRender();
      }
      return;
    }
    if (matchesKey(data, Key.down) || data === 'j') {
      if (this.rows.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % this.rows.length;
        this.options.requestRender();
      }
      return;
    }
    if (matchesKey(data, Key.ctrl('r'))) {
      void this.refreshAll();
      return;
    }
    const selected = this.rows[this.selectedIndex];
    if (!selected) return;

    if (matchesKey(data, Key.enter)) {
      if (selected.authState) {
        void this.startAuthorization(selected.authState.target, false);
      } else {
        this.setNotice('This server does not use OAuth authorization.', 'neutral');
      }
      return;
    }
    if (data === 'r' || data === 'R') {
      if (selected.authState) {
        void this.startAuthorization(selected.authState.target, true);
      } else {
        this.setNotice('This server does not use OAuth authorization.', 'neutral');
      }
      return;
    }
    if (
      data === 'd' ||
      data === 'D' ||
      matchesKey(data, Key.delete) ||
      matchesKey(data, Key.backspace)
    ) {
      if (selected.authState && isMcpAuthDisconnectable(selected.authState.authState)) {
        void this.disconnectServer(selected.authState.target);
      } else {
        this.setNotice('No stored OAuth authorization to disconnect.', 'neutral');
      }
    }
  }

  private handleConfirmInput(data: string): void {
    const ctx = this.confirmCtx;
    if (!ctx) {
      this.phase = 'list';
      this.options.requestRender();
      return;
    }
    if (
      data === 'n' ||
      data === 'N' ||
      matchesKey(data, Key.escape) ||
      matchesKey(data, Key.ctrl('c'))
    ) {
      this.confirmCtx = undefined;
      this.phase = 'list';
      this.setNotice('Authorization cancelled.', 'neutral');
      return;
    }
    if (data === 'y' || data === 'Y' || matchesKey(data, Key.enter)) {
      this.confirmCtx = undefined;
      void this.startAuthorization(ctx.target, ctx.forceReauth, ctx.confirmation.confirmationToken);
    }
  }

  private handleWaitingInput(data: string): void {
    const ctx = this.waitingCtx;
    if (!ctx) {
      this.phase = 'list';
      this.options.requestRender();
      return;
    }
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c'))) {
      void this.cancelWaitingAttempt();
      return;
    }
    if (matchesKey(data, Key.tab)) {
      if (this.options.writeClipboardText) {
        void Promise.resolve(this.options.writeClipboardText(ctx.authorizationUrl))
          .then(() => {
            if (!this.disposed) this.setNotice('Authorization link copied to clipboard.', 'success');
          })
          .catch(() => {
            if (!this.disposed) this.setNotice('Could not copy link to clipboard.', 'warning');
          });
      }
      return;
    }
    if (matchesKey(data, Key.enter)) {
      const candidate = this.pasteBuffer.trim();
      if (candidate) {
        this.pasteBuffer = '';
        void this.submitManualRedirect(ctx.attemptId, candidate);
      }
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      if (this.pasteBuffer.length > 0) {
        this.pasteBuffer = this.pasteBuffer.slice(0, -1);
        this.options.requestRender();
      }
      return;
    }
    // Strip bracketed-paste control sequences and append printable input.
    const cleaned = data
      .replaceAll('\x1b[200~', '')
      .replaceAll('\x1b[201~', '')
      .replace(/[\r\n]/gu, '');
    if (cleaned.length > 0 && !cleaned.startsWith('\x1b')) {
      this.pasteBuffer += cleaned;
      this.options.requestRender();
    }
  }

  private async refreshAll(): Promise<void> {
    this.phase = 'busy';
    this.busyLabel = 'Refreshing MCP servers…';
    this.options.requestRender();
    try {
      const [servers, authStates] = await Promise.all([
        this.options.runtime.listMcpServers(
          this.options.filter.trim() || undefined,
          this.options.sessionId,
        ),
        this.options.runtime.listMcpAuthStates({
          ...(this.options.workspaceRoot ? { workspaceRoot: this.options.workspaceRoot } : {}),
          ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
        }),
      ]);
      if (this.disposed) return;
      this.servers = servers;
      this.authStates = authStates;
      this.rebuildRows();
      this.phase = 'list';
      this.setNotice('MCP status refreshed.', 'neutral');
    } catch (error) {
      if (this.disposed) return;
      this.phase = 'list';
      const code = extractMcpOAuthErrorCode(error);
      this.setNotice(
        code
          ? formatMcpOAuthError(code)
          : error instanceof Error
            ? error.message
            : 'Could not refresh MCP status.',
        'error',
      );
    }
  }

  private async startAuthorization(
    target: TuiMcpAuthTarget,
    forceReauth: boolean,
    confirmationToken?: string,
  ): Promise<void> {
    this.phase = 'busy';
    this.busyLabel = `Authorizing ${formatMcpOAuthTarget(target)}…`;
    this.statusNotice = undefined;
    this.options.requestRender();
    try {
      const result = await this.options.runtime.startMcpAuth({
        target,
        forceReauth,
        ...(confirmationToken ? { confirmationToken } : {}),
      });
      if (this.disposed) return;
      this.upsertAuthState(result.state);
      if (result.status === 'authorized') {
        this.phase = 'list';
        this.setNotice(`${formatMcpOAuthTarget(target)} is authorized.`, 'success');
        return;
      }
      if (result.status === 'confirm') {
        this.confirmCtx = {
          target,
          forceReauth,
          confirmation: result.confirmation,
        };
        this.phase = 'confirm';
        this.options.requestRender();
        return;
      }
      const manualMode = isSshSession(this.options.env ?? process.env);
      this.waitingCtx = {
        target,
        attemptId: result.attemptId,
        authorizationUrl: result.authorizationUrl,
        redirectUrl: result.redirectUrl,
        manualMode,
      };
      this.pasteBuffer = '';
      this.phase = 'waiting';
      this.startPolling();
      if (!manualMode && this.options.openExternalTarget && isSafeAuthorizationUrl(result.authorizationUrl)) {
        void this.options.openExternalTarget(result.authorizationUrl).catch(() => {
          if (!this.disposed) {
            this.setNotice('Open the authorization link above in your browser.', 'warning');
          }
        });
      }
      this.options.requestRender();
    } catch (error) {
      if (this.disposed) return;
      this.phase = 'list';
      const code = extractMcpOAuthErrorCode(error);
      this.setNotice(
        code
          ? formatMcpOAuthError(code)
          : error instanceof Error
            ? error.message
            : 'Authorization failed.',
        'error',
      );
    }
  }

  private async submitManualRedirect(attemptId: string, redirectUrl: string): Promise<void> {
    try {
      const result = await this.options.runtime.completeMcpAuth(attemptId, redirectUrl);
      if (this.disposed) return;
      this.upsertAuthState(result.state);
      const outcome = evaluateMcpCompleteStatus(result);
      if (outcome.status === 'authorized') {
        const label = this.waitingCtx ? formatMcpOAuthTarget(this.waitingCtx.target) : 'MCP server';
        this.stopPolling();
        this.waitingCtx = undefined;
        this.phase = 'list';
        this.setNotice(`${label} is authorized.`, 'success');
        return;
      }
      if (outcome.status === 'failed') {
        this.setNotice(formatMcpManualRedirectRetryMessage(outcome.errorCode), 'error');
        return;
      }
      if (outcome.status === 'incomplete') {
        this.stopPolling();
        this.waitingCtx = undefined;
        this.phase = 'list';
        this.setNotice('Authorization did not complete.', 'warning');
      }
    } catch (error) {
      if (this.disposed) return;
      const code = extractMcpOAuthErrorCode(error);
      this.setNotice(formatMcpManualRedirectRetryMessage(code), 'error');
    }
  }

  private async cancelWaitingAttempt(): Promise<void> {
    const ctx = this.waitingCtx;
    this.stopPolling();
    this.waitingCtx = undefined;
    this.pasteBuffer = '';
    this.phase = 'list';
    if (ctx) {
      await this.options.runtime.cancelMcpAuth(ctx.attemptId).catch(() => undefined);
    }
    if (!this.disposed) {
      this.setNotice('Authorization cancelled.', 'neutral');
    }
  }

  private async disconnectServer(target: TuiMcpAuthTarget): Promise<void> {
    this.phase = 'busy';
    this.busyLabel = `Disconnecting ${formatMcpOAuthTarget(target)}…`;
    this.options.requestRender();
    try {
      const state = await this.options.runtime.clearMcpAuth(target);
      if (this.disposed) return;
      this.upsertAuthState(state);
      this.phase = 'list';
      this.setNotice(`Disconnected ${formatMcpOAuthTarget(target)}.`, 'neutral');
    } catch (error) {
      if (this.disposed) return;
      this.phase = 'list';
      const code = extractMcpOAuthErrorCode(error);
      this.setNotice(
        code
          ? formatMcpOAuthError(code)
          : error instanceof Error
            ? error.message
            : 'Could not disconnect server.',
        'error',
      );
    }
  }

  private startPolling(): void {
    this.stopPolling();
    this.pollTimer = setInterval(() => {
      void this.pollAuthStates();
    }, POLL_INTERVAL_MS);
    this.pollTimer.unref?.();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private async pollAuthStates(): Promise<void> {
    if (this.disposed) return;
    try {
      const states = await this.options.runtime.listMcpAuthStates({
        ...(this.options.workspaceRoot ? { workspaceRoot: this.options.workspaceRoot } : {}),
        ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
      });
      if (this.disposed) return;
      this.authStates = states;
      this.rebuildRows();
      if (this.phase === 'waiting' && this.waitingCtx) {
        const match = states.find((item) =>
          sameMcpOAuthTarget(item.target, this.waitingCtx!.target),
        );
        if (match) {
          const outcome = evaluateMcpAttemptStatus(match, this.waitingCtx.attemptId);
          if (outcome.status === 'authorized') {
            const label = formatMcpOAuthTarget(this.waitingCtx.target);
            this.stopPolling();
            this.waitingCtx = undefined;
            this.phase = 'list';
            this.setNotice(`${label} is authorized.`, 'success');
            return;
          }
          if (outcome.status === 'failed') {
            this.stopPolling();
            this.waitingCtx = undefined;
            this.phase = 'list';
            this.setNotice(formatMcpOAuthError(outcome.errorCode), 'error');
            return;
          }
          if (outcome.status === 'incomplete') {
            this.stopPolling();
            this.waitingCtx = undefined;
            this.phase = 'list';
            this.setNotice('Authorization was cancelled or expired.', 'warning');
            return;
          }
        }
      }
      this.options.requestRender();
    } catch {
      // Transient poll failure; next tick retries.
    }
  }

  private upsertAuthState(updated: TuiMcpAuthTargetState): void {
    const next = [...this.authStates];
    const index = next.findIndex((item) => sameMcpOAuthTarget(item.target, updated.target));
    if (index >= 0) next[index] = updated;
    else next.push(updated);
    this.authStates = next;
    this.rebuildRows();
  }

  private rebuildRows(): void {
    const rows: McpManagerRow[] = [];
    const matchedAuth = new Set<number>();

    const findAuthState = (
      kind: TuiMcpAuthTarget['kind'],
      serverName: string,
    ): TuiMcpAuthTargetState | undefined => {
      const idx = this.authStates.findIndex(
        (item, index) =>
          !matchedAuth.has(index) &&
          item.target.kind === kind &&
          item.target.serverName === serverName,
      );
      if (idx < 0) return undefined;
      matchedAuth.add(idx);
      return this.authStates[idx];
    };

    for (const server of this.servers) {
      const group: McpManagerRow['group'] =
        server.sourceKind === 'builtin'
          ? 'Built-in'
          : server.sourceScope === 'project'
            ? 'Project · .mcp.json'
            : server.sourceScope === 'session'
              ? 'Client session'
              : 'User-configured';
      const authState =
        group === 'User-configured'
          ? findAuthState('user', server.name)
          : group === 'Project · .mcp.json'
            ? findAuthState('project', server.name)
            : undefined;
      const statusLabel = authState
        ? `${formatMcpAuthStateLabel(authState)} · ${server.transport ?? 'http'}`
        : `${server.status ?? (server.enabled ? 'configured' : 'disabled')} · ${server.transport ?? 'unknown'}`;
      const detail =
        (authState ? formatMcpAuthStateDetail(authState) : undefined) ??
        server.error ??
        server.description;
      rows.push({
        id: `${group}:${server.name}`,
        group,
        name: server.name,
        transport: server.transport ?? 'unknown',
        statusLabel,
        tone: toneForRow(server.status, authState),
        ...(detail ? { detail } : {}),
        ...(authState ? { authState } : {}),
      });
    }

    for (const [index, state] of this.authStates.entries()) {
      if (matchedAuth.has(index)) continue;
      const group: McpManagerRow['group'] =
        state.target.kind === 'plugin'
          ? 'Local plugins'
          : state.target.kind === 'project'
            ? 'Project · .mcp.json'
            : 'User-configured';
      const detail = formatMcpAuthStateDetail(state) ?? state.serverOrigin;
      rows.push({
        id: `auth:${index}:${formatMcpOAuthTarget(state.target)}`,
        group,
        name: formatMcpOAuthTarget(state.target),
        transport: 'http',
        statusLabel: formatMcpAuthStateLabel(state),
        tone: toneForRow(undefined, state),
        ...(detail ? { detail } : {}),
        authState: state,
      });
    }

    this.rows = rows;
    if (this.selectedIndex >= this.rows.length) {
      this.selectedIndex = Math.max(0, this.rows.length - 1);
    }
  }

  private renderBody(width: number): string[] {
    const lines: string[] = [];

    if (this.phase === 'busy') {
      lines.push(paintAccent(this.busyLabel));
      return lines;
    }

    if (this.phase === 'confirm' && this.confirmCtx) {
      lines.push(
        chalk.bold(
          colorize(
            `Confirm OAuth authorization for ${formatMcpOAuthTarget(this.confirmCtx.target)}`,
            'warning',
          ),
        ),
      );
      lines.push('');
      for (const item of formatMcpConfirmationLines(this.confirmCtx.confirmation)) {
        lines.push(...wrapTextWithAnsi(item, width));
      }
      lines.push('');
      lines.push(paintMuted('Press Y to open the authorization page, or N / Esc to cancel.'));
      return lines;
    }

    if (this.phase === 'waiting' && this.waitingCtx) {
      lines.push(
        chalk.bold(
          paintAccent(`Authorizing ${formatMcpOAuthTarget(this.waitingCtx.target)}…`),
        ),
      );
      lines.push('');
      lines.push(
        this.waitingCtx.manualMode
          ? 'Open this link in a browser, complete sign-in, then paste the final redirect URL below:'
          : 'Complete authorization in your browser (or paste the redirect URL below):',
      );
      lines.push('');
      lines.push(...wrapTextWithAnsi(paintAccent(this.waitingCtx.authorizationUrl), width));
      lines.push('');
      lines.push(
        `${paintMuted('Redirect URL:')} ${sanitizeTerminalText(this.pasteBuffer)}${paintAccent('▏')}`,
      );
      if (this.statusNotice) {
        lines.push('');
        lines.push(...wrapTextWithAnsi(colorize(this.statusNotice, this.statusTone), width));
      }
      return lines;
    }

    if (this.statusNotice) {
      lines.push(...wrapTextWithAnsi(colorize(this.statusNotice, this.statusTone), width));
      lines.push('');
    }

    if (this.rows.length === 0) {
      lines.push(paintMuted('No MCP servers configured.'));
      return lines;
    }

    let currentGroup: string | undefined;
    for (const [index, row] of this.rows.entries()) {
      if (row.group !== currentGroup) {
        if (currentGroup !== undefined) lines.push('');
        currentGroup = row.group;
        lines.push(chalk.bold(paintMuted(currentGroup)));
      }
      const selected = index === this.selectedIndex;
      const prefix = selected ? paintAccent('› ') : '  ';
      const label = selected ? chalk.bold(sanitizeTerminalText(row.name)) : sanitizeTerminalText(row.name);
      const status = colorize(row.statusLabel, row.tone);
      lines.push(truncateToWidth(`${prefix}${label}  ${status}`, width));
      if (row.detail) {
        lines.push(truncateToWidth(`    ${paintMuted(sanitizeTerminalText(row.detail))}`, width));
      }
    }

    return lines;
  }

  private footerText(): string {
    if (this.phase === 'confirm') return 'Y continue · N / Esc cancel';
    if (this.phase === 'waiting') return 'Tab copy link · paste redirect URL + Enter · Esc cancel';
    if (this.phase === 'busy') return 'Esc close';
    return '↑↓ select · Enter authorize · R reauthorize · D disconnect · Ctrl+R refresh · Esc close';
  }

  private setNotice(
    message: string,
    tone: 'neutral' | 'success' | 'warning' | 'error',
  ): void {
    this.statusNotice = message;
    this.statusTone = tone;
    this.options.requestRender();
  }
}

function toneForRow(
  serverStatus: string | undefined,
  authState: TuiMcpAuthTargetState | undefined,
): McpManagerRow['tone'] {
  if (authState) {
    switch (authState.authState) {
      case 'authorized':
      case 'not_required':
      case 'static':
        return 'success';
      case 'authorizing':
        return 'accent';
      case 'needs_auth':
      case 'needs_reauth':
        return 'warning';
      case 'failed':
        return 'error';
      default:
        return 'neutral';
    }
  }
  if (serverStatus === 'available') return 'success';
  if (serverStatus === 'error' || serverStatus === 'unavailable') return 'error';
  if (serverStatus === 'configured') return 'accent';
  return 'neutral';
}

function paintAccent(text: string): string {
  return chalk.hex(colors.signal)(text);
}

function paintMuted(text: string): string {
  return chalk.hex(colors.muted)(text);
}

function colorize(text: string, tone: 'neutral' | 'accent' | 'success' | 'warning' | 'error'): string {
  switch (tone) {
    case 'accent':
      return chalk.hex(colors.signal)(text);
    case 'success':
      return chalk.hex(colors.success)(text);
    case 'warning':
      return chalk.hex(colors.error)(text);
    case 'error':
      return chalk.hex(colors.error)(text);
    default:
      return chalk.hex(colors.muted)(text);
  }
}
