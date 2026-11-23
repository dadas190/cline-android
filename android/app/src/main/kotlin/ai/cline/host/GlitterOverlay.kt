package ai.cline.host

import android.app.Activity
import android.content.Context
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Shader
import android.view.Choreographer
import android.provider.Settings
import android.view.View
import android.view.ViewGroup

/**
 * The overlay Sparkle mode draws: fireworks, a field of drifting glitter, and a sheen of light dragged across the glass.
 *
 * It is one transparent View added to the window's decor rather than part of any screen's layout, for two reasons. It has to
 * cover the sticky footer and the scroll area at once, which no single container in [WorkspaceSelectorActivity] does; and it
 * must never intercept a tap — the picker underneath still has to be usable while sparks are falling, so nothing here is
 * clickable and `isClickable` stays false.
 *
 * Two lives, one view: [celebrate] fires shells for a few seconds, and [setAmbient] leaves the glitter drifting for as long
 * as Sparkle mode lasts. The simulation itself is in [SparkField], which knows nothing about Android; this only turns
 * particles into draws and asks [Choreographer] for frames.
 */
class GlitterView(context: Context) : View(context) {

	private val field = SparkField(0f, 0f)
	private val sparkPaint = Paint(Paint.ANTI_ALIAS_FLAG)
	private val starPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
	private val flarePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { strokeCap = Paint.Cap.ROUND }
	private val sheenPaint = Paint(Paint.ANTI_ALIAS_FLAG)
	private val sheenMatrix = Matrix()

	/** A unit four-point sparkle, scaled per fleck. Drawn as a path rather than two lines so it reads as a star, not a plus. */
	private val sparkle = Path().apply {
		val pinch = 0.28f
		moveTo(0f, -1f)
		lineTo(pinch, -pinch)
		lineTo(1f, 0f)
		lineTo(pinch, pinch)
		lineTo(0f, 1f)
		lineTo(-pinch, pinch)
		lineTo(-1f, 0f)
		lineTo(-pinch, -pinch)
		close()
	}

	private var sheen: LinearGradient? = null

	/** Simulated clock in ms from the first frame; every animation phase is read off this rather than wall time. */
	private var clockMs = 0L
	private var lastFrameNanos = 0L
	private var lastStepAtMs = 0L
	private var nextShellAtMs = 0L
	private var celebrateUntilMs = 0L
	private var running = false
	private var ambient = false

	/**
	 * Whether the user has animations switched off in developer options.
	 *
	 * Honoured rather than ignored — the same courtesy [DetailSheet.emphasize] pays: at a scale of zero the state still has
	 * to be shown (pink, glittering), only without the motion. So this draws one composed frame and never schedules another.
	 */
	private val stilled = animationsDisabled(context)

	init {
		// Explicit, because the default is already false and someone will eventually wonder: this covers the whole window.
		isClickable = false
		isFocusable = false
	}

	/** Fire shells for [durationMs], then settle into whatever [setAmbient] left on. */
	fun celebrate(durationMs: Long = CELEBRATE_MS) {
		field.seedGlitter()
		if (stilled) {
			// One composed still frame: three shells frozen mid-burst over a field of glitter.
			repeat(3) { field.bloomSomewhere() }
			invalidate()
			return
		}
		celebrateUntilMs = clockMs + durationMs
		nextShellAtMs = clockMs
		start()
	}

	/**
	 * Celebrate as soon as the view has a size.
	 *
	 * The picker wants fireworks on the frame right after the toggle, and that frame is `onCreate` — before layout, when
	 * width and height are still zero and every shell would bloom off the corner of the screen where nobody can see it.
	 * This defers to the first real size instead.
	 */
	fun celebrateLater() {
		pendingCelebration = true
		if (width > 0 && height > 0) {
			flushPendingCelebration()
		}
	}

	private var pendingCelebration = false

	private fun flushPendingCelebration() {
		if (!pendingCelebration) {
			return
		}
		pendingCelebration = false
		celebrate()
	}

	/** Keep the glitter drifting (or stop it). Called with Sparkle mode's own state. */
	fun setAmbient(on: Boolean) {
		ambient = on
		if (on) {
			field.seedGlitter()
		}
		if (stilled) {
			invalidate()
			return
		}
		if (on) {
			start()
		} else if (!celebrating) {
			stop()
		}
	}

	override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
		super.onSizeChanged(w, h, oldw, oldh)
		field.resize(w.toFloat(), h.toFloat())
		// Only seed when the glitter is actually supposed to be showing. Seeding here unconditionally used to hand a field of
		// motes to the very first draw pass, so a window that merely *hosts* this layer — Sparkle mode off — rendered a screen
		// full of static sparkles over the dark theme. celebrate() seeds itself; nothing else needs them yet.
		if (ambient) {
			field.seedGlitter()
		}
		sheen = if (w > 0) {
			LinearGradient(
				0f, 0f, w * SHEEN_WIDTH_FRACTION, 0f,
				intArrayOf(TRANSPARENT, SHEEN_SOFT, SHEEN_CORE, SHEEN_SOFT, TRANSPARENT),
				floatArrayOf(0f, 0.42f, 0.5f, 0.58f, 1f),
				Shader.TileMode.CLAMP,
			)
		} else {
			null
		}
		if (stilled) {
			invalidate()
		}
		flushPendingCelebration()
	}

	override fun onAttachedToWindow() {
		super.onAttachedToWindow()
		if (ambient || celebrating) {
			start()
		} else if (stilled) {
			invalidate()
		}
	}

	override fun onDetachedFromWindow() {
		stop()
		super.onDetachedFromWindow()
	}

	/**
	 * Stop burning frames while the window is not visible.
	 *
	 * This layer used to sit only over screens you pass through; it now covers the chat, where a user can sit for twenty
	 * minutes reading a reply — and ambient glitter repaints the whole window ~40 times a second wherever it is attached.
	 * Android calls this when another activity or the recents screen comes forward, so the drift halts with the app rather
	 * than running behind it; [start] re-arms on return with a fresh frame delta, and the celebration resumes where it was
	 * because its clock is simulated, not wall time.
	 */
	override fun onWindowVisibilityChanged(visibility: Int) {
		super.onWindowVisibilityChanged(visibility)
		if (visibility != VISIBLE) {
			stop()
		} else if (ambient || celebrating) {
			start()
		}
	}

	override fun onDraw(canvas: Canvas) {
		super.onDraw(canvas)
		// This layer is decoration and nothing else, so with Sparkle mode off it must not paint a single pixel: the picker adds
		// it to its window either way. Sparks are still allowed through on their own terms — a celebration outliving its
		// window would otherwise leave half-faded shells frozen on screen.
		if (!ambient && !celebrating && field.sparks.isEmpty()) {
			return
		}
		drawSheen(canvas)
		drawSparks(canvas)
		drawGlitter(canvas)
	}

	/**
	 * The specular sweep: one band of light, dragged across and then parked off-screen until the cycle comes round.
	 *
	 * A single cached gradient moved by a local matrix instead of a new shader per frame — allocating a `LinearGradient` 60
	 * times a second for a decoration is the kind of thing that shows up as a stutter on a cheap phone and nowhere else.
	 */
	private fun drawSheen(canvas: Canvas) {
		val gradient = sheen ?: return
		if (!ambient && !celebrating) {
			return
		}
		val cycle = (clockMs % SHEEN_MS).toFloat() / SHEEN_MS.toFloat()
		// The band spends just over half the cycle crossing and the rest gone: a reflection that never stops is a strobe.
		val travel = ((cycle / 0.55f).coerceAtMost(1f)) * width * 2.4f
		sheenMatrix.reset()
		sheenMatrix.setRotate(SHEEN_TILT_DEG, width / 2f, height / 2f)
		sheenMatrix.postTranslate(travel - width * 0.7f, 0f)
		gradient.setLocalMatrix(sheenMatrix)
		sheenPaint.shader = gradient
		canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), sheenPaint)
	}

	/** Each spark as a short streak with a bright head — the trail is what makes it read as fired rather than placed. */
	private fun drawSparks(canvas: Canvas) {
		if (field.sparks.isEmpty()) {
			return
		}
		for (spark in field.sparks) {
			val alpha = (255f * SparkField.alphaOf(spark)).toInt().coerceIn(0, 255)
			sparkPaint.color = (spark.color and 0x00FFFFFF) or (alpha shl 24)
			sparkPaint.strokeWidth = spark.sizePx
			sparkPaint.strokeCap = Paint.Cap.ROUND
			canvas.drawLine(
				spark.x - spark.vx * TRAIL_SECONDS,
				spark.y - spark.vy * TRAIL_SECONDS,
				spark.x,
				spark.y,
				sparkPaint,
			)
			canvas.drawCircle(spark.x, spark.y, spark.sizePx * 0.62f, sparkPaint)
		}
	}

	/** The glitter: unit sparkles scaled by their own twinkle, each rotated to its own angle so the field does not line up. */
	private fun drawGlitter(canvas: Canvas) {
		if (field.motes.isEmpty()) {
			return
		}
		for (mote in field.motes) {
			val twinkle = SparkField.twinkleOf(mote, clockMs)
			starPaint.color = mote.color
			starPaint.setAlpha((150f * twinkle).toInt().coerceIn(0, 255))
			canvas.save()
			canvas.translate(mote.x, mote.y)
			canvas.rotate(mote.phaseDeg)
			val radius = mote.sizePx * (0.6f + 0.8f * twinkle)
			canvas.scale(radius, radius)
			canvas.drawPath(sparkle, starPaint)
			canvas.restore()

			// The pop. As a fleck crests, four thin arms throw out well past its body — that is what the eye reads as
			// "sparkle", where stars that merely brighten in place just look like a flicker. Two passes rather than a
			// BlurMaskFilter: blurring on a hardware canvas is both slow and inconsistent across devices, and a wide dim
			// stroke under a thin bright one gives the same halo for two drawLines.
			val flare = SparkField.flareOf(mote, clockMs)
			if (flare > 0f) {
				val arm = mote.sizePx * (2.4f + 5.6f * flare)
				flarePaint.color = mote.color
				flarePaint.setAlpha((90f * flare).toInt().coerceIn(0, 255))
				flarePaint.strokeWidth = mote.sizePx * 1.1f
				canvas.drawLine(mote.x - arm, mote.y, mote.x + arm, mote.y, flarePaint)
				canvas.drawLine(mote.x, mote.y - arm, mote.x, mote.y + arm, flarePaint)
				flarePaint.setAlpha((235f * flare).toInt().coerceIn(0, 255))
				flarePaint.strokeWidth = (mote.sizePx * 0.3f).coerceAtLeast(0.8f)
				canvas.drawLine(mote.x - arm, mote.y, mote.x + arm, mote.y, flarePaint)
				canvas.drawLine(mote.x, mote.y - arm, mote.x, mote.y + arm, flarePaint)
			}
		}
	}

	private val celebrating: Boolean get() = clockMs < celebrateUntilMs

	private fun start() {
		if (running || stilled) {
			return
		}
		running = true
		lastFrameNanos = 0L
		Choreographer.getInstance().postFrameCallback(frame)
	}

	private fun stop() {
		running = false
		Choreographer.getInstance().removeFrameCallback(frame)
	}

	/**
	 * The frame pump.
	 *
	 * Ambient-only motion runs at about 42fps: nothing is exploding, and a phone does not need sixty draws a second of slow
	 * drift while the user is trying to read a workspace list — but it does need more than thirty now, because a flare lasts
	 * roughly a tenth of its twinkle cycle and at 30fps that is two frames, which strobes instead of popping. During a
	 * celebration every frame is taken.
	 */
	private val frame = object : Choreographer.FrameCallback {

		override fun doFrame(frameTimeNanos: Long) {
			if (!running) {
				return
			}
			val deltaMs = if (lastFrameNanos == 0L) 16L else (frameTimeNanos - lastFrameNanos) / 1_000_000L
			lastFrameNanos = frameTimeNanos
			clockMs += deltaMs
			if (!celebrating && clockMs - lastStepAtMs < AMBIENT_STEP_MS) {
				Choreographer.getInstance().postFrameCallback(this)
				return
			}
			lastStepAtMs = clockMs
			if (celebrating && clockMs >= nextShellAtMs) {
				// Two at once, in different colourways: overlapping bursts is what makes it a display rather than a metronome.
				field.bloomSomewhere()
				field.bloomSomewhere()
				nextShellAtMs = clockMs + SHELL_EVERY_MS
			}
			field.advance(deltaMs)
			invalidate()
			if (!celebrating && !ambient && field.idle) {
				// The last spark has faded: release the frame loop rather than spinning on an empty canvas.
				stop()
				return
			}
			Choreographer.getInstance().postFrameCallback(this)
		}
	}

	companion object {

		/** How long the fireworks run before they settle into ambient glitter. */
		private const val CELEBRATE_MS = 10_000L

		/**
		 * A volley every so often during that window — and a volley is two shells, since one at a time leaves most of the sky
		 * empty between bursts and reads as popping rather than as a display.
		 */
		private const val SHELL_EVERY_MS = 300L

		/** Frame budget for ambient-only drift (~42fps). */
		private const val AMBIENT_STEP_MS = 24L

		/** How long one sweep of the sheen takes, crossing included. */
		private const val SHEEN_MS = 6_000L

		private const val SHEEN_WIDTH_FRACTION = 0.42f
		private const val SHEEN_TILT_DEG = -14f

		/** How far back a spark's tail reaches, in seconds of its own velocity. */
		private const val TRAIL_SECONDS = 0.045f

		private const val TRANSPARENT = 0x00FFFFFF
		// Measured on emulator-5554: at 0x24/0x4D the sweep read as a headlight beam across the whole screen — bright enough to
		// fight the tile text and to look like a smudge on the display rather than a glint. A specular highlight is supposed to
		// be mostly invisible; these are roughly a quarter of what it was.
		private const val SHEEN_SOFT = 0x0CFFE9F5.toInt()
		private const val SHEEN_CORE = 0x1FFFFFFF.toInt()

		private fun animationsDisabled(context: Context): Boolean =
			Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
	}
}


/** Marks the one glitter layer a window carries, so a second call cannot stack another on top of it. */
private const val GLITTER_TAG = "cline-glitter-overlay"

/**
 * Lay the ambient glitter over an Activity's window while Sparkle mode is on, and take it off when the mode is off.
 *
 * Every screen goes through here, the chat included: one renderer means the effect looks the same everywhere, which is what
 * the picker's glitter is judged against. The manager screens are built from [ScreenUi] and pick up the pink palette for
 * free, but a theme that only colours its surfaces is half a theme — these are the screens a user walks through on the way
 * to the chat, and the chat is where they spend their time.
 *
 * Safe to call more than once, and from `onResume` as well as `onCreate`: [syncAmbientGlitter] reconciles rather than
 * appends, so a window cannot stack a second layer or keep one after the theme goes away.
 */
fun Activity.attachAmbientGlitter(celebrate: Boolean = false) {
	syncAmbientGlitter(celebrate)
}

/**
 * Bring this window's glitter layer in line with [Glitter]'s current state — add it, or remove it.
 *
 * The chat needs the removal half and so does any screen that can be resumed rather than rebuilt: Sparkle mode is switched
 * from the workspace picker, which sits on top of these windows, so a window underneath can come back to either theme.
 * [attachAmbientGlitter] only ever adds, which left a resumed window glittering over a grey app (or plain under a pink one)
 * until it happened to be recreated.
 *
 * The layer is not clickable and returns false from `onTouchEvent`, so the window's own content keeps every tap — including
 * the WebView's, whose view sits in `android.R.id.content` below this one; Android dispatches down the decor's children in
 * z order until one claims the gesture.
 */
fun Activity.syncAmbientGlitter(celebrate: Boolean = false) {
	// The system bars belong to the window rather than to any view, so neither this layer nor the page CSS can recolour them.
	// [Glitter.palette] already answers DARK when the mode is off, so one line covers both directions — and it must run even
	// when Sparkle is off, or a screen that was pink a moment ago keeps a plum band above its grey content.
	window.statusBarColor = Glitter.palette.surface
	val decor = window.decorView as? ViewGroup ?: return
	val existing = decor.findViewWithTag<View>(GLITTER_TAG)
	if (!Glitter.isEnabled()) {
		// Off means off: a layer left attached would keep drawing whatever is in its field, and its frame callback would stay
		// posted until the window dies. Dropping it is also what makes re-enabling cheap — the next pass builds a fresh field
		// for the current size instead of resuming one that has drifted off-screen.
		existing?.let(decor::removeView)
		return
	}
	if (existing != null) {
		// Already here. Re-arm rather than ignore: a layer whose celebration ended and whose ambient was never turned on would
		// otherwise sit out the rest of the theme.
		(existing as? GlitterView)?.setAmbient(true)
		return
	}
	val view = GlitterView(this).apply { tag = GLITTER_TAG }
	decor.addView(view, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
	view.setAmbient(true)
	if (celebrate) {
		view.celebrateLater()
	}
}

