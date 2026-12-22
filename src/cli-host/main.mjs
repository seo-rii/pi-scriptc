// Called by the same generated entry (and extension registry) as the worker.
// The worker has already handled --agent-dir and recorded the run manifest.
import { registerLazyBedrockProvider } from "@earendil-works/pi-ai/lazy-bedrock-provider";
import { registerLazyOAuthFlows } from "@earendil-works/pi-ai/lazy-oauth";
import { parseArgs } from "pi-src/coding-agent/src/cli/args.ts";
import { setupCli } from "pi-src/coding-agent/src/cli/setup.ts";
import { main as runPi } from "pi-src/coding-agent/src/main.ts";
import { selectStaticExtensions, takeWorkerFlags } from "../worker/flags.ts";

export async function main(args, available, bundled) {
	setupCli();
	registerLazyOAuthFlows();
	registerLazyBedrockProvider();
	if (args[0] === "auth") return runPi(args);
	const { staticExtensions, piArgs } = takeWorkerFlags(args);
	const spec = staticExtensions ?? (bundled && !parseArgs(piArgs).noExtensions ? "all" : "none");
	return runPi(piArgs, { extensionFactories: selectStaticExtensions(available, spec) });
}
