package ai.cline.host

/**
 * The text-editing half of the shell's keyboard, as pure functions over a line and a cursor position.
 *
 * These are the bindings a shell hand already knows — readline's, in effect — but they act on the *input line*, not on
 * a terminal: this app runs each command as one script on the far side and shows what came back, so there is no pty
 * for a control character to reach. Ctrl-A still goes to the start of the line and Ctrl-W still eats a word; they
 * just do it here, where the typing is. Keeping that apart from the widget is the point: the rules are the part worth
 * testing, and they are testable without an Activity, a keyboard, or an emulator.
 *
 * Word boundaries follow the same convention readline's: runs of letters, digits and underscore are words, everything
 * else — punctuation, spaces, the shell's own metacharacters — separates them.
 */
object ShellReadline {

	/** A line being edited: the text and where the cursor sits in it (0…length). */
	data class Edit(val text: String, val cursor: Int) {
		fun clamped(): Edit {
			val safeCursor = cursor.coerceIn(0, text.length)
			return if (safeCursor == cursor) this else copy(cursor = safeCursor)
		}
	}

	enum class Action {
		LINE_START,
		LINE_END,
		KILL_BACKWARD,
		KILL_FORWARD,
		DELETE_WORD_BACK,
		DELETE_WORD_FORWARD,
		MOVE_WORD_BACK,
		MOVE_WORD_FORWARD,
	}

	/**
	 * What ctrl+<key> means, or null when the pairing has no meaning here. Ctrl-L (clear the output) and Ctrl-C
	 * (give up on the running command) belong to the screen rather than the line, so the view handles those itself.
	 */
	fun controlActionFor(key: Char): Action? =
		when (key.lowercaseChar()) {
			'a' -> Action.LINE_START
			'e' -> Action.LINE_END
			'u' -> Action.KILL_BACKWARD
			'k' -> Action.KILL_FORWARD
			'w' -> Action.DELETE_WORD_BACK
			'f' -> Action.MOVE_WORD_FORWARD
			'b' -> Action.MOVE_WORD_BACK
			else -> null
		}

	/** What alt+<key> means, or null when the pairing has no meaning here. */
	fun altActionFor(key: Char): Action? =
		when (key.lowercaseChar()) {
			'b' -> Action.MOVE_WORD_BACK
			'f' -> Action.MOVE_WORD_FORWARD
			'd' -> Action.DELETE_WORD_FORWARD
			else -> null
		}

	/** Apply [action] to [edit]; every branch keeps the cursor inside the text it returns. */
	fun apply(edit: Edit, action: Action): Edit =
		when (action) {
			Action.LINE_START -> edit.copy(cursor = 0)
			Action.LINE_END -> edit.copy(cursor = edit.text.length)
			Action.KILL_BACKWARD -> Edit(edit.text.substring(edit.cursor), 0)
			Action.KILL_FORWARD -> Edit(edit.text.substring(0, edit.cursor), edit.cursor)
			Action.DELETE_WORD_BACK -> {
				val start = wordBackward(edit.text, edit.cursor)
				Edit(edit.text.removeRange(start, edit.cursor), start)
			}
			Action.DELETE_WORD_FORWARD -> {
				val end = wordForward(edit.text, edit.cursor)
				Edit(edit.text.removeRange(edit.cursor, end), edit.cursor)
			}
			Action.MOVE_WORD_BACK -> edit.copy(cursor = wordBackward(edit.text, edit.cursor))
			Action.MOVE_WORD_FORWARD -> edit.copy(cursor = wordForward(edit.text, edit.cursor))
		}

	/** The start of the word ending at or before [from] — punctuation counts as a boundary, so `/usr/bin` is three. */
	fun wordBackward(text: String, from: Int): Int {
		var index = from.coerceAtMost(text.length)
		while (index > 0 && !isWordChar(text[index - 1])) {
			index--
		}
		while (index > 0 && isWordChar(text[index - 1])) {
			index--
		}
		return index
	}

	/** The end of the word starting at or after [from]. */
	fun wordForward(text: String, from: Int): Int {
		var index = from.coerceAtMost(text.length)
		while (index < text.length && !isWordChar(text[index])) {
			index++
		}
		while (index < text.length && isWordChar(text[index])) {
			index++
		}
		return index
	}

	private fun isWordChar(char: Char): Boolean =
		char.isLetterOrDigit() || char == '_'
}