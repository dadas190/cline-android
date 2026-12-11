package ai.cline.host

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

/**
 * Runs one of [TargetCommands]'s scripts for a screen, wherever that target's files happen to live.
 *
 * Two transports sit behind this, and the screens must not care which one answers: a distro this app owns goes through
 * [LocalProotCommandClient] — the same client the agent's commands use, so what a screen proves works is what the
 * runtime will do — and an SSH connection through [NativeSsh] in this process. Both used to be a command line handed to
 * Termux, which is why a phone without Termux could not browse or open a local folder at all.
 *
 * Answers arrive on the main thread; [run] never blocks the caller.
 */
class WorkspaceCommands(private val context: Context) {

	/**
	 * What came back from a target. [failure] replaces the exit code when the command never ran at all — no distro
	 * installed, no proot build for this ABI, a connection that could not be opened — which is the difference between
	 * "the target said no" and "nothing was asked".
	 */
	data class Output(val stdout: String, val stderr: String, val exitCode: Int?, val failure: String?) {

		val ok: Boolean get() = failure == null && exitCode == 0

		/** The most useful thing to show a human about a failed command: the reason first, then whatever was printed. */
		fun detail(): String =
			listOf(failure.orEmpty(), stderr.trim(), stdout.trim())
				.firstOrNull { it.isNotBlank() }
				?.lines()
				?.filter { it.isNotBlank() }
				?.takeLast(MAX_DETAIL_LINES)
				?.joinToString("\n")
				.orEmpty()
	}

	/** Set once [dispose] has run, so an in-flight result cannot post into a dead Activity. */
	private val disposed = AtomicBoolean(false)
	private val mainHandler = Handler(Looper.getMainLooper())
	private val appContext = context.applicationContext
	private val pool =
		Executors.newCachedThreadPool { runnable -> Thread(runnable, "cline-workspace-cmd").apply { isDaemon = true } }

	/**
	 * One client per distro, built on first use and kept: constructing one costs a staged-binary check and an executor,
	 * and a screen browses several directories in a row.
	 */
	private val prootClients = HashMap<String, LocalProotCommandClient>()

	private companion object {
		const val TAG = "ClineWorkspaceCmds"

		/** Enough of a command's tail to diagnose a failure without filling the screen with a listing. */
		private const val MAX_DETAIL_LINES = 12

		/** Slack over a command's own budget, so a slow target is reported as slow rather than as "no answer". */
		private const val RUN_SYNC_SLACK_MS = 10_000L
	}

	/** Stop reusing pooled sessions and drop every distro client. Call from `onDestroy`. */
	fun dispose() {
		if (!disposed.compareAndSet(false, true)) {
			return
		}
		prootClients.values.forEach { it.dispose() }
		prootClients.clear()
		pool.shutdownNow()
	}

	/**
	 * Whether [target] could answer a command right now, without spending one.
	 *
	 * A saved connection needs nothing installed on this phone — [NativeSsh] holds its own key and opens its own socket
	 * — so only a distro waits on anything: its rootfs has to be on disk and this device's ABI has to have a proot
	 * build in the APK. Whether a server *accepts* that key is a different question, answered by [checkConnection];
	 * this only says whether asking is possible.
	 */
	fun ready(target: WorkspaceTarget): Boolean =
		when (target) {
			is WorkspaceTarget.Connection -> true
			is WorkspaceTarget.Distro -> distroClient(target.name) != null
		}

	/**
	 * The client that would run [name]'s commands, or null when it cannot: no such container, no rootfs, or no proot
	 * binary for this device.
	 *
	 * Null rather than a client that fails later, because screens use this to decide whether to offer a row at all — and
	 * "installed but unrunnable on this ABI" has to read the same as "not installed" from here.
	 */
	private fun distroClient(name: String): LocalProotCommandClient? {
		prootClients[name]?.let { return it }
		if (ProotRuntime.deviceAbi() == null) {
			Log.w(TAG, "no in-app proot for ABI ${Build.SUPPORTED_ABIS.joinToString()}; \"$name\" cannot run")
			return null
		}
		val rootfs = DistroStore(appContext).rootfs(name) ?: return null
		return LocalProotCommandClient(
			context = appContext,
			runtime = ProotRuntime(appContext),
			rootfs = rootfs,
			onSettle = { _, _, _ -> },
		).also { prootClients[name] = it }
	}

	/**
	 * Run [script] against [target].
	 *
	 * [script] arrives already composed for its target by `TargetCommands` (`homeProbe`, `listDirectories`,
	 * `ensureFolder`, …), which is the one layer that decides where the files live. Wrapping it again here would put a
	 * second transport inside the first: for a distro that means asking for a proot from inside the guest, where it does
	 * not exist, and every command dying with 127.
	 *
	 * @param onDone the captured output, on the main thread. A target that cannot run anything answers with a non-zero
	 *   exit code and the reason on stderr rather than throwing, because every caller already knows how to show that.
	 */
	fun run(target: WorkspaceTarget, script: String, timeoutMs: Long = 30_000L, onDone: (Output) -> Unit) {
		if (disposed.get()) {
			return
		}
		when (target) {
			is WorkspaceTarget.Connection -> runOnSsh(target.connection, script, timeoutMs, onDone)
			is WorkspaceTarget.Distro -> runInDistro(target.name, script, timeoutMs, onDone)
		}
	}

	private fun runOnSsh(connection: SshConnection, script: String, timeoutMs: Long, onDone: (Output) -> Unit) {
		submit {
			val result = NativeSsh.run(appContext, connection, script, timeoutMs)
			val text = if (result.truncated) result.stderr + "\ncline: the output was truncated." else result.stderr
			// What actually went over the wire, and what came back. Without this a screen that says "it did not work" is
			// all you have: JSch logs only connection failures, so a command that ran and said nothing leaves no trace.
			Log.i(
				TAG,
				"${connection.destination()} exit=${result.exitCode} out=${result.stdout.length} err=${text.length} " +
					"cmd=\"${script.take(160)}\"",
			)
			post { onDone(Output(result.stdout, text, result.exitCode, null)) }
		}
	}

	private fun runInDistro(name: String, script: String, timeoutMs: Long, onDone: (Output) -> Unit) {
		val client = distroClient(name)
		if (client == null) {
			post {
				onDone(
					Output(
						"",
						"",
						null,
						"\"$name\" is not installed on this phone, or this device cannot run a distro.",
					),
				)
			}
			return
		}
		submit {
			val output = try {
				val request = JSONObject().put("command", script).put("timeoutMs", timeoutMs).toString()
				val (resultJson, error) = client.runSync(request, timeoutMs + RUN_SYNC_SLACK_MS)
				when {
					error != null -> Output("", "", null, error)
					resultJson == null -> Output("", "", null, "the distro returned no result")
					else -> parse(resultJson)
				}
			} catch (error: Exception) {
				Output("", "", null, "the command could not be run: ${error.message}")
			}
			Log.i(TAG, "distro $name exit=${output.exitCode} out=${output.stdout.length} cmd=\"${script.take(160)}\"")
			post { onDone(output) }
		}
	}

	private fun parse(resultJson: String): Output = try {
		val json = JSONObject(resultJson)
		Output(
			stdout = json.optString("stdout"),
			stderr = json.optString("stderr"),
			exitCode = if (json.has("exitCode")) json.optInt("exitCode") else null,
			failure = null,
		)
	} catch (error: Exception) {
		Output("", "", null, "the distro's result could not be read: ${error.message}")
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

	private fun submit(work: () -> Unit) {
		try {
			pool.execute { if (!disposed.get()) work() }
		} catch (error: Exception) {
			// shutdownNow raced a screen's teardown; the caller is gone either way.
		}
	}

	/** Hand an answer back on the main thread, unless the screen that asked is already gone. */
	private fun post(answer: () -> Unit) {
		mainHandler.post { if (!disposed.get()) answer() }
	}
}
