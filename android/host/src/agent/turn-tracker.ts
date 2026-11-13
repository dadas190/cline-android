/**
 * Turn state tracking for the webview footer.
 *
 * The webview renders Thinking/Cancel/Resume and the input's enabled state from
 * `ExtensionState.turnState`, not from the tail of `clineMessages`. It also keeps the
 * highest `seq` it has seen and ignores anything older, so every transition here must
 * carry a strictly increasing seq — otherwise a late snapshot can freeze the spinner on
 * screen or hide the Cancel button.
 *
 * Phases mirror `TurnPhase` in the extension's shared types. Classification of raw SDK
 * events into these phases belongs to the SDK adapter (only it knows the runtime's status
 * and end-reason vocabulary); this class is a pure, testable state machine.
 */

import type { HostStateStore } from "../rpc/host-state";

export type TurnPhase =
	| "idle"
	| "streaming"
	| "awaiting_approval"
	| "awaiting_followup"
	| "completed"
	| "error"
	| "resumable";

export interface TurnState {
	phase: TurnPhase;
	/** ts of the message this phase is about (the pending approval or ask). */
	anchorTs?: number;
	seq: number;
}

export class TurnTracker {
	private seq = 0;
	private phase: TurnPhase | undefined;

	constructor(private readonly store: HostStateStore) {}

	current(): TurnPhase | undefined {
		return this.phase;
	}

	setPhase(phase: TurnPhase, anchorTs?: number): TurnState {
		this.seq += 1;
		this.phase = phase;
		const turnState: TurnState = anchorTs === undefined ? { phase, seq: this.seq } : { phase, anchorTs, seq: this.seq };
		this.store.patch({ turnState });
		return turnState;
	}

	/** A task started or resumed: show Thinking + Cancel. */
	turnStarted(): TurnState {
		return this.setPhase("streaming");
	}

	/** A tool/command approval is pending; `anchorTs` is the ts of the ask message. */
	awaitingApproval(anchorTs?: number): TurnState {
		return this.setPhase("awaiting_approval", anchorTs);
	}

	/** The agent asked the user something (ask_question / plan response). */
	awaitingFollowup(anchorTs?: number): TurnState {
		return this.setPhase("awaiting_followup", anchorTs);
	}

	/** attempt_completion: input offers Start New Task. */
	turnCompleted(): TurnState {
		return this.setPhase("completed");
	}

	/** Failed request or fatal error: input offers Retry. */
	turnFailed(): TurnState {
		return this.setPhase("error");
	}

	/** User cancelled; input offers Resume Task. */
	turnAborted(): TurnState {
		return this.setPhase("resumable");
	}

	/** No active turn and nothing pending. */
	idle(): TurnState {
		return this.setPhase("idle");
	}
}
