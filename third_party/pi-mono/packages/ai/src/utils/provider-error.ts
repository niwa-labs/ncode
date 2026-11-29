import type { Api, Model, StreamOptions } from "../types.ts";

/**
 * Notify an optional provider error observer with the raw error before the
 * adapter formats `output.errorMessage`. Observer throws are isolated so
 * diagnostic hooks never alter provider error reporting.
 */
export function notifyProviderError(
	callback: StreamOptions["onProviderError"],
	error: unknown,
	model: Model<Api>,
): void {
	if (!callback) return;
	try {
		callback(error, model);
	} catch {
		// Observer failures must not alter provider error handling.
	}
}
