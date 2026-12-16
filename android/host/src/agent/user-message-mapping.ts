/**
 * Maps the Nth *visible* user message to the runtime's canonical (model-facing) history.
 *
 * Editing a past message (`TaskService/editMessageAndRegenerate`) starts from a display row's
 * ordinal — the webview counts `say: "task"` / `say: "user_feedback"` rows — but the conversation a
 * session resumes from is the canonical transcript, where user messages carry the runtime's own
 * markup and where synthetic prompts (task resumption, plan -> act continuations, hook-context
 * injections) sit between the visible ones. Counting those would shift every later message's
 * ordinal by one slot, and an edit would truncate at the wrong message.
 *
 * Deliberately reimplemented instead of imported from the desktop's
 * `apps/vscode/src/sdk/sdk-user-message-mapping.ts`: that module pulls in `@cline/shared`, and
 * the host bundle cannot require SDK packages at runtime (see `displayUserText`'s note). The
 * normalization here is the host's own `displayUserText`, which is documented to keep in step with
 * `normalizeUserInput` + `stripModeNotices`. Keep the two in mind together when either changes.
 */

import { isCannedSyntheticPromptText, isSteeringNoteText } from "./canned-prompts";
import { displayUserText } from "./display-mapping";

/**
 * The `<mode_notice>` element the desktop prepends to the first user message sent after a
 * mid-conversation Plan/Act switch — `formatModeSwitchNotice` in `@cline/shared`, which the host
 * bundle cannot import (see this module's header). Mirrored exactly, wording included: the
 * model-facing system prompt explains the element to the model
 * (`sdk/packages/shared/src/prompt/cline.ts`), the SDK delivers it through `prepareTurnInput`'s
 * sanitize, and the display path strips it back off (`displayUserText` keeps in step with
 * `normalizeUserInput` + `stripModeNotices`). Keep the two in mind together when either changes.
 */
export function formatModeSwitchNotice(from: "act" | "plan", to: "act" | "plan"): string {
	return `<mode_notice>The user switched from ${from} mode to ${to} mode before sending this message.</mode_notice>`;
}

/** A canonical message, structural — the runtime's `MessageWithMetadata` subset this host reads. */
export interface CanonicalMessageLike {
	role?: unknown;
	content?: unknown;
	metadata?: unknown;
}

/**
 * The user-visible text of a canonical message: its text blocks and file contents, joined.
 * Mirrors `extractSdkUserText` on the desktop.
 */
export function extractUserText(message: CanonicalMessageLike): string {
	const { content } = message;
	if (typeof content === "string") {
		return content.trim();
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.map((block) => {
			if (!block || typeof block !== "object") {
				return "";
			}
			const typed = block as { type?: unknown; text?: unknown; content?: unknown };
			if (typed.type === "text" && typeof typed.text === "string") {
				return typed.text.trim();
			}
			if (typed.type === "file" && typeof typed.content === "string") {
				return typed.content.trim();
			}
			return "";
		})
		.filter(Boolean)
		.join("\n")
		.trim();
}

function hasAttachmentBlocks(message: CanonicalMessageLike): boolean {
	if (!Array.isArray(message.content)) {
		return false;
	}
	let hasAttachment = false;
	for (const block of message.content) {
		if (!block || typeof block !== "object") {
			continue;
		}
		const type = (block as { type?: unknown }).type;
		// Tool results are role "user" in the canonical history but are not user input;
		// any media they carry must not make the message count as one.
		if (type === "tool_result" || type === "tool-result") {
			return false;
		}
		if (type === "image" || type === "file") {
			hasAttachment = true;
		}
	}
	return hasAttachment;
}

/**
 * True for a message that exists in the canonical history but has no visible counterpart on
 * screen: runtime-generated injections (hook context, compaction summaries — the runtime stamps
 * those with a model-facing `displayRole`), the canned task-resumption prompt, and the plan -> act
 * auto-continuation. An attachment-only continuation carries synthetic text alongside the user's
 * image/file blocks *and* a visible bubble, so it must still be counted.
 */
export function isSyntheticUserMessage(message: CanonicalMessageLike): boolean {
	const metadata = message.metadata as { displayRole?: unknown } | undefined;
	const displayRole = typeof metadata?.displayRole === "string" ? metadata.displayRole.trim().toLowerCase() : undefined;
	if (displayRole === "system" || displayRole === "status") {
		return true;
	}
	const raw = extractUserText(message);
	if (!raw) {
		return false;
	}
	// `displayUserText` strips the runtime's `<user_input mode="…">` envelope and `<mode_notice>`
	// elements — the same normalization the desktop's mapping applies before matching canned
	// prompts, so a wrapped resumption/continuation is still recognized as synthetic. It strips
	// `<hook_context>` too, which is why that guard reads the raw text instead.
	const normalized = displayUserText(raw);
	// Steering notes join the canned prompts and hook-context injections: same machinery rule as
	// the screen projection applies (`isSteeringNoteText` in canned-prompts.ts), so the ordinals
	// below and the visible rows stay in step — counting a reminder as a visible user message would
	// map every later edit one slot too early.
	const promptIsSynthetic =
		isSteeringNoteText(message.metadata, raw, normalized) ||
		isCannedSyntheticPromptText(normalized) ||
		raw.trimStart().startsWith("<hook_context");
	// An attachment alongside the synthetic text means the user spoke too — the message has a
	// visible bubble, so it counts. Same rule as the desktop's `isSyntheticSdkUserMessage`.
	return promptIsSynthetic && !hasAttachmentBlocks(message);
}

/**
 * Maps the Nth visible user message (1-based ordinal over `task`/`user_feedback` rows — the count
 * the webview's message editor takes from the transcript) to its index in the canonical history,
 * skipping synthetic prompts that have no visible counterpart. Returns -1 when the history does
 * not hold that many visible user messages.
 */
export function findUserMessageIndexByOrdinal(
	messages: readonly CanonicalMessageLike[],
	userOrdinal: number,
): number {
	let seenUsers = 0;
	return messages.findIndex((message) => {
		if (message.role !== "user") {
			return false;
		}
		const text = extractUserText(message);
		const hasUserContent = !!text || hasAttachmentBlocks(message);
		if (!hasUserContent || isSyntheticUserMessage(message)) {
			return false;
		}
		seenUsers += 1;
		return seenUsers === userOrdinal;
	});
}