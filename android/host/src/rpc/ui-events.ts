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

/**
 * Channels whose events carry something beyond "it happened".
 *
 * `addToInput` pushes text into the composer (proto `String.value`) and `showWebview` asks the page to come to
 * the front (proto `ShowWebviewEvent.preserveEditorFocus`). Both are subscribed to on every boot, so an
 * unregistered stream is two console errors per launch plus a feature that does nothing when it is finally wired up.
 */
export const UI_VALUE_EVENTS = ["addToInput", "showWebview"] as const;

export type UiValueEventName = (typeof UI_VALUE_EVENTS)[number];

/** Payload-carrying events: `addToInput` sends a string, `showWebview` the preserveEditorFocus flag. */
export type UiValueEventPayload = string | boolean;

type Listener = (payload?: UiValueEventPayload) => void;

export class UiEventBus {
	private readonly listeners = new Map<string, Set<Listener>>();

	subscribe(name: UiEventName | UiValueEventName, listener: Listener): () => void {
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

	emit(name: UiEventName | UiValueEventName, payload?: UiValueEventPayload): number {
		const set = this.listeners.get(name);
		if (!set) {
			return 0;
		}
		for (const listener of [...set]) {
			listener(payload);
		}
		return set.size;
	}

	subscriberCount(name: UiEventName | UiValueEventName): number {
		return this.listeners.get(name)?.size ?? 0;
	}
}
