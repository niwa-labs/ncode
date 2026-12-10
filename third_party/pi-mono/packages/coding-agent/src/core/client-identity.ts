import { type ClientIdentity, PI_ATTRIBUTION } from "@earendil-works/pi-ai";
import type { GoogleAiUltraClient } from "@earendil-works/pi-ai/providers/google-ai-ultra";
import { VERSION } from "../config.ts";

/**
 * Optional Google `Desktop app` OAuth client for the Google AI Ultra plan. Upstream pi's client credentials are
 * approved by Google for upstream pi only and are not vendored in this fork; configure them via environment variables
 * if enabling `google-ai-ultra` through pi's standalone ModelRuntime.
 */
export function getGoogleAiUltraClient(): GoogleAiUltraClient | undefined {
	const clientId = process.env.PI_GOOGLE_AI_ULTRA_CLIENT_ID?.trim();
	const clientSecret = process.env.PI_GOOGLE_AI_ULTRA_CLIENT_SECRET?.trim();
	if (!clientId || !clientSecret) return undefined;
	return { clientId, clientSecret };
}

export const PI_GOOGLE_AI_ULTRA_CLIENT: GoogleAiUltraClient | undefined = getGoogleAiUltraClient();

/**
 * How pi's requests identify it to providers: a detailed `User-Agent` with pi's version, and attribution to pi as a
 * CLI agent.
 */
export function getClientIdentity(): ClientIdentity {
	return {
		userAgent: "detailed",
		version: VERSION,
		attribution: PI_ATTRIBUTION,
	};
}
