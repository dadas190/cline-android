package ai.cline.host

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast

/**
 * What the device has to provide before a workspace can run, and how to say so in terms of what the user can do about it.
 *
 * Three layers, checked in this order, because each decides whether the next is even worth asking about:
 *
 *  1. **Termux itself** — installed, granted `RUN_COMMAND`, opened once so its `$PREFIX` exists, and willing to take
 *     commands from another app (`allow-external-apps`). Without these nothing can be probed or executed at all, so a
 *     screen greys out entirely and names which of the four is missing.
 *  2. **A package inside Termux** — `proot-distro` for distro workspaces, `openssh` for remote ones. Neither is required
 *     by the app, each is required by one option group: that group greys out with an install action and the rest of the
 *     screen keeps working. Saying "No distros installed yet." when proot-distro itself is absent is a lie a user cannot
 *     act on.
 *  3. **The target behind a saved choice** — a server that no longer accepts this phone's key, a distro removed in
 *     Termux. That one row greys out; the others stay selectable.
 *
 * Layer 1 and 2 come back from [environmentProbe] as a single command: every Termux call is a service round trip with a
 * watchdog behind it, these screens re-check on resume, and a script that ran end to end *is* the proof Termux works —
 * no separate "is it alive" question to get wrong.
 */
object Requirements {
	/** Line prefixes of [environmentProbe]'s output. Fixed strings, so matching them needs no parsing. */
	const val TOOL_PREFIX = "CLINE_TOOL "
	const val MISSING_TOOL_PREFIX = "CLINE_NO_TOOL "
	const val DISTRO_PREFIX = "CLINE_DISTRO "

	/** Printed last. Without it the reply is treated as a failure: half a listing must not read as "nothing installed". */
	const val DONE = "CLINE_ENV_DONE"

	/** The environment probe is two `command -v` tests and a distro list; it answers in well under a second. */
	const val PROBE_TIMEOUT_MS = 20_000L

	/** Outlasts [SshTarget]'s short health-check `ConnectTimeout`, not a full 15-second handshake plus key generation. */
	const val SSH_PROBE_TIMEOUT_MS = 25_000L

	/** `pkg install` downloads from the Termux repositories; slower than a probe, far faster than an image pull. */
	const val PACKAGE_TIMEOUT_MS = 5L * 60L * 1000L

	/**
	 * The fix for the one blocker that cannot be automated: Termux will not run the command that opens it to external
	 * callers, because refusing external callers is the policy being asked about.
	 */
	const val EXTERNAL_APPS_COMMAND =
		"mkdir -p ~/.termux && echo 'allow-external-apps=true' >> ~/.termux/termux.properties && termux-reload-settings"

	/** Where to get Termux. F-Droid and GitHub releases are the maintained channels; the Play build is stale upstream. */
	const val TERMUX_FDROID = "https://f-droid.org/packages/com.termux/"
	const val TERMUX_GITHUB = "https://github.com/termux/termux-app/releases"

	/**
	 * Which tools exist inside Termux and which distros are installed.
	 *
	 * Distros come from `proot-distro list -q`, so an empty list means *installed but none configured* — different from
	 * [UNKNOWN], where nothing is known because the probe never ran. Conflating them is what made a missing proot-distro
	 * look like an empty distro list.
	 */
	data class Environment(val prootDistro: Boolean, val ssh: Boolean, val distros: List<String>) {
		fun has(pkg: TermuxPackage): Boolean = when (pkg) {
			TermuxPackage.PROOT_DISTRO -> prootDistro
			TermuxPackage.OPENSSH -> ssh
		}

		companion object {
			/** Optional groups stay grey until a probe answers, rather than offering a guess the user can pick. */
			val UNKNOWN = Environment(false, false, emptyList())
		}
	}

	/** Hand [script] to Termux and have it report which tools exist and which distros are installed. */
	fun environmentProbe(): String =
		buildString {
			for (pkg in TermuxPackage.entries) {
				append("if command -v ").append(pkg.command).append(" >/dev/null 2>&1; then\n")
				append("  echo '").append(TOOL_PREFIX).append(pkg.command).append("'\n")
				if (pkg == TermuxPackage.PROOT_DISTRO) {
					// `list -q` prints one container name per line. Word-splitting is safe: a name that is not a
					// `TargetCommands.isDistroName` match is dropped on the way in, so none can carry whitespace anyway.
					append("  for d in $(proot-distro list -q 2>/dev/null); do printf '%s%s\\n' '")
						.append(DISTRO_PREFIX)
						.append("' \"\$d\"; done\n")
				}
				append("else\n")
				append("  echo '").append(MISSING_TOOL_PREFIX).append(pkg.command).append("'\n")
				append("fi\n")
			}
			append("echo '").append(DONE).append("'\n")
		}

	/**
	 * Read a probe reply, or null when it cannot be trusted.
	 *
	 * Null means "ask [diagnose] what went wrong" instead of returning an empty environment: a command that died half way
	 * through would otherwise report no tools and no distros installed, which is the exact misreading this file exists to
	 * stop.
	 */
	fun parseEnvironment(output: TermuxUiRunner.Output): Environment? {
		if (!output.ok) {
			return null
		}
		var prootDistro = false
		var ssh = false
		val distros = mutableListOf<String>()
		var completed = false
		for (raw in output.stdout.lines()) {
			val line = raw.trim()
			when {
				line == DONE -> completed = true
				line == TOOL_PREFIX + TermuxPackage.PROOT_DISTRO.command -> prootDistro = true
				line == TOOL_PREFIX + TermuxPackage.OPENSSH.command -> ssh = true
				line.startsWith(DISTRO_PREFIX) -> {
					val name = line.substring(DISTRO_PREFIX.length).trim()
					if (TargetCommands.isDistroName(name) && name !in distros) {
						distros.add(name)
					}
				}
			}
		}
		if (!completed) {
			return null
		}
		return Environment(prootDistro, ssh, distros)
	}

	/**
	 * Why commands are not running, preferring the facts that can be checked without asking Termux.
	 *
	 * The two local checks come first because they are certain and free. Only then does the reply text decide between the
	 * failures that look identical from here: Termux refusing on policy (`allow-external-apps`), Termux having never been
	 * opened (no `$PREFIX`, so no `bash` to exec — which Termux reports as the useless `Error Code: 150`), and Termux not
	 * answering at all. Getting these apart is the whole point: each has a different fix, and one of them the app can do
	 * itself.
	 */
	fun diagnose(termuxInstalled: Boolean, permissionGranted: Boolean, output: TermuxUiRunner.Output?): TermuxBlocker {
		if (!termuxInstalled) {
			return TermuxBlocker.NOT_INSTALLED
		}
		if (!permissionGranted) {
			return TermuxBlocker.PERMISSION
		}
		if (output == null) {
			return TermuxBlocker.UNRESPONSIVE
		}
		val text = listOf(output.failure, output.stderr, output.stdout).joinToString("\n")
		return when {
			text.contains("allow-external-apps") -> TermuxBlocker.EXTERNAL_APPS
			// Our own client settles a command before sending it when the grant is missing or the package is gone; after a
			// revocation mid-screen those strings are all that arrives, and they still name the fix.
			text.contains(PERMISSION_REFUSAL) -> TermuxBlocker.PERMISSION
			text.contains(NOT_INSTALLED_REFUSAL) -> TermuxBlocker.NOT_INSTALLED
			output.exitCode == NO_PREFIX_EXIT_CODE || text.contains("Error Code: $NO_PREFIX_EXIT_CODE") ->
				TermuxBlocker.NEVER_OPENED
			// "no reply before the watchdog fired" and "Termux replied with no usable bundle" are this client's own
			// wording, so matching them is matching a string we wrote rather than guessing at Termux's.
			output.failure != null &&
				(output.failure.contains("did not answer") || output.failure.contains("never answered")) ->
				TermuxBlocker.NEVER_OPENED
			else -> TermuxBlocker.UNKNOWN
		}
	}

	/**
	 * The local half of [diagnose]: what is already wrong before a command has been tried.
	 *
	 * Null means "worth probing" — not "ready": the probe still decides whether Termux will actually take orders.
	 */
	fun localBlocker(termuxInstalled: Boolean, permissionGranted: Boolean): TermuxBlocker? = when {
		!termuxInstalled -> TermuxBlocker.NOT_INSTALLED
		!permissionGranted -> TermuxBlocker.PERMISSION
		else -> null
	}

	/** The sentence a screen shows for this blocker, with the command's own complaint underneath when there is one. */
	fun message(blocker: TermuxBlocker, detail: String = ""): String {
		val base = when (blocker) {
			TermuxBlocker.NONE -> ""
			TermuxBlocker.NOT_INSTALLED ->
				"Termux is not installed. Cline runs every command through it, so nothing can be checked or executed " +
					"until it is there — and it has to be opened once afterwards to finish setting itself up."
			TermuxBlocker.PERMISSION ->
				"Cline does not have Termux's Run Command permission. Allow it in the dialog; Termux may then ask you to " +
					"approve this app in its own notification, too."
			TermuxBlocker.NEVER_OPENED ->
				"Termux is installed but has never been opened, so its shell does not exist yet. Open Termux once, let it " +
					"finish setting up, then come back."
			TermuxBlocker.EXTERNAL_APPS ->
				"Termux refuses commands from other apps. Open Termux and run this to allow Cline:\n\n" +
					EXTERNAL_APPS_COMMAND + "\n\nRestart Termux if the change does not take effect."
			TermuxBlocker.UNRESPONSIVE ->
				"Termux did not answer. Open it once, check it is running, then check again."
			TermuxBlocker.UNKNOWN -> "Termux could not run a command."
		}
		return listOf(base, detail).filter { it.isNotBlank() }.joinToString("\n\n")
	}

	/**
	 * The blocker in one line, for the hint under a greyed-out option.
	 *
	 * [message] is what the card above says; repeating it inside every row would fill the screen with the same paragraph
	 * four times, and a row's hint has to be readable at a glance while still naming the fix.
	 */
	fun shortMessage(blocker: TermuxBlocker): String = when (blocker) {
		TermuxBlocker.NONE -> "Not available yet."
		TermuxBlocker.NOT_INSTALLED -> "Install Termux to use this."
		TermuxBlocker.PERMISSION -> "Grant Cline Termux's Run Command permission to use this."
		TermuxBlocker.NEVER_OPENED -> "Open Termux once to finish setting it up."
		TermuxBlocker.EXTERNAL_APPS -> "Allow commands from other apps in Termux to use this."
		TermuxBlocker.UNRESPONSIVE -> "Termux is not answering."
		TermuxBlocker.UNKNOWN -> "Termux could not run a command."
	}

	/** What the user can do about this blocker, quickest fix first. */
	fun fixes(blocker: TermuxBlocker): List<Fix> = when (blocker) {
		TermuxBlocker.NOT_INSTALLED -> listOf(Fix.INSTALL_TERMUX, Fix.INSTALL_TERMUX_GITHUB, Fix.RECHECK)
		TermuxBlocker.PERMISSION -> listOf(Fix.GRANT_PERMISSION, Fix.OPEN_TERMUX, Fix.RECHECK)
		TermuxBlocker.NEVER_OPENED -> listOf(Fix.OPEN_TERMUX, Fix.RECHECK)
		TermuxBlocker.EXTERNAL_APPS -> listOf(Fix.ENABLE_EXTERNAL_APPS, Fix.RECHECK)
		TermuxBlocker.UNRESPONSIVE -> listOf(Fix.OPEN_TERMUX, Fix.RECHECK)
		TermuxBlocker.UNKNOWN -> listOf(Fix.OPEN_TERMUX, Fix.RECHECK)
		TermuxBlocker.NONE -> emptyList()
	}

	/** The sentence for an optional package that one option group needs. */
	fun missingPackageMessage(pkg: TermuxPackage): String = when (pkg) {
		TermuxPackage.PROOT_DISTRO ->
			"proot-distro is not installed in Termux, so no Linux distro can be listed or entered. Install it and this " +
				"screen offers the distros you can work in."
		TermuxPackage.OPENSSH ->
			"The OpenSSH client is not installed in Termux, so Cline cannot reach a remote machine. Install it and the " +
				"saved connections become available."
	}

	/** What this app's own client writes when the grant is missing — matched before ever asking Termux. */
	private const val PERMISSION_REFUSAL = "RUN_COMMAND permission has not been granted"
	private const val NOT_INSTALLED_REFUSAL = "is not installed"

	/** What Termux answers when `$PREFIX` does not exist yet: nothing to exec, and no sentence to explain it. */
	private const val NO_PREFIX_EXIT_CODE = 150
}

/**
 * Why nothing can run at all, as opposed to one option being unavailable. [NONE] means commands work; anything else
 * greys out the whole screen, because a workspace that cannot execute a command is not a choice worth making.
 */
enum class TermuxBlocker { NONE, NOT_INSTALLED, PERMISSION, NEVER_OPENED, EXTERNAL_APPS, UNRESPONSIVE, UNKNOWN }

/** A package inside Termux that one option group needs: optional for the app, required for that group. */
enum class TermuxPackage(val command: String, val label: String, val installCommand: String) {
	PROOT_DISTRO("proot-distro", "proot-distro", "pkg install -y proot-distro"),
	OPENSSH("ssh", "the OpenSSH client", "pkg install -y openssh"),
}

/**
 * Whether this phone's key authenticates a saved SSH connection.
 *
 * [UNKNOWN] is deliberately not [BROKEN]: a probe that never ran — Termux busy with the user's own action, or the screen
 * left before the answer — must not grey out a connection that works. Only a server that said no counts as broken.
 */
enum class ConnectionHealth { UNKNOWN, CHECKING, WORKING, BROKEN }

/** An action a requirement card offers. The label is what the button says; [RequirementFixes] decides what it does. */
enum class Fix(val label: String) {
	INSTALL_TERMUX("Install Termux"),
	INSTALL_TERMUX_GITHUB("More download options"),

	/** Runs `pkg install` for the package the card is about — the label is filled in by the caller with the name. */
	INSTALL_PACKAGE("Install"),
	GRANT_PERMISSION("Grant permission"),
	OPEN_TERMUX("Open Termux"),
	OPEN_SSH_MANAGER("Manage SSH connections"),
	ENABLE_EXTERNAL_APPS("Copy the command and open Termux"),
	RECHECK("Check again"),
}

/**
 * The things a requirement message can ask for, all of which leave this app rather than fake it.
 *
 * Nothing here installs Termux or edits its settings silently: installing an app is the Play Store's/F-Droid's business,
 * and `allow-external-apps` is precisely the gate that stops Cline writing to Termux. So the fix hands the user the
 * control — a store page, the permission dialog, Termux itself, or the exact command on the clipboard — which is also
 * the only version of these actions that survives Termux changing its defaults.
 */
object RequirementFixes {
	/** Open a URL in whatever the user uses for links. A phone with no browser gets told, not left staring at nothing. */
	fun openUrl(context: Context, url: String) {
		val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
		try {
			context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
		} catch (error: Exception) {
			toast(context, "Could not open a browser. Install Termux from $url")
		}
	}

	/** @return false when Termux has no launcher activity to start — i.e. it is not installed. */
	fun openTermux(context: Context): Boolean {
		val intent = context.packageManager.getLaunchIntentForPackage(TermuxRunCommandClient.TERMUX_PACKAGE)
			?: return false
		try {
			context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
			return true
		} catch (error: Exception) {
			toast(context, "Termux could not be opened: ${error.message}")
			return false
		}
	}

	/**
	 * Put [command] on the clipboard and open Termux so it can be pasted.
	 *
	 * This is as far as the app can go with `allow-external-apps`: running the command would need the permission that
	 * setting withholds. The toast says what to do with what is now on the clipboard, because a silent copy is invisible.
	 */
	fun copyAndOpenTermux(context: Context, command: String) {
		val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
		if (clipboard == null) {
			toast(context, "Copy this in Termux:\n$command")
			return
		}
		clipboard.setPrimaryClip(ClipData.newPlainText("Termux setup command", command))
		if (!openTermux(context)) {
			return
		}
		toast(context, "Copied. Paste it into Termux and run it.")
	}

	/** Ask for Termux's `RUN_COMMAND` permission; the caller re-checks from `onRequestPermissionsResult`. */
	fun grantPermission(activity: Activity) = TermuxUiRunner.ensurePermission(activity)

	private fun toast(context: Context, message: String) {
		Toast.makeText(context.applicationContext, message, Toast.LENGTH_LONG).show()
	}
}
