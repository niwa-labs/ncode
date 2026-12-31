import type { ModelConfig } from '@mavis/config';

export const MCODE_PROVIDER_API_FORMATS = [
  'anthropic-messages',
  'openai-completions',
  'openai-responses',
  'google-generative-ai',
] as const;
export type McodeProviderApiFormat = (typeof MCODE_PROVIDER_API_FORMATS)[number];

const MCODE_PROVIDER_API_FORMAT_SET = new Set<string>(MCODE_PROVIDER_API_FORMATS);

export function isModelProviderApiFormat(value: unknown): value is McodeProviderApiFormat {
  return typeof value === 'string' && MCODE_PROVIDER_API_FORMAT_SET.has(value);
}
export type McodeMiniMaxModelSource = 'token_plan' | 'minimax_api_key';
export type McodeProviderKind = 'codex-oauth' | 'minimax-oauth' | 'minimax-api-key' | 'custom';

export interface McodeProviderStatus {
  readonly state: string;
  readonly lastTestedAt?: number;
  readonly lastErrorCode?: string;
  readonly lastErrorMessage?: string;
}

export interface McodeProviderModel {
  readonly modelId: string;
  readonly displayName?: string;
  readonly selected?: boolean;
  readonly contextLimit?: number;
  readonly maxOutputTokens?: number;
  readonly effortOptions?: readonly string[];
  readonly defaultEffort?: string;
  readonly modalities?: { readonly input?: readonly string[] };
  readonly status?: McodeProviderStatus;
}

/** One model of a server's own list; absent fields are what the server did not say. */
export interface McodeDiscoveredModel {
  readonly modelId: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly input?: readonly string[];
  readonly reasoningEfforts?: readonly string[];
}

export interface McodeProviderApiKeyRest {
  readonly reason: string;
  readonly until: number;
  readonly status?: number;
}

export interface McodeProviderApiKeyProbeResult {
  readonly ok: boolean;
  readonly status?: number;
  readonly error?: string;
  readonly ms?: number;
  readonly modelId?: string;
  readonly at: number;
}

export interface McodeProviderApiKey {
  readonly id: string;
  readonly name?: string;
  readonly masked: string;
  readonly enabled: boolean;
  readonly rest?: McodeProviderApiKeyRest;
  readonly lastProbe?: McodeProviderApiKeyProbeResult;
}

export interface McodeProviderApiKeyDraft {
  readonly id?: string;
  readonly name?: string;
  readonly key?: string;
  readonly enabled: boolean;
}

export interface McodeRuntimeProviderView {
  readonly providerId: string;
  readonly name?: string;
  readonly kind?: string;
  readonly enabled?: boolean;
  readonly apiFormat?: string;
  readonly baseUrl?: string;
  readonly hasApiKey?: boolean;
  readonly maskedApiKey?: string;
  readonly rawApiKey?: string;
  readonly apiKeys?: readonly McodeProviderApiKey[];
  readonly configRevision?: string;
  readonly models?: readonly McodeProviderModel[];
  readonly status?: McodeProviderStatus;
}

export interface McodeProviderView {
  readonly providerId: string;
  readonly name: string;
  readonly kind: McodeProviderKind;
  readonly active: boolean;
  readonly enabled: boolean;
  readonly readOnly: boolean;
  readonly configRevision?: string;
  readonly apiFormat?: McodeProviderApiFormat;
  readonly baseUrl?: string;
  readonly hasApiKey: boolean;
  readonly maskedApiKey?: string;
  readonly apiKeys?: readonly McodeProviderApiKey[];
  readonly models: readonly McodeProviderModel[];
  readonly status?: McodeProviderStatus;
}

export interface McodeProviderSnapshot {
  readonly minimaxModelSource: McodeMiniMaxModelSource;
  readonly providers: readonly McodeProviderView[];
}

export interface McodeProviderModelInput {
  readonly modelId: string;
  readonly displayName?: string;
  readonly configurationSource?: 'manual' | 'discovered';
  readonly enabled?: boolean;
  readonly attachment?: boolean;
  readonly reasoning?: boolean;
  readonly toolCall?: boolean;
  readonly temperature?: boolean;
  readonly capabilities?: Readonly<NonNullable<ModelConfig['capabilities']>>;
  readonly modalities?: { readonly input?: readonly string[]; readonly output?: readonly string[] };
  readonly limit?: { readonly context?: number; readonly output?: number };
  /** Reasoning effort levels the model accepts; an empty list clears saved levels. */
  readonly effortOptions?: string[];
  readonly defaultEffort?: string;
}

/** Everything a server listed about a model, as the input that saves it. */
export function discoveredModelInput(model: McodeDiscoveredModel): McodeProviderModelInput {
  const { displayName, contextWindow, maxOutputTokens, input, reasoningEfforts } = model;
  return {
    modelId: model.modelId.trim(),
    ...(displayName ? { displayName } : {}),
    configurationSource: 'discovered',
    ...(input?.length ? { modalities: { input: [...input] } } : {}),
    ...(contextWindow !== undefined || maxOutputTokens !== undefined
      ? {
          limit: {
            ...(contextWindow !== undefined ? { context: contextWindow } : {}),
            ...(maxOutputTokens !== undefined ? { output: maxOutputTokens } : {}),
          },
        }
      : {}),
    ...(reasoningEfforts?.length ? { effortOptions: [...reasoningEfforts] } : {}),
  };
}

export interface McodeProviderTemplate {
  readonly providerId: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly apiFormat: McodeProviderApiFormat;
  readonly models: readonly McodeProviderModelInput[];
}

export type McodeCodexOAuthState = 'hidden' | 'disconnected' | 'pending' | 'connected' | 'failed';

export type McodeCodexOAuthLoginMethod = 'browser' | 'device_code';
export interface McodeCodexOAuthLoginOptions {
  readonly method?: McodeCodexOAuthLoginMethod;
}
export interface McodeCodexOAuthStatus {
  readonly state: McodeCodexOAuthState;
  readonly providerId: 'openai-codex';
  readonly error?: string;
  readonly loginId?: string;
  readonly method?: McodeCodexOAuthLoginMethod;
  readonly authUrl?: string;
  readonly deviceCode?: {
    readonly userCode: string;
    readonly verificationUri: string;
    readonly expiresAt: number;
  };
}

export interface McodeCodexOAuthStartResult extends McodeCodexOAuthStatus {
  readonly authUrl?: string;
}

export interface McodeCreateProviderInput {
  readonly name?: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly apiFormat: McodeProviderApiFormat;
  readonly models: readonly McodeProviderModelInput[];
  readonly saveAndUse?: boolean;
}

export interface McodeUpdateProviderInput {
  readonly providerId: string;
  readonly name?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly apiFormat?: McodeProviderApiFormat;
  readonly enabled?: boolean;
  readonly models?: readonly McodeProviderModelInput[];
  readonly saveAndUse?: boolean;
}

export interface McodeSaveProviderCandidateInput extends Omit<
  McodeCreateProviderInput,
  'apiKey' | 'apiFormat' | 'models'
> {
  readonly providerId?: string;
  readonly expectedRevision?: string;
  readonly apiKey?: string;
  readonly apiKeys?: readonly McodeProviderApiKeyDraft[];
  readonly apiFormat?: McodeProviderApiFormat;
  readonly models?: readonly McodeProviderModelInput[];
  readonly modelId: string;
  readonly skipConnectionTest?: boolean;
}

export interface McodeTestProviderApiKeyInput {
  readonly candidate: Omit<
    McodeSaveProviderCandidateInput,
    'modelId' | 'saveAndUse' | 'skipConnectionTest'
  >;
  readonly keyIndex: number;
  readonly modelId?: string;
}

export type McodeDiscoverProviderModelsInput = {
  readonly baseUrl: string;
} & (
  | { readonly providerId: string; readonly expectedRevision: string }
  | { readonly name: string; readonly apiKey: string; readonly apiFormat: McodeProviderApiFormat }
);

export interface McodeSaveProviderCandidateResult {
  readonly success: boolean;
  readonly status?: McodeProviderStatus;
  readonly provider?: McodeRuntimeProviderView;
}

export interface McodeProviderTestResult {
  readonly success: boolean;
  readonly status: McodeProviderStatus;
}

export interface McodeProviderRuntimePort {
  discoverUserModelsCandidate(
    input: McodeDiscoverProviderModelsInput,
  ): Promise<readonly McodeDiscoveredModel[]>;
  listProviderPresets(): Promise<readonly McodeProviderTemplate[]>;
  getCodexOAuthStatus(): Promise<McodeCodexOAuthStatus>;
  startCodexOAuthLogin(options?: McodeCodexOAuthLoginOptions): Promise<McodeCodexOAuthStartResult>;
  cancelCodexOAuthLogin(loginId: string): Promise<McodeCodexOAuthStatus>;
  listUserModelProviders(): Promise<readonly McodeRuntimeProviderView[]>;
  getMiniMaxApiKeyStatus(): Promise<{
    readonly hasApiKey: boolean;
    readonly maskedApiKey?: string;
    readonly rawApiKey?: string;
    readonly cachedStatus?: McodeProviderStatus;
  }>;
  getMiniMaxModelSource(): Promise<McodeMiniMaxModelSource>;
  setMiniMaxModelSource(source: McodeMiniMaxModelSource): Promise<McodeMiniMaxModelSource>;
  upsertMiniMaxApiKey(input: {
    readonly apiKey: string;
    readonly saveAndUse?: boolean;
  }): Promise<void>;
  createUserModelProvider(input: McodeCreateProviderInput): Promise<void>;
  saveUserModelProviderCandidate(
    input: McodeSaveProviderCandidateInput,
  ): Promise<McodeSaveProviderCandidateResult>;
  updateUserModelProvider(input: McodeUpdateProviderInput): Promise<void>;
  deleteUserModelProvider(providerId: string): Promise<void>;
  testUserModelProvider(providerId: string): Promise<McodeProviderTestResult>;
  testUserModel(providerId: string, modelId: string): Promise<McodeProviderTestResult>;
  testUserModelApiKey?(
    input: McodeTestProviderApiKeyInput,
  ): Promise<McodeProviderApiKeyProbeResult>;
  unrestUserModelApiKey?(providerId: string, keyId: string): Promise<McodeProviderApiKey>;
}
