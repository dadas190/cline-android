/**
 * UI event channels the webview subscribes to (`UiService.subscribeTo*`).
 *
 * On desktop these originate from VS Code command palette buttons; here they come from
 * the app's own navigation (task list, new task, settings, MCP, account). Kept as a tiny
 * typed bus so the Kotlin layer can post events without knowing proto details.
 */

export const UI_EVENTS = [
	"mcpButtonClicked",
	"marketplaceButtonClicked",
	"historyButtonClicked",
	"chatButtonClicked",
	"accountButtonClicked",
	"settingsButtonClicked",
	"worktreesButtonClicked",
] as const;

export type UiEventName = (typeof UI_EVENTS)[number];

type Listener = () => void;

export class UiEventBus {
	private readonly listeners = new Map<UiEventName, Set<Listener>>();

	subscribe(name: UiEventName, listener: Listener): () => void {
		let set = this.listeners.get(name);
		if (!set) {
			set = new Set();
			this.listeners.set(name, set);
		}
		set.add(listener);
		return () => {
			const current = this.listeners.get(name);
			current?.delete(listener);
			if (current && current.size === 0) {
				this.listeners.delete(name);
			}
		};
	}

	emit(name: UiEventName): number {
		const set = this.listeners.get(name);
		if (!set) {
			return 0;
		}
		for (const listener of [...set]) {
			listener();
		}
		return set.size;
	}

	subscriberCount(name: UiEventName): number {
		return this.listeners.get(name)?.size ?? 0;
	}
}
