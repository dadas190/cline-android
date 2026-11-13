/**
 * The agent boundary the host depends on.
 *
 * `AgentClient` is a port: the only implementation that imports `@cline/core` lives in
 * `cline-core-adapter.ts` (excluded from tsconfig until the SDK dependency is wired into
 * this package), so everything else — including the RPC services and the whole test suite
 * — runs without the SDK installed.
 *
 * The event shapes below are a structural subset of `CoreSessionEvent`
 * (`sdk/packages/core/src/types/events.ts`). Only the variants the host can act on today
 * are declared; the SDK's wider union stays assignable to it.
 */

export interface AgentChunkEvent {
	type: "chunk";
	payload: { sessionId: string; stream: "stdout" | "stderr" | "agent"; chunk: string; ts: number };
}

export interface AgentStatusEvent {
	type: "status";
	payload: { sessionId: string; status: string };
}

export interface AgentEndedEvent {
	type: "ended";
	payload: { sessionId: string; reason: string; ts: number };
}

export type AgentEvent = AgentChunkEvent | AgentStatusEvent | AgentEndedEvent;

export interface StartTaskInput {
	text: string;
	images?: string[];
	files?: string[];
}

export interface AgentClient {
	/** Starts a task and returns its session id. */
	startTask(input: StartTaskInput): Promise<string>;
	/** Sends a follow-up prompt or an approval response into a running session. */
	sendInput(sessionId: string, text: string): Promise<void>;
	/** Aborts the in-flight work; the session stays alive and can be resumed. */
	abortTask(sessionId: string): Promise<void>;
	/** Stops the session for good. */
	stopTask(sessionId: string): Promise<void>;
	subscribe(listener: (event: AgentEvent) => void): () => void;
	dispose?(): Promise<void>;
}

/** Thrown when a task RPC arrives before an agent has been attached to the bridge. */
export class NoAgentError extends Error {
	constructor(method: string) {
		super(`No agent client attached; cannot handle ${method}. Wire one in registerBootServices().`);
		this.name = "NoAgentError";
	}
}
