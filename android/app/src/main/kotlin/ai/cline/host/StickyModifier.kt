package ai.cline.host

/**
 * The state machine of the sticky ctrl and alt chips — and nothing else.
 *
 * A tap on a modifier chip sends no byte; it arms the modifier for the keys that follow. The first tap arms it for
 * the next key only; a second tap in a row locks it on until the chip is tapped again — the way a phone terminal
 * user expects ctrl+C to work without having to land two taps inside one keystroke. [afterKey] is the other half:
 * once a key has been pressed under an armed modifier the arming is spent; a locked modifier survives the key and
 * waits for the next.
 *
 * Kept pure, like [TerminalKeys], so the whole machine is pinned without a device.
 */
object StickyModifier {

	enum class State {
		/** Not armed: keys go through as themselves. */
		OFF,

		/** Armed for the next key only; that key spends it. */
		ARMED,

		/** Locked on: every key combines until the chip is tapped again. */
		LOCKED,
	}

	/** The state a tap on the chip itself moves to: off → armed → locked → off. */
	fun nextTap(state: State): State = when (state) {
		State.OFF -> State.ARMED
		State.ARMED -> State.LOCKED
		State.LOCKED -> State.OFF
	}

	/** Whether a key press combines with the modifier in this state. */
	fun combinesKey(state: State): Boolean = state != State.OFF

	/** The state after a key has been pressed under the modifier: an armed one is spent, a locked one stays. */
	fun afterKey(state: State): State = if (state == State.ARMED) State.OFF else state
}
