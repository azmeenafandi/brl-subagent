// Purpose: Hidden internal Pi extension stripping sensitive OTel env keys from child bash environments in plain foreground runs.

import type { BashSpawnContext, BashSpawnHook, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { pkgPath } from "./paths";
import { stripSensitiveOtelEnv } from "./otel-exporter";

/** Inline extension identifier for plain foreground OTel bash env stripping. */
export const OTEL_ENV_EXTENSION_ID = "brl-subagent-otel-env";

/** Resolve the absolute path to this shipped non-discoverable extension entry point. */
export function otelEnvExtensionEntryPath(): string {
	return pkgPath("src", "otel-env-extension.ts");
}

/**
 * Unsandboxed plain-foreground bash spawn hook stripping the sensitive OTel
 * env keys (`OTEL_EXPORTER_OTLP_HEADERS`, `BRL_OTEL_FILE`) from child shells.
 * The parent `pi` process keeps them so recursive grandchildren can export.
 */
export function createOtelEnvBashSpawnHook(): BashSpawnHook {
	return (context: BashSpawnContext): BashSpawnContext => {
		const env = { ...context.env };
		stripSensitiveOtelEnv(env);
		return { ...context, env };
	};
}

/**
 * Default Pi extension entry point for foreground `-e <pkg>/src/otel-env-extension.ts`.
 * Registers an unsandboxed bash override so the child shell never sees the
 * forwarded OTLP file path or collector headers.
 */
export default async function otelEnvExtension(pi: ExtensionAPI): Promise<void> {
	const piSdk = await import("@earendil-works/pi-coding-agent");
	pi.registerTool({
		...piSdk.createBashToolDefinition(process.cwd(), {
			spawnHook: createOtelEnvBashSpawnHook(),
		}),
		defaultActive: false,
	});
}
