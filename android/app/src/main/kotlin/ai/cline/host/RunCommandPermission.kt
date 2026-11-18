package ai.cline.host

import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.content.pm.PermissionInfo
import android.os.SystemClock
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat

/**
 * The one place that asks Android for Termux's `RUN_COMMAND` grant.
 *
 * Both [MainActivity] (on create) and [WorkspaceSelectorActivity] (its card's button) need to ask, and the way this
 * request fails is what makes owning it in one object worth it: **`requestPermissions` does not always show a dialog.**
 * It answers straight away with `PERMISSION_DENIED` when the user already refused this permission and Android
 * remembered it (`Settings → Apps → Cline → Permissions → Don't allow`), and again when no installed package declares
 * the permission as a runtime one. Either way the caller gets a denial callback with no UI, the screen repaints the same
 * card, and the button reads as broken — which is what "I tap Grant and nothing happens" actually is.
 *
 * So [resolve] classifies *how* a denial arrived instead of treating every denial alike, and the screens turn
 * [Outcome.DENIED_WITHOUT_DIALOG] into the only route still open: [RequirementFixes.openPermissionSettings].
 */
object RunCommandPermission {

	/** Request code for both Activities; [resolve] ignores anything else. */
	const val REQUEST_CODE = 4711

	/**
	 * A dialog a human read and answered takes at least this long, so anything faster came from the system.
	 * Deliberately generous: claiming the user refused when a dialog did appear would send them hunting in Settings for
	 * nothing, while the opposite mistake only leaves the card as it was — which is why the card offers the settings
	 * route either way.
	 */
	private const val ANSWERED_BY_USER_MS = 1_200L

	/**
	 * Ignore a second request inside this window. [MainActivity] asks on create and opens the picker in the same breath,
	 * and the picker asks in its own `onCreate`: with one pending request per app, the loser is answered with no dialog —
	 * which would otherwise burn the very first grant attempt on a fresh install.
	 */
	private const val DOUBLE_REQUEST_GUARD_MS = 3_000L

	/** When the last request went out, on [SystemClock.elapsedRealtime]; 0 before the first. */
	private var lastRequestAtMs = 0L

	/** How Android sees the grant right now — the flag every screen re-reads, live, so no restart is needed. */
	fun isGranted(context: Context): Boolean =
		ContextCompat.checkSelfPermission(context, TermuxRunCommandClient.PERMISSION_RUN_COMMAND) ==
			PackageManager.PERMISSION_GRANTED

	/** What came back from a request. The two denials have different fixes, which is the reason for splitting them. */
	enum class Outcome {

		/** The user allowed it (or it was already allowed). */
		GRANTED,

		/** A dialog appeared and they said no — asking again is legitimate, so the settings route sits beside it. */
		DENIED_BY_USER,

		/** Android refused without ever showing anything: a remembered refusal, or a permission nothing declares. */
		DENIED_WITHOUT_DIALOG,
	}

	/**
	 * Who defines `com.termux.permission.RUN_COMMAND` and whether Android treats it as a runtime permission.
	 *
	 * Both halves can go wrong on a real phone. Termux's own manifest declares it `dangerous`, but the outdated Google
	 * Play build predates that, and a permission no package declares is answered without a dialog — so a phone with the
	 * wrong Termux shows the same dead button as one whose grant was refused.
	 */
	data class Declaration(val definingPackage: String?, val runtime: Boolean) {

		/** Whether asking Android can produce a dialog at all. */
		val askable: Boolean get() = definingPackage != null && runtime

		/** One line naming the problem, or null when the declaration is exactly what it should be. */
		fun problem(): String? = when {
			definingPackage == null ->
				"No app on this phone declares Termux's Run Command permission, so Android has nothing to ask about. " +
					"The installed Termux is almost certainly the outdated Google Play build — install it from F-Droid " +
					"or its GitHub releases instead."
			!runtime ->
				"$definingPackage declares the Run Command permission as something Android grants at install time, so no " +
					"dialog can appear. That is an old Termux build; install it from F-Droid or its GitHub releases."
			else -> null
		}
	}

	/** Read the declaration. Never throws: a permission nobody declares is an answer, not an exception. */
	fun declaration(context: Context): Declaration = try {
		val info = context.packageManager.getPermissionInfo(TermuxRunCommandClient.PERMISSION_RUN_COMMAND, 0)
		Declaration(
			definingPackage = info.packageName,
			// `protectionLevel` is deprecated in favour of `getProtection()`, which arrived at API 29 — and this app's
			// floor is 26, where the replacement throws NoSuchMethodError. The field works everywhere; the warning stays.
			runtime = info.protectionLevel and PermissionInfo.PROTECTION_MASK_BASE == PermissionInfo.PROTECTION_DANGEROUS,
		)
	} catch (error: PackageManager.NameNotFoundException) {
		Declaration(null, false)
	}

	/**
	 * Ask for the grant.
	 *
	 * @return true when a request actually went out. False means nothing was asked — already granted, or swallowed by
	 * [DOUBLE_REQUEST_GUARD_MS] — so the caller says so instead of waiting for a callback that will never arrive.
	 */
	fun request(activity: Activity): Boolean {
		if (isGranted(activity)) {
			return false
		}
		val now = SystemClock.elapsedRealtime()
		if (now - lastRequestAtMs < DOUBLE_REQUEST_GUARD_MS) {
			return false
		}
		lastRequestAtMs = now
		ActivityCompat.requestPermissions(
			activity,
			arrayOf(TermuxRunCommandClient.PERMISSION_RUN_COMMAND),
			REQUEST_CODE,
		)
		return true
	}

	/**
	 * Turn an `onRequestPermissionsResult` into an [Outcome], or null when the code is not ours.
	 *
	 * [Outcome.DENIED_WITHOUT_DIALOG] is inferred, not reported: Android gives no flag for "I showed nothing". Two
	 * signals decide it — how long the answer took, and `shouldShowRequestPermissionRationale`, which is true only once
	 * a dialog has really been shown and refused. A denial that arrives instantly with no rationale is a system-side
	 * refusal, and no further taps on "Grant permission" will change it.
	 */
	fun resolve(activity: Activity, requestCode: Int, grantResults: IntArray): Outcome? {
		if (requestCode != REQUEST_CODE) {
			return null
		}
		if (grantResults.any { it == PackageManager.PERMISSION_GRANTED }) {
			return Outcome.GRANTED
		}
		val tookMs = SystemClock.elapsedRealtime() - lastRequestAtMs
		val askedTheUser = tookMs >= ANSWERED_BY_USER_MS ||
			ActivityCompat.shouldShowRequestPermissionRationale(
				activity,
				TermuxRunCommandClient.PERMISSION_RUN_COMMAND,
			)
		return if (askedTheUser) Outcome.DENIED_BY_USER else Outcome.DENIED_WITHOUT_DIALOG
	}
}
