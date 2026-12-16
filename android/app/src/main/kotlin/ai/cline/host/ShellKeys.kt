package ai.cline.host

/**
 * One special key of the shell's accessory row: what it is called, how it labels itself, and the stable [id] the
 * user's chosen order is stored under.
 *
 * The ids never change once shipped — the row's arrangement is a [SharedPreferences] list of them, and a rename that
 * broke that list would silently reset every user's ordering. A key that stops existing simply drops out on decode;
 * a key added later appends itself to the end of everyone's row.
 */
data class ShellKey(
	val id: String,
	val label: String,
	val description: String,
) {
	companion object {
		// Control keys first: they are what a terminal hand reaches for, and what the row exists for.
		val ESC = ShellKey("esc", "esc", "Clear the command line")
		val TAB = ShellKey("tab", "tab", "Insert a tab")
		val CTRL = ShellKey("ctrl", "ctrl", "Tap once for the next key, twice to lock: C interrupts, A/E/U/K/W move or kill, L clears")
		val ALT = ShellKey("alt", "alt", "Tap once for the next key, twice to lock: B/F jump a word, D deletes one")
		val LEFT = ShellKey("left", "←", "Move the cursor back one character")
		val RIGHT = ShellKey("right", "→", "Move the cursor forward one character")
		val UP = ShellKey("up", "↑", "Previous command in history")
		val DOWN = ShellKey("down", "↓", "Next command in history")
		val PAGE_UP = ShellKey("pgup", "pgup", "Scroll the output back a screen")
		val PAGE_DOWN = ShellKey("pgdn", "pgdn", "Scroll the output forward a screen")
		val HOME = ShellKey("home", "home", "Move the cursor to the start of the line")
		val END = ShellKey("end", "end", "Move the cursor to the end of the line")
		val DEL = ShellKey("del", "del", "Delete the character under the cursor")
		val CLEAR = ShellKey("clear", "clear", "Clear the output")

		// Then the characters a phone keyboard hides: every one of these is two taps deep on a soft keyboard and
		// one tap away everywhere else in a shell.
		val SLASH = ShellKey("slash", "/", "Insert /")
		val DASH = ShellKey("dash", "-", "Insert -")
		val PIPE = ShellKey("pipe", "|", "Insert |")
		val GT = ShellKey("gt", ">", "Insert >")
		val AMP = ShellKey("amp", "&", "Insert &")
		val SEMI = ShellKey("semi", ";", "Insert ;")
		val SQUOTE = ShellKey("squote", "'", "Insert a single quote")
		val DQUOTE = ShellKey("dquote", "\"", "Insert a double quote")
		val DOLLAR = ShellKey("dollar", "$", "Insert $")
		val TILDE = ShellKey("tilde", "~", "Insert ~")
		val DOT = ShellKey("dot", ".", "Insert .")

		/** The row as it ships: control keys, then symbols, in the order a terminal hand expects. */
		val DEFAULTS: List<ShellKey> = listOf(
			ESC, TAB, CTRL, ALT, LEFT, RIGHT, UP, DOWN, PAGE_UP, PAGE_DOWN, HOME, END, DEL, CLEAR,
			SLASH, DASH, PIPE, GT, AMP, SEMI, SQUOTE, DQUOTE, DOLLAR, TILDE, DOT,
		)

		/**
		 * The stored order as one comma-separated string. Deliberately not JSON: this is a list of opaque short ids,
		 * and a format simple enough to read by eye beats a parser for twenty-five names.
		 */
		fun encodeOrder(keys: List<ShellKey>): String =
			keys.joinToString(",") { it.id }

		/**
		 * The row a stored [raw] order describes, falling back to [defaults] for anything missing or unknown:
		 * a saved id that no longer exists drops out, and a key added since the last save appends itself to the
		 * end rather than vanishing from every reordered row.
		 */
		fun decodeOrder(raw: String?, defaults: List<ShellKey> = DEFAULTS): List<ShellKey> {
			val byId = defaults.associateBy { it.id }
			val ordered = raw.orEmpty()
				.split(",")
				.mapNotNull { byId[it.trim()] }
				.distinct()
			return ordered + defaults.filterNot { default -> ordered.any { kept -> kept.id == default.id } }
		}
	}
}