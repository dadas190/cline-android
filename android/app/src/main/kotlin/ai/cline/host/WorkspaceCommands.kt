package ai.cline.host

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Runs one of [TargetCommands]'s scripts for a screen, wherever that target's files happen to live.
 *
 * Two transports sit behind this, and the screens must not care which one answers: Termux and proot-distro go through
 * `RUN_COMMAND`, an SSH connection through [NativeSsh] in this process. Before this existed both went out as a command
 * line handed to Termux — `ssh` for the remote case — so a phone without Termux could not browse or open a remote
 * folder at all, and even with it, the picker's "is this box reachable?" check was one more external process.
 *
 * Answers arrive on the main thread; [run] never blocks the caller.
 */
class WorkspaceCommands(private val context: Context) {

	/** Set once [dispose] has run, so an in-flight SSH result cannot post into a dead Activity. */
	private val disposed = AtomicBoolean(false)
	private val mainHandler = Handler(Looper.getMainLooper())
	private var termux: TermuxUiRunner? = null
	private var sshPool = Executors.newCachedThreadPool { runnable -> Thread(runnable, "cline-workspace-ssh").apply { isDaemon = true } }

	/**
	 * Whether the Termux-backed runner is busy, and the commands waiting for it.
	 *
	 * [TermuxUiRunner] refuses overlapping commands — the right rule for the picker's tap-driven screens, each of
	 * which disables its own buttons while one is in flight — but the workspace pages share one runner and load
	 * independently of each other: at boot the file manager's listing and the changes list's script fire together,
	 * and the refusal turned one of them into "Another command is still running." Queuing here keeps the runner's
	 * one-at-a-time rule and never drops a caller; the order is the order the screens asked.
	 *
	 * Main-thread confined: every caller is a screen or a chained file operation, and both live there.
	 */
	private var termuxBusy = false
	private val termuxQueue = ArrayDeque<() -> Unit>()
	private val runnerLock = Any()

	private companion object {
		const val TAG = "ClineWorkspaceCmds"
	}

	/** Drop the Termux receiver and stop reusing pooled SSH sessions. Call from `onDestroy`. */
	fun dispose() {
		if (!disposed.compareAndSet(false, true)) {
			return
		}
		termuxQueue.clear()
		termuxBusy = false
		synchronized(runnerLock) {
			termux?.dispose()
			termux = null
		}
		sshPool.shutdownNow()
	}

	/**
	 * Whether [target] could answer a command right now, without spending one.
	 *
	 * A saved connection needs nothing installed on this phone — [NativeSsh] holds its own key and opens its own socket
	 * — so only the Termux-backed targets wait on it. Whether a server *accepts* that key is a different question,
	 * answered by [checkConnection]; this only says whether asking is possible.
	 */
	fun ready(target: WorkspaceTarget): Boolean =
		when (target) {
			is WorkspaceTarget.Connection -> true
			else -> termuxRunner().ready()
		}

	/**
	 * Run [script] against [target].
	 *
	 * [script] arrives already composed for its target by `TargetCommands` (`homeProbe`, `ensureFolder`, …) or by
	 * `FileCommands` (the listing, read, and write scripts), which is the one layer that decides where the files live.
	 * Wrapping it again here would put a second transport inside the first — for a proot distro that means asking for
	 * `proot-distro` from inside the guest, where it does not exist, and every command dying with 127.
	 *
	 * @param onDone the captured output, on the main thread. A target that cannot run anything answers with a non-zero
	 *   exit code and the reason on stderr rather than throwing, because every caller already knows how to show that.
	 *   A Termux-backed command that finds the runner busy is not dropped — it waits its turn (see [termuxBusy]).
	 */
	fun run(target: WorkspaceTarget, script: String, timeoutMs: Long = 30_000L, onDone: (TermuxUiRunner.Output) -> Unit) {
		if (disposed.get()) {
			return
		}
		val connection = (target as? WorkspaceTarget.Connection)?.connection
		if (connection == null) {
			enqueueForTermux(script, timeoutMs, onDone)
			return
		}
		submit {
			val result = NativeSsh.run(context, connection, script, timeoutMs)
			val text = if (result.truncated) result.stderr + "\ncline: the output was truncated." else result.stderr
			// What actually went over the wire, and what came back. Without this a screen that says "it did not work" is
			// all you have: JSch logs only connection failures, so a command that ran and said nothing leaves no trace.
			Log.i(TAG, "${connection.destination()} exit=${result.exitCode} out=${result.stdout.length} err=${text.length} " +
				"cmd=\"${script.take(160)}\"")
			post { onDone(TermuxUiRunner.Output(result.stdout, text, result.exitCode, null)) }
		}
	}

	/**
	 * Start [script] on Termux without waiting for an answer — the interactive shell [SocketShell] dials
	 * back runs until its tab closes, which is nothing like the commands [run] exists for, so it skips the
	 * one-at-a-time queue entirely: nothing here blocks a later command, and nothing is listening for its
	 * result. False only when Termux cannot be asked (disposed, not installed, no permission).
	 */
	fun launchOnTermux(script: String): Boolean {
		if (disposed.get()) return false
		return termuxRunner().launch(script)
	}

	/** Run [script] on the Termux-backed runner when it is free, or behind whatever is already in flight. */
	private fun enqueueForTermux(script: String, timeoutMs: Long, onDone: (TermuxUiRunner.Output) -> Unit) {
		fun start() {
			termuxRunner().run(script, timeoutMs) { output ->
				// The caller's answer goes out before the queue drains: a chained command — the file operations'
				// chunk loop, most importantly — then enqueues itself behind whatever already waits, which is the
				// fairness the order promises. The finally is what keeps a throwing callback from wedging the
				// runner busy forever.
				try {
					onDone(output)
				} finally {
					drainTermuxQueue()
				}
			}
		}
		if (termuxBusy) {
			termuxQueue.addLast { start() }
			return
		}
		termuxBusy = true
		start()
	}

	/** Hand the runner to the next waiter, or declare it free. Main-thread only, like [run]. */
	private fun drainTermuxQueue() {
		val next = termuxQueue.removeFirstOrNull()
		if (next == null) {
			termuxBusy = false
			return
		}
		// Stay busy: the next command owns the runner until its own answer lands.
		next()
	}

	/**
	 * Reachability and nothing else, answered on the main thread.
	 *
	 * An SSH target is reachable when a session can be opened with this device's key; that is exactly what an agent will
	 * need, so the answer cannot drift from the real thing the way a TCP probe would.
	 */
	fun checkConnection(connection: SshConnection, onDone: (ok: Boolean, detail: String) -> Unit) {
		if (disposed.get()) {
			return
		}
		submit {
			// Timed, because the connect budget is what a dead server costs every row of the picker and it is otherwise
			// invisible: an unreachable host paints no card at all, so nobody can see how long the row waited for it.
			val startedAt = System.currentTimeMillis()
			val result = NativeSsh.probe(context, connection)
			val detail =
				result.stderr.ifBlank { result.stdout.trim() }.ifBlank { "the connection test returned nothing" }
			Log.i(
				TAG,
				"ssh health ${connection.destination()} ok=${result.ok} in ${System.currentTimeMillis() - startedAt}ms " +
					"err=\"${detail.take(120)}\"",
			)
			post { onDone(result.ok, detail) }
		}
	}

	// The runner is created lazily and now reached from workers too — the socket shell's opener launches
	// through it off the main thread — so the lazy creation needs a lock, not just main-thread confinement.
	private fun termuxRunner(): TermuxUiRunner = synchronized(runnerLock) {
		termux ?: TermuxUiRunner(context).also { termux = it }
	}

	private fun submit(work: () -> Unit) {
		try {
			sshPool.execute { if (!disposed.get()) work() }
		} catch (error: Exception) {
			// shutdownNow raced a screen's teardown; the caller is gone either way.
		}
	}

	/** Hand an answer back on the main thread, unless the screen that asked is already gone. */
	private fun post(answer: () -> Unit) {
		mainHandler.post { if (!disposed.get()) answer() }
	}
}
