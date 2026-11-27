/**
 * Plugin policy from the `plugins` config section.
 *
 * `forbidden` lists plugin names that must not load. `onlyOfficial` is never
 * read from the file: it is set when the section cannot be read, so a broken
 * deny-list can only narrow what loads.
 */
export interface PluginsConfig {
  forbidden: string[];
  onlyOfficial: boolean;
}

function normalizePluginName(value: string): string {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

function isPluginName(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Strict parse: throws on any shape the user could not have meant. */
export function parsePluginsConfig(raw: unknown): PluginsConfig {
  if (raw === undefined) return { forbidden: [], onlyOfficial: false };
  if (!isPlainObject(raw)) throw new Error('Invalid plugins config: expected an object.');
  const { forbidden } = raw;
  if (forbidden === undefined) return { forbidden: [], onlyOfficial: false };
  if (!Array.isArray(forbidden)) {
    throw new Error('Invalid plugins.forbidden config: expected an array of plugin names.');
  }
  const names = new Set<string>();
  for (const [index, entry] of forbidden.entries()) {
    if (!isPluginName(entry)) {
      throw new Error(
        `Invalid plugins.forbidden[${index}]: expected a non-empty plugin name string.`,
      );
    }
    names.add(normalizePluginName(entry));
  }
  return { forbidden: [...names], onlyOfficial: false };
}

/** Deny-list names that are still readable in a section that failed to parse. */
export function readableForbiddenPluginNames(raw: unknown): string[] {
  const forbidden = isPlainObject(raw) ? raw.forbidden : undefined;
  return Array.isArray(forbidden)
    ? [...new Set(forbidden.filter(isPluginName).map(normalizePluginName))]
    : [];
}

/** Policy for a start where the section could not be trusted. */
export function failClosedPluginsConfig(raw?: unknown): PluginsConfig {
  return { forbidden: readableForbiddenPluginNames(raw), onlyOfficial: true };
}
