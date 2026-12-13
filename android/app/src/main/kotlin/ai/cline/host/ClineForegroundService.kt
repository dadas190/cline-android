package ai.cline.host

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Keeps a running turn alive while Cline is minimized.
 *
 * Without this, minimizing the app makes the process a cached one and leaves the device free to doze, which costs a
 * running turn twice over:
 *
 *  - **The process goes first.** A cached process is the low-memory killer's first target, and it takes the Javet
 *    runtime with it — the in-flight provider request, the pending Termux result, the whole turn.
 *  - **Then the clock stops.** libuv never runs in this runtime, so `ClineHostEngine.timerTick` is what makes every
 *    `setTimeout` fire (see `assets/host/boot.js`). That is a `Handler.postDelayed` loop with no wake lock: once the CPU
 *    sleeps there is no tick, so `await sleep()`, retry backoff and the streaming flush stop. The turn does not pause —
 *    it sits unfired until something wakes the device, and provider network access is suspended in the same breath.
 *
 * So this service runs for as long as a turn is live, which holds the process at foreground-service priority, and keeps a
 * partial wake lock *only* while work is executing with the app off screen. A turn waiting on an approval keeps the
 * process but not the CPU: nothing is being computed, and burning battery waiting for a human is not a trade worth making.
 *
 * When the turn *ends* while the app is away, the service stops — but the heads-up saying so outlives it. A completed,
 * errored or cancelled turn posts its notice a heartbeat before the service comes down, and that notice is a message to
 * the user rather than an artifact of the service (see [terminalNoticeOutlivesService]); cancelling it on the way down
 * is what once made a finished turn leave no notification at all.
 *
 * Phases arrive from the host runtime (`TurnTracker.onPhase` → `boot.js` → `ClineNative.onTurnState`). Kotlin never
 * infers turn state by reading transcript frames: if the host stops reporting, the last reported phase stands, and
 * [ClineHostEngine.dispose] is what ends it.
 */
class ClineForegroundService : Service() {

	companion object {
		private const val TAG = "ClineKeepAlive"

		const val ACTION_PHASE = "ai.cline.host.action.TURN_PHASE"
		const val EXTRA_PHASE = "ai.cline.host.extra.PHASE"
		const val EXTRA_LABEL = "ai.cline.host.extra.LABEL"

		/** Cline's own alert preference, carried with every phase so a heads-up is never louder than the user allowed. */
		const val EXTRA_NOTIFY = "ai.cline.host.extra.NOTIFY"

		/** Ongoing and silent: the user opted into this work, so it says once that it is running and then holds still. */
		private const val CHANNEL_WORK = "cline_turn"

		/** Heads-up: the agent is blocked on something only the user can do, or it finished while they were away. */
		private const val CHANNEL_ATTENTION = "cline_attention"

		private const val WORK_NOTIFICATION_ID = 4712
		private const val ATTENTION_NOTIFICATION_ID = 4713

		/**
		 * How long a wake lock is taken for at a time, and how often the service re-checks itself.
		 *
		 * The timeout is the safety net: a wake lock that outlived its turn would drain a phone overnight, so it is
		 * always bounded and re-taken while work continues rather than acquired once for "however long it takes".
		 */
		private const val WAKE_LOCK_MS = 5 * 60_000L

		private const val WAKE_LOCK_TAG = "Cline::TurnWork"

		/**
		 * How long a settled keep-alive lingers before stopping itself, so a turn that starts inside Android's teardown
		 * window can take this instance over rather than be destroyed with it — see [stopIfStillSettled]. Long enough for
		 * the host's next phase report (a send reaches one in milliseconds), short enough that an idle app hands the
		 * process back to the low-memory killer promptly. Nothing is held meanwhile: no notification, no wake lock.
		 */
		private const val SETTLE_BEFORE_STOP_MS = 2_000L

		/** The live instance, so a phase change is delivered in-process instead of through another service start. */
		@Volatile
		private var instance: ClineForegroundService? = null

		/**
		 * Whether the keep-alive is up right now — for diagnostics and for anything that must not double-start it.
		 *
		 * A service that has already handed back its notification and wake lock and is only waiting out
		 * [SETTLE_BEFORE_STOP_MS] keeps nothing alive and does not count: whoever asks wants to know whether a turn has a
		 * shield, and one that lost it two seconds ago must not be reported as still covered.
		 */
		fun isRunning(): Boolean = instance?.settling == false

		/**
		 * Clear the attention slot, for the moment the chat itself is on screen: a heads-up about a turn the
		 * user is now looking at is noise the transcript has already answered.
		 *
		 * [MainActivity] calls this from its `onResume`. While the service is alive it reaches the same cancel
		 * through its own [foregroundWatcher], but a *terminal* notice outlives the service on purpose (see
		 * [terminalNoticeOutlivesService]) — and the watcher goes down with it, so nothing else would clear
		 * that notice when the user comes back. Cancelling an id nothing is posted under is a no-op.
		 */
		fun dismissAttention(context: Context) {
			val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
			manager.cancel(ATTENTION_NOTIFICATION_ID)
		}

		/**
		 * Report a turn-phase change from the host runtime.
		 *
		 * While the service already runs, the phase goes straight to it: `startForegroundService` from the background is
		 * forbidden on Android 12+, and a turn *ending* with the app minimized is exactly that — so reaching the service
		 * through an Intent to stop it would throw at the one moment it matters most. Only the phases that need
		 * foreground priority start it, and those begin when the user taps send with the app in front of them.
		 */
		fun onTurnPhase(context: Context, phase: String, workspaceLabel: String?, notify: Boolean) {
			val live = instance
			if (live != null) {
				live.submit(phase, workspaceLabel, notify)
				return
			}
			if (keepAliveFor(phase) == KeepAlive.DONE) {
				// Nothing running and nothing that needs to be: a settled phase is already the end state.
				return
			}
			val intent = Intent(context, ClineForegroundService::class.java)
				.setAction(ACTION_PHASE)
				.putExtra(EXTRA_PHASE, phase)
				.putExtra(EXTRA_LABEL, workspaceLabel.orEmpty())
				.putExtra(EXTRA_NOTIFY, notify)
			try {
				ContextCompat.startForegroundService(context, intent)
			} catch (error: Exception) {
				// Android refused a background start. The turn still runs while the app is visible; it just earns no
				// protection once the user has walked away, which is worth a log line rather than a crash.
				Log.w(TAG, "could not start the keep-alive for phase '$phase': ${error.javaClass.simpleName}")
			}
		}

		/** The host runtime is going away: nothing left to keep alive, whatever the last phase said. */
		fun onHostDisposed(context: Context) {
			instance?.submit("idle", null, false)
			runCatching { context.stopService(Intent(context, ClineForegroundService::class.java)) }
				.onFailure { Log.w(TAG, "stopping the keep-alive failed", it) }
		}
	}

	private val handler = Handler(Looper.getMainLooper())

	private var wakeLock: PowerManager.WakeLock? = null

	/** The last phase the host reported. Everything this service does is derived from it. */
	private var phase = "idle"

	/**
	 * Whether this service has handed back the shield and is waiting to be stopped — see [stopIfStillSettled].
	 *
	 * Volatile because [isRunning] answers from any thread while the flag is only ever written on the service's own.
	 */
	@Volatile
	private var settling = false

	/** The most recent start id, so a stop can be refused when a newer start has arrived since. */
	@Volatile
	private var lastStartId = 0

	/** The workspace the chat shows, as notification subtext — which of several projects is working. */
	private var workspaceLabel: String? = null

	/**
	 * Cline's own alert preference (`AutoApprovalSettings.enableNotifications`), reported with every phase.
	 *
	 * It gates only the heads-up. The ongoing notification stays whatever this says, because Android requires one of a
	 * foreground service and it makes no sound; suppressing it would mean giving up the keep-alive itself, which is work
	 * the user did ask for.
	 */
	private var notifyEnabled = true

	/** [SystemClock.elapsedRealtime] when this run of work began; 0 while nothing is computing. */
	private var workStartedAtMs = 0L

	/**
	 * Set when [postAttention] posts a *terminal* notice — one saying a turn ended (completed, errored, or was
	 * cancelled) rather than that it is waiting on the user.
	 *
	 * Those notices are messages to the user, not artifacts of the service: the service stops a heartbeat after
	 * posting one, and [onDestroy] cancelling every notification on the way out is what made a finished turn
	 * leave nothing at all — the ongoing "working" row gone with `STOP_FOREGROUND_REMOVE`, and the "Cline
	 * finished the task" row cancelled milliseconds after it was posted. Waiting-on-you notices keep the service
	 * alive and so never hit that; terminal ones now outlive it.
	 *
	 * Outliving the service cannot leave stale debris either: the notice is auto-cancelled when tapped, the next
	 * turn cancels it the moment work resumes, and the app coming to the foreground cancels it — [MainActivity]
	 * clears the slot on every resume, because the chat then shows everything the notice says and no watcher
	 * of this service is left to do it. Anything else in the attention slot — a pending approval when the
	 * host was disposed, say — is still cancelled on the way down, because that notice describes work that no
	 * longer exists.
	 */
	private var terminalNoticeOutlivesService = false

	override fun onCreate() {
		super.onCreate()
		instance = this
		createChannels()
		ClineApplication.addWatcher(foregroundWatcher)
		Log.i(TAG, "keep-alive service created")
	}

	override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
		// Android tears the service down if a `startForegroundService` is not answered with `startForeground`, so this
		// happens before the phase is read — even for a phase that turns straight around and stops us again.
		startAsForeground(buildWorkNotification())
		// A start of our own reclaims the service from a stop it scheduled for itself: this is a fresh phase arriving
		// while the old one was still winding down, which is exactly the case [stopIfStillSettled] exists to survive.
		lastStartId = startId
		settling = false
		handler.removeCallbacks(stopIfStillSettled)
		val reported = intent?.getStringExtra(EXTRA_PHASE)
		if (reported != null) {
			applyPhase(reported, intent.getStringExtra(EXTRA_LABEL), intent.getBooleanExtra(EXTRA_NOTIFY, notifyEnabled))
		} else {
			// A redelivery with no extras: keep whatever was running and re-arm the clock under it.
			handler.removeCallbacks(tick)
			handler.postDelayed(tick, WAKE_LOCK_MS)
		}
		// Never restarted by the system: a keep-alive with no turn behind it would only show a notification that lies.
		return START_NOT_STICKY
	}

	override fun onBind(intent: Intent?): IBinder? = null

	override fun onTaskRemoved(rootIntent: Intent?) {
		// Swiping Cline away leaves the service running by default (`stopWithTask` is false), which is what a music app
		// does and what a turn needs: work the user started belongs to them, not to the task thumbnail. A settled
		// service has nothing left to do, so it goes.
		if (keepAliveFor(phase) == KeepAlive.DONE) {
			stopSelf()
		} else {
			Log.i(TAG, "task removed while phase '$phase' is live; keeping the turn alive")
		}
		super.onTaskRemoved(rootIntent)
	}

	override fun onDestroy() {
		instance = null
		handler.removeCallbacks(tick)
		handler.removeCallbacks(stopIfStillSettled)
		ClineApplication.removeWatcher(foregroundWatcher)
		releaseWakeLock("service destroyed")
		notificationManager().cancel(WORK_NOTIFICATION_ID)
		if (!terminalNoticeOutlivesService) {
			// Every attention row still up describes work this service is no longer keeping alive — a
			// pending approval when the host was disposed, a question answered a different way — so it
			// goes with the service. A terminal notice ("finished", "errored", "cancelled") is exempt:
			// it is the message that the turn the user started is over, and cancelling it here was
			// what left a completed turn with no notification at all. See [terminalNoticeOutlivesService].
			notificationManager().cancel(ATTENTION_NOTIFICATION_ID)
		}
		super.onDestroy()
	}

	/** Deliver a phase from any thread: every mutation happens on the service's own looper. */
	fun submit(nextPhase: String, label: String?, notify: Boolean) {
		handler.post { applyPhase(nextPhase, label, notify) }
	}

	/**
	 * Foreground transitions, so the wake lock tracks what it is actually for.
	 *
	 * With the screen on and the transcript in front of the user, Android already keeps the CPU; taking the lock then
	 * would only drain the battery. It matters the moment they leave — and coming back releases it again, which also
	 * bounds how long one can be held if a phase signal is ever lost.
	 */
	private val foregroundWatcher: (Boolean) -> Unit = { foreground ->
		handler.post {
			if (foreground) {
				// The chat itself now shows whatever is pending; a heads-up about it would be noise.
				notificationManager().cancel(ATTENTION_NOTIFICATION_ID)
			} else {
				postAttention()
			}
			updateWakeLock()
		}
	}

	/** Re-arm cadence: refresh the elapsed time the notification shows and re-take the bounded wake lock. */
	private val tick = object : Runnable {
		override fun run() {
			when (keepAliveFor(phase)) {
				KeepAlive.WORKING -> {
					updateWorkNotification()
					updateWakeLock()
					handler.postDelayed(this, WAKE_LOCK_MS)
				}

				// Still resumable, still the user's move: no CPU, but stay up so an approval can be answered hours later.
				KeepAlive.WAITING_FOR_USER -> handler.postDelayed(this, WAKE_LOCK_MS)

				KeepAlive.DONE -> stopKeepingAlive()
			}
		}
	}

	private fun applyPhase(nextPhase: String, label: String?, notify: Boolean) {
		if (!label.isNullOrBlank()) {
			workspaceLabel = label
		}
		notifyEnabled = notify
		val wasWorking = keepAliveFor(phase) == KeepAlive.WORKING
		phase = nextPhase
		Log.i(TAG, "turn phase -> $nextPhase${if (wasWorking) " (work was running)" else ""}")
		when (keepAliveFor(nextPhase)) {
			KeepAlive.WORKING -> {
				if (!wasWorking) {
					workStartedAtMs = SystemClock.elapsedRealtime()
				}
				// Work resumed: whatever it was waiting for has been answered.
				notificationManager().cancel(ATTENTION_NOTIFICATION_ID)
				startAsForeground(buildWorkNotification())
			}

			KeepAlive.WAITING_FOR_USER -> {
				workStartedAtMs = 0L
				startAsForeground(buildWorkNotification())
				postAttention()
			}

			// A turn that ends without the completion tool settles on `idle`, which has no copy of its
			// own — but from a backgrounded phone that ending is still the one thing worth a heads-up,
			// so a transition out of WORKING gets a generic one. Every other road to `idle` (opening a
			// stored conversation, clearing, deleting) is a foreground user action, which
			// [postAttention] declines to interrupt anyway.
			KeepAlive.DONE -> {
				postAttention(allowQuietEndNotice = wasWorking)
				stopKeepingAlive()
			}
		}
		updateWakeLock()
		handler.removeCallbacks(tick)
		if (keepAliveFor(nextPhase) != KeepAlive.DONE) {
			// A live phase reclaims the service from a stop scheduled while it looked finished, and clears the flag a
			// concurrent [isRunning] read may already be answering from.
			handler.removeCallbacks(stopIfStillSettled)
			settling = false
			handler.postDelayed(tick, WAKE_LOCK_MS)
		}
	}

	/** Fires the stop a settled phase scheduled, unless work has reclaimed this service in the meantime. */
	private val stopIfStillSettled = Runnable {
		if (keepAliveFor(phase) == KeepAlive.DONE) {
			handler.removeCallbacks(tick)
			Log.i(TAG, "keep-alive stopped: phase '$phase' settled")
			stopSelfResult(lastStartId)
		} else {
			Log.i(TAG, "settled keep-alive reclaimed by phase '$phase'; not stopping")
		}
	}

	/**
	 * End the keep-alive — a few seconds after it settled, not on the spot.
	 *
	 * `stopSelf()` is unconditional, and [instance] only clears in [onDestroy], so a turn that starts inside Android's
	 * teardown window is routed to this dying instance by [onTurnPhase]: it re-posts its notification there, sees no
	 * reason to start a service (an instance answers), and is destroyed with it. The next thing the phone hears is that
	 * turn's terminal notice — after a run that had neither foreground priority nor a wake lock, which is the exact
	 * failure this class exists to prevent, arriving as silence.
	 *
	 * So a settled phase gives up the notification and the lock immediately (nothing is owed to them) and stops only if
	 * nothing has claimed work since. A live phase in the window removes [stopIfStillSettled] from [applyPhase] /
	 * [onStartCommand], which is the same re-arming those already do for a phase change inside a turn — no new state,
	 * just a stop that can still be talked out of. `stopSelfResult` rather than `stopSelf`, so a start this service has
	 * not seen yet also refuses the stop.
	 */
	private fun stopKeepingAlive() {
		releaseWakeLock("turn settled")
		ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
		settling = true
		handler.removeCallbacks(stopIfStillSettled)
		handler.postDelayed(stopIfStillSettled, SETTLE_BEFORE_STOP_MS)
	}

	private fun updateWorkNotification() {
		notificationManager().notify(WORK_NOTIFICATION_ID, buildWorkNotification())
	}

	private fun startAsForeground(notification: Notification) {
		val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
			// `specialUse` is the honest label — an agent finishing a task the user started matches none of the
			// predefined types — and its subtype property in the manifest is what Android 14 requires alongside it.
			ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
		} else {
			0
		}
		try {
			ServiceCompat.startForeground(this, WORK_NOTIFICATION_ID, notification, type)
		} catch (error: Exception) {
			// Android 12+ can refuse a service that came up from the background. The turn is not lost, only its shield.
			Log.w(TAG, "could not go foreground: ${error.javaClass.simpleName}: ${error.message}")
		}
	}

	private fun updateWakeLock() {
		val hold = keepAliveFor(phase) == KeepAlive.WORKING && !ClineApplication.isForeground()
		if (!hold) {
			releaseWakeLock("phase '$phase' needs no CPU")
			return
		}
		val lock = wakeLock ?: newWakeLock().also { wakeLock = it }
		// Reference counting is off, so re-acquiring refreshes the expiry instead of stacking counts and one release()
		// always suffices — which is the only way a bounded lock stays both renewable and impossible to leak.
		if (!lock.isHeld) {
			lock.acquire(WAKE_LOCK_MS)
			Log.i(TAG, "wake lock taken for a turn running in the background")
		}
	}

	private fun releaseWakeLock(reason: String) {
		val lock = wakeLock ?: return
		if (lock.isHeld) {
			lock.release()
			Log.i(TAG, "wake lock released: $reason")
		}
	}

	private fun newWakeLock(): PowerManager.WakeLock {
		val power = getSystemService(Context.POWER_SERVICE) as PowerManager
		return power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG).apply { setReferenceCounted(false) }
	}

	/**
	 * The heads-up the user actually needs: something is blocked on them, or the turn ended while they were elsewhere.
	 * Nothing is posted while the app is open — the transcript already says all of it.
	 *
	 * [allowQuietEndNotice] is set only for a phase transition out of WORKING into a settled phase that has no copy
	 * of its own (`idle` — a turn that ended without the completion tool). The turn still ended, and away from the
	 * phone it is still worth saying so; the generic line stands in for the phase-specific one.
	 */
	private fun postAttention(allowQuietEndNotice: Boolean = false) {
		if (ClineApplication.isForeground()) {
			return
		}
		if (!notifyEnabled) {
			// Cline's own "notify me" toggle is off. The turn still gets kept alive and the ongoing row still says what it
			// is waiting on — this only declines to interrupt.
			Log.i(TAG, "heads-up suppressed: Cline's notification setting is off (phase '$phase')")
			return
		}
		val copy =
			attentionCopy(phase) ?: AttentionCopy("Cline finished", "Tap to see the latest message").takeIf { allowQuietEndNotice } ?: return
		val notification = NotificationCompat.Builder(this, CHANNEL_ATTENTION)
			.setSmallIcon(R.drawable.ic_launcher_monochrome)
			.setContentTitle(copy.title)
			.setContentText(copy.body ?: workspaceLabel.orEmpty())
			.setContentIntent(openAppIntent())
			.setAutoCancel(true)
			.setOnlyAlertOnce(true)
			.build()
		notificationManager().notify(ATTENTION_NOTIFICATION_ID, notification)
		if (keepAliveFor(phase) == KeepAlive.DONE) {
			// A terminal notice: the service is about to stop — the DONE branch of [applyPhase] always calls
			// [stopKeepingAlive] right after this — and this row has to survive that teardown to be seen at
			// all, see [terminalNoticeOutlivesService]. Waiting-on-you notices keep the service up and are
			// cancelled with it like everything else.
			terminalNoticeOutlivesService = true
			Log.i(TAG, "terminal notice posted for phase '$phase'; it outlives the service")
		}
	}

	private fun buildWorkNotification(): Notification {
		val text = when (keepAliveFor(phase)) {
			KeepAlive.WORKING -> {
				val minutes = elapsedMinutes()
				if (minutes > 0) "Working · $minutes min" else "Working"
			}

			KeepAlive.WAITING_FOR_USER ->
				if (phase == "awaiting_followup") "Waiting for your answer" else "Waiting for you to approve a step"

			KeepAlive.DONE -> "Nothing running"
		}
		return NotificationCompat.Builder(this, CHANNEL_WORK)
			.setSmallIcon(R.drawable.ic_launcher_monochrome)
			.setContentTitle("Cline")
			.setContentText(text)
			.setSubText(workspaceLabel?.takeIf { it.isNotBlank() })
			.setStyle(NotificationCompat.BigTextStyle().bigText(text))
			.setContentIntent(openAppIntent())
			.setOngoing(true)
			.setOnlyAlertOnce(true)
			.setLocalOnly(true)
			.apply { if (keepAliveFor(phase) == KeepAlive.WORKING) setProgress(0, 0, true) }
			.build()
	}

	/** Tapping either notification comes back to the chat — `singleTask`, so the running turn is still there. */
	private fun openAppIntent(): PendingIntent {
		val intent = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
		return PendingIntent.getActivity(
			this,
			0,
			intent,
			PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
		)
	}

	private fun elapsedMinutes(): Int =
		if (workStartedAtMs == 0L) 0 else ((SystemClock.elapsedRealtime() - workStartedAtMs) / 60_000L).toInt()

	private fun notificationManager(): NotificationManager =
		getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

	private fun createChannels() {
		val manager = notificationManager()
		manager.createNotificationChannel(
			NotificationChannel(CHANNEL_WORK, "Cline is working", NotificationManager.IMPORTANCE_LOW).apply {
				description = "Shows while Cline runs a task, so you can leave the app and still see that it is."
				setShowBadge(false)
			},
		)
		manager.createNotificationChannel(
			NotificationChannel(CHANNEL_ATTENTION, "Cline needs you", NotificationManager.IMPORTANCE_HIGH).apply {
				description = "An alert when a task is waiting on your approval, and one when it ends while you are away."
			},
		)
	}
}

/** What a turn phase means for keeping the process and CPU available. One table, so the policy has one home. */
private enum class KeepAlive {
	/** The agent is computing or waiting on a provider/tool — the CPU has to stay available. */
	WORKING,

	/** A card is up and the next move belongs to the user: keep the process, release the CPU. */
	WAITING_FOR_USER,

	/** Settled — completed, failed, cancelled or idle. */
	DONE,
}

/**
 * Map a host phase onto [KeepAlive]. Unknown phases land on [KeepAlive.DONE] on purpose: an unrecognized name means the
 * host is not reporting live work, and silently holding a wake lock for something this file has never heard of is the
 * worse way to be wrong about battery.
 */
private fun keepAliveFor(phase: String): KeepAlive = when (phase) {
	"streaming" -> KeepAlive.WORKING
	"awaiting_approval", "awaiting_followup" -> KeepAlive.WAITING_FOR_USER
	else -> KeepAlive.DONE
}

private data class AttentionCopy(val title: String, val body: String?)

/** The sentence for a phase, or null when nothing here is worth interrupting the user for. */
private fun attentionCopy(phase: String): AttentionCopy? = when (phase) {
	"awaiting_approval" -> AttentionCopy("Cline needs your approval", "A step is waiting — tap to review it")
	"awaiting_followup" -> AttentionCopy("Cline has a question", "Tap to answer and let the task continue")
	"completed" -> AttentionCopy("Cline finished the task", null)
	"error" -> AttentionCopy("Cline hit an error", "Tap to see what went wrong")
	"resumable" -> AttentionCopy("Task cancelled", "Tap to resume it")
	else -> null
}
