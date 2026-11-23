package ai.cline.host

import android.app.Application
import android.content.Intent
import android.os.Bundle
import android.util.Log
import java.util.Collections

/**
 * Whether Cline is on screen right now, and the one place that knows.
 *
 * The keep-alive service needs this to decide what a running turn costs the battery: while the user can see the
 * transcript, the screen is already holding the CPU awake and a wake lock would only drain it, so [ClineForegroundService]
 * takes one only after the app goes away — which is precisely when nothing else keeps the runtime's timer queue moving.
 *
 * Counting started Activities rather than watching one Activity's lifecycle callbacks matters here: Cline has four of
 * them ([MainActivity], the workspace picker, the distro and SSH managers, the folder browser), and a turn keeps running
 * behind every one of them. The app is foreground while any of them is started — including while a permission dialog or
 * Termux is in front of it, which is exactly when a command result has to arrive.
 */
class ClineApplication : Application(), Application.ActivityLifecycleCallbacks {

	companion object {
		private const val TAG = "ClineAppState"

		/** Started Activities. Anything above zero means something of the user's is on screen. */
		@Volatile
		private var startedActivities = 0

		/** Foreground transitions, main thread. Synchronized because a watcher registers from any thread. */
		private val watchers = Collections.synchronizedList(mutableListOf<(Boolean) -> Unit>())

		/** True while an Activity of this app is started (not merely alive). */
		fun isForeground(): Boolean = startedActivities > 0

		/**
		 * Watch foreground transitions. The current state is delivered immediately — on the calling thread, so a watcher
		 * that touches its own state must hop to its own looper — which means a caller cannot miss a change that happened
		 * while it was wiring itself up.
		 */
		fun addWatcher(watcher: (Boolean) -> Unit) {
			watchers.add(watcher)
			watcher(isForeground())
		}

		fun removeWatcher(watcher: (Boolean) -> Unit) {
			watchers.remove(watcher)
		}
	}

	override fun onCreate() {
		super.onCreate()
		registerActivityLifecycleCallbacks(this)
		// Before any screen draws itself: the workspace picker is usually the first thing on screen, and it reads its whole
		// colour scheme while building its views. Loading later would show a grey frame of the theme on a phone that is in
		// Sparkle mode, then flip — see [Glitter].
		Glitter.load(this)
	}

	override fun onActivityStarted(activity: android.app.Activity) {
		startedActivities += 1
		if (startedActivities == 1) {
			Log.d(TAG, "app is now in the foreground")
			notifyWatchers(true)
		}
	}

	override fun onActivityStopped(activity: android.app.Activity) {
		startedActivities = (startedActivities - 1).coerceAtLeast(0)
		if (startedActivities == 0) {
			Log.d(TAG, "app is now in the background")
			notifyWatchers(false)
		}
	}

	private fun notifyWatchers(foreground: Boolean) {
		// Copy first: a watcher may unregister itself from inside its own callback.
		for (watcher in watchers.toList()) {
			try {
				watcher(foreground)
			} catch (error: Exception) {
				Log.w(TAG, "a foreground watcher failed", error)
			}
		}
	}

	override fun onActivityCreated(activity: android.app.Activity, savedInstanceState: Bundle?) = Unit

	override fun onActivityResumed(activity: android.app.Activity) = Unit

	override fun onActivityPaused(activity: android.app.Activity) = Unit

	override fun onActivitySaveInstanceState(activity: android.app.Activity, outState: Bundle) = Unit

	override fun onActivityDestroyed(activity: android.app.Activity) = Unit
}