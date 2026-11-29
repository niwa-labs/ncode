import type {
  McodeProviderApiKey,
  McodeProviderApiKeyDraft,
  McodeProviderApiKeyProbeResult,
  McodeProviderApiKeyRest,
  McodeProviderView,
  McodeSaveProviderCandidateInput,
  McodeSaveProviderCandidateResult,
  McodeTestProviderApiKeyInput,
} from '../../../provider/contract.js';
import { formatTuiActionFailure } from '../../../user-facing-failure.js';
import { getKeybindings, Input, Key, matchesKey } from '../../engine/public.js';
import type { Component, Focusable } from '../../rendering/component.js';
import { sanitizeTerminalText } from '../../rendering/terminal-text.js';
import { truncateToWidth } from '../../rendering/text.js';
import { tuiChalk as chalk, tuiColors as colors } from '../../theme/runtime.js';

interface EditableApiKey {
  id?: string;
  name?: string;
  key?: string;
  masked: string;
  enabled: boolean;
  rest?: McodeProviderApiKeyRest;
  lastProbe?: McodeProviderApiKeyProbeResult;
}

type KeysEditorMode = 'list' | 'add-key' | 'edit-key' | 'edit-name';

export interface TuiProviderKeysEditorOptions {
  readonly provider: McodeProviderView;
  readonly onSave: (
    input: McodeSaveProviderCandidateInput,
  ) => Promise<McodeSaveProviderCandidateResult>;
  readonly onTestKey?: (
    input: McodeTestProviderApiKeyInput,
  ) => Promise<McodeProviderApiKeyProbeResult>;
  readonly onUnrestKey?: (providerId: string, keyId: string) => Promise<McodeProviderApiKey>;
  readonly onSaved: (message: string) => void;
  readonly onCancel: () => void;
  readonly requestRender: () => void;
  readonly now?: () => number;
}

export class TuiProviderKeysEditor implements Component, Focusable {
  private readonly keys: EditableApiKey[];
  private selected = 0;
  private mode: KeysEditorMode = 'list';
  private readonly secretInput = new Input({ prompt: '', mask: '•' });
  private readonly textInput = new Input({ prompt: '' });
  private busy = false;
  private disposed = false;
  private status?: { readonly tone: 'info' | 'error'; readonly text: string };
  private _focused = false;
  private readonly now: () => number;

  constructor(private readonly options: TuiProviderKeysEditorOptions) {
    this.now = options.now ?? Date.now;
    this.keys = (options.provider.apiKeys ?? []).map((entry) => ({
      id: entry.id,
      ...(entry.name ? { name: entry.name } : {}),
      masked: entry.masked,
      enabled: entry.enabled,
      ...(entry.rest ? { rest: entry.rest } : {}),
      ...(entry.lastProbe ? { lastProbe: entry.lastProbe } : {}),
    }));
    this.secretInput.onSubmit = (value) => this.commitSecret(value);
    this.secretInput.onEscape = () => this.cancelInput();
    this.textInput.onSubmit = (value) => this.commitName(value);
    this.textInput.onEscape = () => this.cancelInput();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.syncFocus();
  }

  handleInput(data: string): void {
    if (this.busy || this.disposed) return;
    if (this.mode === 'add-key' || this.mode === 'edit-key') {
      this.secretInput.handleInput(data);
      this.options.requestRender();
      return;
    }
    if (this.mode === 'edit-name') {
      this.textInput.handleInput(data);
      this.options.requestRender();
      return;
    }
    if (getKeybindings().matches(data, 'tui.select.cancel')) {
      this.options.onCancel();
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.move(-1);
      return;
    }
    if (matchesKey(data, Key.down)) {
      this.move(1);
      return;
    }
    if (matchesKey(data, Key.enter)) {
      void this.save();
      return;
    }
    const key = data.toLowerCase();
    if (key === 'a') this.startAddKey();
    else if (key === 'e') this.startEditKey();
    else if (key === 'n') this.startEditName();
    else if (key === ' ') this.toggleSelected();
    else if (key === 't') void this.testSelected();
    else if (key === 'u') void this.unrestSelected();
    else if (key === 'd') this.removeSelected();
    else if (key === 's') void this.save();
  }

  render(width: number): string[] {
    if (width <= 0) return [];
    const now = this.now();
    const restingCount = this.keys.filter(
      (entry) => entry.enabled && entry.rest && entry.rest.until > now,
    ).length;
    const subtitle =
      this.keys.length === 0
        ? 'No API keys in draft · press a to add one.'
        : `${this.keys.length} API key${this.keys.length === 1 ? '' : 's'}${restingCount > 0 ? ` (${restingCount} resting)` : ''}`;
    const rows =
      this.keys.length === 0
        ? [chalk.hex(colors.dim)('  (empty)')]
        : this.keys.map((entry, index) => this.renderKeyRow(entry, index, now));
    const inputBlock = this.renderActiveInput(width);
    const lines = [
      chalk.bold.hex(colors.signal)(`API Keys · ${sanitizeTerminalText(this.options.provider.name)}`),
      chalk.hex(colors.muted)(subtitle),
      '',
      ...rows,
      ...inputBlock,
      ...(this.status
        ? [
            '',
            this.status.tone === 'error'
              ? chalk.hex(colors.error)(`! ${sanitizeTerminalText(this.status.text)}`)
              : chalk.hex(colors.accent)(`✓ ${sanitizeTerminalText(this.status.text)}`),
          ]
        : []),
      '',
      chalk.hex(colors.dim)(this.footer()),
    ];
    return lines.map((line) => truncateToWidth(line, Math.max(0, width), '…'));
  }

  invalidate(): void {
    this.secretInput.invalidate();
    this.textInput.invalidate();
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.keys) {
      entry.key = undefined;
    }
    this.secretInput.setValue('');
    this.textInput.setValue('');
    this.focused = false;
  }

  private renderKeyRow(entry: EditableApiKey, index: number, now: number): string {
    const pointer = index === this.selected ? '→' : ' ';
    const marker = entry.enabled ? '●' : '○';
    const label = entry.name ? `${entry.name} (${entry.masked})` : entry.masked;
    const parts = [entry.enabled ? 'enabled' : 'disabled'];
    if (entry.rest && entry.rest.until > now) {
      const mins = Math.max(1, Math.ceil((entry.rest.until - now) / 60_000));
      parts.push(`resting: ${entry.rest.reason} (${mins}m left)`);
    }
    if (entry.lastProbe) {
      parts.push(
        entry.lastProbe.ok
          ? `ok${entry.lastProbe.ms !== undefined ? ` ${entry.lastProbe.ms}ms` : ''}`
          : `failed${entry.lastProbe.status ? ` HTTP ${entry.lastProbe.status}` : ''}`,
      );
    }
    const line = `${pointer} ${index + 1}. ${marker} ${sanitizeTerminalText(label)} · ${parts.join(' · ')}`;
    return index === this.selected ? chalk.hex(colors.signal)(line) : line;
  }

  private renderActiveInput(width: number): string[] {
    if (this.mode === 'add-key') {
      return ['', chalk.hex(colors.muted)(`New API key (raw key or \${ENV_VAR}):`), ...this.secretInput.render(width)];
    }
    if (this.mode === 'edit-key') {
      return ['', chalk.hex(colors.muted)(`Replacement API key (raw key or \${ENV_VAR}):`), ...this.secretInput.render(width)];
    }
    if (this.mode === 'edit-name') {
      return ['', chalk.hex(colors.muted)('Key label (leave empty to clear):'), ...this.textInput.render(width)];
    }
    return [];
  }

  private footer(): string {
    if (this.busy) return 'Working…';
    if (this.mode !== 'list') return 'Enter keep · Esc cancel';
    return '↑↓ move · a add · e edit key · n name · Space toggle · t test · u unrest · d remove · s/Enter save · Esc cancel';
  }

  private move(delta: number): void {
    if (this.keys.length === 0) return;
    this.selected = Math.max(0, Math.min(this.keys.length - 1, this.selected + delta));
    this.status = undefined;
    this.options.requestRender();
  }

  private startAddKey(): void {
    this.mode = 'add-key';
    this.status = undefined;
    this.secretInput.setValue('');
    this.secretInput.moveCursorToEnd();
    this.syncFocus();
    this.options.requestRender();
  }

  private startEditKey(): void {
    if (!this.keys[this.selected]) {
      this.setStatus('Add an API key first.', 'error');
      return;
    }
    this.mode = 'edit-key';
    this.status = undefined;
    this.secretInput.setValue('');
    this.secretInput.moveCursorToEnd();
    this.syncFocus();
    this.options.requestRender();
  }

  private startEditName(): void {
    const current = this.keys[this.selected];
    if (!current) {
      this.setStatus('Add an API key first.', 'error');
      return;
    }
    this.mode = 'edit-name';
    this.status = undefined;
    this.textInput.setValue(current.name ?? '');
    this.textInput.moveCursorToEnd();
    this.syncFocus();
    this.options.requestRender();
  }

  private commitSecret(value: string): void {
    const trimmed = value.trim();
    if (!trimmed) {
      this.setStatus('API key must not be empty.', 'error');
      return;
    }
    if (trimmed.includes('****')) {
      this.setStatus(`Provide the raw API key or \${ENV_VAR}, not a masked preview.`, 'error');
      return;
    }
    if (this.mode === 'add-key') {
      this.keys.push({
        key: trimmed,
        masked: maskKeyForDisplay(trimmed),
        enabled: true,
      });
      this.selected = this.keys.length - 1;
      this.cancelInput();
      this.setStatus('Key added to draft. Press s or Enter to save.', 'info');
      return;
    }
    const target = this.keys[this.selected];
    if (target) {
      target.key = trimmed;
      target.masked = maskKeyForDisplay(trimmed);
      target.rest = undefined;
      target.lastProbe = undefined;
    }
    this.cancelInput();
    this.setStatus('Key updated in draft. Press s or Enter to save.', 'info');
  }

  private commitName(value: string): void {
    const target = this.keys[this.selected];
    if (target) {
      const trimmed = value.trim().slice(0, 64);
      target.name = trimmed || undefined;
    }
    this.cancelInput();
    this.setStatus('Key label updated in draft. Press s or Enter to save.', 'info');
  }

  private toggleSelected(): void {
    const target = this.keys[this.selected];
    if (!target) return;
    if (target.enabled) {
      const otherEnabled = this.keys.some((entry, idx) => idx !== this.selected && entry.enabled);
      if (!otherEnabled) {
        this.setStatus('At least one API key must remain enabled.', 'error');
        return;
      }
    }
    target.enabled = !target.enabled;
    this.setStatus(
      `${target.name ?? target.masked} ${target.enabled ? 'enabled' : 'disabled'} in draft.`,
      'info',
    );
  }

  private removeSelected(): void {
    if (!this.keys[this.selected]) return;
    const remainingEnabled = this.keys.some(
      (entry, idx) => idx !== this.selected && entry.enabled,
    );
    if (!remainingEnabled) {
      this.setStatus('At least one enabled API key is required.', 'error');
      return;
    }
    const [removed] = this.keys.splice(this.selected, 1);
    if (removed) removed.key = undefined;
    this.selected = Math.max(0, Math.min(this.selected, this.keys.length - 1));
    this.setStatus('Key removed from draft. Press s or Enter to save.', 'info');
  }

  private async testSelected(): Promise<void> {
    const target = this.keys[this.selected];
    if (!target) return;
    if (!this.options.onTestKey) {
      this.setStatus('API key testing is unavailable in this host.', 'error');
      return;
    }
    const candidate = this.buildCandidate();
    if (!candidate) return;
    const keyIndex = this.selected;
    this.busy = true;
    this.status = undefined;
    this.syncFocus();
    this.options.requestRender();
    try {
      const probe = await this.options.onTestKey({
        candidate,
        keyIndex,
        ...(this.primaryModelId() ? { modelId: this.primaryModelId() } : {}),
      });
      if (this.disposed) return;
      target.lastProbe = probe;
      this.setStatus(
        probe.ok
          ? `Key ${keyIndex + 1} is healthy${probe.ms !== undefined ? ` (${probe.ms}ms)` : ''}.`
          : `Key ${keyIndex + 1} failed: ${this.redactSecrets(probe.error ?? (probe.status ? `HTTP ${probe.status}` : 'probe failed'))}`,
        probe.ok ? 'info' : 'error',
      );
    } catch (error) {
      if (this.disposed) return;
      this.setStatus(this.formatError(error, 'API key test failed.'), 'error');
    } finally {
      if (!this.disposed) {
        this.busy = false;
        this.syncFocus();
        this.options.requestRender();
      }
    }
  }

  private async unrestSelected(): Promise<void> {
    const target = this.keys[this.selected];
    if (!target) return;
    if (!target.id || target.key !== undefined) {
      this.setStatus('Only saved keys can be unrested.', 'info');
      return;
    }
    if (!this.options.onUnrestKey) {
      this.setStatus('API key unresting is unavailable in this host.', 'error');
      return;
    }
    this.busy = true;
    this.status = undefined;
    this.syncFocus();
    this.options.requestRender();
    try {
      const updated = await this.options.onUnrestKey(this.options.provider.providerId, target.id);
      if (this.disposed) return;
      target.rest = updated.rest;
      target.lastProbe = updated.lastProbe;
      this.setStatus(`Cleared rest state for ${target.name ?? target.masked}.`, 'info');
    } catch (error) {
      if (this.disposed) return;
      this.setStatus(this.formatError(error, 'Could not unrest API key.'), 'error');
    } finally {
      if (!this.disposed) {
        this.busy = false;
        this.syncFocus();
        this.options.requestRender();
      }
    }
  }

  private async save(): Promise<void> {
    if (!this.keys.some((entry) => entry.enabled)) {
      this.setStatus('At least one enabled API key is required.', 'error');
      return;
    }
    const candidate = this.buildCandidate();
    const modelId = this.primaryModelId();
    if (!candidate || !modelId) {
      if (!modelId) this.setStatus('Add a model before saving API keys.', 'error');
      return;
    }
    this.busy = true;
    this.status = undefined;
    this.syncFocus();
    this.options.requestRender();
    try {
      const result = await this.options.onSave({
        ...candidate,
        modelId,
        skipConnectionTest: true,
        saveAndUse: false,
      });
      if (this.disposed) return;
      if (!result.success) {
        throw new Error(result.status?.lastErrorMessage ?? 'Could not save API keys.');
      }
      this.options.onSaved(
        `Saved ${this.keys.length} API key${this.keys.length === 1 ? '' : 's'} for ${this.options.provider.name}.`,
      );
    } catch (error) {
      if (this.disposed) return;
      this.setStatus(
        this.formatError(error, 'API key changes were not saved.'),
        'error',
      );
    } finally {
      if (!this.disposed) {
        this.busy = false;
        this.syncFocus();
        this.options.requestRender();
      }
    }
  }

  private buildCandidate():
    | Omit<McodeSaveProviderCandidateInput, 'modelId' | 'saveAndUse' | 'skipConnectionTest'>
    | undefined {
    const provider = this.options.provider;
    if (!provider.configRevision || !provider.baseUrl) {
      this.setStatus('Connection details are stale. Reopen /provider.', 'error');
      return undefined;
    }
    const drafts: McodeProviderApiKeyDraft[] = this.keys.map((entry) => ({
      ...(entry.key !== undefined ? { key: entry.key } : entry.id ? { id: entry.id } : {}),
      ...(entry.name ? { name: entry.name } : {}),
      enabled: entry.enabled,
    }));
    return {
      providerId: provider.providerId,
      expectedRevision: provider.configRevision,
      name: provider.name,
      baseUrl: provider.baseUrl,
      ...(provider.apiFormat ? { apiFormat: provider.apiFormat } : {}),
      apiKeys: drafts,
    };
  }

  private primaryModelId(): string | undefined {
    const models = this.options.provider.models;
    return models.find((model) => model.selected)?.modelId ?? models[0]?.modelId;
  }

  private cancelInput(): void {
    this.mode = 'list';
    this.secretInput.setValue('');
    this.textInput.setValue('');
    this.syncFocus();
    this.options.requestRender();
  }

  private setStatus(text: string, tone: 'info' | 'error'): void {
    this.status = { text, tone };
    this.options.requestRender();
  }

  private formatError(error: unknown, summary: string): string {
    const message = formatTuiActionFailure(error, {
      summary,
      nextStep: 'Check your keys and retry. If the provider changed elsewhere, reopen /provider.',
    });
    return this.redactSecrets(message);
  }

  private redactSecrets(text: string): string {
    let out = text;
    for (const entry of this.keys) {
      if (entry.key) out = out.split(entry.key).join('[redacted]');
    }
    return out;
  }

  private syncFocus(): void {
    this.secretInput.focused =
      this._focused && !this.busy && (this.mode === 'add-key' || this.mode === 'edit-key');
    this.textInput.focused = this._focused && !this.busy && this.mode === 'edit-name';
  }
}

function maskKeyForDisplay(rawKey: string): string {
  if (/^\$\{[^}]+\}$/u.test(rawKey)) return rawKey;
  return rawKey.length > 8 ? `${rawKey.slice(0, 4)}****${rawKey.slice(-4)}` : '****';
}
