package ai.cline.host

import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.sin
import kotlin.random.Random

/**
 * One particle of a firework shell. Pixels and pixels-per-second; the view does no unit conversion of its own.
 *
 * A plain mutable holder rather than a data class because tens of these move every frame, and allocating a copy per step to
 * preserve immutability would be pure garbage pressure for a decoration.
 */
class Spark(
	var x: Float,
	var y: Float,
	var vx: Float,
	var vy: Float,
	val lifeMs: Long,
	val color: Int,
	val sizePx: Float,
	var ageMs: Long = 0L,
)

/** A fleck of ambient glitter. It never dies — it wraps, so Sparkle mode keeps shining without endless allocation. */
class Mote(
	var x: Float,
	var y: Float,
	val fallPxPerSec: Float,
	val swayPxPerSec: Float,
	val sizePx: Float,
	val phaseDeg: Float,
	val color: Int,
)

/**
 * The physics behind [GlitterView], with no Android types in it at all.
 *
 * That separation is the point: a fireworks animation is otherwise only verifiable by watching a screen, and "it looked
 * fine on my emulator" is how an overlay ends up leaking particles forever or parking a NaN off in a corner. Everything here
 * — shells decay to nothing, motes stay inside the bounds, alpha never goes negative — is asserted in [GlitterTest] on a JVM
 * with a seeded [Random] and a hand-driven clock.
 */
class SparkField(private var width: Float, private var height: Float, private val random: Random = Random.Default) {

	/** Live shell particles; empties itself as they age out. See [advance]. */
	val sparks = mutableListOf<Spark>()

	/** Ambient glitter, seeded once per size and topped up to [GLITTER_MOTES]. */
	val motes = mutableListOf<Mote>()

	/** Simulated seconds so far, which is what the glitter's sway and twinkle are read against. */
	private var secondsSoFar = 0.0

	/** Apply new bounds. The owner reseeds afterwards, since flecks outside the old field cannot be brought back inside. */
	fun resize(widthPx: Float, heightPx: Float) {
		width = widthPx.coerceAtLeast(0f)
		height = heightPx.coerceAtLeast(0f)
	}

	/** Fill up to [GLITTER_MOTES] flecks, scattered across the field. Idempotent, so it is safe on every size pass. */
	fun seedGlitter() {
		while (motes.size < GLITTER_MOTES && height > 0f) {
			motes.add(
				Mote(
					x = random.nextFloat() * width,
					y = random.nextFloat() * height,
					fallPxPerSec = GLITTER_FALL_MIN + random.nextFloat() * (GLITTER_FALL_MAX - GLITTER_FALL_MIN),
					swayPxPerSec = (random.nextFloat() - 0.5f) * GLITTER_SWAY,
					sizePx = GLITTER_SIZE_MIN + random.nextFloat() * (GLITTER_SIZE_MAX - GLITTER_SIZE_MIN),
					phaseDeg = random.nextFloat() * 360f,
					color = GLITTER_COLORS[random.nextInt(GLITTER_COLORS.size)],
				),
			)
		}
	}

	/**
	 * Fire one shell at ([cx], [cy]).
	 *
	 * A ring of even spokes with a little jitter rather than a uniform disc: the eye reads radial spokes as a firework, while
	 * an even scatter looks like a blob. Each particle gets its own lifetime so the burst thins out instead of blinking off
	 * all at once.
	 */
	fun bloom(cx: Float, cy: Float) {
		if (width <= 0f || height <= 0f) {
			return
		}
		val shell = SHELL_COLORS[random.nextInt(SHELL_COLORS.size)]
		repeat(SPARKS_PER_SHELL) { index ->
			val angle = (index.toFloat() / SPARKS_PER_SHELL) * TWO_PI + (random.nextFloat() - 0.5f) * 0.12f
			val speed = SPARK_SPEED_MIN + random.nextFloat() * (SPARK_SPEED_MAX - SPARK_SPEED_MIN)
			sparks.add(
				Spark(
					x = cx,
					y = cy,
					vx = cos(angle) * speed,
					vy = sin(angle) * speed,
					lifeMs = SPARK_LIFE_MIN + (random.nextFloat() * (SPARK_LIFE_MAX - SPARK_LIFE_MIN)).toLong(),
					color = shell[index % shell.size],
					sizePx = SPARK_SIZE_MIN + random.nextFloat() * (SPARK_SIZE_MAX - SPARK_SIZE_MIN),
				),
			)
		}
	}


	/**
	 * Fire one shell somewhere in the upper-middle of the screen.
	 *
	 * Kept here rather than in the view because the bounds and the randomness both live in this class: a caller that picked
	 * its own coordinates could put a burst behind the sticky footer, where half of it would never be seen.
	 */
	fun bloomSomewhere() {
		if (width <= 0f || height <= 0f) {
			return
		}
		bloom(width * (0.15f + random.nextFloat() * 0.7f), height * (0.12f + random.nextFloat() * 0.34f))
	}


	/**
	 * Move everything on by [dtMs] and drop the particles that have lived out their spark.
	 *
	 * The step is clamped: a screen that was backgrounded comes back with one enormous delta, and an unclamped frame would
	 * fling every particle off the field in a single jump — or, given a big enough gap, straight past everything and keep
	 * going. Clamping costs the pause its catch-up, which is exactly what a paused animation should do.
	 */
	fun advance(dtMs: Long) {
		if (dtMs <= 0L) {
			return
		}
		val dt = dtMs.coerceAtMost(MAX_STEP_MS) / 1000f
		val drag = exp(-AIR_DRAG * dt)
		val live = sparks.iterator()
		while (live.hasNext()) {
			val spark = live.next()
			spark.ageMs += dtMs
			if (spark.ageMs >= spark.lifeMs) {
				live.remove()
				continue
			}
			spark.vy += GRAVITY_PX_PER_SEC_SQ * dt
			spark.vx *= drag
			spark.vy *= drag
			spark.x += spark.vx * dt
			spark.y += spark.vy * dt
		}
		if (height <= 0f) {
			return
		}
		secondsSoFar += dt
		val swayPhase = secondsSoFar * 1.7
		for (mote in motes) {
			mote.y += mote.fallPxPerSec * dt
			mote.x += (mote.swayPxPerSec * cos(swayPhase + mote.phaseDeg).toFloat()) * dt
			// Wrap rather than respawn: a fleck that vanishes at the bottom leaves a hole in the field you can watch.
			if (mote.y > height + mote.sizePx) {
				mote.y = -mote.sizePx
				mote.x = random.nextFloat() * width
			} else if (mote.y < -mote.sizePx * 4f) {
				mote.y = height + mote.sizePx
			}
			if (mote.x > width + mote.sizePx) {
				mote.x = -mote.sizePx
			} else if (mote.x < -mote.sizePx) {
				mote.x = width + mote.sizePx
			}
		}
	}

	/** Nothing moving any more: the view may stop asking for frames once the glitter is switched off too. */
	val idle: Boolean get() = sparks.isEmpty()

	companion object {

		/**
		 * Flecks of ambient glitter on screen at once: enough to read as a field, few enough to draw at 60fps.
		 *
		 * Doubled after the first device pass — at 90 the picker had a scattering of stars you stopped noticing within a
		 * minute, which is not what a Sparkle mode is for. Each one is a scaled path draw with no allocation per frame, so
		 * this is cheap in a way the shell particles are not.
		 */
		const val GLITTER_MOTES = 180

		/** Particles per shell. Six shells deep is ~900 live draws at the peak, which Canvas handles without dropping frames. */
		const val SPARKS_PER_SHELL = 150

		private const val TWO_PI = (2.0 * Math.PI).toFloat()
		private const val GRAVITY_PX_PER_SEC_SQ = 340f
		private const val AIR_DRAG = 1.1f

		/** One frame's worth of simulation, whatever the clock says. See [advance]. */
		private const val MAX_STEP_MS = 64L

		private const val SPARK_SPEED_MIN = 260f
		private const val SPARK_SPEED_MAX = 720f
		private const val SPARK_LIFE_MIN = 750L
		private const val SPARK_LIFE_MAX = 1_600L
		private const val SPARK_SIZE_MIN = 2.2f
		private const val SPARK_SIZE_MAX = 5.4f

		private const val GLITTER_FALL_MIN = 18f
		private const val GLITTER_FALL_MAX = 76f
		private const val GLITTER_SWAY = 38f
		private const val GLITTER_SIZE_MIN = 1.5f
		private const val GLITTER_SIZE_MAX = 6.6f

		/** The four colourways a shell can come in: hot pink, gold-flecked rose, white-and-raspberry, and one mint surprise. */
		private val SHELL_COLORS = arrayOf(
			intArrayOf(0xFFFF2D95.toInt(), 0xFFFFB0DA.toInt(), 0xFFFFFFFF.toInt()),
			intArrayOf(0xFFFF74B8.toInt(), 0xFFFFD166.toInt(), 0xFFFFFFFF.toInt()),
			intArrayOf(0xFFFFE3F2.toInt(), 0xFFFF2D95.toInt(), 0xFFFFD700.toInt()),
			intArrayOf(0xFF4FE3A6.toInt(), 0xFFFFB0DA.toInt(), 0xFFFFFFFF.toInt()),
		)

		private val GLITTER_COLORS = intArrayOf(
			0xFFFFFFFF.toInt(),
			0xFFFFD1E8.toInt(),
			0xFFFFF0F8.toInt(),
			0xFFFFD700.toInt(),
			0xFFFF8FCC.toInt(),
			0xFFFFB0DA.toInt(),
		)

		/**
		 * How bright [spark] is right now: a quick flare in, then a long fade out.
		 *
		 * A function of age rather than a stored field so the test can pin the curve and the view cannot drift from it — a
		 * particle that never fades leaves hard dots parked on screen after the burst is over.
		 */
		fun alphaOf(spark: Spark): Float {
			if (spark.lifeMs <= 0L) {
				return 0f
			}
			val life = (spark.ageMs.toFloat() / spark.lifeMs.toFloat()).coerceIn(0f, 1f)
			return when {
				life < 0.08f -> life / 0.08f
				life > 0.55f -> ((1f - life) / 0.45f).coerceIn(0f, 1f)
				else -> 1f
			}
		}

		/**
		 * How lit a fleck is right now (0.26..1), given its own phase so the field does not blink in unison.
		 *
		 * Faster and deeper than the first cut (900ms, 0.45 floor): at that rate the field shimmered rather than twinkled, and
		 * the eye only reads "sparkle" when individual stars actually go dark between flashes.
		 */
		fun twinkleOf(mote: Mote, nowMs: Long): Float {
			val cycle = (nowMs.toFloat() / 560f) + mote.phaseDeg / 360f
			return TWINKLE_FLOOR + (1f - TWINKLE_FLOOR) * (0.5f + 0.5f * sin(cycle * TWO_PI))
		}

		/**
		 * How hard [mote] is flaring right now (0..1): nothing until its twinkle crests, then a bright pop on the way over it.
		 *
		 * Derived from [twinkleOf] rather than stored on the mote, so there is no extra state to keep in step and the flare can
		 * never outlive the flicker that caused it. The view draws its cross-arms scaled by this.
		 */
		fun flareOf(mote: Mote, nowMs: Long): Float {
			val twinkle = twinkleOf(mote, nowMs)
			if (twinkle < FLARE_AT) {
				return 0f
			}
			return ((twinkle - FLARE_AT) / (1f - FLARE_AT)).coerceIn(0f, 1f)
		}

		/** The twinkle level above which a fleck starts to flare; only the crest of each cycle clears it. */
		const val FLARE_AT = 0.9f

		private const val TWINKLE_FLOOR = 0.26f
	}
}
