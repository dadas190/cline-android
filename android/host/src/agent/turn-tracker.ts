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

/** Phases where a turn has settled: nothing computes, so the OS keep-alive has nothing to protect. */
const SETTLED_PHASES: ReadonlySet<TurnPhase> = new Set<TurnPhase>(["idle", "completed", "error", "resumable"]);

export class TurnTracker {
	private seq = 0;
	private phase: TurnPhase | undefined;
	/** Outstanding holds on the OS keep-alive — see [holdWork]. */
	private workHolds = 0;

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

	/**
	 * Hold the OS keep-alive for work the footer does not describe, and return the one call that releases it.
	 *
	 * [onPhase] is what tells Android a turn is live — foreground service, plus a wake lock while work runs with the app
	 * off screen — and it is driven by the *footer's* phase. That is right for turns and wrong for everything else that
	 * spends CPU and a provider request: a manual `/compact`, or a compaction whose divider opened with no turn in
	 * flight to carry it. Those run for tens of seconds at `idle`, where the service is down — so minimizing the app
	 * mid-compaction hands the process to the low-memory killer and lets the CPU sleep under the summarizer's socket.
	 * Measured on a device: a manual compaction posted no notification, started no service and held no wake lock for
	 * the whole of its run.
	 *
	 * A hold covers that without touching the footer: the store keeps the phase the transcript is really in, while the
	 * OS is told work is running until every holder releases. Holds are counted because they can overlap (a compaction
	 * started by something other than the composer while a turn settles), and release is idempotent so a `finally` and
	 * a notice handler cannot double-release the count below what was taken.
	 *
	 * Only a settled phase is ever masked (see [osPhase]): an approval, a question or an error still reaches the phone
	 * mid-compaction, because those are worth interrupting for and a waiting human holds no CPU.
	 */
	holdWork(): () => void {
		// Counted before the report: [osPhase] reads the count, and a hold taken at `idle` — which is precisely the case
		// it exists for — must already read as running rather than announce the settled phase it is masking.
		this.workHolds += 1;
		if (this.workHolds === 1) {
			this.onPhase?.(this.osPhase(this.phase ?? "streaming"));
		}
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			this.workHolds -= 1;
			if (this.workHolds === 0) {
				// Report the phase the tracker is actually in, so a transition that arrived while held — a turn that
				// ended, an error seen — lands now rather than never.
				this.onPhase?.(this.osPhase(this.phase ?? "idle"));
			}
		};
	}

	/**
	 * The phase the operating system is told about: `phase`, except that a settled one reads as running while work is
	 * held. Masking in only that direction keeps every heads-up intact — nothing waits on a settled phase — and means a
	 * hold cannot prolong the shield past its last release, since the release reports what is true at that moment.
	 */
	private osPhase(phase: TurnPhase): TurnPhase {
		return this.workHolds > 0 && SETTLED_PHASES.has(phase) ? "streaming" : phase;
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
		// `setPhase` — so this is the complete picture an OS keep-alive needs, and it cannot miss a turn. A settled
		// phase reads as running while something holds the keep-alive; see [holdWork].
		this.onPhase?.(this.osPhase(phase));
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
