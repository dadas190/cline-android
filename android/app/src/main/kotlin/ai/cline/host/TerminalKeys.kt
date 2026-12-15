package ai.cline.host

/**
 * The byte values the shell page's keys become once a real pty is on the other end.
 *
 * The one-shot shell edits its input line locally, so a key press means "move the caret" or "insert this". A terminal
 * is the other end of a wire: every key is a byte sequence the far side's readline, vim, or `top` decodes for itself.
 * This object is that translation, kept pure and free of Android types so it can be pinned without a device — the key
 * codes it maps are the platform's own `KeyEvent` constants, the same stable ints they have been since API 1.
 */
object TerminalKeys {

	/** `a` → 0x01 … `z` → 0x1A: what ctrl held down turns a letter into. Anything else passes through as itself. */
	fun controlBytes(letter: Char): ByteArray {
		val lower = letter.lowercaseChar()
		return if (lower in 'a'..'z') byteArrayOf((lower.code - 96).toByte()) else letter.toString().toByteArray()
	}

	/** alt prefixes the text with ESC — what every shell hand expects alt+<char> to mean on a pty. */
	fun altBytes(text: String): ByteArray = ("\u001B" + text).toByteArray(Charsets.UTF_8)

	/**
	 * The sequence one tap on a chip of the special-key row sends. [ctrl] turns the arrows into the ctrl+arrow
	 * variants readline and friends understand (`CSI 1;5C` and friends). Ids that are not control keys — the symbol
	 * chips — answer null; the caller sends the chip's own label instead.
	 */
	fun sequence(chipId: String, ctrl: Boolean): ByteArray? = when (chipId) {
		"esc" -> byteArrayOf(0x1B)
		"tab" -> byteArrayOf(0x09)
		"left" -> csi(if (ctrl) "1;5D" else "D")
		"right" -> csi(if (ctrl) "1;5C" else "C")
		"up" -> csi(if (ctrl) "1;5A" else "A")
		"down" -> csi(if (ctrl) "1;5B" else "B")
		"pgup" -> csi("5~")
		"pgdn" -> csi("6~")
		"home" -> csi("H")
		"end" -> csi("F")
		"del" -> csi("3~")
		// ctrl-L: the far side's own screen clear — what a terminal hand's muscle memory expects from this chip —
		// rather than this view's scrollback, which stays where it is.
		"clear" -> byteArrayOf(0x0C)
		else -> null
	}

	/**
	 * What a hardware key event becomes, or null for the keys that should fall through to the field's own editing.
	 *
	 * The numbers are `android.view.KeyEvent`'s constants, spelled out as the ints they are so this stays a pure
	 * function a unit test can call without an Android class on the classpath.
	 */
	fun keySequence(keyCode: Int, ctrl: Boolean): ByteArray? = when (keyCode) {
		19 -> csi(if (ctrl) "1;5A" else "A")     // KEYCODE_DPAD_UP
		20 -> csi(if (ctrl) "1;5B" else "B")     // KEYCODE_DPAD_DOWN
		21 -> csi(if (ctrl) "1;5D" else "D")     // KEYCODE_DPAD_LEFT
		22 -> csi(if (ctrl) "1;5C" else "C")     // KEYCODE_DPAD_RIGHT
		61 -> byteArrayOf(0x09)                  // KEYCODE_TAB
		66 -> byteArrayOf(0x0D)                  // KEYCODE_ENTER — the pty wants CR, as every telnet ever sent
		67 -> byteArrayOf(0x7F)                  // KEYCODE_DEL — backspace: DEL, the byte every shell reads
		92 -> csi("5~")                        // KEYCODE_PAGE_UP
		93 -> csi("6~")                        // KEYCODE_PAGE_DOWN
		111 -> byteArrayOf(0x1B)                 // KEYCODE_ESCAPE
		112 -> csi("3~")                       // KEYCODE_FORWARD_DEL
		122 -> csi("H")                        // KEYCODE_MOVE_HOME
		123 -> csi("F")                        // KEYCODE_MOVE_END
		else -> null
	}

	private fun csi(body: String): ByteArray = ("\u001B[" + body).toByteArray(Charsets.US_ASCII)
}