import { mcpAuthErrorCode } from '../../../application/mcp-auth.js';
import type { TuiProjectMcpPreview } from '../../../runtime/port.js';
import { Key, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { wrapTextWithAnsi } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';
import { panelLayout } from '../../widgets/panel-frame.js';

export type ProjectMcpPendingServer = TuiProjectMcpPreview['servers'][number] & {
  readonly entryDigest: string;
};

export interface TuiProjectMcpTrustPromptOptions {
  readonly projectPath: string;
  readonly configPath: string;
  readonly pendingServers: readonly ProjectMcpPendingServer[];
  readonly onTrust: (servers: readonly ProjectMcpPendingServer[]) => Promise<void>;
  readonly onSkip: () => void;
  readonly requestRender: () => void;
  readonly maxRows: () => number;
}

const CHOICES = [
  { key: 'trust', label: 'Trust & remember', hint: 'Approve all listed servers for this configuration' },
  { key: 'skip', label: 'Skip for now', hint: 'Leave them disabled (review later via /mcp)' },
] as const;

/**
 * Proactive startup modal shown ONLY when the active workspace has pending
 * `.mcp.json` servers (first encounter or after the file changed).
 */
export class TuiProjectMcpTrustPrompt implements Component, Focusable {
  readonly fullscreenViewport = true;
  readonly capturesViewportInput = true;
  focused = false;
  private selectedIndex = 0;
  private busy = false;
  private error: string | undefined;
  private disposed = false;

  constructor(private readonly options: TuiProjectMcpTrustPromptOptions) {}

  handleInput(data: string): void {
    if (this.disposed || this.busy) return;
    if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl('c')) || data === 'n' || data === 'N') {
      this.options.onSkip();
      return;
    }
    if (data === 'y' || data === 'Y') {
      void this.confirmTrust();
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
      this.options.requestRender();
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.selectedIndex = Math.min(CHOICES.length - 1, this.selectedIndex + 1);
      this.options.requestRender();
      return;
    }
    if (matchesKey(data, Key.enter)) {
      if (this.selectedIndex === 0) void this.confirmTrust();
      else this.options.onSkip();
    }
  }

  invalidate(): void {}

  dispose(): void {
    this.disposed = true;
  }

  render(width: number): string[] {
    return this.renderViewport(width, Math.max(6, Math.floor(this.options.maxRows())));
  }

  renderViewport(width: number, height?: number): string[] {
    const layout = panelLayout(
      width,
      height,
      '↑↓ select · Enter confirm · Y trust & remember · N skip · Esc skip',
    );
    const contentWidth = Math.max(1, layout.contentWidth);
    const hasChanged = this.options.pendingServers.some((server) => server.configChanged);
    const lines: string[] = [
      chalk.hex(colors.text)(
        `This project defines ${this.options.pendingServers.length} MCP server${this.options.pendingServers.length === 1 ? '' : 's'} in .mcp.json awaiting your trust:`,
      ),
      chalk.hex(colors.muted)(`Project: ${sanitizeTerminalText(this.options.projectPath)}`),
      ...(hasChanged
        ? [chalk.hex(colors.warning)('One or more entries changed since your last approval.')]
        : []),
      '',
    ];
    for (const server of this.options.pendingServers) {
      const envVars =
        server.referencedEnvVars && server.referencedEnvVars.length > 0
          ? server.referencedEnvVars.join(', ')
          : 'none';
      const changedNote = server.configChanged ? chalk.hex(colors.warning)(' [changed]') : '';
      lines.push(
        `${chalk.bold.hex(colors.signal)('?')} ${chalk.bold.hex(colors.text)(sanitizeTerminalText(server.name))}${changedNote} ${chalk.hex(colors.muted)(`(${sanitizeTerminalText(server.transport)})`)}`,
      );
      lines.push(
        chalk.hex(colors.muted)(
          `    target: ${sanitizeTerminalText(server.target || '(none)')} · env: ${sanitizeTerminalText(envVars)}`,
        ),
      );
    }
    lines.push('');
    if (this.busy) {
      lines.push(chalk.hex(colors.accent)('Saving approval and loading project MCP servers…'));
    } else {
      CHOICES.forEach((choice, index) => {
        const selected = index === this.selectedIndex;
        const cursor = selected ? chalk.bold.hex(colors.signal)('›') : ' ';
        const label = selected
          ? chalk.bold.hex(colors.signal)(choice.label)
          : chalk.bold.hex(colors.text)(choice.label);
        lines.push(`${cursor} ${label}  ${chalk.hex(colors.muted)(choice.hint)}`);
      });
    }
    if (this.error) {
      lines.push('', chalk.hex(colors.error)(sanitizeTerminalText(this.error)));
    }
    lines.push(
      '',
      chalk.hex(colors.dim)(
        'Trust is pinned to each server configuration. If .mcp.json changes later, you will be asked again.',
      ),
    );
    return layout.render(
      {
        title: 'Trust project MCP servers?',
        meta: chalk.bold.hex(colors.warning)(`${this.options.pendingServers.length} PENDING`),
        body: lines.flatMap((line) => wrapTextWithAnsi(line, contentWidth)),
      },
      'warning',
    );
  }

  private async confirmTrust(): Promise<void> {
    if (this.busy || this.disposed) return;
    this.busy = true;
    this.error = undefined;
    this.options.requestRender();
    try {
      await this.options.onTrust(this.options.pendingServers);
    } catch (error) {
      if (this.disposed) return;
      this.busy = false;
      this.error =
        mcpAuthErrorCode(error) === 'MCP_PROJECT_CONFIG_CHANGED'
          ? '.mcp.json changed on disk. Press Esc and run /mcp to review and approve the updated configuration.'
          : error instanceof Error
            ? error.message
            : 'Failed to approve project MCP servers.';
      this.options.requestRender();
    }
  }
}
