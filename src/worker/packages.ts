// pi-native install, remove and list: Pi's package commands without their Node CLI. Pi's own package manager does the
// work. A local directory, such as the output of `plugin build`, needs no other program. npm and git sources run npm
// and git, as in Pi. `update` and `config` stay in Pi's CLI.
import { DefaultPackageManager } from "pi-src/coding-agent/src/core/package-manager.ts";
import { getAgentDir } from "pi-src/coding-agent/src/config.ts";
import { collectSettingsDiagnostics } from "pi-src/coding-agent/src/core/settings-diagnostics.ts";
import { SettingsManager } from "pi-src/coding-agent/src/core/settings-manager.ts";
import { hasTrustRequiringProjectResources, ProjectTrustStore } from "pi-src/coding-agent/src/core/trust-manager.ts";
import { writeDiagnosticsToStderr } from "pi-src/coding-agent/src/modes/diagnostics-stderr.ts";

const USAGE = [
	"Usage: pi-native install <source> [-l] [--approve]",
	"       pi-native remove <source> [-l] [--approve]",
	"       pi-native list",
	"",
	"Add a Pi package or a directory from `plugin build` to the settings, or take it out again.",
	"  <source>       A path, npm:<package>[@version] or git:<repository>[@ref]. npm and git must be installed for those",
	"  -l, --local    Use the project's settings (.pi/settings.json), not yours",
	"  -a, --approve  Trust the project's files for this command",
].join("\n");

function commandName(argument: string | undefined): string | undefined {
	if (argument === "uninstall") return "remove";
	return argument === "install" || argument === "remove" || argument === "list" ? argument : undefined;
}

function reject(message: string): void {
	console.error(`${message}\n${USAGE}`);
	process.exitCode = 1;
}

/** Returns false if the arguments are not a package command. */
export async function runPackageCommand(args: string[]): Promise<boolean> {
	const command = commandName(args[0]);
	if (command === undefined) return false;
	let local = false;
	let approved: boolean | undefined;
	let source: string | undefined;
	for (const argument of args.slice(1)) {
		if (argument === "-h" || argument === "--help") {
			console.log(USAGE);
			return true;
		}
		if ((argument === "-l" || argument === "--local") && command !== "list") local = true;
		else if (argument === "-a" || argument === "--approve") approved = true;
		else if (argument === "-na" || argument === "--no-approve") approved = false;
		else if (argument.startsWith("-") || command === "list" || source !== undefined) {
			reject(`Unexpected argument ${argument} for ${command}.`);
			return true;
		} else source = argument;
	}
	if (source === undefined && command !== "list") {
		reject(`${command} needs a source.`);
		return true;
	}

	const cwd = process.cwd();
	const agentDir = getAgentDir();
	// No extension and no prompt decides here: only a saved decision or the option trusts a project that has files to trust.
	const projectTrusted = approved ?? (!hasTrustRequiringProjectResources(cwd) || new ProjectTrustStore(agentDir).get(cwd) === true);
	const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted });
	writeDiagnosticsToStderr(collectSettingsDiagnostics(settingsManager));
	if (local && !projectTrusted) {
		console.error("Project is not trusted. Use --approve to change its package settings.");
		process.exitCode = 1;
		return true;
	}
	const packages = new DefaultPackageManager({ cwd, agentDir, settingsManager });
	if (source === undefined) {
		const configured = packages.listConfiguredPackages();
		if (configured.length === 0) console.log("No packages installed.");
		for (const scope of ["user", "project"]) {
			const found = configured.filter((entry) => entry.scope === scope);
			if (found.length > 0) console.log(scope === "user" ? "User packages:" : "Project packages:");
			for (const entry of found) {
				console.log(`  ${entry.source}${entry.filtered ? " (filtered)" : ""}`);
				if (entry.installedPath) console.log(`    ${entry.installedPath}`);
			}
		}
		return true;
	}
	packages.setProgressCallback((event) => {
		if ((event.type === "start" || event.type === "progress") && event.message) console.log(event.message);
	});
	try {
		if (command === "install") {
			await packages.installAndPersist(source, { local });
			console.log(`Installed ${source}`);
		} else if (await packages.removeAndPersist(source, { local })) {
			console.log(`Removed ${source}`);
		} else {
			console.error(`No matching package found for ${source}`);
			process.exitCode = 1;
		}
		await settingsManager.flush();
		const failed = settingsManager.drainErrors();
		for (const { scope, error } of failed) console.error(`Cannot save the ${scope} settings: ${error.message}`);
		if (failed.length > 0) process.exitCode = 1;
	} catch (error) {
		console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
	return true;
}
