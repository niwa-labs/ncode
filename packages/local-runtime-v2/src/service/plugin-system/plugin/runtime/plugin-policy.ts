/**
 * User policy over which plugins may load, from the `plugins` config section.
 * `forbidden` holds NFKC-lowercased plugin names. `onlyOfficial` also blocks
 * every local plugin; it is set when the section could not be read.
 */
export interface PluginPolicy {
  readonly forbidden: readonly string[];
  readonly onlyOfficial: boolean;
}

export type PluginPolicySource = 'official' | 'local';

function normalizeName(name: string): string {
  return name.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

/** Why a plugin is blocked, or undefined when it may load. */
export function pluginPolicyBlock(
  policy: PluginPolicy | undefined,
  name: string,
  source: PluginPolicySource,
): 'forbidden' | 'only-official' | undefined {
  if (!policy) return undefined;
  if (policy.forbidden.includes(normalizeName(name))) return 'forbidden';
  return policy.onlyOfficial && source === 'local' ? 'only-official' : undefined;
}
