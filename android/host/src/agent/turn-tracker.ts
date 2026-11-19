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

/** Phases where the user owes the next input, so a runtime status flip must not steal the footer. */
export function isPendingAskPhase(phase: TurnPhase | undefined): boolean {
	return phase === "awaiting_approval" || phase === "awaiting_followup";
}

export class TurnTracker {
	private seq = 0;
	private phase: TurnPhase | undefined;
	/**
	 * Notified after every transition, from [plan] — the one place a phase is ever decided.
	 *
	 * Android needs this: the host runtime only keeps making progress while something drives its timer
	 * queue, and a minimized app gets neither CPU nor network once the device dozes. The app holds a
	 * foreground service (and a wake lock while work is actually running) for exactly as long as this
	 * says a turn is live, so the phases that mean "waiting on a human" must arrive too — see
	 * `app/src/main/kotlin/ai/cline/host/ClineForegroundService.kt`.
	 */
	onPhase?: (phase: TurnPhase) => void;

	constructor(private readonly store: HostStateStore) {}

	current(): TurnPhase | undefined {
		return this.phase;
	}

	setPhase(phase: TurnPhase, anchorTs?: number): TurnState {
		const turnState = this.plan(phase, anchorTs);
		this.store.patch({ turnState });
		return turnState;
	}

	/**
	 * Advance the phase and return the `TurnState` to publish WITHOUT patching.
	 *
	 * Callers that must land a message and its phase in one snapshot use this: the webview
	 * replaces state wholesale, so an intermediate snapshot whose `anchorTs` points at a row
	 * that is not there yet would render approval buttons against a missing message. The
	 * returned value must be patched by the caller immediately — planning twice without
	 * publishing would leave `seq` ahead of the store.
	 */
	plan(phase: TurnPhase, anchorTs?: number): TurnState {
		this.seq += 1;
		this.phase = phase;
		// Every transition routes through here — including the ones published alongside a message rather than by
		// `setPhase` — so this is the complete picture an OS keep-alive needs, and it cannot miss a turn.
		this.onPhase?.(phase);
		return anchorTs === undefined ? { phase, seq: this.seq } : { phase, anchorTs, seq: this.seq };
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
