<p align="center">
  <img src="assets/icons/icon.png" width="80" alt="Cline" />
</p>

<h1 align="center">Cline for Android</h1>

<p align="center">
The open source coding agent, running on a phone.<br>
Kotlin shell, real V8, the same agent that powers the VS Code extension.
</p>

This is my monumental AI slop project that I had running while gaming, the goal was to make a standalone Cline Android app.

I have decided to port the VScode extension to Android, I think it is going pretty good, but I only tested it with my local OpenAI Compatible LLM and the free ClinePass. There may be issues with other providers

You can work fully locally on your phone: Cline downloads a Linux distro (Alpine or Ubuntu) into its own storage and runs commands inside it through a proot runtime bundled in the APK. No second app, no root, no permissions to grant.
This app can then do its work there, completely on your phone. Well, almost - you still need some external LLM provider

You can also connect to a remote SSH server and work there - the agent runs on your phone, so nothing needs to be installed on the SSH server. Command execution and file reads / writes are done via the SSH connection.

Its still early so it may have issues, no guarantee of ever fixing it tho, maybe i will get bored with it

AI slop generated readme begins:

---

## What it looks like

<table>
<tr>
<td align="center" width="33%">
<img src="assets/android/workspace-picker.png" width="240" alt="The workspace picker: pick a distro on this phone or a remote machine over SSH, then the project folder" /><br>
<b>Where do you want to work?</b><br>
<sub>Pick a machine and a folder. Every launch asks, so a workspace that stopped working can't trap you.</sub>
</td>
<td align="center" width="33%">
<img src="assets/android/chat-turn.png" width="240" alt="A real turn: a shell command with its output, a file being created, and the completion summary" /><br>
<b>A real turn</b><br>
<sub>Same chat UI as the VS Code extension. Command ran in an Alpine guest, output came back, file got written.</sub>
</td>
<td align="center" width="33%">
<img src="assets/android/settings-provider.png" width="240" alt="Settings: API provider, model list and reasoning effort" /><br>
<b>Bring your own model</b><br>
<sub>ClinePass free tier out of the box, or any OpenAI-compatible endpoint you point at.</sub>
</td>
</tr>
<tr>
<td align="center">
<img src="assets/android/mcp-servers.png" width="240" alt="MCP servers installed on the phone, with a Skills tab next to it" /><br>
<b>MCP &amp; Skills</b><br>
<sub>Browse the marketplace, install, toggle. Reads the same settings file your desktop Cline reads.</sub>
</td>
<td align="center">
<img src="assets/android/linux-distros.png" width="240" alt="Linux distros screen with installed guests and a Docker Hub search" /><br>
<b>Linux guests</b><br>
<sub>Install a proot distro, or search Docker Hub for one that isn't listed.</sub>
</td>
<td align="center">
<img src="assets/android/ssh-connections.png" width="240" alt="SSH connections screen with a saved host and a key-based add form" /><br>
<b>Remote machines</b><br>
<sub>The app makes its own signing key. Password only to authorize it once, never stored.</sub>
</td>
</tr>
</table>

## What this actually is

A phone is not a great place to run a Node.js agent, so the app cheats in three specific ways:

- **The agent is JavaScript, running on-device.** The Kotlin half is a shell. `@cline/core` — the same SDK the desktop and CLI use — runs in a V8 isolate via [Javet](https://www.javet.dev/), which gives it Node built-ins (including SQLite for session storage) without shipping a whole Node distribution.
- **The chat UI is not rewritten.** It's the VS Code extension's webview, built with `PLATFORM=standalone` and loaded unchanged. It talks JSON over `postMessage`, and a small RPC router on the JS side implements exactly the gRPC-shaped envelope the generated page client expects — which is why the phone gets plan/act mode, inline diffs, `@`-mentions, slash commands, the MCP panel and the model pickers for free.
- **The tools don't run in the isolate.** Every file read, write, search and shell command goes to an *execution target* that speaks POSIX. The host builds shell scripts and parses their framed output; a transport only changes how the script gets delivered.

The interesting constraint is that libuv never runs inside Javet: `setTimeout`, `fetch` and `node:fs/promises` would simply hang forever — no error, no timeout, nothing in the log. So timers are a JS queue that Kotlin ticks, provider HTTP is bridged out through the Android network stack, and async fs is shimmed over the sync API. That's also why the runtime reports `icu: "none"` — with no ICU, some Unicode regexes fail to *parse*, which took down the whole bundle until a Babel pass learned to expand them.

## Where the work happens

| Target | Commands run | Reached by |
| --- | --- | --- |
| **Distro on this phone** | an Alpine / Ubuntu guest | the app's own proot runtime, in-process |
| **SSH host** | another machine, anywhere | the app's own SSH client, in-process |

Everything above the channel is identical, so reads, writes, search and edits behave the same in both — nobody re-implemented the file tools per target. Neither one needs anything installed on the far side: a distro is a tarball this app extracts into its own storage, and SSH really is "nothing installed on the server" — plain `sshd`, with the agent never leaving the phone.

Bulk file movement doesn't go through the command channel at all. Large payloads ride a one-shot loopback HTTP slot under a random token (or SFTP when the workspace is remote), because a round trip costs ~380 ms whatever it carries — an 8 MB attachment was over a hundred serialized commands before this existed.

## Getting it running

### On the phone

- **Android 8.0 or newer** (`minSdk = 26`). Everything so far was driven on an x86_64 API 35 emulator, so a real arm64 handset is expected-but-unproven.
- **Nothing else**, if you want the work to happen locally. Install a distro from the app's own distro manager — Alpine is a ~3 MB download, Ubuntu ~330 MB — and it is checksum-verified, extracted into Cline's storage, and offered as a workspace. There is no permission to grant, no config file to edit, and no second app to open.
- **A model.** ClinePass free tier needs no card; or point it at any OpenAI-compatible base URL with a key. The provider picker carries the full SDK catalog, and each vendor's "refresh models" goes through the app's own HTTP bridge.

### Build the APK

```bash
cd android
./build-assets.sh                 # host bundle + standalone webview (needs bun)
./gradlew :app:assembleDebug      # JDK 17-21; Android Studio's bundled JBR works
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

The APK is ~260 MB, and that isn't the agent — Javet's native library is roughly 120 MB *per ABI*. For an emulator, build one ABI: `./gradlew :app:assembleDebug -PclineAbi=x86_64`. Uninstall before reinstalling the two-ABI build or Android will answer `INSTALL_FAILED_INSUFFICIENT_STORAGE`.

Then open the app, choose where to work, and pick a provider in Settings. An SSH workspace needs nothing on the server but `sshd` — the app generates its own key, and if the server doesn't accept it yet you can enter a password once to authorize it (that password is never stored).

## What works

- Reads, writes and edits with **inline diffs**, workspace-relative paths, and tapping a filename to open it.
- **Shell commands** with approval, status and output — including long ones, and jobs that outlive the command that started them.
- Turns keep running when you leave the app: a foreground service plus a wake lock while streaming, and a heads-up notification when something needs you (obeying Cline's own notification toggle).
- **Plan / Act modes**, task history, resuming an old conversation, `@`-mentions for files, slash commands, attachments.
- **MCP**: remote servers over streamable HTTP or SSE through the bridged fetch; stdio servers actually run — inside a distro on the phone, dialling their stdin/stdout back to a loopback socket the app binds. A server that answers 401 opens a browser to sign in instead of erroring. The marketplace browses, installs, toggles and uninstalls both MCP rows and skills, against the same `cline_mcp_settings.json` your desktop reads.
- **Skills** install by downloading markdown into `<CLINE_DIR>/skills`; nothing is executed, because a skill is somebody else's text.
- Auto-approval defaults are **stricter than desktop**: reads are allowed, edits and commands ask.

## Rough edges

Being honest about the state of it:

- Only **OpenAI-compatible endpoints and ClinePass free** have real mileage. Other providers may work, may not, and nobody has checked.
- **Never run on a physical phone.** Emulator only, so battery behaviour, arm64 quirks and touch edge cases are all still surprises.
- Installing a *distro* happens in the app: download with a progress line and a cancel, checksum against the digest the publisher publishes, then extract. Installing *packages* inside one (`apk add`, `apt install`) runs as an ordinary command and works, but nothing about a long-running command is special-cased — a ten-minute install is still a ten-minute turn.
- Marketplace rows that need `npx` or `uvx` need Node or uv inside the distro. Alpine's minirootfs ships neither, so `apk add nodejs` first.
- **Plugins are refused**, stdio MCP on an SSH workspace is refused (nothing out there can dial the phone back), and per-tool auto-approve persists without changing Android's ask-every-time behaviour for MCP tools.
- The JS runtime has no ICU, so anything formatting through `Intl` fails at call time. Nothing on the paths that matter does today.

## Hacking on it

[`android/README.md`](android/README.md) is where the real documentation lives — the frame protocol, the Javet seam, why every promise that touches libuv had to be replaced, and what each bug cost to find. The short version of the testing story: `ShellChannelBackend` generates POSIX shell scripts, so asserting on generated strings would only prove we can repeat ourselves. The test target instead *executes* them against an in-memory filesystem (`android/host/test/support/minishell.ts`), and anything it doesn't support throws rather than guessing. That fake found four real backend bugs that string assertions had all waved through.

```bash
cd android/host
bun install
bun run typecheck
bun test          # no device or emulator needed
```

CI (`.github/workflows/android-host-test.yml`) runs the host tests, the SDK conformance gate against a built `@cline/core`, and `:app:assembleDebug` on any change under `android/` — so a missing bundle or a webview that won't build fails a build instead of a phone.

## About this repo

This is a fork of [cline/cline](https://github.com/cline/cline), so the upstream tree is all here: the VS Code extension in `apps/vscode`, the CLI, the desktop app and the SDK in `sdk/`. The Android port lives entirely inside [`android/`](android/), and it consumes the SDK rather than modifying it — which is most of why this was possible in the time it took.

Still early. It may break, I may not fix it, and I might get bored of it. It works on my emulator.

