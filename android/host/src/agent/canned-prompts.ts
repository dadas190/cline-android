/**
 * The canned prompts the host sends on the user's behalf — machine-authored continuations that
 * have no bubble of their own.
 *
 * One module for every string that must be *recognized* as synthetic, not just produced:
 * `isSyntheticUserMessage` (the canonical-history mapping in user-message-mapping.ts) and
 * `projectDisplayMessages` (the on-screen transcript in display-mapping.ts) match on the exact
 * same text, so a canned prompt can never reach the screen as a user row and shift the message
 * editor's ordinals. The constants mirror the desktop's — the source of each is named on it.
 */

/**
 * The canned prompt the desktop's mode coordinator sends to drive plan -> act auto-continuation.
 * Mirrors `ACT_MODE_CONTINUATION_PROMPT` in `sdk-user-message-mapping.ts`.
 */
export const ACT_MODE_CONTINUATION_PROMPT = "The user approved switching to act mode. Continue with the approved plan now.";

/**
 * The canned prompt a bare Retry (any confirmation carrying neither text nor attachments) sends to
 * continue a live session after a failed or interrupted turn. Mirrors `TASK_RESUMPTION_PROMPT` in
 * `apps/vscode/src/sdk/sdk-followup-coordinator.ts`.
 *
 * The failed request is still in the canonical history, so this continuation makes the model run it
 * again — there is no need to re-send the user's message, and re-sending it would duplicate the
 * bubble on screen and queue the user's words as a new turn however old they are. Sent with
 * `echoRow: false` and skipped by the projection, exactly like the auto-continuation above.
 */
export const TASK_RESUMPTION_PROMPT = "[TASK RESUMPTION] Please continue where you left off.";

/**
 * True for the canned text above, for text already normalized through `displayUserText` (the
 * runtime's `<user_input>` envelope and `<mode_notice>` elements stripped), so the wrapped and
 * notice-carrying variants match too. The `startsWith` arm also catches the runtime's own
 * mid-turn resumption prompt ("[TASK RESUMPTION]\nThe task was resumed mid-turn."), which has no
 * bubble either. Keep in step with the text-matching half of `isSyntheticUserMessage`.
 */
export function isCannedSyntheticPromptText(normalizedText: string): boolean {
	return normalizedText.startsWith("[TASK RESUMPTION]") || normalizedText === ACT_MODE_CONTINUATION_PROMPT;
}