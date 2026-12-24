/**
 * The seam between `app/src/main/assets/host/boot.js` and the host's TypeScript entry point.
 *
 * boot.js is plain JavaScript, so an option name it hands to `startHost()` that the entry point does not declare is
 * dropped without a word: the service behind it keeps reporting "not attached" and the screen that needs it renders
 * empty. That is exactly how the provider picker came up blank — boot.js passed the core bundle's export name
 * (`listProviders`) while `HostStartOptions` declares `providerListings`. These tests pin both sides of the seam: the
 * keys boot.js may pass, and the core-bundle exports it calls by name.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function read(relative: string): string {
	return readFileSync(join(here, relative), "utf8");
}

const bootSource = read("../../app/src/main/assets/host/boot.js");
const entrySource = read("../src/javet-entry.ts");
const coreSource = read("../src/core-entry.ts");

/** Top-level keys of `export interface HostStartOptions`, which is what boot.js's options object must match. */
function hostStartOptionKeys(source: string): string[] {
	const start = source.indexOf("export interface HostStartOptions {");
	if (start < 0) {
		throw new Error("javet-entry.ts no longer declares HostStartOptions — update this test");
	}
	const end = source.indexOf("\n}", start);
	if (end < 0) {
		throw new Error("HostStartOptions in javet-entry.ts has no closing brace at column 0");
	}
	return [...source.slice(start, end).matchAll(/^\t([A-Za-z][\w$]*)\??[:(]/gm)]
		.map((match) => match[1])
		.filter((key): key is string => typeof key === "string");
}

describe("boot.js -> startHost options", () => {
	it("passes the provider registry under the key the entry point declares", () => {
		expect(hostStartOptionKeys(entrySource)).toContain("providerListings");
		expect(bootSource).toContain("providerListings: function () {");
	});

	it("never passes the core bundle's export name where an option key belongs", () => {
		// `listProviders` is the ModelsService method and its dependency's field; as a startHost key it is ignored.
		expect(bootSource).not.toMatch(/^\s*listProviders\s*[:(]/m);
	});

	it("calls a core bundle export that actually exists", () => {
		expect(bootSource).toContain("core.listProviderListings");
		expect(coreSource).toMatch(/export async function listProviderListings\(/);
	});

	it("wires Cline sign-in under the option key and to the exports that back it", () => {
		// Sign-in is the one feature whose four halves all cross this seam. Any name wrong on either side answers the
		// onboarding card with "this build cannot sign in", with nothing failing to build or typecheck.
		expect(hostStartOptionKeys(entrySource)).toContain("clineAccount");
		expect(bootSource).toMatch(/^\s*clineAccount:\s*\{/m);
		for (const name of [
			"startClineDeviceLogin",
			"completeClineDeviceLogin",
			"readClineAccount",
			"clearClineAccount",
		]) {
			expect(bootSource, `boot.js no longer calls core.${name}`).toContain(`core.${name}`);
			expect(coreSource, `core-entry.ts no longer exports ${name}`).toMatch(
				new RegExp(`export (async )?function ${name}\\(`),
			);
		}
	});

	it("declares every option the app depends on", () => {
		const declared = new Set(hostStartOptionKeys(entrySource));
		for (const key of [
			"bridge",
			"seed",
			"persistWelcomeCompleted",
			"persistAutoApprovalSettings",
			"shell",
			"target",
			"newCore",
			"provider",
			"mcp",
			"mcpSettingsPath",
			"providerListings",
			"applyPatch",
			"manualCompaction",
		]) {
			expect(declared.has(key), `HostStartOptions no longer declares "${key}"`).toBe(true);
		}
	});

	it("pairs the core bundle's compaction runner with the option the adapter reads", () => {
		// Manual `/compact` crosses the same bundle seam as `apply_patch`: the SDK's manual-mode compaction
		// lives in cline-core.cjs (`compactSessionMessages`), and the host bundle's adapter can only reach it
		// through `HostStartOptions.manualCompaction`. Get either name wrong and nothing fails loudly — the
		// compact button just answers the desktop's "not supported by this runtime" info row forever.
		expect(bootSource).toContain("core.compactSessionMessages");
		expect(bootSource).toMatch(/manualCompaction: core\.compactSessionMessages/);
		expect(coreSource).toMatch(/export async function compactSessionMessages\(/);
		expect(entrySource).toMatch(/manualCompaction\?: ManualCompactionPort;/);
		expect(entrySource).toMatch(/manualCompaction: options\.manualCompaction/);
	});

	it("hands the auto-approval writer to the entry point, not just a local function", () => {
		// boot.js defines writeAutoApprovalSettings; if it stops being passed up, toggles work for one session
		// and reset on the next launch — which is indistinguishable from the host ignoring them.
		expect(bootSource).toMatch(/function writeAutoApprovalSettings\(/);
		expect(bootSource).toMatch(/persistAutoApprovalSettings: writeAutoApprovalSettings,/);
		// And the file has to be read back into the seed, or nothing restores it.
		expect(bootSource).toMatch(/seed\.autoApprovalSettings = storedApprovals/);
	});

	it("builds its workspace transport from a bundle export that exists", () => {
		// boot.js wraps the fs-shim's shell reads in the same transport the tool backend uses, and it can only reach it
		// through the bundle's exports. A renamed export there is invisible to TypeScript — the reader would fall back to
		// plain Termux and a distro's or remote host's rules would read as absent, exactly like the provider-picker bug.
		expect(bootSource).toMatch(/hostModule\.createTargetTransport\(/);
		expect(bootSource).toMatch(/runProjectCommand\(/);
	});

	it("calls only functions the bundle it loads actually exports", () => {
		// The seam that shipped broken: boot.js is loaded with dist/cline-host.cjs, which esbuild builds from
		// javet-entry.ts (see `entryPoints`), so an export present anywhere else — index.ts re-exports half the host —
		// proves nothing. A missing one is a runtime TypeError at boot, after the APK built clean and the suite passed:
		// `hostModule.createTargetTransport is not a function` left every workspace kind unable to start.
		const called = [...bootSource.matchAll(/hostModule\.([A-Za-z_$][\w$]*)\s*\(/g)].map((match) => match[1]);
		expect(called.length, "boot.js no longer calls anything on hostModule — update this test").toBeGreaterThan(0);
		for (const name of new Set(called)) {
			const exported =
				new RegExp(`^export \\{[^}]*\\b${name}\\b`, "m").test(entrySource) ||
				new RegExp(`^export (async )?function ${name}\\b`, "m").test(entrySource) ||
				/^export \*/m.test(entrySource);
			expect(exported, `boot.js calls hostModule.${name}(), which javet-entry.ts does not export`).toBe(true);
		}
	});

	it("pairs the core bundle's patch engine with the host's target filesystem", () => {
		// `apply_patch` needs both halves at once: the patch engine lives in cline-core.cjs, and the filesystem that moves
		// bytes to Termux / an SSH host lives in the host bundle. boot.js is the only code that can see both, so it hands
		// the factory up under `HostStartOptions.applyPatch`. Get either name wrong and nothing fails loudly — the tool
		// just stays disabled by policy, which for a GPT/Codex model (routing turns `editor` off in its favour) means the
		// session has no file-writing tool at all.
		expect(bootSource).toContain("core.createApplyPatchExecutorForTarget");
		expect(bootSource).toMatch(/applyPatch: function \(fs\) \{/);
		expect(coreSource).toMatch(/export function createApplyPatchExecutorForTarget\(/);
	});

	it("keeps the raw Termux channel for anything that must run on the phone", () => {
		// `termux-open` raises an Android viewer, so it must never be wrapped — wrapping is what would make a distro
		// or remote workspace's file unopenable while every other tool kept working.
		expect(bootSource).toMatch(/function runCommand\(request\)/);
		expect(bootSource).toMatch(/shell: \{ runCommand: runCommand \}/);
	});
});

/**
 * The other half of the same seam: `boot.js` ↔ `ClineNativeBridge.kt`.
 *
 * Bulk file transfer crosses three languages — Kotlin serves the bytes, boot.js wraps them as functions, and
 * `exec/transfer.ts` composes a curl command for the target to dial. Nothing typechecks any of the pairs: an unbound
 * name in Kotlin is `undefined` on `globalThis.ClineNative`, which the host reads as "this build cannot transfer" and
 * quietly goes back to chunking an 8 MB attachment over a hundred commands. So every name is pinned on both sides here.
 */
describe("boot.js -> ClineNative transfer calls", () => {
	const bridgeSource = read("../../app/src/main/kotlin/ai/cline/host/ClineNativeBridge.kt");

	it("declares the option the app fills in, and boot.js passes it under that key", () => {
		expect(hostStartOptionKeys(entrySource)).toContain("transfer");
		expect(bootSource).toMatch(/transfer: createTransferBridge\(\)/);
	});

	it("binds every method the host's transfer bridge calls", () => {
		for (const name of ["stageBytes", "stageTransferFile", "openSlot", "takeSlotText", "takeSlotBase64", "dropSlot"]) {
			expect(bridgeSource, `ClineNativeBridge.kt no longer binds ${name}`).toContain(`"${name}"`);
			expect(bootSource, `boot.js no longer calls native.${name}`).toContain(`native.${name}(`);
		}
	});

	it("never calls a ClineNative method Kotlin does not bind", () => {
		const called = [...bootSource.matchAll(/native\.([A-Za-z_$][\w$]*)\s*\(/g)].map((match) => match[1]);
		expect(called.length, "boot.js no longer calls anything on ClineNative — update this test").toBeGreaterThan(0);
		for (const name of new Set(called)) {
			expect(bridgeSource, `boot.js calls native.${name}(), which ClineNativeBridge.kt never binds`).toContain(
				`"${name}"`,
			);
		}
	});
});

/**
 * The SFTP half of the same three-language seam: `ClineNativeBridge.kt` binds the call, boot.js turns it into a promise,
 * and `exec/sftp.ts` awaits it. A remote workspace's large files ride on this, and every name is invisible to the compiler.
 */
describe("boot.js -> ClineNative sftp calls", () => {
	const bridgeSource = read("../../app/src/main/kotlin/ai/cline/host/ClineNativeBridge.kt");
	const engineSource = read("../../app/src/main/kotlin/ai/cline/host/ClineHostEngine.kt");

	it("declares the option the app fills in, and boot.js passes it under that key", () => {
		expect(hostStartOptionKeys(entrySource)).toContain("sftp");
		expect(bootSource).toMatch(/sftp: createSftpBridge\(\)/);
	});

	it("binds the one call it needs, and boot.js calls it by that name", () => {
		expect(bridgeSource, "ClineNativeBridge.kt no longer binds beginSftp").toContain('"beginSftp"');
		expect(bootSource, "boot.js no longer calls native.beginSftp").toContain("native.beginSftp(");
	});

	it("settles on a global both sides agree on", () => {
		// The answer arrives on a different global from a command's: boot.js keeps two pending maps, and settling the
		// wrong one would resolve nothing while the transfer promise hangs the turn that awaits it.
		expect(bootSource).toMatch(/globalThis\.__clineSettleSftp = function/);
		expect(engineSource, "ClineHostEngine.kt no longer settles __clineSettleSftp").toContain("__clineSettleSftp");
	});

	it("streams a remote file to a phone path under one op both sides agree on", () => {
		// The streamed fetch is the unlimited direction for a tapped file on another machine: boot.js asks for it by
		// op name and CommandClient.kt answers it, and neither side sees the other's spelling at compile time.
		const commandClientSource = read("../../app/src/main/kotlin/ai/cline/host/CommandClient.kt");
		expect(bootSource).toMatch(/op: "fetch"/);
		expect(commandClientSource, "CommandClient.kt no longer answers op=fetch").toContain('op == "fetch"');
	});

	it("names the workspace's own environment in the prompt, not the app carrying it", () => {
		// The `IDE:` line used to carry the *target's* label, so an SSH workspace rendered `IDE: root@endma.life:2229`
		// — the model read that as an IDE name and the real environment went unspoken. The seam now splits the two:
		// the app names itself in the prompt builder, and the target's own description (profile label plus whatever
		// a live probe of the machine reported) rides as `environment`, which renders as the `Environment:` line.
		expect(coreSource).toMatch(/ide: "Cline Android"/);
		expect(coreSource, "core-entry.ts feeds the target description back into the IDE line again").not.toMatch(
			/ide: context\.environment/,
		);
		expect(coreSource).toMatch(/environment: context\.environment/);
		// The host side: one probe per workspace, and the prompt builder reads the probe — not the profile — so the
		// facts a probe lands become the line without anything re-composing them.
		expect(entrySource).toMatch(/createEnvironmentProbe\(\{/);
		expect(entrySource).toMatch(/environment: probe\.line\(\)/);
		expect(entrySource, "javet-entry.ts names a transport in the prompt again").not.toMatch(
			/environment: environmentLabel\(/,
		);
		expect(coreSource, "core-entry.ts hardcodes an environment again").not.toContain("Termux shell over a bridge");
	});

	it("wires the provider wind-down port from the core bundle to the host entry point", () => {
		// The stage + gate cross the same untyped seam as everything else: boot.js builds the port
		// from the core bundle and hands it to `startHost` under the key `HostStartOptions` declares.
		// A name wrong on either side drops the port silently and the app runs ungated with no error
		// anywhere — the retirement simply never applies on the phone.
		expect(hostStartOptionKeys(entrySource)).toContain("clineProviderFlags");
		expect(bootSource).toContain("core.createClineProviderFlags");
		expect(bootSource).toMatch(/clineProviderFlags: providerFlags/);
		expect(coreSource).toMatch(/export \{[\s\S]*?createClineProviderFlags[\s\S]*?\} from "\.\/core-feature-flags"/);
		const flagsSource = read("../src/core-feature-flags.ts");
		expect(flagsSource).toMatch(/export function createClineProviderFlags\(/);
		// The gate the adapter refuses with is the port's own checkGate, wired at the adapter call.
		expect(entrySource).toMatch(/clineProviderGate: options\.clineProviderFlags\.checkGate/);
		// The port reads the *extension's* flag, not the desktop's (`code-cline-provider-stage`),
		// so both Cline clients see one rollout.
		expect(flagsSource).toContain('"ext-cline-provider-stage"');
		// The stage lands in the state frame from the first snapshot and again after each refresh.
		expect(entrySource).toMatch(/store\.patch\(\{ clineProviderStage: flags\.getStage\(\) \}\)/);
		expect(entrySource).toMatch(/clineProviderStage: stage/);
		// …and a sign-in re-polls through the boot services, the way the extension polls on login.
		expect(read("../src/rpc/boot-services.ts")).toMatch(/clineProviderFlags\.setAccount\?\.\(\{ id: user\.uid/);
	});
});

