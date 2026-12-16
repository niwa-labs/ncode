/**
 * The `MCODED_RUNTIME` switch of the daemon entry: which runtime adapter the
 * standalone daemon boots.
 *
 * The hybrid default (W10: the new path stops being opt-in dead code) is the
 * product runtime (`local-v2`); `echo` is the explicit legacy compatibility
 * mode; any other value is a typed startup failure — a typo must never
 * silently downgrade the daemon to the stub.
 *
 * Split from `daemon-entry.ts` so embedders and tests can resolve the switch
 * without importing the self-starting entry module.
 *
 * @module
 */

import process from 'node:process';

import { readNcodeEnvWithKey } from '@mavis/shared/env';

/** Which runtime adapter the daemon entry boots. */
export type McodedRuntimeKind = 'local-v2' | 'echo';

/** Primary env switch selecting the runtime adapter; absence resolves to the hybrid default. */
export const NCODED_RUNTIME_ENV = 'NCODED_RUNTIME';

/** Legacy env switch kept as a fallback. */
export const MCODED_RUNTIME_ENV = 'MCODED_RUNTIME';

/**
 * Typed refusal of an unknown `NCODED_RUNTIME` / `MCODED_RUNTIME` value: startup fails instead
 * of silently downgrading to the echo skeleton.
 */
export class McodedRuntimeConfigError extends Error {
	readonly code = 'MCODED_RUNTIME_UNSUPPORTED';

	constructor(readonly value: string, envName: string = NCODED_RUNTIME_ENV) {
		super(
			`unsupported ${envName} value ${JSON.stringify(value)}; ` +
				`supported values: "local-v2" (default), "echo" (legacy skeleton)`,
		);
		this.name = 'McodedRuntimeConfigError';
	}
}

/**
 * Resolve the runtime adapter kind from the environment. The hybrid default
 * is the product runtime (`local-v2`); `echo` is the explicit legacy
 * compatibility mode; anything else throws {@link McodedRuntimeConfigError}
 * (fail-closed — never a silent downgrade to the stub).
 */
export function resolveMcodedRuntimeKind(env: NodeJS.ProcessEnv = process.env): McodedRuntimeKind {
	const match = readNcodeEnvWithKey(env, NCODED_RUNTIME_ENV, MCODED_RUNTIME_ENV);
	if (!match) return 'local-v2';
	if (match.value === 'local-v2' || match.value === 'echo') return match.value;
	throw new McodedRuntimeConfigError(match.value, match.key);
}
