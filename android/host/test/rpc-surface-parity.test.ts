/**
 * Parity guard for the RPC surface the reused webview can call.
 *
 * The APK ships `apps/vscode/webview-ui` built with `PLATFORM=standalone`, so the page can call anything its
 * generated client declares — and an unregistered unary answers `No handler for XService/y`, which the client
 * turns into a rejected promise. Some of those rejections are invisible (a link that does nothing), some are a
 * whole screen being read-only (this is how `updateSettings` was missing while every test stayed green).
 *
 * So the gap is allowed, but it has to be *written down*: every method the webview declares must be either
 * handled by this host or listed below with the reason it cannot be. When a desktop feature lands that Android
 * silently lacks, this fails — which is the whole point. Fixing something means deleting its line.
 */

import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerBootServices } from "../src/rpc/boot-services";
import { RpcRouter } from "../src/rpc/router";

const here = dirname(fileURLToPath(import.meta.url));
const WEBVIEW_CLIENT = join(here, "../../../apps/vscode/webview-ui/src/services/grpc-client.ts");
const MCP_SERVICE = join(here, "../src/mcp/service.ts");
const MARKETPLACE_SERVICE = join(here, "../src/mcp/marketplace.ts");

/**
 * Every `XService.method` the generated webview client declares.
 *
 * Parsed rather than imported: it is a webview file (browser-targeted, imports the protobuf runtime), and the
 * point of the check is to read the same list the page ships with, without dragging its build into the host's.
 */
function declaredMethods(): string[] {
	if (!existsSync(WEBVIEW_CLIENT)) {
		throw new Error(`Missing ${WEBVIEW_CLIENT} — the webview moved, and this guard needs to know where to.`);
	}
	const methods: string[] = [];
	let service = "";
	for (const line of readFileSync(WEBVIEW_CLIENT, "utf8").split("\n")) {
		const classMatch = /^export class (\w+)Client extends ProtoBusClient/.exec(line);
		if (classMatch) {
			service = classMatch[1] ?? "";
			continue;
		}
		// `static async name(` is a unary; `static name(` returning a dispatcher is a stream. Both are calls the
		// page can make, so both have to be answered or declared unavailable. Indentation is matched loosely on
		// purpose: this file is generated and gitignored, and a generation that ran without the trailing
		// `biome format` (4-space lines instead of tabs) made a tab-only matcher parse zero methods — every check
		// below then passed vacuously, which is exactly what the "reads a real surface" case exists to catch.
		const methodMatch = /^\s*static (?:async )?([a-zA-Z]\w*)\(/.exec(line);
		if (methodMatch && service) {
			methods.push(`${service}.${methodMatch[1]}`);
		}
	}
	return methods;
}

/**
 * `McpService` and `MarketplaceService` register when the MCP runtime attaches (`javet-entry.ts`), after boot, so their
 * handlers are not on a freshly built router. Read them off the source instead of standing up a runtime to observe them.
 */
function lateRegisteredMethods(): Set<string> {
	const found = new Set<string>();
	for (const file of [MCP_SERVICE, MARKETPLACE_SERVICE]) {
		for (const match of readFileSync(file, "utf8").matchAll(/register(?:Unary|Stream)\(\s*"([A-Za-z]+)",\s*"([a-zA-Z]+)"/g)) {
			found.add(`${match[1]}.${match[2]}`);
		}
	}
	return found;
}

function setupRouter(): RpcRouter {
	const router = new RpcRouter(() => {});
	registerBootServices(
		router,
		{ platform: "android" },
		{ warn: () => {} },
		{},
	);
	return router;
}

const WEBVIEW_SRC = join(here, "../../../apps/vscode/webview-ui/src");

/**
 * Which declared methods the page actually calls, by scanning its sources for `XServiceClient.method(`.
 *
 * The distinction matters: a method the generated client declares but nothing calls is a future problem, while one
 * the page calls today is a control that is broken now. Only the second kind belongs in `UNAVAILABLE` — the first
 * goes in `DECLARED_ONLY`, and moves as soon as some component starts using it.
 */
function calledMethods(): Set<string> {
	const found = new Set<string>();
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!/\.(ts|tsx)$/.test(entry.name) || /(\.test\.|\.spec\.|__tests__|generated)/.test(full)) {
				continue;
			}
			// The client itself matches every method by definition; the point is what the components call.
			if (full.endsWith("services/grpc-client.ts")) {
				continue;
			}
			for (const match of readFileSync(full, "utf8").matchAll(/([A-Z][A-Za-z]*)ServiceClient\.([a-zA-Z]\w*)/g)) {
				found.add(`${match[1]}Service.${match[2]}`);
			}
		}
	};
	walk(WEBVIEW_SRC);
	return found;
}

/**
 * Every method the page calls that this host cannot answer, and why. This is the deliberate gap; adding a line
 * here should hurt, and deleting one means something got built.
 */
const UNAVAILABLE: ReadonlyArray<{ reason: string; methods: readonly string[] }> = [
	{
		reason:
			"Signed-in extras only the app backend serves. Cline sign-in itself works (the WorkOS device flow — see " +
			"`rpc/services/account-service.ts`), but credits, organizations and the third-party provider sign-ins are " +
			"backend calls the phone does not make.",
		methods: [
			"AccountService.getUserCredits",
			"AccountService.getOrganizationCredits",
			"AccountService.getUserOrganizations",
			"AccountService.setUserOrganization",
			"AccountService.openrouterAuthClicked",
			"AccountService.requestyAuthClicked",
			"AccountService.hicapAuthClicked",
			"AccountService.getRedirectUrl",
			"AccountService.openAiCodexSignIn",
			"AccountService.openAiCodexSignOut",
			"AccountService.submitLimitIncreaseRequest",
			"OcaAccountService.ocaAccountLoginClicked",
			"OcaAccountService.ocaAccountLogoutClicked",
			"OcaAccountService.ocaSubscribeToAuthStatusUpdate",
		],
	},
	{
		reason: "Cloud sessions need the hosted-session backend and a GitHub connection; the phone runs everything locally.",
		methods: [
			"CloudService.getGitHubConnection",
			"CloudService.connectGitHub",
			"CloudService.getRepositoryBranches",
			"CloudService.chooseCloudTaskTarget",
			"CloudService.setCloudModel",
			"CloudService.refreshClinePassSubscription",
			"CloudService.openCloudSessionDashboard",
			"CloudService.resolveCloudSessionStatuses",
		],
	},
	{
		reason:
			"Worktrees are per-task git checkouts the extension creates and switches between. The phone edits one " +
			"workspace in place through Termux, so there is nothing to list, switch, or merge.",
		methods: [
			"WorktreeService.listWorktrees",
			"WorktreeService.createWorktree",
			"WorktreeService.deleteWorktree",
			"WorktreeService.switchWorktree",
			"WorktreeService.getWorktreeDefaults",
			"WorktreeService.getWorktreeIncludeStatus",
			"WorktreeService.createWorktreeInclude",
			"WorktreeService.mergeWorktree",
			"WorktreeService.trackWorktreeViewOpened",
		],
	},
	{
		reason:
			"Checkpoints are the extension's shadow git repository. The host maintains none, so there is nothing to " +
			"diff, count, or restore — which is why `enableCheckpointsSetting` ships off. The message editor's " +
			"existence lookup is answered now, honestly: `CheckpointsService/checkpointExistsForMessage` reports no " +
			"checkpoint (`rpc/boot-services.ts`), so the Reset Code control shows its unavailable state instead of " +
			"logging a rejected RPC.",
		methods: [
			"CheckpointsService.checkpointViewLatestChanges",
			"CheckpointsService.checkpointLatestChangesCount",
		],
	},
	{
		reason: "No browser to control: the host runs no Chrome and the browser tool ships disabled (`browserSettings.disableToolUse`).",
		methods: ["BrowserService.getBrowserConnectionInfo"],
	},
	{
		reason:
			"Rules, hooks, skills and workflows are managed against a workspace watcher and desktop toggle maps. Core " +
			"still reads the files themselves; only this management surface is missing.",
		methods: [
			"FileService.createRuleFile",
			"FileService.deleteRuleFile",
			"FileService.refreshRules",
			"FileService.toggleClineRule",
			"FileService.toggleCursorRule",
			"FileService.toggleWindsurfRule",
			"FileService.toggleAgentsRule",
			"FileService.toggleWorkflow",
			"FileService.createHook",
			"FileService.deleteHook",
			"FileService.refreshHooks",
			"FileService.toggleHook",
			"FileService.createSkillFile",
			"FileService.deleteSkillFile",
			"FileService.refreshSkills",
			"FileService.toggleSkill",
		],
	},
	{
		reason:
			"`openMention` is an IDE document reveal and `selectFiles` wants a storage-framework picker; neither has " +
			"an Android counterpart. Opening a path by name does now — `FileService.openFile` and " +
			"`openFileRelativePath` resolve against the workspace and hand the file to Termux — and tapping an image " +
			"thumbnail does now too: `openImage` stages the data URL's bytes where the viewer can read them " +
			"(`src/rpc/services/file-service.ts`).",
		methods: ["FileService.openMention", "FileService.selectFiles"],
	},
	{
		reason:
			"Commit search wants the extension host's git index, and the two path helpers answer from its file watcher. " +
			"The `@` menu's own listing does run here now: `searchFiles` walks the workspace on the execution target and " +
			"ranks it in the host (`src/rpc/services/file-search.ts`).",
		methods: [
			"FileService.getRelativePaths",
			"FileService.ifFileExistsRelativePath",
			"FileService.searchCommits",
		],
	},
	{
		reason:
			"The three catalog doors this host cannot open. VS Code's language-model API exists only inside an IDE; SAP AI " +
			"Core needs its own client-credentials token exchange against a tenant URL and deployment list, which is a " +
			"second auth stack rather than a fetch; and OCA serves models only behind an Oracle account session this build " +
			"never establishes. Everything else the settings screen asks for — OpenRouter, Vercel AI Gateway, Groq, " +
			"Baseten, Requesty, Hicap, Hugging Face through the SDK catalog, and AIhubmix through its public endpoint — is " +
			"answered (`rpc/services/models-service.ts`, `rpc/services/aihubmix-models.ts`).",
		methods: [
			"ModelsService.getVsCodeLmModels",
			"ModelsService.getSapAiCoreModels",
			"ModelsService.refreshOcaModels",
		],
	},
	{
		reason: "Organization remote config is fetched with the account credential, which this build does not have.",
		methods: [
			"RemoteConfigService.getRemoteConfigSettings",
			"RemoteConfigService.toggleRemoteConfigSetting",
			"StateService.refreshRemoteConfig",
		],
	},
	{
		reason:
			"Desktop diagnostics and a destructive reset: installing the CLI, probing OTel/prompt upload, and a " +
			"`resetState` whose semantics (what counts as global versus workspace on a phone) have not been defined — " +
			"guessing at a wipe is worse than refusing. `updateTerminalConnectionTimeout` belongs to the SSH terminal " +
			"connection Termux does not have; the shell-integration timeout goes through `updateSettings`.",
		methods: [
			"StateService.installClineCli",
			"StateService.testOtelConnection",
			"StateService.testPromptUploading",
			"StateService.updateTerminalConnectionTimeout",
			"StateService.resetState",
		],
	},
	{
		reason:
			"`reportBug` bundles diagnostics and opens an issue under the account. `/condense` is answered now: " +
			"manual compaction runs through the core bundle's runner and reports through `say: \"compaction\"` rows " +
			"(`SlashService/condense` in `rpc/boot-services.ts`, `AgentClient.compactConversation` in " +
			"`agent/cline-core-adapter.ts`).",
		methods: ["SlashService.reportBug"],
	},
	{
		reason:
			"Mid-turn surfaces the SDK adapter does not have yet: cancelling a queued prompt, and continuing or " +
			"cancelling a still-running background command. Export needs a save dialog. Editing a sent message and " +
			"regenerating runs now: `TaskService/editMessageAndRegenerate` rebuilds the conversation from the edited " +
			"prompt (`rpc/services/task-service.ts`, `AgentClient.editAndRegenerate` in `agent/cline-core-adapter.ts`).",
		methods: [
			"TaskService.cancelQueuedPrompt",
			"TaskService.cancelBackgroundCommand",
			"TaskService.proceedWhileRunningCommand",
			"TaskService.exportTaskWithId",
		],
	},
	{
		reason: "The desktop walkthrough is an IDE view; intent tracking is telemetry with no sink on this host.",
		methods: ["UiService.openWalkthrough", "UiService.trackIntent"],
	},
	{
		reason:
			"Composer paste-preview helpers. The bridged HTTP layer exists, so an Open Graph fetcher is close — but " +
			"until it is written the RPC should say so rather than pretend a URL has no preview.",
		methods: ["WebService.checkIsImageUrl", "WebService.fetchOpenGraphData"],
	},
	{
		reason:
			"Local runtime management (Ollama / LM Studio) — the SDK grew first-class local models upstream, but a " +
			"phone has no local runtime to start, download, load or unload, and the Android host implements none of " +
			"these RPCs. The Settings tab and the onboarding option are hidden on Android (`isAndroidHost()` in " +
			"`SettingsView.tsx` and `data-steps.ts`); the call sites stay in the webview sources, so the parity scan " +
			"counts them as called.",
		methods: [
			"ModelsService.getLocalModelsStatus",
			"ModelsService.updateLocalModel",
			"ModelsService.subscribeToLocalModelPulls",
		],
	},
	{
		reason:
			"Desktop/CLI host features. Third-party notices are a file bundled with the VSIX and CLI installers — " +
			"the About link is off in the standalone platform config (`supportsThirdPartyNotices: false`). Workspace " +
			"trust is an allow-list the desktop/CLI hosts maintain before launching an agent in a folder; Android " +
			"workspaces come from the picker and the host never publishes `untrustedWorkspacePath`, so the trust " +
			"view never renders.",
		methods: ["FileService.openThirdPartyNotices", "StateService.trustWorkspace"],
	},
];

/**
 * Generated from the proto surface but not called by anything in this webview build. Separate from `UNAVAILABLE`
 * because none of them is a broken control today; the staleness check below moves one out the moment a component
 * starts calling it, at which point it has to be explained for real.
 */
const DECLARED_ONLY: readonly string[] = [
	"AccountService.authStateChanged",
	"BrowserService.testBrowserConnection",
	"BrowserService.discoverBrowser",
	"BrowserService.getDetectedChromePath",
	"BrowserService.relaunchChromeDebugMode",
	"CheckpointsService.checkpointRestore",
	"CommandsService.addToCline",
	"CommandsService.fixWithCline",
	"CommandsService.explainWithCline",
	"CommandsService.improveWithCline",
	"FileService.openDiskConversationHistory",
	"ModelsService.updateApiConfigurationPartial",
	"SlashService.getAvailableSlashCommands",
	"StateService.updateSettingsCli",
	"StateService.updateTaskSettings",
	"StateService.checkCliInstallation",
	"StateService.getProcessInfo",
	"TaskService.taskFeedback",
	"TaskService.executeQuickWin",
	"UiService.getWebviewHtml",
	"WorktreeService.getAvailableBranches",
	"WorktreeService.checkoutBranch",
];

/** Every method the host can answer right now: boot-registered, plus MCP's late registration. */
function handledMethods(): Set<string> {
	const router = setupRouter();
	const late = lateRegisteredMethods();
	const done = new Set<string>();
	for (const id of declaredMethods()) {
		const [service, method] = id.split(".");
		if (router.hasHandler(service ?? "", method ?? "") || late.has(id)) {
			done.add(id);
		}
	}
	return done;
}

describe("RPC surface parity with the reused webview", () => {
	it("reads a real surface out of the webview client", () => {
		// Guards the guard: if the generated client changes shape and the parser stops matching, every assertion
		// below would pass vacuously.
		const declared = declaredMethods();
		expect(declared.length).toBeGreaterThan(150);
		expect(handledMethods().size).toBeGreaterThan(40);
	});

	it("explains every method the page actually calls", () => {
		const explained = new Set(UNAVAILABLE.flatMap((group) => group.methods));
		const called = calledMethods();
		const broken = [...called].filter(
			(id) => declaredMethods().includes(id) && !handledMethods().has(id) && !explained.has(id),
		);

		// This is the list that matters to a user: something on screen calls it, and the host says "No handler".
		expect(broken).toEqual([]);
	});

	it("explains every method the webview declares", () => {
		const explained = new Set([...UNAVAILABLE.flatMap((group) => group.methods), ...DECLARED_ONLY]);
		const unexplained = declaredMethods().filter((id) => !handledMethods().has(id) && !explained.has(id));

		expect(unexplained).toEqual([]);
	});

	it("keeps the two tiers in their place", () => {
		const called = calledMethods();
		const unavailable = UNAVAILABLE.flatMap((group) => group.methods);

		// A `DECLARED_ONLY` method that something started calling is a broken control now, and belongs in
		// `UNAVAILABLE` with a real reason.
		expect(DECLARED_ONLY.filter((id) => called.has(id))).toEqual([]);
		// And an unavailable entry nobody calls any more is documentation drift, not a gap.
		expect(unavailable.filter((id) => !called.has(id))).toEqual([]);
		// A method cannot be in both tiers.
		expect(unavailable.filter((id) => DECLARED_ONLY.includes(id))).toEqual([]);
	});

	it("keeps the unavailable list honest — nothing listed is actually implemented", () => {
		const handled = handledMethods();
		const stale = UNAVAILABLE.flatMap((group) => group.methods).filter((id) => handled.has(id));

		// Implement something, then delete its line. A list that keeps entries for working handlers hides the fact
		// that the gap it documents has closed.
		expect(stale).toEqual([]);
	});

	it("lists each unavailable method exactly once", () => {
		const listed = UNAVAILABLE.flatMap((group) => group.methods);
		expect(new Set(listed).size).toBe(listed.length);
	});

	it("gives every group a reason worth reading", () => {
		for (const group of UNAVAILABLE) {
			expect(group.methods.length).toBeGreaterThan(0);
			expect(group.reason.length).toBeGreaterThan(30);
		}
	});
});

