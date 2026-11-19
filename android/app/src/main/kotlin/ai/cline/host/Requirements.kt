package ai.cline.host

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import android.util.Log
import android.widget.Toast

/**
 * What the device has to provide before a workspace can run, and how to say so in terms of what the user can do about it.
 *
 * Three layers, checked in this order, because each decides whether the next is even worth asking about:
 *
 *  1. **Termux itself** — installed, granted `RUN_COMMAND`, opened once so its `$PREFIX` exists, and willing to take
 *     commands from another app (`allow-external-apps`). Without these nothing can be probed or executed at all, so a
 *     screen greys out entirely and names which of the four is missing.
 *  2. **A package inside Termux** — `proot-distro`, needed by the distro group alone: that group greys out with an install
 *     action while the rest of the screen keeps working. Saying "No distros installed yet." when proot-distro itself is
 *     absent is a lie a user cannot act on. Remote workspaces ask for nothing here: Cline speaks SSH itself over its own
 *     socket ([NativeSsh]), so there is no `openssh` package to install and no card about it.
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

	/**
	 * The environment probe is two `command -v` tests and a distro list; it answers in well under a second, so this only
	 * bounds a Termux that is wedged — long enough for a cold device to answer, short enough that the picker does not sit
	 * looking hung while it waits.
	 */
	const val PROBE_TIMEOUT_MS = 10_000L

	/**
	 * The fix for the one blocker that cannot be automated: Termux will not run the command that opens it to external
	 * callers, because refusing external callers is the policy being asked about.
	 */
	const val EXTERNAL_APPS_COMMAND =
		"mkdir -p ~/.termux && echo 'allow-external-apps=true' >> ~/.termux/termux.properties && termux-reload-settings"

	/**
	 * Where to get Termux. GitHub releases is what the workspace picker links to; F-Droid carries the same builds, and the
	 * Play Store one is stale upstream — it does not declare `RUN_COMMAND`, which reads as
	 * [TermuxBlocker.PERMISSION_UNAVAILABLE].
	 */
	const val TERMUX_GITHUB = "https://github.com/termux/termux-app/releases"

	/**
	 * Which tools exist inside Termux and which distros are installed.
	 *
	 * Distros come from `proot-distro list -q`, so an empty list means *installed but none configured* — different from
	 * [UNKNOWN], where nothing is known because the probe never ran. Conflating them is what made a missing proot-distro
	 * look like an empty distro list.
	 */
	data class Environment(val prootDistro: Boolean, val distros: List<String>) {
		fun has(pkg: TermuxPackage): Boolean = when (pkg) {
			TermuxPackage.PROOT_DISTRO -> prootDistro
		}

		companion object {
			/** Optional groups stay grey until a probe answers, rather than offering a guess the user can pick. */
			val UNKNOWN = Environment(false, emptyList())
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
		val distros = mutableListOf<String>()
		var completed = false
		for (raw in output.stdout.lines()) {
			val line = raw.trim()
			when {
				line == DONE -> completed = true
				line == TOOL_PREFIX + TermuxPackage.PROOT_DISTRO.command -> prootDistro = true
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
		return Environment(prootDistro, distros)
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
	 *
	 * [permissionAskable] comes from [RunCommandPermission.declaration] and separates a grant that is waiting to be
	 * given from one Android cannot ask for at all, because no installed app declares the permission as a runtime one.
	 */
	fun localBlocker(
		termuxInstalled: Boolean,
		permissionGranted: Boolean,
		permissionAskable: Boolean = true,
	): TermuxBlocker? = when {
		!termuxInstalled -> TermuxBlocker.NOT_INSTALLED
		!permissionGranted && !permissionAskable -> TermuxBlocker.PERMISSION_UNAVAILABLE
		!permissionGranted -> TermuxBlocker.PERMISSION
		else -> null
	}

	/** The sentence a screen shows for this blocker, with the command's own complaint underneath when there is one. */
	fun message(blocker: TermuxBlocker, detail: String = ""): String {
		val base = when (blocker) {
			TermuxBlocker.NONE -> ""
			TermuxBlocker.NOT_INSTALLED ->
				"Termux is not installed, and Cline runs every command through it — so nothing here can be checked or started " +
					"until it is there. Install the APK from Termux's GitHub releases or F-Droid, then open Termux once to " +
					"finish setting itself up."
			TermuxBlocker.PERMISSION ->
				"Cline does not have Termux's Run Command permission. Allow it in the dialog; Termux may then ask you to " +
					"approve this app in its own notification, too.\n\n" +
					"If tapping “Grant permission” brings up no dialog, Android has already been told not to ask — use " +
					"“Open permission settings” below and switch it on by hand."
			TermuxBlocker.PERMISSION_UNAVAILABLE ->
				"The Termux on this phone predates Cline's commands, so there is nothing for Android to grant. Its Run " +
					"Command permission has to be declared by an installed app before a dialog or a Settings switch can exist " +
					"for it, and this build never declares one — which is why every phone workspace here stays greyed out even " +
					"though Termux itself opens fine.\n\n" +
					"The Google Play copy of Termux is a snapshot from before that permission existed, and it will not update. " +
					"Uninstall this Termux first, then install the current APK from Termux's GitHub releases (F-Droid carries " +
					"the same builds): arm64-v8a on most phones, x86_64 on an emulator. The order matters, because these " +
					"builds are signed with different keys — installing over the old one fails and Android quietly keeps the " +
					"app that is already there. Once the new Termux is in, this screen notices and the card clears itself."
			TermuxBlocker.NEVER_OPENED ->
				"Termux is installed but has never been opened, so its shell does not exist yet. Open Termux once, let it " +
					"finish setting up, then come back."
			TermuxBlocker.EXTERNAL_APPS ->
				"Termux refuses commands from other apps. Open Termux and run this to allow Cline:\n\n" +
					EXTERNAL_APPS_COMMAND + "\n\nRestart Termux if the change does not take effect."
			TermuxBlocker.UNRESPONSIVE ->
				"Termux did not answer. Open it once, check it is running, then come back here."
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
		TermuxBlocker.PERMISSION_UNAVAILABLE -> "The Termux installed here is too old for Cline — its current APK replaces it."
		TermuxBlocker.NEVER_OPENED -> "Open Termux once to finish setting it up."
		TermuxBlocker.EXTERNAL_APPS -> "Allow commands from other apps in Termux to use this."
		TermuxBlocker.UNRESPONSIVE -> "Termux is not answering."
		TermuxBlocker.UNKNOWN -> "Termux could not run a command."
	}

	/**
	 * The line that makes the wrong-build verdict checkable.
	 *
	 * Someone told their Termux is too old goes and installs a new one, and that install can fail without the installer
	 * making itself clear: Android refuses an update whose signing key differs from the installed package's — exactly the
	 * case here, the Play build against the GitHub/F-Droid key — keeps the old app, and says very little. So the card names
	 * what the phone actually holds: `versionName` and `lastUpdateTime` are Android's own answer to "did the new one land?",
	 * readable without adb, and both move the moment an install takes.
	 */
	fun wrongBuildEvidence(installedAs: String?): String =
		installedAs?.let { "On this phone: $it." }
			?: "Nothing called Termux is installed now, so the old one is gone — install the current APK, and this card " +
				"clears itself once Android reports it."

	/**
	 * What the user can do about this blocker, quickest fix first.
	 *
	 * [TermuxBlocker.PERMISSION] offers [Fix.OPEN_PERMISSION_SETTINGS] beside the dialog request: once Android has been told
	 * not to ask, `requestPermissions` returns denied without any UI, and a card whose only button is "Grant permission" then
	 * looks broken with no second route on screen.
	 *
	 * [TermuxBlocker.PERMISSION_UNAVAILABLE] deliberately does **not**, because there the page is another dead end — the
	 * permission is not on it and cannot be until a Termux build that declares it is installed. Its buttons are the two
	 * steps in order instead: [Fix.UNINSTALL_TERMUX] then [Fix.INSTALL_TERMUX_APK], because the state is "the Termux you
	 * have is the wrong one" and installing over it fails on the signing key, so removing it comes first.
	 *
	 * No card carries a re-check button. Every fix here means leaving this app — a dialog, the Settings page, Termux, an
	 * installer — and coming back, and `WorkspaceSelectorActivity` reads Android again both on resume and continuously while
	 * a card is showing (package broadcasts, then a slow poll). A button that only repeats what the screen does by itself
	 * invites tapping it twice when the real problem is that nothing changed out there.
	 */
	fun fixes(blocker: TermuxBlocker): List<Fix> = when (blocker) {
		// Nothing to offer for a Termux that is not installed: installing it happens outside this app, and the workspace
		// picker points at its release page with one small link (`WorkspaceSelectorActivity.termuxTip`) instead of a card.
		TermuxBlocker.NOT_INSTALLED -> emptyList()
		TermuxBlocker.PERMISSION -> listOf(Fix.GRANT_PERMISSION, Fix.OPEN_PERMISSION_SETTINGS, Fix.OPEN_TERMUX)
		TermuxBlocker.PERMISSION_UNAVAILABLE -> listOf(Fix.UNINSTALL_TERMUX, Fix.INSTALL_TERMUX_APK)
		TermuxBlocker.NEVER_OPENED -> listOf(Fix.OPEN_TERMUX)
		TermuxBlocker.EXTERNAL_APPS -> listOf(Fix.COPY_COMMAND)
		TermuxBlocker.UNRESPONSIVE -> listOf(Fix.OPEN_TERMUX)
		TermuxBlocker.UNKNOWN -> listOf(Fix.OPEN_TERMUX)
		TermuxBlocker.NONE -> emptyList()
	}

	/**
	 * The sentence for an optional package that one option group needs.
	 *
	 * The command is printed and offered for copying rather than run here. `pkg install` sits on the network for a minute
	 * or two, and Termux's `RUN_COMMAND` service reports back only once the process has exited — so a Cline-driven
	 * install looks frozen at exactly the moment a user decides whether to wait, while the same line pasted into Termux
	 * shows its download. Quoting it also means what lands on the clipboard can be read before anything is tapped.
	 */
	fun missingPackageMessage(pkg: TermuxPackage): String {
		val why = when (pkg) {
			TermuxPackage.PROOT_DISTRO ->
				"proot-distro is not installed in Termux, so no Linux distro can be listed or entered."
		}
		return "$why\n\n$PASTE_INSTRUCTIONS\n\n${pkg.installCommand}"
	}

	/**
	 * How a copied command gets run, in the words the card uses.
	 *
	 * Spelled once because the same three steps apply to every command this app hands over — `pkg install`,
	 * `allow-external-apps`, `proot-distro install` — and a card that explains only half of the round trip is how someone
	 * comes back while the download is still running and reads the still-standing card as a failed install.
	 */
	private const val PASTE_INSTRUCTIONS =
		"Tap “Copy the command and open Termux”, paste it there with a long press and press Enter. You will see it " +
			"download as it goes. Leave it running, then come back here: this screen re-reads Termux and the card clears " +
			"itself once the package is there."

	/** What this app's own client writes when the grant is missing — matched before ever asking Termux. */
	private const val PERMISSION_REFUSAL = "RUN_COMMAND permission has not been granted"
	private const val NOT_INSTALLED_REFUSAL = "is not installed"

	/** What Termux answers when `$PREFIX` does not exist yet: nothing to exec, and no sentence to explain it. */
	private const val NO_PREFIX_EXIT_CODE = 150
}

/**
 * Why nothing can run at all, as opposed to one option being unavailable. [NONE] means commands work; anything else
 * greys out the whole screen, because a workspace that cannot execute a command is not a choice worth making.
 *
 * [PERMISSION] and [PERMISSION_UNAVAILABLE] are split because their fixes are unrelated: one is a dialog to answer (or
 * a Settings toggle left on "Don't allow"), the other means Android has nothing to ask about, so no dialog can appear
 * however many times the button is tapped. Collapsing them is what makes "Grant permission does nothing" unexplainable.
 */
enum class TermuxBlocker {
	NONE,
	NOT_INSTALLED,
	PERMISSION,
	PERMISSION_UNAVAILABLE,
	NEVER_OPENED,
	EXTERNAL_APPS,
	UNRESPONSIVE,
	UNKNOWN
}

/**
 * A package inside Termux that one option group needs: optional for the app, required for that group.
 *
 * SSH is deliberately not on this list. Remote workspaces used to ask for the `openssh` client here, which read as a
 * prerequisite the user could never satisfy by their own doing; [NativeSsh] has since taken those connections over —
 * its own socket, its own key handling — so a phone with nothing but Termux reaches a server fine. Probing for a binary
 * nobody calls only ever produced a warning that was wrong.
 */
enum class TermuxPackage(val command: String, val label: String, val installCommand: String) {
	PROOT_DISTRO("proot-distro", "proot-distro", "pkg install -y proot-distro"),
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
	GRANT_PERMISSION("Grant permission"),

	/**
	 * The system page where this app's permissions are switched by hand. The way out when Android will not show a
	 * dialog — a refusal it remembered, or a permission no installed app declares.
	 */
	OPEN_PERMISSION_SETTINGS("Open permission settings"),
	OPEN_TERMUX("Open Termux"),

	/**
	 * Opens the system dialog that removes Termux, so a build signed with a different key can take its place.
	 *
	 * The step before installing rather than an alternative to it: Android refuses an update whose signature differs from
	 * the installed package's, keeps the old app, and says very little while doing it — which is how "I installed the new
	 * Termux and Cline still says it is too old" happens. Cline cannot uninstall another app on its own; ACTION_DELETE puts
	 * the confirmation in the user's hands.
	 */
	UNINSTALL_TERMUX("Uninstall this Termux"),

	/**
	 * Opens Termux's release page so a build that declares the Run Command permission can be installed over an old one.
	 *
	 * Only for [TermuxBlocker.PERMISSION_UNAVAILABLE]. Nothing this app does — no dialog, no Settings page — can make an
	 * installed package declare a permission it never had, so the way out has to leave the app: uninstall the copy from the
	 * Play Store, install a current APK, come back.
	 */
	INSTALL_TERMUX_APK("Install Termux from its releases"),
	OPEN_SSH_MANAGER("Manage SSH connections"),

	/**
	 * Put the card's command on the clipboard and open Termux, so the user runs it there.
	 *
	 * This is how every command that changes something gets offered — `pkg install`, `proot-distro install`,
	 * `proot-distro remove`, the `allow-external-apps` line. Termux's `RUN_COMMAND` service hands back stdout only when
	 * the process has exited, so an install driven from here is a screen that says nothing for minutes while a download
	 * runs; pasted into Termux the same command shows its progress, and the user can answer anything it asks. The
	 * command itself is printed in the card, so what is about to be pasted is visible before the button is tapped.
	 */
	COPY_COMMAND("Copy the command and open Termux"),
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

	/** The log tag for the routes that leave the app; each failure is one the user has to be told about. */
	private const val TAG = "ClineRequirementFixes"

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
	 * This is how every command that changes something gets offered, not just `allow-external-apps`: Termux reports a
	 * `RUN_COMMAND` only when the process exits, so anything slow has to run where its output is visible — in Termux. The
	 * toast says what to do with what is now on the clipboard, because a silent copy is invisible.
	 *
	 * @return false when Termux has no launcher activity to start, i.e. it is not installed; callers keep their own
	 *   message off the screen in that case, since "copied" would be a promise they cannot keep.
	 */
	fun copyAndOpenTermux(context: Context, command: String): Boolean {
		val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
		if (clipboard == null) {
			toast(context, "Copy this in Termux:\n$command")
			return false
		}
		clipboard.setPrimaryClip(ClipData.newPlainText("Termux setup command", command))
		if (!openTermux(context)) {
			return false
		}
		toast(context, "Copied. Paste it into Termux and run it.")
		return true
	}

	/**
	 * Open the system page where this app's permissions are switched by hand.
	 *
	 * This is the only route left once Android has stopped showing the dialog — it remembers a refusal, and for a
	 * permission declared `dangerous` by another app there is no other way back short of reinstalling. The per-app
	 * permissions page is not in the public SDK at this compileSdk (`Settings.ACTION_MANAGE_APP_PERMISSIONS` does not
	 * exist in android-34), so its action string and extra are spelled out, with the app's own details page as the
	 * fallback that always exists.
	 *
	 * @return false when neither page could be opened; the toast then says where to go by hand, because a button that
	 * silently opens nothing is the bug this whole path exists to avoid.
	 */
	fun openPermissionSettings(context: Context): Boolean {
		val perAppPermissions = Intent("android.intent.action.MANAGE_APP_PERMISSIONS")
			.putExtra(Intent.EXTRA_PACKAGE_NAME, context.packageName)
		val appDetails = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))

		for (intent in listOf(perAppPermissions, appDetails)) {
			try {
				context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
				return true
			} catch (error: Exception) {
				// Resolved by hand rather than with `resolveActivity`: package visibility on Android 11+ can hide the
				// Settings app from a query while still letting the intent launch, so a null answer here would skip a
				// page that works.
				Log.w(TAG, "permission settings page did not open: ${error.message}")
			}
		}
		toast(context, "Open Settings → Apps → Cline → Permissions and allow the Termux entry by hand.")
		return false
	}

	/**
	 * Open the system sheet that removes Termux, falling back to its app-info page.
	 *
	 * Exists because the wrong-build fix has two steps and only the second one is obvious. A Termux that predates the Run
	 * Command permission is almost always the Play Store build, which is signed with a different key than the GitHub or
	 * F-Droid APK; installing over it fails (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`), Android keeps the old app, and file
	 * managers often reduce that to a toast someone misses — leaving Cline's card looking like it refused to notice the new
	 * install. Removing the old package is what makes the new one land.
	 *
	 * `ACTION_DELETE` shows Android's own confirmation, so nothing disappears without the user agreeing; package visibility
	 * can hide Settings from a `resolveActivity` query while still letting the intent launch, so both routes are attempted
	 * directly rather than queried first.
	 */
	fun uninstallTermux(context: Context): Boolean {
		val target = "package:${TermuxRunCommandClient.TERMUX_PACKAGE}"
		val uninstall = Intent(Intent.ACTION_DELETE, Uri.parse(target))
		val appDetails = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse(target))

		for (intent in listOf(uninstall, appDetails)) {
			try {
				context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
				return true
			} catch (error: Exception) {
				Log.w(TAG, "Termux uninstall page did not open: ${error.message}")
			}
		}
		toast(context, "Open Settings → Apps → Termux and uninstall it, then install the current APK.")
		return false
	}

	/**
	 * What to show after a request came back denied with no dialog, or null when there is nothing this screen can add.
	 *
	 * A denial from a permission Android *could* have asked about means one thing only: the answer was remembered from a
	 * previous "Don't allow", and no further tap will produce a dialog. Nothing else on screen says that, so this does,
	 * with the settings page as the way out.
	 *
	 * When the permission was never askable, there is nothing to add: the picker already greyed the phone rows and put a
	 * tip under them naming the install that fixes it. A five-line paragraph above the confirm button said the same thing
	 * worse — and on a small screen, in place of the workspace the user was trying to choose.
	 */
	fun permissionStallMessage(askable: Boolean): String? = if (!askable) null else
		"Android refused without asking you, which means this app is already set to “Don't allow” for Termux's " +
			"Run Command permission. Open its permission settings and switch it on — or uninstall and reinstall " +
			"Cline, which resets the answer and brings the dialog back."

	private fun toast(context: Context, message: String) {
		Toast.makeText(context.applicationContext, message, Toast.LENGTH_LONG).show()
	}
}
