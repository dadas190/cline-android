This file is the secret sauce for working effectively in this codebase. It captures tribal knowledge—the nuanced, non-obvious patterns that make the difference between a quick fix and hours of back-and-forth & human intervention.

**When to add to this file:**
- User had to intervene, correct, or hand-hold
- Multiple back-and-forth attempts were needed to get something working
- You discovered something that required reading many files to understand
- A change touched files you wouldn't have guessed
- Something worked differently than you expected
- User explicitly asks to "add this to CLAUDE.md"

**Proactively suggest additions** when any of the above happen—don't wait to be asked.

**What NOT to add:** Stuff you can figure out from reading a few files, obvious patterns, or standard practices. This file should be high-signal, not comprehensive.

## Miscellaneous
- **Android native colours are `ScreenUi` getters over `Glitter.palette`, never `const val`.** The Sparkle easter egg (ten taps on the workspace picker's Cline mark flips the app to a pink theme) works by making every colour in `android/app/src/main/kotlin/ai/cline/host/ScreenUi.kt` a computed property; a `const val` is inlined at each call site and would freeze the dark palette there, so the theme would recolour nothing with no error anywhere. New native UI takes its colours from `ScreenUi` (no literal `0xFF…`), and a theme flip needs `activity.recreate()` because drawables and glyph tints are built while views are constructed. The WebView half is CSS injected by `Glitter.pageApplyScript` under one `<style id="cline-sparkle">` plus an `html.cline-glam` marker class — that pair is what makes re-applying idempotent, so don't add a second stylesheet or animate a whole-page `filter: hue-rotate()` (it repaints every composited layer each frame). Particle physics live in Android-free classes (`SparkField`, `ConsecutiveTaps`) covered by `android/app/src/test/java/ai/cline/host/GlitterTest.kt`; run them with `gradlew.bat -p android :app:testDebugUnitTest --tests "ai.cline.host.GlitterTest"` under the Android Studio JBR.
- **The glitter layer is attached even when Sparkle mode is off, so `GlitterView.onDraw` must gate itself.** The picker adds it to its decor view either way (that is what tints the status bar), and `onSizeChanged` used to seed a field of motes unconditionally — the first draw pass then painted static sparkles over the plain dark theme, with every unit test green. Gate on `ambient || celebrating || sparks.isNotEmpty()`, and only seed when ambient.
- **Twinkle and flare are one curve; the frame budget follows from it.** `SparkField.flareOf` is derived from `twinkleOf`'s crest (nothing below `FLARE_AT`), so a fleck throws cross-arms only as it peaks — that pop is what reads as sparkle where stars that merely brighten in place read as a shimmer. It also fixes the ambient step at ~24 ms: a flare lasts about a tenth of the 560 ms cycle, and at 30 fps that is two frames, which strobes. Sparks are drawn as a wide dim stroke under a thin bright one rather than a `BlurMaskFilter`, which is slow and inconsistent on hardware canvases.
- **One sparkle renderer: native pixels over every surface, CSS colour only.** The chat's glitter is the same `GlitterView` the picker uses, laid over the WebView by `syncAmbientGlitter` (called from `MainActivity.syncSparkle`, ahead of its `pageReady` guard — a layer on the decor view has no opinion about document load). CSS cannot imitate it: a tiled `background-image` pulses a whole layer at once, while the native field gives every fleck its own twinkle phase and throws cross-arms at the crest. Two renderers of the same idea drifted until the chat looked nothing like the screen you turn the theme on from, so `GLAM_CSS` now carries only `--vscode-*` overrides plus the marker class, and `GlitterTest` fails if `::before`, `::after` or `@keyframes` reappear in it. Three things that follow:
  - **`syncAmbientGlitter` reconciles, it does not just attach.** Sparkle is toggled from the picker, which sits *on top of* a live `MainActivity` — Back from chat leaves that window stopped rather than destroyed, and returning resumes it (same window token). An add-only helper left glitter drifting over a grey app after the theme went off. `attachAmbientGlitter` is now a thin wrapper over it.
  - **The layer above a WebView costs no taps**, because a plain non-clickable `View` returns false from `onTouchEvent` and the decor dispatches down its children until one claims the gesture. Verified on device with the Auto-approve sheet: it expands under the glitter, which then paints over it exactly as it does over the picker's own sheets.
  - **Ambient must stop when the window stops being visible** (`onWindowVisibilityChanged` → `stop()`, re-armed on `VISIBLE`). This layer used to cover screens you pass through; over the chat it would repaint the full window ~40 times a second while someone reads a reply for twenty minutes. Measured cost with it on: ~184 frames / 6 s idle, 17% janky on emulator-5554 (Skia GL), UI p50 7ms / GPU p50 2ms — acceptable, but only because the drift is throttled to `AMBIENT_STEP_MS` and no `BlurMaskFilter` is in the draw path.
  - **Anything inside the `GLAM_CSS` raw string ships as CSS**, including comments: a note that spelled `::before` tripped the no-second-renderer assertion. Describe it without pseudo-element syntax rather than weakening the test.
- **Density and sheen strength are screenshot decisions, not test decisions.** The tests pin bands (twinkle 0.26..1, flare rare but reachable, decay to nothing, wrap inside bounds); whether the field looks like glitter or like a smudge only shows in `adb exec-out screencap` on the emulator. The first device pass caught both a sheen at 30% white reading as a headlight beam across the screen (now ~12%) and 90 motes being too sparse to notice. Verify with: launch, ten taps on the logo (`adb shell input tap 104 157` — one `input tap` costs ~1 s, and `ConsecutiveTaps` measures the gap between presses, so a ten-tap loop is fine), then capture at +2 s for fireworks and later for ambient; check WebView sync over CDP with `android/tmp/cdp/eval_page.py sparkle-probe.js`, which reports `<style id="cline-sparkle">`, `html.cline-glam`, the four theme variables, and that both pseudo-elements are still `content: none`.
- **Back from the chat resumes the same `MainActivity` window — it does not rebuild one.** Confirmed by `dumpsys window | grep mCurrentFocus`: the window token is identical before leaving and after returning, so the `onResume` reconcile (WebView background + glitter layer + injected stylesheet) is what carries the theme, not a fresh `onCreate`. Earlier notes here claimed Back tore the activity down via CLEAR_TOP; that is the *picker-to-close* path (`EXTRA_CLOSE`), not chat-to-picker. Drive it with care: one Back press from the chat lands on the picker, and a text-selection toolbar left floating by an earlier tap in the input swallows that press — tap a blank area first, never `KEYCODE_BACK` to dismiss it.
- The whole repo (including `apps/vscode`) uses **bun** for package management and task running. Emit `bun run X` / `bun install` / `bunx <bin>` / `bun file.ts`, never npm/npx. Node remains the *runtime* (VS Code's extension host and the standalone cline-core are Node), so Node-runtime tokens are legitimate and must not be "fixed" to bun — see @.clinerules/bun-and-node.md for the keep-list vs rewrite-list.
- Avoid provider-specific string matching / hardcoded provider branches when fixing provider/config plumbing. Prefer provider metadata, shared catalog/defaults, explicit protocol/client capabilities, or centralized normalization utilities that apply by data shape rather than `providerId === "..."`. If a provider exception seems necessary, stop and explain why instead of adding ad-hoc string matching.
- This is a VS Code extension—check `package.json` for available scripts before trying to verify builds (e.g., `bun run compile`, not `bun run build`).
- When reading a configuration files that users may edit, use `readFileStrippingUtf8Bom`, `readFileSyncStrippingUtf8Bom`, or `stripUtf8Bom` from `@cline/shared/node`. DON'T strip byte order marks of user files handled by tools/passed to models.
- When creating PRs, contributors should not create changelog-entry files. Maintainers handle release versioning and changelog curation during the release process.
- When adding new feature flags, see this PR as a reference https://github.com/cline/cline/pull/7566
- Additional instructions about making requests: @.clinerules/network.md
- Android MCP scope is **http(s) servers plus a local process**: SSE / streamable HTTP go over the app's bridged fetch, and stdio runs on the workspace target through the loopback dial-in bridge (`McpPipeServer.kt` ↔ `host/src/exec/pipe.ts`). Still refused by decision: **stdio onto an SSH workspace** (nothing out there can dial the phone back). **MCP OAuth sign-in** used to sit on that list and shipped 2026-11-22 — the isolate can neither hold a socket nor settle `crypto.subtle.digest`, so Kotlin binds the loopback listener (`McpOAuthListener.kt`) and boot.js installs a node:crypto-backed digest; see the two entries below. Do not re-propose file-redirection workarounds or an SSH execution target (`RemoteEnvironmentService` + `backendMode: "remote"`, which uploads a helper binary to the target — declined: no installing binaries on the user's machine); the worked-through reasons are in `android/README.md` under "MCP on a phone".
- **A green suite can be a skipped suite.** `android/host/test/mcp-core-runtime.test.ts` imports `@cline/core` through a computed specifier and calls `describe.skip` when that import throws — so on Windows it skipped silently (an `EACCES` reading the `node_modules/nanoid` junction bun's isolated store creates), and three of its tests had never run: they wrote into temp subdirectories they never created. Check the skip count, not just "0 fail", when a suite is meant to cover your change; if it skips, repair the link (`rm node_modules/nanoid && cp -r node_modules/.bun/nanoid@*/node_modules/nanoid node_modules/nanoid`) and run it again. Device-only behavior is the other half: the MCP transport bugs that suite was written for were invisible until something ran on an emulator against a real server (`android/host/scripts/mcp-loopback-server.ts`).

## Android app (`android/`): building, emulator, WebView debugging

- **A backgrounded `run_commands` job survives only if launched the way stdio MCP servers are** — shipped 2026-11-22 in
  `host/src/exec/detach.ts`. Measured on emulator-5554 with an Alpine workspace: a child of the command is alive for every
  second its launcher runs and **gone in the snapshot taken the instant after**, because `proot-distro login` starts
  `proot --kill-on-exit`, which ptraces everything below it and kills the tree when its main program exits. That is why
  `&`, `nohup`, `setsid` and `disown` all failed identically for the agent: they dodge SIGHUP and process-group signals,
  not a ptrace reaper. The shape that works — the one `exec/pipe.ts` already used for dial-ins — is to dispatch the launch
  as **its own `RUN_COMMAND` task at native level** (`launchDetachedOn` in `exec/channel.ts`, non-awaited `runCommand` in
  `boot.js`): `printf %s $$ > <pid>` then `exec <job>` with all three fds redirected, and the tool's answer comes from a
  second quick command that reads that pid file. While the task runs, Termux keeps a foreground notification, so the cgroup
  stays `cpuset:/foreground` rather than `/background` — verified: `sleep 400` still alive ~45 s after its tool call returned.
  Four traps, each hit for real: **bash opens a group's redirections before executing its body**, so `mkdir -p` must sit
  *outside* `{ …; } >>log 2>&1 < /dev/null` (inside it every launch died at once with "No such file or directory" and left no
  jobs dir, invisibly — nothing reads a background task's stderr); the `&`/`nohup` must be stripped **before**
  `transport.wrap`, or the guest backgrounds the job and exits and proot reaps it anyway (the tool said "running", pid dead
  two seconds later); a detached launch must skip `withTimeout` or the job inherits a kill; and `kill <recorded pid>` on a
  distro workspace kills the proot and **leaves the guest's job running**, reparented to init — which is why the tool result
  tells the model to kill it *and its children* (`pkill -f` reaches it but matches the killer's own argv, so it can shoot
  the tool call). Verify with `ps -A -o pid,ppid,args | grep '[s]leep'`, never `kill -0`: a `run-as com.termux` process is
  blocked by SELinux from signalling app-domain processes and reports a live job as dead. SSH deliberately keeps the old
  behaviour — nothing on a real server reaps an orphan, so `cmd >log 2>&1 &` already survives there; only our early answer is
  missing, and `capabilities.backgroundCommands` says so per channel.
- **The persistent command channel turned every fire-and-forget launch into a 30 s kill — `background: true` now routes
  around it.** The 2026-11-22 recipe dispatches launches as their own `RUN_COMMAND` task; when `TermuxChannelClient`
  became the command path, every `bridge.runCommand` — launcher and MCP dial-in included — started riding the daemon,
  where `timeout "$sec" bash -lc` enforces each request's budget as a real kill and the single `while read` loop answers
  one command at a time. Three regressions came out of that: detached jobs died at 30 s, a concurrent command stalled
  ~30 s behind the launch (45 s with the watchdog's slack), and stdio MCP servers died at 30 s too. The fix is routing,
  not protocol: requests marked `background: true` (the marker `dialInRequest` already used) go to a dedicated
  `TermuxRunCommandClient` in `ClineHostEngine` — the measured one-shot shape — and only those. Three traps, each silent:
  the flag must be listed in **both** field-by-field request rebuilds (`createTermuxChannel`'s `send` and
  `createTargetChannel`'s `send`) or it dies before Kotlin sees it; the transport's serializing queue must **skip**
  background requests, because a launch's promise settles when the job ends and chaining it parks the probe — and
  everything after it — for the job's whole duration (safe: the probe polls the pid file for 5 s and pid/log paths carry
  a random suffix); and `LAUNCH_TASK_TIMEOUT_MS`'s "kills nothing" comment was true only of the one-shot path — on the
  channel it is exactly what kills the job. Mid-script backgrounding (`cmd & more-stuff`) is not a detach shape and dies
  silently on a distro; `unsupportedBackgroundingNote` says so in the tool result, scoped to `termux-proot` where the
  reaper is measured. Also fixed: `nohup X & echo $!` kept its `&`, so the job shell exited at once and the log was never
  even created — `detachedJobBody` now strips a trailing pid grab too. Pinned by `exec-detach.test.ts` (flag marking,
  lane-skip with a hanging launcher) and `CommandClientTest` (`isFireAndForgetRequest`). On-device re-verification was
  still pending when this shipped.

- **The detached launcher now waits its job out, and the exit code is a log line — `EXITED=<code> at <epoch>`.** The
  `exec`-shaped launcher (record the pid, become the job) could never report how a job ended: a process cannot write down
  its own exit status, so "the process exits and nothing records the code" was permanent. The 2026-12-17 shape
  backgrounds the job instead — `sh -c '<body>' & jobpid=$!` — writes *the job's* pid to the pid file (the child execs
  through `proot-distro login` to proot, so `$!` lands on the same process the exec chain used to record, and one `kill`
  on the recorded pid still reaches what the user meant), then `wait`s and appends `EXITED=<code> at <epoch>` to the log
  before exiting with the job's status. Signal deaths read 128+N; a task killed by TERM/INT/HUP writes
  `KILLED=<signal> at <epoch>` first through a trap — the waiter's death does not kill the backgrounded job, and a bare
  absence cannot say whether the job is still running — so only an untrappable kill (SIGKILL) leaves no line, and the
  tool's messages report the absence rather than paper over it. The waiter is also what keeps Termux
  foreground during the job, exactly as the exec'd task did. `android/host/test/support/minishell.ts` now runs the
  launcher end to end — `&` job table, `$!`, `$?`, `wait`, `date +%s`, `sh -c`, `exit <expr>`, `{ … }` groups with a
  trailing redirect; its `&` splitter skips `&&` and the `&` of `2>&1`/`<&3`, so the dial-in and transfer scripts are
  untouched — meaning the script a device gets is the script the tests get (`exec-detach.test.ts` runs the real launcher
  through `FakeTarget`). Verified on device with build 17-dec-26-88 (report v3): a job exiting 42 logged
  `EXITED=42 at <epoch>` after its markers, and embedded background launches outlived the call boundary. Still owed:
  `kill <pid>` reaching the job inside a distro, and the launch task staying foreground for long jobs.

- **A timed-out `run_commands` used to discard its own captured output — three timeout layers, one bad race.** The
  command budget is enforced in three places at once: the SDK spawn executor's own timer (desktop), the channel
  daemon's `timeout <sec>` wrapper per request (Android), and a `withTimeout` race in `definitions.ts` wrapped around
  whatever executor the host supplies. The race was settled at exactly the budget, so on Android it lost the daemon's
  kill-answer — which carries the captured stdout/stderr and arrives milliseconds later, within the channel client's
  15 s `READ_GRACE_MS` — by milliseconds, and `TimeoutError` had nowhere to put output, so the tool returned
  "Command timed out after 30000ms" with an empty result even when the command had echoed progress for 30 s. Desktop
  lost its collectors the same way (the race beat the executor's own rejection by the kill's duration). Fixed by giving
  the race a 10 s grace (`RUN_COMMAND_TIMEOUT_GRACE_MS` — it must clear both the daemon's kill-answer, which arrives at
  budget+ms, and the desktop's Windows tree-kill watchdog at 5 s, so the executor's own rejection — the one carrying
  output — always wins), adding `TimeoutError.output`, and keeping that output in the tool result. When an agent claims the 30 s cap is
  "stated nowhere in the description": `c7c03bedb` (in builds ≤88) made
  `buildRunCommandsDescription` name the configured timeout and the detached-launch escape hatch — but description text
  is fixed in the agent's context at session start, so a session opened against an older build reports the old text;
  verify against the bundle, not from inside a session.

- **`RUN_COMMAND` has no timeout extra, cannot stream, and `background=true` does not detach** — it only selects the headless
  `AppShell` runner (`RunCommandService.java:107-109`). The 45 s ceiling is entirely ours (`DEFAULT_TIMEOUT_MS` 30 s +
  `WATCHDOG_SLACK_MS` 15 s in `TermuxRunCommandClient.kt`), and when it fires we kill nothing and discard the real answer on
  arrival (`onResult` returns early for a settled id). Getting a job to actually survive was three separate causes: a child
  that **inherits stdout/stderr** keeps `AppShell`'s gobblers from ever reaching EOF, so no result is sent at all; passing a
  `PENDING_INTENT` puts the command in Termux's documented "kill on teardown" bucket; and when Termux's task list empties its
  service stops, the app goes cached, and Android freezes/reaps the cgroup (our own foreground service does not help — those
  processes are Termux's UID). The fix for all three (redirect all fds, tolerate late results, `termux-wake-lock` while any job
  lives) plus the loopback **dial-in** bridge that makes stdio MCP possible on the phone is designed in
  `android/docs/background-execution.md`. `/dev/tcp` is compiled into stock Termux bash while node/python/netcat/socat are *not*,
  and a **proot guest needs no `/dev/tcp` of its own**: dial from native Termux bash and
  `exec proot-distro login <alias> -- <runtime> <&3 >&3`, since the socket arrives as inherited fds and proot shares the network
  stack — but route stderr to a log, because proot's `proot info:` lines would otherwise land in the MCP stream. The seam that
  makes it cheap is `McpServerClientFactory` (`sdk/packages/core/src/extensions/mcp/types.ts:143`): `InMemoryMcpManager` takes
  any client factory, so a stdio server needs only a byte pipe — the dial-in socket on Termux, a dedicated SSH exec channel
  remotely. Do **not** design an HTTP face in the app or SSH port forwarding for this; both are dead ends next to the pipe.

- **"Declared unavailable" in `rpc-surface-parity.test.ts` is not "unreachable".** That list only guarantees a gap is *named*; the
  shared webview still calls those methods, so an unanswered one reads on the phone as *"No handler for XService/y"* above content
  that works fine — and the suite stays green. Gate entries on `PlatformType.STANDALONE` — idiom in `chat-view/utils/deviceFiles.ts`
  — or handle them. Both MCP gaps are closed now: `McpService.addLocalMcpServer` exists because a stdio entry has no URL to send,
  and `MarketplaceService` is served by `host/src/mcp/marketplace.ts` (catalog over the HTTP bridge,
  **MCP + skill rows** — a skill is a GitHub directory downloaded into `<CLINE_DIR>/skills` by
  `host/src/mcp/skills.ts`, no npm and nothing executed — with the phone's `standaloneHost` gate in `MarketplaceView`
  hiding only Plugins).
  Related MCP facts: phones kill connections, so reconnect at turn start
  (`McpRuntime.refresh()`, core `manager.connectServer`) rather than trusting boot state; and stdio disconnect is budgeted at
  250 ms graceful / 2 s forced (`extensions/mcp/client.ts:78-79`), so never wait on a polite round trip into Termux. A stdio
  server always runs on the **workspace target** (Termux, its distro, or the SSH host) — no `target` field in the config. And MCP
  connections are task-scoped: tear *local* bridges down after an idle grace on the existing `TurnTracker.onPhase` seam, never per
  message (turns arrive in bursts and a cold `npx` is 3-20 s), while http(s) sockets stay up — holding one is free, rebuilding it
  costs TCP+TLS+initialize on every message. **Three MCP clocks, never conflate them:** 10 s connect/initialize
  (`mcp/client.ts:64`), 60 s default *per request* (settings `timeout`, seconds, clamped 1-3600 — `shared/src/mcp.ts:10-12`, editable
  through the already-implemented `McpService.updateMcpTimeout`), and **no clock at all on process lifetime**. The 30 s figure in
  core's comments is `HUB_DEFAULT_COMMAND_TIMEOUT_MS`, a hub RPC budget that does not apply here (Android runs runtime kind
  `"local"`, `host/src/agent/core-factory.ts:115`), and MCP tool calls must never inherit command budgets (Termux's 45 s watchdog,
  core's `bashTimeoutMs`) — only the launcher may. **The local stdio bridge is a raw `ServerSocket` on `127.0.0.1`** (the pattern in
  `LoopbackTransferServer.kt:128`, but a separate listener — that one speaks minimal HTTP with one-shot slots). Plain TCP because the
  only dialer guaranteed on the target is bash's `/dev/tcp`; UDS, websockets and duplex-HTTP all need something absent from stock
  Termux. Kotlin stays a **dumb byte pump** (base64 over the bridge, delivered via a `settleOnHostThread`-style global) and framing
  stays in TS — line-splitting in Kotlin would corrupt the `Content-Length` retry frame. A random token must arrive as the first line
  before any JSON-RPC is honored (any app can dial another app's loopback port), writes serialize on one queue, and closing the socket
  is the kill: EOF exits the server. **Ports come from `ServerSocket(0)` + `localPort`, never from picking or retrying a number** —
  Android's ephemeral range is already 32768-60999 (measured in `/proc/sys/net/ipv4/ip_local_port_range`), probe-then-bind races with
  everything else on the device, and a deterministic port is DoS-able by any app that binds it first. Bind *before* launching so
  port+token ride into the command line, and one listener per server so `close()` is the whole teardown. SSH targets get no socket —
  a dedicated exec channel *is* the pipe there.

- **A marketplace install command is parsed twice, on purpose.** Desktop uses `@cline/core`'s `parseMcpInstallArgs`; the phone has
  `parseMarketplaceMcpInstall` (`android/host/src/mcp/marketplace.ts`) because `@cline/*` is external in the host bundle and no RPC
  service file there pulls the SDK in. Both implement the catalog's own format: args[0] is the settings-file server name,
  `--transport` / `--header` are options, a bare `--` ends option parsing so everything after it is the verbatim stdio command, and
  a remote row is exactly one http(s) URL. Change the catalog handling in one and you must change the other; the Android half is
  pinned by `android/host/test/marketplace-service.test.ts` against real published rows (`repo`/`homepage`, `--transport http`,
  `-- npx -y pkg`). A **skill** needs no install-command parsing at all — its row's repository is fetched and unpacked by
  `host/src/mcp/skills.ts` — so only **plugins** are refused; see `android/README.md`.
- **Marketplace MCP install works end to end on device — what fails is the runtime behind a row, not the install.** Measured
  2026-11-22 over CDP: catalog answers 187 rows through the app's HTTP bridge, an install writes the shared
  `files/.cline/data/settings/cline_mcp_settings.json`, the card appears under **Installed** with live status, disable drops its
  tools and re-enable restores them (6 tools for `ddgs`), and uninstall removes it from the file. A stdio row installed through
  `installMarketplaceEntry` reached *connected* when pointed at a command the guest has. Two things looked like install bugs and
  were not: **`npx`/`uvx` rows** (37 + 8 published) die instantly with `MCP process exited for "x" (code=null, signal=null)` because
  Termux ships no Node — that sentence never says *command not found*, and the stdio probe now says it for them — and **remote rows
  needing OAuth** reported core's *"Run authorizeMcpServerOAuth"*, an SDK function nothing on Android called when that was measured.
  Sign-in has since been wired up (the WebCrypto and scripted-OAuth entries below), so a 401 row opens a browser rather than naming a
  function the user cannot run.
  Driving it: the Install control is **icon-only**, so find it by `[aria-label="Install <name>"]` (a text search finds nothing), and
  `run_commands` entries execute **concurrently** — an `adb cat` of the settings file batched with the uninstall RPC read pre-write
  bytes and made a working delete look broken.

- **A skill installs on a phone by download, and its switch is the file's own frontmatter.** Installs land in
  `<CLINE_DIR>/skills/<name>/`, which is what `resolveSkillsConfigSearchPaths` reads
  (`sdk/packages/shared/src/storage/paths.ts`); the panel lists and manages that directory **and** `$HOME/.agents/skills` (the loader
  searches both and boot.js points `HOME` into app storage), index 0 first so an install and a switch act on the copy that would win.
  Workspace skill directories are deliberately out: four spellings times a directory read across the transport per panel open is the
  `@`-mention-search cost again. It is app-private so the host writes it directly with sync `node:fs`, and toggling rewrites
  `disabled:` in that `SKILL.md` — no settings file, no reload. Verified end to
  end on device with `android/tmp/cdp/eval_page.py <step.js>` (one RPC per call through `window.standalonePostMessage` + a
  `__clineDeliverFrame` wrapper): the catalog answers MCP + skill rows, install pulled 7 files from `cline/skills@<sha>`, the switch
  put `disabled: true` on disk and took it back off, uninstall removed the directory. **Trap: entries in one `run_commands` call run
  concurrently**, so a toggle probe and an `adb exec-out cat` of the file it just wrote race — the cat returned pre-write bytes and a
  working toggle looked like a silent no-op. Chain them with `;` in one string, and confirm with logcat
  (`ClineHost: [skills] disabled amazon-location-service`) plus the file's byte count.
- **A skill install refuses to cover a file it did not write, and a row acts on its own path.** Installs only land in root 0
  (`<CLINE_DIR>/skills`), so a name already present in `$HOME/.agents/skills` — the user's own draft, or one synced from a desktop —
  is refused twice: from `skillNameCandidates` before any fetch, and again on the directory name the tree yields, because a
  `/tree/<ref>/<dir>` deep link decides the destination and the row's names never mention it. The loader reads root 0 first, so
  installing anyway would hide their file *and* leave it with no row to switch off; that row's trash is the way through. Replacing a
  copy already in root 0 stays allowed — that is how an update lands, and the wholesale swap is what keeps deleted files from
  lingering. `installedSkillDirectory` prefers `entry.path` over a name search so two same-named copies switch and delete
  independently — and **a row's `path` is the `SKILL.md` file, not its directory**, which is the one thing unit tests could not get
  wrong in my favour: hand-written fixtures passed directories, every real tap from the phone passed `<root>/<name>/SKILL.md`, and a
  resolver that appended `SKILL.md` again answered "no skill named …" for every row. `SKILL_FILE` is one constant for that reason and
  the round-trip test (`listInstalledSkills` → toggle → trash, no hand-written path anywhere) is the gate. The claim must land inside a
  managed root and must not *be* one (`managedChild` rejects the boundary — otherwise a row could trash every skill in it), and a stale
  or outside claim answers "no skill named …" rather than falling back, because `uninstallMarketplaceSkill` is an `rm -rf` and this is
  the only place the host deletes files. Pinned by `test/marketplace-skills.test.ts`. Fixture trap there: never spell a shadowed name
  in a different case in the same test — Windows' case-insensitive filesystem matches `PDF-Tools` against `pdf-tools`, so the cheap
  pre-check fires and the tree-name path passes for the wrong reason.
- **The skill switch is pinned to core's, and an install is bounded.** `setSkillDisabled` has to land in the state
  `updateSkillMarkdownEnabledState` (`sdk/packages/core/src/extensions/config/skill-frontmatter-toggle.ts`) would write, or a skill
  toggled on a desktop reads wrong here: write `disabled`, delete it when enabling, delete an `enabled` line **only when it said**
  false (an author's `enabled: true` survives in core's output too), and touch **column 0 only** — an indented `metadata.disabled` is
  the publisher's field, which core's YAML parse ignores and a `^\s*disabled:` regex reports as "off" while rewriting somebody's
  metadata. Core cannot be imported from `android/host` in CI (its own install has no `yaml`, and a static import drags all of core
  into `bun run typecheck`), so `test/marketplace-skills.test.ts` checks in core's real outputs as goldens with the snippet that
  regenerates them. Everything else about the file stays put on purpose — comments, CRLF, key order — which is where the bytes
  legitimately differ from core's `YAML.stringify`. An install also holds **one attempt per skill** (`reserveInstall`, keyed on repo
  plus candidate names because the destination is unknown until the tree returns) and races a 90 s budget built on the global
  `setTimeout` — never `AbortSignal.timeout()`, which does not fire in Javet — and swallows the abandoned fetch's rejection, because
  a lost race still has a live request that can re-create `<name>.installing`: that is why the lister filters that suffix instead of
  trusting cleanup.
- **CI runs the Kotlin suite now:** `:app:testDebugUnitTest` in `.github/workflows/android-host-test.yml`. Before it, `assembleDebug`
  compiled `McpPipeServerTest.kt` and never ran it, so the stdio bridge contract (token line before any JSON-RPC, one writer per
  socket, closing the socket is the kill) had no gate. Locally: `JAVA_HOME="<Android Studio jbr>" android/gradlew.bat -p android
  :app:testDebugUnitTest`, detached into a log and confirmed by the XML report under `app/build/test-results/`, not by a log tail.

- **A `*/` inside a KDoc comment breaks the Kotlin build with a cascade of unrelated errors.** A doc line reading
  `` `filesDir/host/*.json` `` closes the comment early: `compileDebugKotlin` reports `Syntax error: Unclosed comment` at
  EOF plus bogus downstream failures in *other* files (`Unresolved reference 'WorkspaceStore'`, "Cannot infer type for
  this parameter" on an unrelated `by lazy`). Fix the comment first and ignore the rest of the list.
- **A drag's line accumulator must be written on every move, not only when the view moved.** `TerminalView`'s
  scrollback drag turns finger travel into lines with a sub-cell remainder (`delta = dy / cellHeight +
  scrollRemainder`, walk when `delta.toInt() != 0`). With the remainder write inside the `whole != 0` branch, every move
  shorter than one cell — any reading-speed drag, and every `input swipe` (~27px against a ~40px cell) — discarded its
  fraction, the remainder never reached a full line, and the view stayed parked at offset 0 while the finger travelled
  a screenful: "the terminal will not scroll with a finger" while the PgUp/PgDn chips (direct `scrollByLines`) worked.
  The latch fix in `2745bed4d` was real but not sufficient — two causes, one symptom. **Proving a terminal gesture on a
  device without OCR:** fill the scrollback (`seq 1 300` typed into the pty), `screencap` around an `input swipe`, PIL
  band-diff (a scroll changes every text band and removes the caret row; a dead drag changes ~0 px), and read the offset
  off the soft keyboard — a tap with `scrollOffset > 0` silently returns to the bottom, a tap at offset 0 raises the
  keyboard, so "the keyboard stayed down after the tap" is a binary yes-the-drag-scrolled. TMP `Log.i` lines in
  `onTouchEvent`/the gate are the fallback when black-box probes stay ambiguous; strip them before committing.
- **Workspace selection (Termux / proot-distro / remote SSH) lives in three places at once.** `host/src/exec/target-
  transport.ts` wraps the composed script (`proot-distro login … -- sh -c`, `ssh -o BatchMode=yes -T … 'sh -c …'`) and is
  the only place that knows how; `boot.js` needs the same transport for the fs shim (rules/skills live where the project
  does) but can only reach it through a bundle export, so `test/boot-host-options.test.ts` pins the
  `hostModule.createTargetTransport` call; and Kotlin's `WorkspaceProfile.toJson()` must emit the field names that
  `TargetDescriptor` reads. A rename in any one of the three is invisible to TypeScript and shows up as "rules missing"
  or "no distro configured".
- **`termux-open` must never go through the transport** — it raises an Android viewer, so it runs on the phone: a distro's
  guest path is translated with `prootRootfsPath`, and an SSH workspace refuses with "the file is not on this device"
  instead of inventing a path (`exec/open-file.ts`'s `openCommandFor`, which takes a separate `device()` backend for
  exactly this reason). Same rule in `boot.js`: `runCommand` stays raw, `runProjectCommand` is wrapped.

- **Gradle needs JDK 21, not the system JDK.** With a newer JDK on `PATH`, `./gradlew :app:assembleDebug` fails with the
  useless body `* What went wrong:` / `26.0.2`. Build with Android Studio's JBR:
  `JAVA_HOME="C:\Program Files\Android\Android Studio\jbr" ./gradlew :app:assembleDebug`. Only `boot.js`/webview assets
  changed? Gradle packages `app/src/main/assets` directly, so no `build-assets.sh` rerun is needed.
- **`boot.js` ↔ `javet-entry.ts` is an untyped seam — both option keys *and* function exports.**
  `android/app/src/main/assets/host/boot.js` is plain JS, so a key in the object it hands to
  `hostModule.startHost({ … })` that `HostStartOptions` does not declare is dropped without a word; the service behind it
  keeps answering "not attached". An empty provider picker plus a host log of `[models] listProviders: no provider
  registry` was exactly this — boot.js passed the core bundle's export name (`listProviders`) instead of the declared
  option (`providerListings`). The mirror case is worse: a function boot.js calls that the entry point does not export is
  a `TypeError` inside bootstrap, so **no workspace of any kind starts** (`createTargetTransport` was imported into
  `javet-entry.ts` and used internally but never re-exported — the app died with "hostModule.createTargetTransport is not
  a function" while the APK built clean and the suite passed). Pinning it against the wrong module is how it survived:
  `src/index.ts` re-exports `./exec/target-transport`, but esbuild builds `dist/cline-host.cjs` from `javet-entry.ts` (see
  `entryPoints`), so only that file's exports exist at runtime. `android/host/test/boot-host-options.test.ts` now walks
  every `hostModule.<name>(` call in boot.js and requires it in `javet-entry.ts`; extend it when wiring a new option or
  export, and keep the startup guards in boot.js (which fail with "rebuild android/host") pointed at the same names.
- **A turn only keeps running while something tells Android it is.** Minimizing Cline made the process cached and let the
  device doze, and `timerTick` (the JS timer queue in `boot.js`, driven by `ClineHostEngine`) stops firing with the CPU — a
  backgrounded turn therefore neither pauses nor errors, it simply never wakes up. `ClineForegroundService` plus
  `ClineApplication`'s started-Activity count is the fix, and what drives it is one more untyped seam: `TurnTracker.plan` →
  `onPhase` → `registerBootServices({ onTurnState })` → `startHost({ onTurnState })` → `ClineNative.onTurnState`. Hook
  `plan`, not `setPhase`: transitions published inside an `agent_message` snapshot never pass through the latter. Four traps,
  none of which shows up while the phone stays in your hand — the wake lock must be `PARTIAL_WAKE_LOCK`, taken only while
  `streaming` *and* no Activity is resumed, and always with a bounded timeout that gets re-taken (an untimed lock outlives
  the turn and drains a phone overnight); an unrecognised phase string has to mean "stop", not "keep going"; both teardowns
  (`javet-entry.ts`'s runtime `dispose` and `ClineHostEngine.dispose`) must report `idle`, because a dead isolate emits no
  final transition and the notification then claims work forever; and a `specialUse` service needs *both*
  `android:foregroundServiceType="specialUse"` + the `PROPERTY_SPECIAL_USE_FGS_SUBTYPE` property *and* the
  `FOREGROUND_SERVICE_SPECIAL_USE` permission — missing any of them throws at `startForeground`, in the field, not at build
  time. Ask for `POST_NOTIFICATIONS` only after Termux's Run Command grant has settled: Android keeps one pending permission
  request per app and answers the loser denied with no dialog. Pinned by `android/host/test/keep-alive.test.ts`; on a device
  read it with `adb logcat -s ClineKeepAlive`. Two more things that only show up when you drive them:
  - **The phase bridge carries a second argument** — `AutoApprovalSettings.enableNotifications`, so the heads-up obeys Cline's
    own notification toggle while the ongoing FGS notification (Android's requirement, silent) does not. `boot.js` sends
    `(phase, notify !== false)` and `ClineNativeBridge.booleanAt(1)` defaults a missing argument to **true**, because every
    install predating the flag alerted; defaulting it quiet would have silenced them all. To exercise the approval path set
    `"enabled": false` in `<filesDir>/host/approvals.json` (push to `/data/local/tmp` then `run-as … cp`, like provider.json),
    and note the card's affirmative button is labelled with the action — **"Run Command"**, not "Approve" — so a scripted tap
    that looks for "Approve" silently approves nothing.
  - **Verify the lock with `dumpsys power`, not with the log alone** (`sed -n '/Wake Locks/,+3p'` should show
    `'Cline::TurnWork'` while streaming in the background and `size=0` once the turn settles or an approval is pending), and
    check the notification by id: 4712 ongoing on `cline_turn`, 4713 the heads-up on `cline_attention`. A grep that finds
    neither usually means the pattern, not the app.
- **A laptop-side mock LLM needs `adb reverse`, not `adb forward`, and framed HTTP/1.1.** Pointing `provider.json`'s
  `baseUrl` at `http://127.0.0.1:8100/v1` while only *forwarding* that port means the device connects to itself: the mock's
  handler never fires and the app just sits there (or answers its own SSE text as JSON). Emulators can skip both and use
  `http://10.0.2.2:<port>/v1`; on USB use `adb reverse tcp:<port> tcp:<port>` — same number, opposite direction to `forward`.
  Second trap: the OpenAI SDK rejects a hand-rolled `HTTP/1.0` response body written as raw SSE; it needs
  `Content-Type: application/json` plus genuine `Transfer-Encoding: chunked` framing (hex length line per frame) or every turn
  ends with `Failed to process successful response: ProtocolException: expected chunk size and optional extensions`, which
  reads like an app bug. Prove the mock itself first (`curl` it from the laptop), then check the device sees it in logcat
  (`ClineHost: http http-N POST 10.0.2.2 -> 200`). The fixture is `android/host/scripts/mock-llm-server.ts` (like
  `mcp-loopback-server.ts`, it exists so a device question can be answered against something real):
  `bun scripts/mock-llm-server.ts --port 8123 [--words N] [--delay-ms N] [--fail-after N] [--tool run_commands] [--reasoning N]`.
  It streams one word per second by default — a turn that finishes in 400 ms cannot show whether the process stayed awake — and
  `--tool` answers with a streamed tool call, which is the only way to reach the approval path without a real model.
  `--reasoning N` puts N deltas carrying only `delta.reasoning_content` (or `--reasoning-field reasoning`) ahead of the answer;
  `@ai-sdk/openai-compatible` folds either spelling into a reasoning part, so this is how a thinking block gets exercised offline.
  An adb-pushed `provider.json` must spell it `"providerId": "openai-compatible"`: the host registry rejects the legacy *webview*
  spelling `openai`, and that failure arrives as an ordinary reply row reading `Unknown or disabled provider "openai"` rather than
  an error screen. No bun
  on Windows? `C:\\Users\\David\\tools\\node\\node.exe --experimental-strip-types scripts/mock-llm-server.ts` runs it natively,
  which matters because a WSL-hosted server dies with the distro and is not reachable from the emulator at `10.0.2.2` anyway.
- **`apply_patch` spans three bundles and nothing typechecks the middle.** The engine is `@cline/core`'s (it takes an
  injectable `PatchFileSystem` — the four operations that touch a disk); `android/host/src/core-entry.ts` exports
  `createApplyPatchExecutorForTarget`; boot.js hands it to `startHost({ applyPatch })`; `javet-entry.ts` calls it back with a
  filesystem over `ExecutionBackend` (`exec/patch-fs.ts`). Any name wrong → no error, the tool just stays disabled by policy —
  and for a GPT/Codex model that means **no file-writing tool at all**, since routing turns `editor` off in its favour
  (`model-tool-routing.ts`). `test/boot-host-options.test.ts` pins the names; `test/apply-patch-engine.test.ts` runs the real
  engine against the fake target but **skips itself when `@cline/core` does not resolve**, so watch the skip count. And because
  `esbuild.mjs` bundles `cline-core.cjs` against `sdk/packages/core/**dist**`, an SDK *source* change does nothing on device or
  in that test until `bun run build:sdk`.
- **`core-entry.ts` is outside `bun run typecheck` — do not hand-write a call through it.** It imports `@cline/core`, so it (and
  `mcp/core-runtime.ts`) are excluded from the default project and checked only by `bun run check:sdk-conformance` /
  `tsc -p tsconfig.sdk-conformance.json`. A first version of `createApplyPatchExecutorForTarget` wrapped the SDK executor as
  `(input, cwd) => executor({ input }, …)`; the payload already *is* `{ input: "<patch>" }`, so every call died on a phone with
  `apply_patch failed: e.split is not a function` while `bun run typecheck` stayed green and `bun test` passed (the old test
  built the executor straight from `@cline/core`, skipping the wrapper). Return the SDK executor unchanged, keep the test routed
  through `core-entry`, and run the conformance project when touching that file.
- **Any Node builtin promise that reaches libuv directly hangs here — including `node:timers/promises`.** boot.js replaces
  `globalThis.setTimeout` with a JS queue that Kotlin ticks (`ClineHostEngine.timerTick`), but the builtin's `setTimeout`
  never goes through that door, so its promise stays pending forever. Symptom: a flow starts, makes one network call, then
  says nothing at all — no error, no log line, no retry. That is how sign-in shipped broken: WorkOS answered the first poll with
  `authorization_pending`, the SDK awaited `sleep()`, and the code was never polled again. Fix: `src/shims/timers-promises.ts`
  behind the `timerPromiseShim` plugin in `esbuild.mjs`; verify with `grep -c "timers/promises" dist/cline-core.cjs` = 0 (the
  fs shim has the same shape, for the thread-pool half of the same problem). Grep any new SDK dependency for
  `node:timers/promises`, `node:fs/promises` and `AbortSignal.timeout` before trusting a device run.
- **WebCrypto exists in the Javet isolate and its `digest` never settles — MCP OAuth was dead until it was shimmed.** Measured
  2026-11-22 with `adb shell am start -n ai.cline.host/.MainActivity --es cline_host_probe '<js>'` (the `else` arm of
  `ClineHostEngine.debugProbe` runs arbitrary JS in the isolate — no rebuild to answer "does X complete here?"; from git-bash the
  quoting that survives is `adb shell "am start … --es cline_host_probe '(function(){…})()'"`, and quote any string with
  `String.fromCharCode(…)` if you need neither quotes nor spaces): `crypto`, `crypto.subtle`, `subtle.digest`,
  `getRandomValues`, `randomUUID` and `btoa` are all present, but a digest kicked off there was **still pending eight seconds
  later** — its completion comes from Node's crypto threadpool via libuv, which Javet never pumps. So tapping *Authenticate* on a
  remote MCP server did nothing at all: discovery ran (401, both `/.well-known` documents), then the flow stopped inside
  `pkce-challenge` between discovery and the browser — no tab, no error, nothing on the row but a spinner until core's five-minute
  wait expired. Fix: `android/host/src/shims/webcrypto-digest.ts`, installed by boot.js through `hostModule.installWebCryptoShim()`
  before it loads the core bundle (pinned by `test/boot-host-options.test.ts`; behaviour by `test/webcrypto-digest-shim.test.ts`).
  Two traps, both hit for real: **`crypto.subtle` is getter-only** on Javet's `Crypto` instance (`Cannot set property subtle of
  #<Crypto> which has only a getter`), so patch `digest` onto the SubtleCrypto object itself — which also reaches code that
  captured `crypto.subtle` first; and **do not wrap a builtin in a `Proxy`** to delegate its other members: V8 throws
  "Proxy handler's 'get' result of a non-configurable and non-writable property should be the same value as the target's property"
  on *every* read once any target member is frozen, so the fallback copies members walking the prototype chain. Note `subtle.digest`
  being a function proves nothing — only that something awaits it tells you whether it settles.
- **End-to-end MCP OAuth on a device, scripted.** `bun src/dev/mcp-oauth-test-server/server.ts --port 7777 --auto-approve` in
  `apps/vscode` (WSL; kill the old one with `pkill -f "[m]cp-oauth-test-server/server.ts"` — a plain pattern matches the killing
  shell and answers exit 15), `adb reverse tcp:7777 tcp:7777`, then push an MCP settings file whose remote server has **no cached
  `oauth` block**: registrations live in the test server's memory, so a `client_id` left from an earlier run fails the token
  exchange. Trigger over CDP with `McpService/authenticateMcpServer` and `{ value: "<name>" }` — it is a `StringRequest`, and
  `{ serverName }` answers "An MCP server needs a name to be listed under." A green run reads, in order: `ClineMcpOAuth: mcp-oauth-1:
  listening on http://127.0.0.1:1456/mcp/oauth/callback`, `[mcp] opening the sign-in page at …/authorize`, `ClineMcpOAuth: … got the
  redirect; handing it to the runtime`, `[mcp] signed in to <name>`, `connected MCP server <name>`, with tokens landing in
  `files/.cline/data/settings/cline_mcp_settings.json`. Chrome replays the callback, so *"already finished; ignoring another
  callback"* is expected, not a bug.
- **The auth-status payload is `AuthState.user` = `UserInfo`, and the field names are the webview's.** `UserInfo.fromJSON` reads
  `displayName` / `photoUrl` / `appBaseUrl` — publishing `{ name }` drops the name silently, and `AccountView` plus the
  entitlement error build their links from `appBaseUrl`, so omit it and those buttons go nowhere. Publish it from
  `getClineEnvironmentConfig().appBaseUrl`; never hardcode the host. The four sign-in halves cross boot.js as `core.*` (they live
  in `cline-core.cjs`, not the host bundle), and `test/boot-host-options.test.ts` pins all four names plus the option key.
- **Sign-in polling is bounded by the code's lifetime, never by an attempt count — a phone's network blips
  for longer than any fixed retry budget.** The emulator throws `UnknownHostException: api.workos.com`
  mid-flow as a matter of course, and each pass through the SDK's `completeClineDeviceAuth` covers ~10 s
  and then *throws* on the first fault. So "4 attempts, 2 s apart" ended a real sign-in **seventeen
  seconds** after the code appeared: the user was still typing in the browser, the approval landed into a
  poll that had already stopped, and the screen went on showing a spent code (the next tap worked only
  because DNS had recovered by then). `AccountService.waitForCompletion` now polls until WorkOS's own
  `expires_in` (+5 s for skew), backs off 2 s → capped at 10 s on consecutive failures so a phone with no
  route doesn't knock every two seconds for fifteen minutes, and stops early only on the answers RFC 8628
  §3.5 makes final (`access_denied`, `expired_token`, `invalid_grant`) — read from `error.errorCode` **by
  field**, since `ClineOAuthTokenError` crosses a bundle boundary and `instanceof` does not survive it.
  The 10 s cap is also the ceiling on how long coming back from the browser can take to flip to signed-in,
  so do not raise it. Test hook: `pollWindowMs`. Read any report with `adb logcat -d | grep "\[auth\]"` —
  it logs the window when polling starts and every failed attempt.
- **A spent device code has to come *off* the screen, not just stop being polled.** `AuthState` gained
  `sign_in_error` (`apps/vscode/proto/cline/account.proto`) for this: the host publishes a sentence when a flow dies
  (WorkOS said `access_denied`, or the window ended), `ClineAuthContext` keeps it as `signInError`, and
  `useClineSignIn` returns it **ahead of** the `authStatusMessage` the RPC handed it — because that message *is* the
  device code, held in a hook local to whichever component rendered it, so nothing else can retract it and the phone
  keeps advertising a code that can never be approved. That was the second half of the same lost sign-in: poll dead at
  17 s, user approved in Chrome anyway, app still showing the matching code, nothing happening. Pinned by
  `account-service.test.ts` ("telling the page a sign-in died") and `ClineAuthContext.test.tsx` ("the sign-in notice").
  The field crosses host→webview as plain JSON read by generated `AuthState.fromJSON`, so touching it needs
  `bun run protos` in `apps/vscode` **and** a standalone webview rebuild (`PLATFORM=standalone vite build`) before
  Gradle stages anything — the APK copies `webview-ui/build`, it does not build it.
- **A sign-in only ends onboarding because `AccountService.onSignedIn` writes the flag — nothing else on Android
  does.** The desktop clears `welcomeViewCompleted` when auth lands (`SdkAuthService.markWelcomeViewCompleted`); the
  phone's `boot-services.ts` now passes the same rule through the hook, and both halves are needed — patch the store
  *and* `welcome.json` (`applyWelcomeViewCompleted`, shared with the `setWelcomeViewCompleted` RPC). Publishing the
  account alone left the app spinning on "Almost there!" over a signed-in, working agent. The other half of that bug
  is on-screen, and the sentence comes from the RPC's **return value**: `accountLoginClicked` answers with
  "Enter code ABCD-EFGH in the browser…", while `useClineSignIn`'s `authStatusMessage` is state local to whichever
  component called *that hook's* `handleSignIn`. OnboardingView calls the client directly, so reading the hook there
  typechecks, looks wired up, and shows nothing forever — keep a local `signInMessage` fed from the awaited response
  (plus "Unable to start sign-in. Please try again." on rejection), render `signInError ?? signInMessage`, and clear it
  when an account arrives or the user leaves the step. The card's code detection accepts both wordings (SDK's
  "code: ABCD-EFGH" and the device flow's "code ABCD-EFGH in the browser") but refuses anything that is not an
  uppercase token, or "That sign-in code expired…" would render the word *expired* as a copyable code. A tap-time
  failure now **publishes** `signInError` on the auth stream rather than only answering the caller, so every open view
  drops the stale code; and the footer's "Complete sign in in your browser" line is gated on
  `!clineUser && !signInError`, because when the host answers "Already signed in as x@example.com" there is nothing
  left to complete. Pinned by `boot-services.test.ts` ("a completed sign-in ends onboarding"),
  `account-service.test.ts` ("reporting a finished sign-in to the host", "puts a failed sign-in on the auth stream so
  no view is left holding a live code") and `ClineAuthStatus.test.tsx`.
- **The welcome-flow fix was proven on emulator-5554 against real WorkOS, and three things about that setup are worth
  reusing.** (1) To make onboarding appear at all you must clear *both* sources the boot seed consults — `welcome.json`
  with `completed: false` **and** `files/host/provider.json` — because `seedWithSetupState` in `boot.js` sets
  `welcomeViewCompleted = readWelcomeCompleted() || Boolean(seed.apiConfiguration)`; delete provider.json immediately
  before the launch, since once the chat renders it re-writes that file within seconds (which is also why a reboot
  after any configured sign-in goes straight to chat). (2) This AVD has **no default route** (`ip route` shows only the
  two 10.0.2.0/24s), `-dns-server 8.8.8.8` does not add one, and `10.0.2.2` is unreachable too — every WorkOS call
  dies with `UnknownHostException`. The egress that does work is an adb tunnel: run
  `android/tools/connect-proxy.py` on the laptop, then `adb reverse tcp:8899 tcp:8899` and
  `adb shell settings put global http_proxy 127.0.0.1:8899`. That
  works because the host HTTP bridge uses a bare `url.openConnection()`, so it honors the platform proxy, and the
  laptop does the resolving; undo with `settings put global http_proxy :0` plus `adb reverse --remove tcp:8899`.
  (3) DNS can die **mid-flow** — the code arrived, then every poll failed for a minute — and the bounded window with
  backoff is exactly what still landed it on the first good poll after approval (`[auth] signed in as … (poll 1)`),
  flipping `welcome.json` to true and dropping the page into chat, restart-stable. Drive the UI over CDP with
  `android/tmp/cdp/eval_page.py`, whose wrapper is `(async () => { <file> })()`: probe files must be statements ending
  in `return {…}`, because an IIFE expression prints `{type: "undefined"}` and reads like a dead renderer.
- **Connect timeouts: three seconds for anything asking "is it there", six for work.**
  `NativeSsh.HEALTH_CONNECT_TIMEOUT_MS` (the picker's per-row health check and *Test connection*) is 3 s,
  `CONNECT_TIMEOUT_MS` (a session real tool calls run on) 6 s, and the host HTTP bridge's connect
  (`ClineHostEngine.HTTP_CONNECT_TIMEOUT_MS`) 10 s; read timeouts stay long because a streaming completion
  goes quiet between chunks. Two traps: `exec()` opens its channel with `min(CONNECT_TIMEOUT_MS,
  timeoutMs)` — hardcoding the session number there made every quick probe spend it again *after* the
  socket had already answered — and an unreachable host maps to an **unprobed** picker row
  (`unreachableReason` → no card by design, since a sleeping box says nothing about the key), so time the
  check from logcat timestamps rather than looking for a change on screen.

- **Never read a patch's bytes through the fs shim.** The remote fallback reader boot.js installs is one `cat` / `base64`
  capped at the channel budget: base64 reads return null when truncated, and text reads log it and hand back the truncated
  content anyway. Acceptable for `.clinerules`; a file being patched must arrive whole, so `exec/patch-fs.ts` goes through
  `backend.readBytes` (chunked, byte-exact) and `writeBytes` (chunked, atomic rename). It also re-checks `workspaceRoot`
  itself — `backend.exec()` takes a script and checks no paths, and this is the only place the host deletes files.
- **Attaching a picked file crosses three layers, and each one can swallow it silently.** A `content://` URI is readable
  only by the app, and an agent in Termux, a distro, or over SSH cannot open it, so the page reads the bytes itself
  (`webview-ui/src/components/chat/chat-view/utils/deviceFiles.ts`, used when `PLATFORM_CONFIG.type === STANDALONE`):
  images become data URLs like a pasted screenshot, everything else goes to `FileService/uploadFiles`, which writes
  `<workspace>/.cline/uploads/<name>` and answers a **workspace-relative** path — core's `prepareTurnInput` resolves
  `userFiles` against the session cwd, so an absolute device path would be the wrong answer here. The page half is
  worthless without the Kotlin half: a WebView shows no sheet unless `WebChromeClient.onShowFileChooser` is overridden
  (`MainActivity.kt` — the default returns false, which looked like a dead `+` button), and `allowContentAccess` must
  stay **true** or an attachment streams back empty. `params.createIntent()` already carries `multiple` and `accept`, so
  nothing parses those; the pending `ValueCallback` must be answered on every path — picked, dismissed, no handler,
  thrown — or that input never settles and later picks do nothing.
- **Bulk file transfer goes over loopback; the command channel carries the script, never the bytes.** The round trip, not
  the base64, was the cost: one `RUN_COMMAND` is ~380 ms whatever it carries (measured on emulator-5554 — a 4 KB chunked
  write took 391 ms, a 2 MB loopback pull 374 ms), so an 8 MB pick was ~113 serialized commands. `LoopbackTransferServer.kt`
  holds bytes on `127.0.0.1:<random port>` under a one-shot token (60 s TTL, non-loopback peer closed silently, dropped the
  moment the command returns) and the target's own `curl` moves them in one command: `host/src/exec/transfer.ts` composes
  the script, `app/.../boot.js` exposes it as `HostStartOptions.transfer`. Three languages, nothing typechecking any pair —
  `test/boot-host-options.test.ts` pins every `native.*` name against the `JavetCallbackContext` strings in
  `ClineNativeBridge.kt`. Four things that are easy to break: `-H 'Expect:'` plus the server's `100 Continue` (either half
  alone → curl error 52); the destination is only ever reached by `mv` after a `wc -c` match, so a truncated transfer can't
  land at a real path; a **distro** writes to `…/proot-distro/containers/<distro>/rootfs/<guest path>` on the *raw* Termux
  channel (`bulkDestination()`), because wrapping that script in `proot-distro login` looks for a guest path that is not
  there; and an SSH target returns `undefined` from `bulkDestination()` — nothing out there can dial the phone, so it keeps
  chunked writes (native SFTP is the route still to build). The bulk path deliberately has **no** fallback to chunking: a
  firewall app or work-profile VPN that drops loopback must say so, not silently go back to 100 commands. Routing is by
  size in `file-upload.ts` (≤32 KiB direct — a slot costs a round trip of its own). The bridge answers `""` for both
  "nothing arrived" and "empty file", which is why `bulkRead` trusts the target's reported `sent=` over the string.
  To re-verify on a device: `python android/tmp/cdp/upload_probe.py <bytes> <name>` drives `FileService/uploadFiles` with
  base64 built inside the page, then read logcat (`ClineTransfer: transfer listener on …`, `[transfer] wrote N bytes … in
  one transfer`) and confirm with `run-as com.termux ls -l <workspace>/.cline/uploads/` — no `.cline-xfer-*` temp should
  remain.
- **The real `+` sheet cannot be driven over CDP — use touches.** Chromium will not open a file chooser for a synthetic
  `.click()` (no user activation), and `DOM.setFileInputFiles` on the input the app built is worse than useless: the change
  event fires, the renderer cannot read the injected `/sdcard/...` path, `FileReader` fails, and `attachPickedFiles` logs to
  the *page console* only — nothing uploads and logcat says nothing. Tap it instead: `[data-testid="files-button"]`, then walk
  DocumentsUI off `uiautomator dump /sdcard/ui.xml` (every adb call carrying a device path needs `MSYS_NO_PATHCONV=1`, or
  git-bash rewrites it). The sheet remembers the last folder, so a scripted sequence that starts from *Recent* breaks the
  second time — check where it opened before tapping. Also: `.bin` is not in the accept list (same as desktop), so binary
  payload shapes can only be exercised through `uploadFiles`, never by hand.
- **The app's SSH keys are its own, at `/data/data/ai.cline.host/files/ssh/cline-<connectionId>.pub` — not Termux's `~/.ssh`.**
  Authorizing the Termux-side key and editing a profile's host/port/user through `shared_prefs` leaves every symptom of a good
  setup while each command dies with `Permission denied (publickey)` (`ClineNativeSsh` logs it; the write surfaces as
  "Failed to write …: Permission denied"). Copy the app's `.pub` into the target's `authorized_keys`.
- **A real sshd for SSH-target testing can run on the device** when the emulator's networking is unusable: Termux ships one —
  `sshd -f <config>` listening on `127.0.0.1`, then a workspace profile with `host: "127.0.0.1"` and `user` set to the Termux
  uid name (`u0_a208`). Drop `UsePAM`: Termux's OpenSSH build has no such option and refuses to start with it. Loopback
  flatters the latency a real hop adds, so label those numbers; what it does prove is which *route* a target takes — SSH
  chunks, at ~4× the loopback cost for a few megabytes.
- **A proot container installs with no network at all**: `proot-distro install -n <alias> ./alpine.tar.gz` (5.x accepts a
  tarball path), and missing packages come back from cached debs via `dpkg -i ~/debs/*.deb`. An emulator can lose *all* of its
  user-mode networking (DNS, outbound, reachability to host ports) while Windows and WSL are healthy — restarting the AVD did
  not restore it here, so treat "curl from Termux times out" as an environment fault and route around it instead of debugging
  app code through it.

- **A framed script's stdout is the frame; nothing else may print there.** `parseFrame` only recognises a frame at offset 0,
  so a command that echoes anything else breaks silently. The bulk read path failed exactly this way on device — curl prints
  the slot's `{"bytes":N}` PUT response body, so `-T` needs `-o /dev/null` — and every unit test passed because the fake
  bridge never echoes. Verify transfers on a device without an agent turn:
  `adb shell am start -n ai.cline.host/.MainActivity --es cline_host_probe 'writebig:<KB>'` writes then reads back byte-exact
  through the real backend (logcat: `probe writebig`, `[transfer]`) — 2 MiB round-trips in ~350 ms. A probe delivered while
  the app is backgrounded can be dropped with no log at all, so re-send before concluding the handler did not run.
- **The bulk route is one injected object, and the fake shell's quoting is load-bearing.** `createLoopbackMover()`
  (`android/host/src/exec/transfer.ts`) builds a `BulkMover` that `javet-entry.ts` passes to `TermuxRunCommandBackend` as its
  `bulk` option, so reads bigger than one command's page and writes over `DIRECT_TRANSFER_LIMIT_BYTES` (32 KiB — the same
  constant `file-upload.ts` now re-exports rather than restating) pick loopback for Termux *and* a distro — the chooser is
  `createBulkMover()` (`exec/bulk-route.ts`), which gives an SSH workspace on the app's own connection `createSftpMover` and
  answers `null` for anything else. Two guards ride along: a read that comes back short **throws** unless the target proves the
  file shrank between the size check and the fetch (the old truncated buffer let `apply_patch` patch half a file and report
  success), and a write whose caller passed `WriteExpectations` (`wc -c` + `stat -c %Y`) refuses with `changed_on_target`
  before a payload byte moves. Both are shell scripts, so `test/support/minishell.ts` has to parse them — and it used to
  pair the `"` inside `"$(stat -c %Y "$f")"` with the quote that opened the word, and hoist `< "$p"` out of the `$( … )`
  that owns it. A *correct* guard script then answered "the file changed" while every test stayed green, because nothing
  ran all three constructs together until the mover was wired. Pinned by `test/minishell-quoting.test.ts`; when a generated
  script fails there, fix the fake (quote-aware `matchParen` / `matchDoubleQuote`, redirects handled at their own nesting
  level) instead of contorting the script around a test toy.
- **SFTP is the second bulk route, and its seam is asynchronous on purpose.** A remote workspace cannot dial the phone, so
  `createSftpMover` (`android/host/src/exec/sftp.ts`) moves bytes over the sftp subsystem of the session every command already
  uses. Crossing the bridge it is `native.beginSftp(id, json)` out and `globalThis.__clineSettleSftp(id, json, error)` back —
  boot.js keeps a pending map for transfers *separate* from its command map, settled by `ClineHostEngine.settleSftp`. It must
  not reuse the synchronous slot calls: an sftp round trip to a host across the internet is seconds, and parking the Javet host
  thread that long stalls the queue that carries webview frames. A write still only ever lands on `<dir>/.cline-xfer-<token>`,
  with one command on the target re-checking `WriteExpectations` and renaming (`sftpPromoteScript`) — moving bytes off the
  command channel must not cost the concurrent-edit guard. Three traps, all hit for real: (a) a code missing from the mover's
  `SFTP_FAILURES` map degrades silently to `failed`, so a correct `changed_on_target` refusal read as "the transfer broke" —
  `test/sftp-transfer.test.ts` now reads the codes out of the Kotlin source (its calls *and* the `when` arms of
  `codeForSftpError` / `abortCode`, named in that test) so drift fails a build instead of softening a message;
  (b) JSch says `SftpATTRS.isDir()`, not `isDirectory`, and publishes status codes only as far as `SSH_FX_OP_UNSUPPORTED` — the
  `FILE_ALREADY_EXISTS` that makes a raced `mkdir` a success has no constant (11); (c) Termux's own sshd refuses authentication
  outright when `files/home` is group- or world-writable (`Authentication refused: bad ownership or modes for directory`), which
  arrives at the app as `Permission denied (publickey)` and looks exactly like an unauthorized key — read the server's log
  (`sshd -E <file>` with `LogLevel VERBOSE`) before touching keys. Measured against that sshd (127.0.0.1:2224, sftp subsystem):
  a 3 MiB upload in **0.52–0.66 s** where chunking took ~2.3 s, and a 3 MiB read whole in **355 ms**; `logcat -s ClineSftp` times
  each one and never logs the payload. Two edges to keep: **a transfer always answers** — a disposed client or a worker dying
  on an `Error` must settle it, because boot.js holds one promise per transfer and an unanswered one parks the tool call
  (turning 32 MB into base64 is a plausible `OutOfMemoryError`, which is not an `Exception`, so catch `Throwable`); and a
  cached remote directory must be **forgotten when a `put` proves it vanished and the write retried** — staging the same bytes
  at the same path is idempotent, unlike a command that may have half-run. `logcat -s ClineNativeSsh` logs
  `lost <dir> mid-write; re-creating and staging again`, which is how it was verified (delete `.cline` between two uploads).
  Note this emulator lies about directory contents in **both** directions — a folder the app just created, or just deleted,
  can still read as the opposite for a second or two — so confirm a target-side listing with a second call before concluding
  anything from one. And **a new remote file keeping the server's umask is a decision, not an oversight**: an explicit
  `chmod 0644` in the promote script was considered and declined (loopback and chunked inherit umask too, so an explicit mode
  would make SSH writes disagree with every other route, and it would expose attachments on shared hosts), while `chown`
  needs privilege the session does not have. Do not re-propose either.
- **An uploaded file reaches the model as inlined text, so the copy inside the workspace is for the *tools*, not the
  prompt.** Core turns `userFiles` paths into `{type:"file", path, content}` with `loadUserFileContent`
  (`sdk/packages/core/src/runtime/host/local/user-files.ts`): `node:fs` stat + `readFile(path,"utf8")`, ≤20 MB, and it
  **throws on a NUL byte** — so a PDF/docx/xlsx pick arrives as "Cannot read binary file into context" wherever those
  bytes are written. On device that read goes through the fs shim (`fsPromisesShim` in `android/host/esbuild.mjs`),
  which tries the phone's own filesystem *first* and only then the execution target: a phone-local path would therefore
  still inline on turn 1, but every later `read_files` by the agent (which runs inside Termux, a distro, or over SSH)
  would fail to find it — that is what writing into the workspace buys. Two costs follow: text read back through the
  remote fallback is capped at the transport budget (~96 KiB on Termux), so a multi-megabyte log arrives **truncated**
  however generous `MAX_UPLOAD_BYTES` is, and each write is ~72 KiB of base64 per `RUN_COMMAND`, so an 8 MB pick is
  over a hundred serialized round trips of visible nothing.
- **`@` mention search answers from a scoped `ls`, not a whole-repo walk** (`android/host/src/rpc/services/file-search.ts`).
  A query naming a directory (`src/comp`, trailing-slash `src/`) lists only that directory; a bare name lists the root and
  escalates to depth-4 then depth-8 `find` only when the shallow pass under-fills (`SHALLOW_RESULT_FLOOR`). Listings live
  in a `LISTING_TTL_MS` (4 s) cache that `uploadFiles` clears through `FileUploadDeps.onWritten`, because Termux
  serializes `RUN_COMMAND` and `ChatTextArea` refires behind only a 200 ms debounce — a full walk per keystroke queues
  behind whatever command the agent is running mid-turn. Both listings are POSIX on purpose: `ls -1Ap` (trailing `/` =
  directory) and two `find -print` passes tagged by `sed`. GNU `find -printf` — still used by
  `TermuxRunCommandBackend.listDirectory` — answers nothing on BSD/macOS/BusyBox hosts, which reads as an empty project.
  The typed path is clamped to the workspace by `parseMentionQuery` and again by `joinWorkspace` before it reaches a shell.

- **A pipe handle must expose every member the MCP SDK reads, and `stdin.writable` gates all of them.** `StdioMcpClient.request()`
  and `.notify()` both do `if (!child?.stdin.writable) throw new Error('MCP server "x" is not connected.')`, so a stand-in handle
  missing that getter fails `initialize` before a byte is written, and the client then **respawns** for its framed-protocol retry:
  on device that was two Termux servers dialing in over one perfectly healthy socket, the panel reading "not connected", and no
  error anywhere pointing at the flag. `@cline/core` is external in both Android bundles, so nothing typechecks
  `createPipeChildProcess` against `ChildProcessWithoutNullStreams`, and `mcp-core-runtime.test.ts` skips itself wherever the SDK
  isn't linked — `android/host/test/mcp-stdio-process.test.ts` (fake socket, no SDK) is what pins it. Same file also pins that
  `stdin.end()` really closes the socket: `disconnect()` ends stdin and waits 250 ms for a `close` that never arrives otherwise.
- **Opening an MCP screen is what starts stdio bridges** (`McpService/getLatestMcpServers` → `McpPort.wakeForUi`, debounced 2 s,
  fired by the handler rather than awaited so the list answers now). Boot deliberately skips them and a turn-only policy left the
  panel on "not connected" until a message went out. `subscribeToMcpServers` cannot be the open-signal — `ExtensionStateContext`
  subscribes once for the whole app session, not per view — and there is no close signal, so teardown is the idle sweep: quiet
  bridge 60 s + no MCP activity (turn *or* panel) 45 s.
- **Playwright cannot attach to this WebView.** `chromium.connectOverCDP` dies with `Browser.setDownloadBehavior: Browser
  context management is not supported` (Chrome 124 WebView). Drive DevTools over the page's own websocket instead: `GET
  http://127.0.0.1:9333/json/list`, then `Runtime.evaluate` against `webSocketDebuggerUrl`.
- **`adb forward` does not survive between shell invocations here.** Recreate it in the same command that uses it:
  `adb forward tcp:9333 "localabstract:webview_devtools_remote_$(adb shell pidof ai.cline.host)"`.
- **Never launch the app in the same batch as `adb install`.** A streamed install commits *after* it prints `Success`;
  starting the activity while that finishes makes the installer kill the instance you just opened, and logcat reads it as
  `stop ai.cline.host due to installPackageLI` plus `Force removing ActivityRecord… app died, no saved state` with an
  **empty crash buffer** — which looks exactly like the new build crashing on boot. Install, then launch in a later call.
- **A directory the app just created can read as missing.** `adb shell "run-as com.termux ls -d <new dir>"` — and the WSL
  equivalent over an SSH test server — answered `No such file or directory` right after the app's `mkdir`, then listed the
  same path normally seconds later. Two separate "the write never happened" misdiagnoses came from that. Confirm a
  device-side write by listing the *parent*, or re-check after a few seconds.
- **uiautomator dumps only visible nodes**, so a status `TextView` scrolled off-screen is simply absent and the screen looks
  silent; use `adb exec-out screencap -p > shot.png` (then read the PNG) to see what is actually on screen. The soft
  keyboard also swallows taps aimed at buttons beneath it — hide it with `input keyevent 111`, never `KEYCODE_BACK`, which
  pops the Activity and throws away a half-filled form.
- **git-bash rewrites device paths handed to adb**: `/data/local/tmp/x` becomes `C:/Program Files/Git/data/local/tmp/x` and
  `adb push` dies with `remote secure_mkdirs() failed`. Use `MSYS_NO_PATHCONV=1 adb push …` or write `//data/local/tmp/x`.
- **To re-create an SSH target for testing**, start sshd in WSL (`wsl.exe -u root -e bash -c 'mkdir -p /run/sshd; nohup
  /usr/sbin/sshd -p 2223 …'`, reachable from the emulator as `10.0.2.2:2223`) and seed
  `shared_prefs/ssh_connections.xml` through `run-as ai.cline.host` with an id whose key already exists in Termux's
  `~/.ssh` (`cline-<id>`). Going through the Save form is worse: every attempt mints a *new* id and key, so the public half
  you authorize is never the one the next attempt uses.
- **The settings screen writes provider config in two shapes over two RPCs — read both.** Choosing a provider sends
  `ModelsService/updateApiConfigurationProto` with a **flat** `ApiConfiguration` (`{apiConfiguration:{planModeApiProvider,
  actModeApiProvider}}` — secrets inline, unset fields omitted), *not* `{ options, secrets }`; the credential then goes
  through `writeProviderConfig {providerId, patch:{apiKey}}`. A host that reads only the split shape answers every tap
  with "carried no provider or model to save", and the UI then looks like a different bug: the picker snaps back to
  "Anthropic" (ApiOptions' `|| "anthropic"` fallback) and no API-key field renders, because every provider block in
  `ApiOptions.tsx` is gated on `apiConfiguration` being truthy. Unit tests written against the split shape pass anyway —
  capture the real frame off a device (`android/host/test/provider-config.test.ts` pins both shapes).
- **A settings save echoes the provider it was showing, so provider isolation has to compare values, not just ids.** The
  reused `ApiOptions` sends the **whole** `ApiConfiguration`, and `apiKey` / `actModeApiModelId` have no owner — they hold
  whichever provider was last active. Tapping "Switch to ClinePass provider" therefore arrived with OpenAI Compatible's key
  *and* model in fields that read as ClinePass's, which re-broke the account path twice over (a stale `baseUrl` sends the
  user's traffic to their llama server; a set `apiKey` makes `local-runtime-host.applyInitialOAuthCredentials` return before
  it tries the signed-in token). `applyProviderPatch` drops every patch field identical to the provider being left
  (`dropEchoedValues`) before merging onto the target's parked profile. Verify on device: push a clean `provider.json`, tap
  that chat card, then `run-as ai.cline.host cat /data/data/ai.cline.host/files/host/provider.json` — ClinePass must come out
  `{providerId, modelId: <its own registry default>}` with no key or endpoint, and switching back must restore the parked entry.
- **Every vendor's "refresh my models" RPC is one catalog call, so they are a table, not handlers.** `CATALOG_MODEL_REFRESH_RPCS`
  in `host/src/rpc/services/models-service.ts` maps `refreshOpenRouterModelsRpc` / `refreshVercelAiGatewayModelsRpc` /
  `refreshGroqModelsRpc` / `refreshBasetenModelsRpc` / `refreshRequestyModels` / `refreshHicapModels` /
  `refreshHuggingFaceModels` onto a provider id, and each calls the same bridged `providerModels()`. Those panels
  (`OpenRouterModelPicker`, `VercelModelPicker`, …) build their dropdown out of that response *alone*, so an unanswered RPC is
  a provider that cannot be configured — not a degraded one. **Failure must reject, never answer `{models:{}}`**: each caller
  seeds its list from a bundled default and overwrites it with whatever comes back, so an empty map deletes the picker while
  a rejection is caught and leaves the seed up (the desktop's `resolveProviderModelsRecord` throws too). AIhubmix is the one
  exception — its own public endpoint, in `rpc/services/aihubmix-models.ts`, keyed from `{success,data:[…]}`. VS Code LM, SAP
  AI Core and OCA stay unimplemented for real reasons (IDE API / second auth stack) — see `test/rpc-surface-parity.test.ts`.
- **A short vendor list is catalog data, not an Android bug.** Groq answers 5 models because the SDK's chat filter
  (`isChatCompatibleModel`, shared with the desktop's `filterChatModelMap`) drops the rest — VS Code shows the same 5. Fix a
  missing model upstream in the catalog; loosening the filter in `core-entry.ts` only makes the phone disagree with every other host.
- **Driving the settings screen over CDP beats coordinate math.** The WebView's CSS pixels are 1/3.75 of a screencap's, so
  taps measured off a PNG land somewhere else; `Runtime.evaluate` + `.click()` on an option `div` found by `textContent` works
  for the React comboboxes and needs no scrolling or keyboard dance. The **model** picker is different: it is a
  `vscode-text-field` (`#model-search` on OpenRouter, no id on Vercel), and neither `.click()` nor focusing the shadow input
  opens its list — dispatch `pointerdown, mousedown, pointerup, mouseup, click` on `el.shadowRoot.querySelector("input")`.
  Options are virtualized (20 rendered of hundreds), so count `[role=option]` to answer "is the list populated" and read
  `current-value` for the selection. `adb push` from git-bash needs a **Windows-style source
  path** *and* `MSYS_NO_PATHCONV=1` with `//data/local/tmp/x` as the destination — fixing only one still fails.
- **`setsid` is WSL-only.** Detaching a probe loop with `setsid nohup … &` in git-bash just logs `setsid: command not found`,
  and the file you then `cat` contains that error; use a plain `&`, or batch two RPC probes per command inside the 30 s tool
  budget (one live catalog fetch is ~5-15 s). The app's HTTP bridge streams base64 chunks with **no response-size cap**, so a
  1 MB OpenRouter list arrives whole — verified at 346 rows on device.
- **Detached Gradle: one `.cmd` line, absolute `gradlew.bat`, explicit `-p`.** `set "JAVA_HOME=C:\Program Files\…jbr" && gradlew.bat …`
  handed to `cmd /c` through PowerShell dies with `'gradlew.bat' is not recognized` (the space in the JAVA_HOME value breaks the
  parse, and this shell also exports `NoDefaultCurrentDirectoryInExePath`). A script that `cd`s first and then calls a *bare*
  `gradlew.bat` fails the same way — the working shape is
  `C:\…\android\gradlew.bat -p C:\…\android :app:assembleDebug > log 2>&1` (`android/tmp/build-providers.cmd`). Launch it with
  `powershell -Command "Start-Process -FilePath '<that .cmd>' -WindowStyle Hidden"` and nothing after it — a trailing word is
  parsed as another command. Confirm a build by APK mtime plus `app/build/generated/assets/host/*` sizes, never by a log tail;
  an incremental assets-only rebuild finishes in ~1 s with 4 tasks executed, which looks too fast to be real but is.
- **Never name an SDK-bridging parameter `fetch` in `core-entry.ts`.** Inside such a function `typeof fetch` means the
  *parameter's* type (`FetchLike`), so `fetchImpl: globalThis.fetch as unknown as typeof fetch` fails against the SDK's real
  `typeof fetch`; and `resolveProviderConfig`'s third argument requires `modelId: string`, so pass the registry default rather
  than omitting the key. Only `bun run check:sdk-conformance` / `tsc -p tsconfig.sdk-conformance.json` sees either — the default
  `typecheck` excludes that file, and the device bundle builds fine while both are wrong.
- **A provider-only save still has to produce a storable selection.** `parseProviderSelection` requires provider *and*
  model, so accepting a picker tap means filling the registry's `defaultModelId` (all 236 SDK providers carry one) —
  see `persistProviderPatch`. Without it, choosing a provider on a fresh device is an error and the form never advances.
- **Attribute a bad write before fixing it.** Kotlin logs frames truncated at ~280 chars; hook
  `window.standalonePostMessage` over CDP (with `Page.addScriptToEvaluateOnNewDocument` + a property setter to catch
  mount-time saves) to see whole payloads, and log the writes *after each* scripted action. Harness trap: focusing
  `#api-provider` re-opens the 236-row dropdown, so coordinates measured before a scroll land on some other row — one
  run "selected" ElevenLabs this way and looked exactly like an app bug that was not there.
- **No `avdmanager`/`sdkmanager` in this SDK install** (no `cmdline-tools`). AVDs are hand-authored: a pointer
  `~/.android/avd/<name>.ini` (`path=`, `path.rel=`, `target=`) plus `~/.android/avd/<name>.avd/config.ini`, where the data
  partition is `disk.dataPartition.size=<bytes>` (the default 6 GB fills up on repeated ~260 MB installs). Launch with
  `powershell -Command "Start-Process -FilePath '<sdk>\emulator\emulator.exe' -ArgumentList '-avd','<name>','-gpu','host','-no-snapshot-load','-no-boot-anim'"`.
  Recreating an AVD also wipes Termux — keep a copy of its APK (`adb pull <pm path com.termux>`) to reinstall.
- **To test the "Termux is not installed" screens, boot a Termux-free AVD; `pm disable-user com.termux` does not simulate it.**
  A disabled package still resolves through `getPackageInfo`, and the permission it declares still resolves through
  `getPermissionInfo`, so both `isTermuxInstalled()` and `RunCommandPermission.declaration().askable` stay true — the picker
  just sits on "Checking what Termux can do…" until the watchdog files it as NEVER_OPENED. Uninstalling is destructive:
  Termux's data holds the proot distro and the `cline-<id>` key that pairs with the WSL sshd. Hand-author a second AVD
  instead (`~/.android/avd/Cline_Clean.ini` + `Cline_Clean.avd/config.ini`, copying the real config with a new `AvdId`,
  unchanged `target=android-35`/`image.sysdir.1`, small `disk.dataPartition.size`) and boot it beside the working one with
  `-port 5556`. It has no Termux at all, which is the only way the absent-Termux branch renders for real; remember
  `adb -s emulator-5556` once two devices are attached.
- **The "installed Termux is too old" state has to be fabricated — no downloadable Termux lacks `RUN_COMMAND`.** The
  permission was added in termux-app v0.95 and GitHub only began attaching APKs to releases at v0.118, so every build you can
  fetch declares it; the ones that don't are Play Store snapshots, which no mirror carries trustworthily. Build the manifest
  state instead: `android/tools/termux-fixture/build.sh` links a one-element manifest into an 8 KB `com.termux` with
  `android:hasCode="false"` (`aapt2 link -I <sdk>/platforms/android-34/android.jar --manifest AndroidManifest.xml
  --min-sdk-version 24 --target-sdk-version 28`, then zipalign, then `apksigner sign --ks ~/.android/debug.keystore`). It
  installs on API 35 and produces exactly the pair the picker reads: `getPackageInfo("com.termux")` succeeds while
  `getPermissionInfo("com.termux.permission.RUN_COMMAND")` throws. Two traps in that recipe: an XML comment may not contain
  `--` (aapt2 answers `not well-formed (invalid token)`, which reads like a broken tag rather than a comment), and targetSdk
  must stay ≥ 23 or Android 14+ rejects the install with `INSTALL_FAILED_DEPRECATED_SDK_VERSION`. On a scratch AVD only — it
  replaces a working Termux and its data; `adb uninstall com.termux` returns to the absent state.
- **"I installed a new Termux and Cline still says it is too old" almost always means the install never landed.** The Play
  build and the GitHub/F-Droid APK are signed with different keys, so an update over them is refused
  (`INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package com.termux signatures do not match newer version; ignoring!`),
  Android keeps the old app, and a file manager reduces that to a toast. Reproduce it by installing the fixture then
  `adb install`-ing a real Termux over it, and **check `dumpsys package com.termux | grep versionName` before believing any
  screen or any report** — it still reads `0.65-play`. The card now prints that version and `lastUpdateTime`, and offers
  `ACTION_DELETE` for `com.termux` first, because uninstalling is what lets the new APK in. There is no *Check again* button
  anywhere on the picker (`Fix.RECHECK` is gone): coming back to the screen re-runs everything, and the watcher below covers
  changes made while it stays open.
- **A picker card only moves when something re-probes; nothing caches.** `installed()`, `isTermuxInstalled()`,
  `hasPermission()` and `RunCommandPermission.declaration()` all read Android fresh, so a stuck card is a screen that has not
  looked again — and before the package watcher, `onResume` was the only look, which an uninstall from the sheet the card
  itself opens does not trigger. `PACKAGE_ADDED`/`CHANGED`/`REMOVED` now debounce into `lookAtTermuxAgain` (acts only if the
  verdict moved) with a 2 s read-only poll while a blocker is showing; `adb logcat -s ClineWorkspacePicker` says each change
  and why it looked. Keep the poll free of Termux commands — that runner takes one at a time.
- **Requirement cards are plain `TextView`s, so markdown in their strings shows up verbatim.** Backticks written into
  `Requirements.message()` rendered as `` `arm64-v8a` `` on screen; write prose or use “quotes”.

  Recreating an AVD also wipes Termux — keep a copy of its APK (`adb pull <pm path com.termux>`) to reinstall.
- **Clearing the transcript needs a new `epoch`, not just `clineMessages: []`.** The webview's replica
  (`messageReducer.applyStateSnapshot`) merges same-epoch transcripts and *never truncates* — deliberately, so a snapshot
  missing a message cannot erase one the partial stream delivered. So the only way to replace a conversation is to raise
  the fence: use `HostStateStore.beginTranscript({ clineMessages: [] })` (see `TaskService.clearTask`/`newTask`). While
  the adapter stamped rows with a hardcoded `epoch: 1`, Back and the navbar "+" cleared host state and left the screen
  untouched. The store also stamps rows published without one — an unstamped row reads as epoch 0 and the reducer drops it
  as stale, which is why partial/approval rows only appeared via full snapshots. Pinned by
  `android/host/test/transcript-epoch.test.ts`.
- **Row identity (`ts`) is the webview's only key — mint it once and never move it.** Three bugs came from
  `projectDisplayMessages`/`PartialStream` stamping ids off `Date.now()`:
  - Each refresh re-numbered every row, so a mid-turn refresh duplicated paragraphs and let a tool row land in the task
    header's slot. Fix: the adapter owns a `Map<string, number>` (`ProjectOptions.identity`) keyed by message id (plus
    `tool:<call id>` / `result:<call id>`); an existing row keeps its `ts`, only new rows mint one above everything on screen.
  - A row streamed before the first projection sorts **above** the prompt it belongs to, forever. Fix: `composeMessages` drops
    stream rows while nothing is projected (host rows like approvals still go out — they aren't ordered relative to the transcript).
  - `PartialStream.end` drops a finished row before the next read produces its authoritative copy, so that copy minted a second
    id and the streamed one lingered as a duplicate. Fix: `ProjectOptions.adoptTs` hands the projection the streamed row's id.
  - `ts` is also the **insertion order**: `applyMessage` appends an unseen `ts` and never re-sorts, so whoever appears first keeps
    the slot. A follow-up left to the projection minted its id *after* its own streamed reply — the answer rendered above the
    request that caused it, for good. Fix: `sendInput` publishes (and reserves) the `user_feedback` row before awaiting `core.send`,
    like `startTask` does for the prompt. Pinned by `cline-core-adapter.test.ts > puts a follow-up above the reply it asks for`.
- **A typed follow-up is gated by a *whitelist* of turn phases, so any phase off that list is silence.**
  `handleSendMessage` (`chat-view/hooks/useMessageHandlers.ts`) continues a conversation only at
  `completed` / `awaiting_followup` / `streaming` / `idle` / `resumable`; anything else returns without an
  RPC, without touching the draft, and without logging — which is why "I came back and couldn't reply;
  closing and reopening the chat fixed it" turned out to be three states in which the host *could* have
  served the message:
  - `resumable` (a turn that stopped without finishing — Cancel, or a session the runtime ended while the
    app was backgrounded) simply wasn't in the list. Desktop resumes; Android reopens the stored session
    from the same `askResponse`. Adding it stops Enter being discarded, and Resume's button is unchanged.
  - `TaskService.askResponse` now **self-heals a dead session**: if `sendInput` throws (Android reclaimed
    the process, or the runtime closed the session along with its turn) it clears `sessionId` and tries
    `continueStoredSession` on the id it just used, then on `openedSessionId()`. That is exactly what
    closing the chat and opening it again achieved by hand — `showTaskWithId` is what sets
    `openedSessionId` — so nobody should have to. It reopens only when there is text: an approval press
    carries no message, and restarting a conversation to deliver nothing would run the agent over old
    ground; that path still fails visibly.
  - An abandoned `ask_question` used to **swallow the next message**: `AskCoordinator.resolvePending`
    answered whatever was pending, so a question whose promise the runtime had left behind consumed the
    follow-up and resolved into nowhere — neither the model nor the transcript saw the text. It now checks
    the published phase first (`phase !== "awaiting_followup"` means nothing is owed) and retags the dead
    card to a plain bubble, because a row can only leave the screen by being retagged or adopted.
- **Measure before blaming a missed frame.** `adb logcat -d -s ClineHost | grep "\[task\]"` now states
  where every message went (`follow-up handed to session X`, `session X refused input (…); reopening its
  conversation`, `follow-up reopened conversation Y`), and `[approvals] dropping a question nothing is
  waiting on (footer says "…")` says when an ask was discarded. Measured while proving the above: plain
  backgrounding (HOME for ~30 s) and even forced Doze (`cmd deviceidle force-idle` plus screen off for two
  minutes) do **not** lose state frames — the page still received `phase: idle`, and a follow-up typed
  through the real composer reached the model. So "the renderer missed the update" needs evidence before
  being coded against. Drive it with `android/tmp/cdp/fx-hooks2.js` (wraps `standalonePostMessage` and
  `__clineDeliverFrame`, counts snapshots carrying `turnState`) and `fx-followup.js` (types with
  `execCommand('insertText')`, clicks `.input-icon-button.codicon-send`) — calling `askResponse` directly
  bypasses the gate under test, exactly like the host-side tests did while this bug was live.
  Related: the adapter publishes the prompt itself at `startTask` (an optimistic `say: "task"` row, adopted by the projected one
  via the same mechanism). Without it the first row out — an approval card, a streamed paragraph — owns the task header slot.
  Reset the identity map with the conversation (`startTask`/`stopTask`). Pinned by `display-mapping.test.ts` and
  `cline-core-adapter.test.ts > streamed rows and the transcript`.
- **A thinking block collapses only when its row stops saying `partial` — and its text comes from three different fields.** The runtime persists Anthropic's shape (`{type:"thinking",thinking}`), the LLM part is `{type:"reasoning",text}`, a stream chunk carries `reasoning`; `reasoningText()` in `display-mapping.ts` reads all three and joins adjacent thinking blocks into one row (matching what `PartialStream` accumulated and what the SDK's `extractReasoningPart` returns). `ChatRow.tsx` renders a reasoning row expanded, shimmering and un-clickable while `message.partial === true`, so a streamed row nothing supersedes — cancelled mid-block, turn failed before `assistant-message` persisted it, provider streamed thinking it never wrote down — is an expanded "Thinking…" that outlives its own turn. `collectStaleRows` in `cline-core-adapter.ts` republishes each un-adopted, no-longer-live streamed row once with `partial` cleared (rows pushed directly by `startTask` are marked `streamed: false`; they never carried the flag). Device check over CDP: `android/tmp/cdp/verify_thinking.py` (`send`, `poll`, `toggle`, `cancel`) — one row, same `ts`, collapsed at block end, toggles both ways.
- **A streamed row must be proto JSON, or the page loses its kind and reasoning streams as answer text.** `UiService/subscribeToPartialMessage` is declared in `apps/vscode/proto/cline/ui.proto` as a stream of `ClineMessage`, and on this platform `messageEncoding` is `"json"` (`webview-ui/src/config/platform-configs.json`), so `grpc-client-base.ts` runs every frame through the generated `ClineMessage.fromJSON` before `ExtensionStateContext` converts it. That decoder does not pass unknown enum values through — it assigns `UNRECOGNIZED` (-1) — and `convertProtoToClineMessage` (`src/shared/proto-conversions/cline-message.ts`) copies `say`/`ask` only when `type` decoded to SAY/ASK. So the app-shaped rows this host uses everywhere else arrived with **no kind at all**, fell through `ChatRow`'s `default:` branch, and rendered as ordinary markdown: thinking typed out as the reply, collapsing into a "Thinking…" block only when the next state snapshot (one JSON string the page parses itself and never decodes — which is why snapshots keep working) replaced it under the same `ts`. Rows now leave through `partialMessageWire` (`android/host/src/agent/partial-wire.ts`), the one place host rows cross a proto decoder; snapshots stay app-shaped. Three traps: uppercasing the app string is not enough (`command` → `COMMAND_SAY`, not `COMMAND`; it *does* work for `text`/`error`/`user_feedback`, which is what makes that shortcut look right), `seq`/`epoch` must ride along or the reducer drops the frame as stale, and nothing typechecks either side (the host bundle cannot import the page's generated code, and CI installs only `android/host`'s dependencies) — so `android/host/test/partial-wire.test.ts` parses enum names out of `ui.proto` as text while `webview-ui/src/services/streamed-row-frames.test.ts` pins the decode from the other end. To diagnose this class of bug, decode a frame exactly as the page does (`ClineMessage.fromJSON` in a throwaway bun script inside `apps/vscode`): reading host code alone cannot show that a string is destroyed at the boundary. Verified on emulator-5554 against `mock-llm-server.ts --reasoning 10`: the partial stream delivered `SAY/REASONING` fourteen times then `SAY/TEXT` with no kindless frame in sight, the first reasoning row being `{type: "SAY", say: "REASONING", partial: true, seq: 1, epoch: 2}`, and a capture taken mid-stream shows the thinking inside an expanded "Thinking…" that collapses when the block ends and opens again on tap — `android/tmp/cdp/verify_reasoning_wire.py` (record / send / report / dom) wraps `__clineDeliverFrame` to prove it, since a snapshot-only recorder cannot see the stream at all.

- **Subscribe before `core.start`, and raise the fence before that.** In this runtime `core.start()` resolves only when the turn
- **Subscribe before `core.start`, and raise the fence before that.** In this runtime `core.start()` resolves only when the turn
  ends, so subscribing afterwards meant nothing reached the screen while the agent worked (a tool approval arrived as the
  transcript's only row). The session id isn't known until it resolves — adopt it from the first event (`startingSession` in
  `cline-core-adapter.ts`). Likewise `TaskService.newTask` must call `beginTranscript` *before* `agent.startTask`: bumping after
  wiped the reply that had just landed, so a finished chat went blank.
- **Watching what the host actually sent**: wrap `window.__clineDeliverFrame` over CDP (`Runtime.evaluate`) to record every
  host→webview frame, and read the host's own per-patch view with `adb logcat | grep 'transcript rows='` (tag `ClineHost`,
  logged by `app/src/main/assets/host/boot.js`). Both were needed to tell a host refill from a reducer merge — guessing from the
  screen alone produced two wrong diagnoses.
- **Publish the provider's *own* model-id slot, or a saved model looks unsaved.** The chat footer and the settings field
  resolve the selected model through `useNormalizedApiConfiguration`, which folds `openai-compatible` back onto the legacy
  `openai` spelling and reads `actModeOpenAiModelId` (ollama → `actModeOllamaModelId`, …). Publishing only the generic
  `actModeApiModelId`/`planModeApiModelId` pair left both showing whatever stale value the page still held: `provider.json`
  had `unsloth/Qwen3.8-Flash-Next-GGUF` while the footer kept saying `scribe_v2`. `apiConfigurationForWebview` derives
  those slots from `MODEL_ID_KEYS_BY_PROVIDER`; symmetrically, `selectionFromApiConfigurationPatch` must try every known
  provider slot when a patch carries no provider id, or a model typed before any provider is stored is dropped silently.
- **`run_commands` input is not always `string[]`.** Core's `normalizeRunCommandsInput` also accepts `{ commands: [{
  command, args }] }`, a bare string, `{ command, cmd }`, and an object map. A row builder that filters to strings renders
  *nothing* — the approval card came up with Approve/Reject and no command. Mirror core in `tool-row.ts` and never emit a
  blank command row (`describeUnknownInput` falls back to the raw args).
- **Strip the `<user_input mode="…">` envelope at every display boundary.** Core persists prompts wrapped (plus
  `<mode_notice>` after a plan/act switch); CLI/desktop call `formatDisplayUserInput`. The Android host reimplements it as
  `displayUserText()` in `display-mapping.ts` because `@cline/*` are external in the host bundle (`esbuild.mjs`) — requiring
  shared there would fail on device while passing every unit test. A WebView renders unknown elements' markup as text, so a
  missed boundary shows the tags verbatim in the task bubble. **`<hook_context source="…" tool_name="…">` is a third envelope**
  (hooks inject it as their own user message — `sdk/packages/shared/src/agent.ts`) and must produce *no row at all*: it is not
  the user speaking, and on screen it read as XML attributed to them. Tag-stripping helpers that match the literal `<tag>` miss
  every real one, since these carry attributes — require a delimiter after the name (`findOpenTag`).
- **Runtime steering notes must never reach the screen as bubbles — and a replayed transcript has to skip them itself.**
  When the model ends a turn without calling the completion tool the SDK re-prompts: `addUserReminderMessage` in
  `agent-runtime.ts` injects a **user-role** message ("[SYSTEM] This run is not complete until you call one of these terminal
  completion tools: …", the team-obligation nudge) stamped `metadata.userRunSpan: 0`, and other machinery notes ("Previous
  turn ended unexpectedly…") arrive with `displayRole: "system"`. The desktop shows none of them — the desktop-app pins the
  rule in `isSystemSteeringMessage` (`userRunSpan === 0` **and** the `[SYSTEM]` prefix; both conditions matter: a person's
  genuine prompt that happens to start with "[SYSTEM]" is turn-counted and stays visible, and so does a mid-run steering
  message the user typed, also span 0 but without the prefix). Android's transcript is *replayed* from the persisted
  history, so without its own skip every cycle stacks a gray bubble — a model that never completes (a mock LLM in a test)
  produced a screen full of them (seen on device in a remote session: ~40 cycles, 262k of context). The fix is
  `isSteeringNoteText` (`canned-prompts.ts`), applied in `projectDisplayMessages` **and** `isSyntheticUserMessage` — the two
  must agree or the message editor's ordinals truncate the wrong message. The max-tokens nudge carries neither the prefix
  nor a displayRole, so it still shows, same as the desktop-app (a subtle steering row there): do not "fix" that by dropping
  the prefix condition. Webview trap: the replica never truncates within an epoch, so a conversation open across the fix
  keeps its old bubbles until the task is reopened.
- **System Back: state for the double-press must live in a ref.** The Activity calls whatever closure was registered at the
  last render, so two key events arriving before React re-renders both saw "no previous press" and only warned. Keep
  `lastBackPress` in a `useRef` (`useSystemBackNavigation.ts`) and drive the hint with separate state. Testing traps: one
  `adb shell input keyevent KEYCODE_BACK` call costs ~1 s, so send both presses in a single invocation
  (`input keyevent KEYCODE_BACK KEYCODE_BACK`) to land inside a 2 s window; **`pidof` is not proof the app is still open**
  (the process lingers) — check `dumpsys window | grep mCurrentFocus`; and CDP `Runtime.evaluate` hangs once the activity is
  backgrounded, because the renderer is suspended.
- **Back has four levels, and the outermost one cannot be closed from the screen that shows it.** Full-screen webview view
  (Settings/History/MCP…) → conversation → base screen (recent tasks) → workspace picker → exit. The webview decides which
  (`useSystemBackNavigation` returns a `SystemBackAnswer`: `"handled"` / `"workspace"` / `"exit"`; the `"workspace"` answer
  exists only when `window.ClineAndroid` is present), and `MainActivity` acts on it. **`finishAndRemoveTask()` removes the
  task only when the Activity calling it is that task's root** — from `WorkspaceSelectorActivity`, which always sits on top
  of `singleTask` `MainActivity`, it merely finishes the picker and drops back onto the chat. So Back there starts
  `MainActivity` with `CLEAR_TOP|SINGLE_TOP` + `MainActivity.EXTRA_CLOSE`, and `onNewIntent` (checked before `setIntent`, so
  a close can never be re-read as a probe) calls `finishAndRemoveTask()`. The picker keeps the direct
  `finishAndRemoveTask()` for its own `isTaskRoot` case — being launched straight from a shell is supported.
- **Measuring a Back sequence on device has three traps, each of which looks like "the handler did not run".** (1) During a
  cold start `mCurrentFocus` flickers between the launcher and `MainActivity`; loop until it reads `MainActivity` before
  pressing anything. (2) After a webview view closes, the chat input keeps focus and Android floats a text-action toolbar
  (backspace / enter / emoji / menu) over the page — **it eats the next Back press**; tap an empty area to dismiss it first.
  (3) `adb shell input keyevent` itself costs ~1–2 s, so grepping logcat immediately after the call can precede the app's own
  log lines; wait a beat after the command returns. Tap coordinates must be measured in the screencap's own pixel space
  (1080×2400 here). `adb exec-out uiautomator dump /dev/tty` **does** work — writing to a path on the device does not, which
  is what made this look impossible earlier; read the dump off stdout instead. adb and the emulator are installed but are not
  on this box's `PATH`: they live in `/root/cline/platform-tools` and `/root/cline/emulator`. The AVD is `cline` (android-34,
  x86_64, `/dev/kvm` available), boots in ~25 s, and the host has ~8 GiB with two gradle daemons resident — enough that a
  1536 MB AVD got its qemu **OOM-killed** mid-verification once, so boot it with `-memory 1200` and run `./gradlew --stop`
  first. There is no text-based locator fallback beyond that dump.
- **The requirements checker is testable without breaking anything: `adb shell pm revoke ai.cline.host
  com.termux.permission.RUN_COMMAND`.** The picker then renders the "Termux is not ready" card (with *Grant permission* /
  *Open permission settings* / *Open Termux*), greys the Termux row with its reason, and degrades the distro group.
  `adb shell pm grant …` restores it **with no tap at all** — `permissionGranted` is a live `checkSelfPermission`, and the
  picker's 2 s poll logs `Termux changed (poll): PERMISSION -> nothing missing` and re-runs the check on its own. Deny the
  system dialog once and the permission becomes `USER_FIXED`: later in-app requests return denied with no dialog, so only adb
  can restore it.
- **Every launch goes through the workspace picker, and that decision is a pure function.** `WorkspaceLaunch.decide` plus
  `WorkspaceReadiness.problem` (`android/app/src/main/kotlin/ai/cline/host/WorkspaceLaunch.kt`) answer it before any host is
  built: ask, unless this instance exists because the picker just answered or because a session running in *this process* is
  being recreated by a configuration change Android does not deliver in place. The two flags live on `MainActivity`'s
  companion **on purpose** — they must survive `recreate()` and die with the process, so a restore after the process was
  killed asks again instead of trusting a workspace that may have gone away (`answeredByPicker` is what stops the picker
  answering itself in a loop). Readiness rules: a TERMUX or PROOT profile needs `com.termux` installed (uninstalling Termux
  used to leave the app booting straight into a workspace where every command failed — the report that started this), and an
  SSH profile needs its `sshConnectionId` still in `SshConnectionStore`; a profile with no connection id is left alone, since
  its keys are Termux's own `~/.ssh`. Keep it pure — booleans in, no Context — or it stops being testable, which is how the
  old `stillConfigured()` SSH-only check survived: only an emulator could disprove it. Two edges to keep: a picker closed with
  no answer **re-asks once** and then finishes (Android destroys the activities above `singleTask` MainActivity whenever the app
  is relaunched, so a launcher tap or an `am start` probe cancels the picker — finishing on the first cancel closed the app out
  from under the user), and cold-started automation needs `am start -n ai.cline.host/.MainActivity --ez
  cline_skip_workspace_picker true` because a probe has no finger to tap with (the flag is read as boolean *or* string, since
  `--es … 1` is what a shell one-liner types) — debug-gated and readiness-gated, so a shipped build always asks. The reason
  MainActivity opens the picker travels as `WorkspaceSelectorActivity.EXTRA_REASON` and shows on its status line, where it
  **survives a probe's `setStatus("")`** (that clear wiped it on device until `setStatus` learned to fall back to the launch
  reason — uiautomator prints such a node with `text='…'` in single quotes, so grep for it accordingly).
- **A greyed picker row dims its text column only, and stays tappable.** `DISABLED_TEXT_ALPHA` (0.55) is applied to the text column,
  not `ScreenUi.setEnabled`'s whole-view alpha, because a tile that cannot be chosen still has to open the sheet that explains why and
  offers the fix — and at 0.4 the alert glyph and the border dimmed along with the words, which is what made the old rows read as a dead
  app rather than a step to take. The row's `contentDescription` is one assembled sentence (title, subtitle, "current workspace", "not
  available") for the same reason the pill and glyphs are decoration: otherwise a screen reader makes someone assemble "alpine",
  "Current", "Linux user-space inside Termux" from three stops to reach the fact a sighted glance gives at once. Tiers live in
  `PickerStatus`: `BLOCKER` (red) means phone work cannot start, `NOTICE` (muted) means one option is short of something while the rest
  of the screen works. Do not collapse them — that equivalence is what made "proot-distro is missing" read as urgent as "Termux cannot
  run commands", and people uninstall a working install to fix the second. A blocker's `summary` has to survive ellipsising at ~30
  characters, and its sheet is built from the same record, which is what stops a screen rendering a blocker with no way out.
- **An install action must not exist before something is chosen.** `DistroManagerActivity` opened with `ubuntu:24.04` already in the
  field and a copy button under it, so one stray tap handed over the largest download on the list on a metered connection. That state is
  no longer representable: `DistroInstallModel.commandFor` answers nothing until an image is present *and* valid, and the panel holding
  the preview and the copy control only exists once a suggestion tile or typed input produces one — so a dimmed action can never be a
  preview of something the user did not pick. `primaryButton()` dims itself via `alpha` when disabled (custom drawables need no disabled
  state list). *Use another image* scrolls to **the typed fields**, not to the preview, since whoever tapped it came to type, and neither
  direction takes focus or a keyboard lands on a list someone is still reading.
- **`proot-distro search --quiet` is the only parseable output, and exit 127 is the only version-free signal.** The distro screen's
  image search runs `proot-distro search --quiet --limit 20 -- <term>` through `TermuxUiRunner`. Measured on emulator-5554 against
  real Docker Hub: exactly one repository name per line, no info line, exit 0 — and **no matches also exits 0 with empty stdout**, so
  "nothing found" must never be routed through the failure path. The human-readable form is a column table whose description column
  ellipsises and which collapses into stacked blocks on a narrow terminal, i.e. unparseable; `-q` costs the description and buys a
  parser that cannot guess. A missing proot-distro reads as **exit 127** from bash (`command not found`), also measured — which is why
  `DistroSearchModel.classify` branches on the code instead of matching wording that differs between the 4.x bash and 5.x Python
  releases. Two runtime rules ride along: search is **submit-driven only** (Termux serializes `RUN_COMMAND`, so per-keystroke searching
  queues behind the distro listing and the agent's own commands), and results are **untrusted input** — they become the argument of an
  install command later, so `parse()` keeps only lines that pass `DistroInstallModel.IMAGE` and drops anything containing a space.
- **Docker Hub cannot tell an operating system from an application image, so filter against the tool's own lists — exactly, never
  by namespace.** Nothing can be *asked*: Hub search has no OS facet, `proot-distro search` exposes only `--limit`/`--quiet`
  (measured on 5.10.3), and every container reports `os=linux`, nginx included. 5.x also dropped the supported-distro table that used
  to exist — `install` takes any OCI reference, `$PREFIX/etc/proot-distro/` is empty, and `proot_distro/names.py` is only
  container-name grammar — so there is no runtime catalogue to read either. What the tool *does* carry is two authored lists:
  **RECOMMENDED IMAGES** at the end of `install --help` (in `commands/help/pages.py`) and the fifteen bundled aliases in the v4.23.0
  README (`adelie…void`). The first cut also trusted a distribution's Docker *organisation*, and that is wrong: measured live, `suse`
  returns `opensuse/portus`, `opensuse/clair`, `opensuse/python`; `gentoo` returns `gentoo/portage`; `rockylinux` returns
  `rockylinux/rocky-toolbox`; `alpine` returns helm/git/socat. Distro orgs ship tooling beside rootfs builds, so match exact
  repository references only (`opensuse/leap`, `gentoo/stage3`, `archlinux/archlinux` are all named outright by the tool anyway), and
  **group rather than hide** — unmatched results go under a *Show N more images* link, because the classification is a guess from a
  name. Second lesson, also measured: Hub matches repository *names*, so `suse` answers with twenty personal repos called
  `someone/suse` and `void` finds none of Void's images (they live at `ghcr.io/void-linux/void-musl`) — any example search term put
  in a placeholder or a hint must be run against the real command first, and the no-match copy should tell people to search the
  publisher's name. Third: read the screen, not just the code — the status line and the note under the tiles ended up printing the
  same sentence at the same time, which only shows in a screenshot.
- **A plain webview build silently ships the wrong platform to the APK.** The app needs `PLATFORM=standalone`
  (`android/build-assets.sh` sets it); `bun run build:webview` or a bare `vite build` produces a `vscode` bundle in the same
  output directory, and everything gated on `PlatformType.STANDALONE` — including the Back handler — then does nothing at all
  with no error anywhere. Check the build log prints `Building webview for standalone`.
- **Leading `(` lines are an ASI hazard in this no-semicolon style.** A statement starting with `(window as any).x = …`
  right after a line ending in `)` parses as a *call*, producing nonsense errors (`This expression is not callable`,
  `'decision' used before its declaration`). Prefix such lines with `;`.
- **This machine has no bun or node on the Windows PATH — both host builds and tests run through WSL.** Bun 1.4 lives at
  `~/.bun/bin/bun` inside WSL and the repo is `/mnt/c/Users/David/source/cline`:
  `wsl.exe -e bash -lc 'cd /mnt/c/Users/David/source/cline/android/host && ~/.bun/bin/bun test test'`. Three follow-ons:
  WSL's node is v12, so `bun run typecheck` (which spawns `tsc` through node) dies on a `??` token — run
  `~/.bun/bin/bun ./node_modules/typescript/lib/tsc.js -p tsconfig.json --noEmit` instead. `node_modules` was installed
  on Windows and carries only `@esbuild/win32-x64`, so `bun esbuild.mjs` fails under WSL until you point it at a Linux
  binary: untar `@esbuild/linux-x64@<same version as node_modules/esbuild>` and run with
  `ESBUILD_BINARY_PATH=$HOME/tools/package/bin/esbuild` — into `~/tools`, **not `/tmp`**, which WSL wipes between
  sessions. Gradle still builds on Windows (`JAVA_HOME="C:\Program Files\Android\Android Studio\jbr"`).
- **Webview changes build and test on Windows, without bun.** `/c/Users/David/tools/node/node.exe` (v22) runs the reused
  webview natively: `cd apps/vscode/webview-ui && /c/Users/David/tools/node/node.exe node_modules/vitest/vitest.mjs run
  src/hooks/x.test.ts`, and `node_modules/typescript/bin/tsc -b && node_modules/vite/bin/vite.js build` for the bundle the
  APK stages (`:app:stageWebview`). Both cold-start in ~20 s, so start them detached into a log file and poll it — run in
  the foreground they die at the tool's 30 s timeout. Under WSL instead, put `~/.nvm/versions/node/v26.7.0/bin` on PATH
  (the distro's own node is v12) and set `ESBUILD_BINARY_PATH` to a binary whose version matches `node_modules/esbuild`:
  vite aborts with `Host version "0.27.7" does not match binary version "0.28.2"` if you reuse
  `~/tools/package/bin/esbuild`, so unpack the matching one (`@esbuild/linux-x64@0.27.7`) first.
- **Confirm the bundle on the device is the one you built.** The app copies `assets/host/{boot.js,cline-host.cjs}` into
  `/data/data/ai.cline.host/files/host/` at launch; after an install + relaunch that file's mtime is what proves it
  (`adb shell "run-as ai.cline.host ls -la /data/data/ai.cline.host/files/host/"`). Same directory holds `provider.json`,
  `welcome.json` and `approvals.json`.
- **Driving CDP from Windows with Python:** `websocket-client` needs `create_connection(url, suppress_origin=True)`, or
  Chrome answers the handshake with `403 Rejected an incoming WebSocket connection from http://127.0.0.1:9333` — the
  flag it suggests (`--remote-allow-origins`) is not reachable for a WebView.
- **To drive RPCs from the page over CDP, match the real channel: a JSON *string* out, `__clineDeliverFrame` in.**
  Outbound is `window.standalonePostMessage(JSON.stringify({type:"grpc_request",grpc_request:{service,method,message,
  request_id,is_streaming}}))` — pass an object and nothing answers, which looks like every handler is broken. Inbound
  frames are NOT window `"message"` events: Kotlin calls `window.__clineDeliverFrame(json)` (`MainActivity.kt`). Wrap it,
  resolve on `grpc_response.request_id`, and **always call through to the original** or the app stops working mid-probe.
  Do state-changing probes last and in a safe order — an `openUrl` probe launches Chrome, and a backgrounded renderer
  answers nothing (`pidof` still lies; check `dumpsys window | grep mCurrentFocus`).
- **`test/rpc-surface-parity.test.ts` is the guard for "the webview gained a feature Android silently lacks".** It parses
  every method out of `apps/vscode/webview-ui/src/services/grpc-client.ts`, checks it against a real router built by
  `registerBootServices` (plus `mcp/service.ts`, which registers late from `javet-entry`), and fails unless each method is
  handled, listed in `UNAVAILABLE` with a reason, or in `DECLARED_ONLY` (generated but uncalled). Adding a handler means
  deleting its line; the tier checks fail if a list goes stale. Write the handler *and* shrink the list together.
- **A proto3 enum at its zero value arrives with no JSON key, so an omitted field must be read as that default.** `PlanActMode.PLAN = 0`, and protobufjs leaves default-valued fields out of `toJSON`, so the composer's frame for switching *into* Plan was `{"chatContent":{}}`; `togglePlanActModeProto` rejected it ("carried a mode this host cannot use: undefined"), the webview swallows RPC rejections without a word, and tapping **Plan** did nothing while **Act** worked (`ACT = 1` arrives as `"mode":"ACT"`). Unit tests could not see it because a hand-written fixture can spell `{ mode: 0 }` — only the real page omits the key; `readToggledMode` (`host/src/rpc/settings-map.ts`) now treats an unnamed toggle as Plan, which is also what the desktop's `fromJSON` decode yields. The same blind spot stays where absence legitimately means "not sent": on `updateSettings`, `mcpDisplayMode` RICH = 0, `telemetrySetting` UNSET = 0 and reasoning `LOW` = 0 are indistinguishable from unset, so those three choices cannot be made from the phone — do not fix them by defaulting absent keys there.
- **Auto-approval defaults live twice, and `test/auto-approval-defaults-parity.test.ts` reads the desktop's file to keep
  them honest.** Android must ship stricter defaults than `apps/vscode/src/shared/AutoApprovalSettings.ts`, so values are
  allowed to differ — but the *version* must stay strictly greater than the desktop's literal (the webview adopts an
  incoming snapshot only when `incomingVersion > currentVersion`; matching versions made the AutoApproveBar render
  desktop's permissive set while the host held `editFiles: false`), and every `actions` flag the desktop declares must
  exist here or its toggle has nowhere to store. Both are parsed out of the desktop source, so moving that file breaks
  this test with a message telling you to follow it.
- **Host state that must survive an app kill lives next to `provider.json`:** `welcome.json`, `approvals.json`, and
  `settings.json` (the whole preference slice, rewritten on each change — not a diff, so the file stays readable). The
  key list is `PERSISTED_STATE_KEYS` in `host-state.ts`; reads go through `sanitizeUserSettings` so an edited file can only
  supply preferences, never `clineMessages`/`turnState`/availability flags.
- **A rebuilt host bundle can install and still not run: `stageAsset` compared sizes.** Kotlin copies
  `assets/host/{cline-host.cjs,cline-core.cjs}` into `files/host/` at launch, and until this was a content hash it re-staged
  only when the byte length differed. esbuild writes `300_000` as `3e5` and `60_000` as `6e4`, so changing a constant ships an
  asset of exactly the same size: `adb install` said Success, the APK demonstrably contained the change (`unzip -p app-debug.apk
  assets/host/cline-core.cjs | grep -o "CONST = [^;]*"`), and the device kept running yesterday's bundle from `files/`. Check
  what is actually loaded with `run-as ai.cline.host sha256sum files/host/cline-core.cjs` against the local `host/dist/` file —
  that pair, not the APK, is the truth about a device run. (`<name>.cjs.sha256` beside each copy is what re-stages now.)
- **Detached builds: verify artifacts, never log tails.** A job detached from `run_commands` (`setsid nohup … &` inside
  `wsl.exe`, or `Start-Process`) can be killed before it writes anything, leaving the *previous* run's log behind — which
  then reads as `BUILD SUCCESSFUL` while nothing was staged. The WSL distro idles out when no console stays attached;
  Gradle/`adb install` detached from Windows usually work but must still be confirmed. Confirm by artifact size + mtime,
  and grep the bundle for a symbol you just added (`grep -c subscribeToPartialMessage app/build/generated/assets/host/cline-host.cjs`)
  before trusting a device result — one "the fix didn't work" run was an APK that never contained it.
- **The host bundle in the 30 s window:** `timeout 28 env ESBUILD_BINARY_PATH=$HOME/tools/package/bin/esbuild ~/.bun/bin/bun esbuild.mjs`
  in the foreground is enough — `dist/cline-host.cjs` is written before the slow ~19 MB `cline-core.cjs` step, so a timeout
  kill leaves a good host bundle and the previous core bundle intact. Rebuild core only when SDK code changed.
- **Gradle stages the host bundle; never copy it into `src/main/assets`.** `:app:stageHostBundle` syncs
  `host/dist/{cline-host.cjs,cline-core.cjs}` into `app/build/generated/assets/host`. Dropping a copy beside the committed
  `boot.js` makes `mergeDebugAssets` fail with "Duplicate resources". Build the bundle in WSL, then run Gradle on Windows.
- **Windows git commits need gitleaks and bun on PATH.** The husky pre-commit runs `gitleaks git …` then `bunx lint-staged`;
  neither is installed on this machine's Windows PATH by default (the hook fails with "gitleaks is required", then
  "bunx: command not found"). Both now live under `%LOCALAPPDATA%\Programs\{gitleaks,bun}` — `bunx.exe` is a copy of
  `bun.exe`, which dispatches on argv[0] — so export them before committing:
  `PATH="/c/Users/David/AppData/Local/Programs/gitleaks:/c/Users/David/AppData/Local/Programs/bun:$PATH"`. lint-staged's
  globs cover only `sdk/**` and `apps/{cli,cline-hub,examples}/**`, so android changes are scanned but not reformatted.
- **A wrong label in the chat usually means a row field the host never set.** Command rows read their status from
  `commandCompleted` / output-present / is-last (`ChatRow.tsx`), and this host set none of them, so every finished shell command
  showed "Skipped". Read the flag's derivation before blaming the renderer — and note `commandCompleted` has no field in
  `proto/cline/ui.proto`, so it only travels on hosts that post rows as plain JSON (Android) rather than through proto.
- **Position-derived state must skip the synthetic "Thinking…" row.** `MessagesArea` appends `WAITING_ROW`
  (`chat-view/utils/waitingRow.ts`, `ts = Number.MIN_SAFE_INTEGER`) to the *rendered* list while the agent waits with
  nothing streaming, so anything asking "is this the last item?" over that list silently answers wrong for every real
  tail row. That is how each Android command read "Skipped" for its entire execution: `ChatRow`'s `isCommandPending`
  requires `isLast`, and a shell row here can never reach "Running", because inline `COMMAND_OUTPUT_STRING` is the
  desktop's streamed-output path and Termux delivers output only when the process exits — "Pending" is the only
  in-flight state an Android command has. Derive position with `lastRealMessageIndex()`, and use
  `isPendingCommandRow()` to decide whether the loader should show at all (a running command is its own indicator, and
  "Thinking…" under it advertises model work while a process is what is busy).
- **Cards cannot be deleted, only retagged or adopted.** The webview replica merges by `ts` and never truncates within an epoch,
  so an answered approval card that the host simply stopped publishing stays on screen forever. Two mechanisms fix it
  (`approvals.ts` `toolRowLifecycle` + `cline-core-adapter.ts`): when the runtime projects a row for the same tool call, hand
  that row the **card's `ts`** so it lands in the card's slot; when nothing is projected (the user refused), retag the card in
  place to what actually happened — a refusal keeps its `ask: "command"` card so `ChatRow` can still render "Skipped".
- **Interactive tools must not get a generic Approve/Reject gate.** `ask_question` (and friends — see `isUserInteractionTool`
  in `tool-row.ts`) already renders its own card from the runtime's ask; gating it behind an approval prompt means the user is
  asked permission to be asked a question. Pass those calls straight through and skip the generic tool row in the projection,
  or the question bubble arrives under a stray "Cline wants to execute…" card.
- **Tool results are not always text blocks.** `run_commands` persists `{ query, result, success }` per command (not
  `{ type: "text" }`), so a projection that only reads text blocks emits empty `command_output` rows; refusals come back as
  `is_error: true` holding a JSON error envelope that must be unwrapped to a sentence before it reaches a bubble.
- Known-failing at HEAD on this machine (not caused by Android work): `useProviderUsageCostDisplay.test.ts` and
  `useUsageCostVisibility.test.ts` fail with `mockUseProviderListings.mockReturnValue is not a function`.

- **Android sessions must start with `interactive: true`** (`cline-core-adapter.ts`). A non-interactive session is a
  one-shot run: `local-runtime-host.finalizeSingleRun()` shuts it down and deletes it the moment its turn ends, so the
  next message — the webview always sends follow-ups as `TaskService.askResponse` → `core.send` — dies in
  `getSessionOrThrow`, the RPC rejects, and the webview just rolls its optimistic bubble back: **typing a second message
  looked like nothing happened**. Consequences of interactive: there is no `ended` between turns (the boundary is the
  `status` envelope flipping `running` → `idle`, which is what now drives the footer's `completed` phase — never override
  an `awaiting_approval`/`awaiting_followup` phase with it), and sessions outlive turns, so `startTask` stops the previous
  session (unsubscribed first, because `stop` emits `ended` and its refresh would republish the old transcript).
- **`core.start()` resolves only when the *first* turn ends**, so any id the caller stores from that promise lags reality
- **The phone's session listing comes from SQLite, not `sessions.index.json`.** The runtime's store is
  `CoreSessionService(SqliteSessionStore)` → `<CLINE_DIR>/data/db/sessions.db`; the file-based `FileSessionService`
  (the one that reads `sessions.index.json`) is a fallback that only engages when SQLite init throws
  (`host.ts`'s `createLocalBackend`). A remote-session import (`agent/remote-sessions.ts`) therefore writes **files only** —
  manifest + messages under `<CLINE_DIR>/data/sessions/<id>/` — and no index row: on a SQLite-backed phone the row is an
  orphan, and on a fallback host it would be a phantom phone task. The copy is a **working copy**: `continueStoredSession`
  is disk-based (`core.readMessages(id)` + a resume start naming the id), so it works for a session the runtime has never
  seen, and running a turn in it makes the runtime persist a store row of its own. Two rules follow, both pinned in
  `history-service.ts`: **target-wins dedup** (`records()` — a session the target still holds renders from the target's
  record even when the phone has one of its own, which keeps the badge true and every open re-fetching instead of freezing
  at the phone's copy after the first turn), and **disconnect semantics** (`list()` answers `null` for an unreachable
  target — distinct from an empty listing — and the history evicts its cached listing on `null`, so the target's rows leave
  the history instead of surviving the 15 s TTL). A failed mirror-back marks the session and an
  open serves the local copy — the only holder of that turn — until a mirror gets through; the mark is
  the on-disk `<id>.sync.json` beside the session (fingerprint of the last confirmed state + `pending`
  flag), **not** a memory of the bridge: in-memory marks died with the process, so an app killed
  between a failed mirror and the next open re-fetched and overwrote the only holder of the last turn.
  `hasUnmirroredChanges` also covers a local copy whose fingerprint moved since the last confirmation
  (the runtime persisted mid-mirror), `importSession` refuses to overwrite an unconfirmed copy,
  `syncAfterTurn` is serialized per session, aborts when the local messages file cannot be read (it
  used to mirror a manifest claiming the session was empty), and re-reads the files after writing to
  notice a session that changed mid-mirror; the open that serves a local copy also retries the pending
  push. Verified end to end
  on emulator-5554: badged row and re-fetch on open; profile repointed at a dead port, the row leaves the history while the
  phone's own sessions stay; restored, it returns.
- **A red “The app running this task disconnected before it could respond” line in an opened task is the run's own recorded
  reply, not an open-time failure.** That sentence is the SDK hub's `CAPABILITY_OWNER_GONE_MESSAGE`
  (`sdk/packages/core/src/hub/server/handlers/capability-handlers.ts`): hooks/client tools run in the client process, so a
  run whose owner client dies is failed per capability request after a 7 s reconnect grace
  (`CAPABILITY_OWNER_RECONNECT_GRACE_MS`), and the runtime persists the sentence as an assistant message stamped
  `metadata.displayRole: "error"` + `displayOnly`. The phone imports and renders it faithfully — before suspecting the
  import path, read the target's `<session>.messages.json` and the target's `~/.cline/data/logs/hub-daemon.log`
  (`capability.request.start` then a warn `capability.request.end` ~7 s later; `socket.closed` code **1006** means the owner
  process was killed, code 1000 a clean exit). Probe: `android/tmp/cdp/open-two-sessions.py <id> <needle…>` opens a task over
  CDP and reports the rows the page actually published — it reproduced both a failed task's screen (task + error rows) and
  its sibling's success (reasoning + `completion_result` box) on one build.
- **`core.start()` resolves only when the *first* turn ends**, so any id the caller stores from that promise lags reality
  by a whole reply. Adopt it from the first session event and expose it (`AgentClient.currentSessionId()`); route
  `askResponse`/`cancelTask`/`clearTask` through that, or every mid-turn approval reply fails with "no active session".
- **A rejected RPC is invisible.** The webview swallows `askResponse` rejections (unhandled promise rejection in the page,
  draft restored, nothing said), so any host-side failure path must also move the turn phase (`tracker.turnFailed()`) —
  that is the only thing the user can see. Grep logcat for `Uncaught (in promise)` before concluding "the tap did nothing".
- **"Send does nothing" in an old chat is a phase the composer's whitelist rejects, not a dead RPC.** `handleSendMessage`
  continues a conversation only when `turnState.phase` is completed / awaiting_followup / streaming (or the tail row looks
  live), and opening a stored task publishes `idle` — so every typed message was dropped *inside the webview*: no frame left
  the page, the draft stayed in the box, nothing was logged. Diagnose by hooking `standalonePostMessage` to count
  `grpc_request` frames next to a `console.log` hook: if `[ChatView] handleSendMessage` fires with no frame behind it, the
  send died before the RPC and host code is not where to look. `idle` is accepted now (`turnAllowsFollowup`), and the
  follow-up reaches the runtime through `TaskService.askResponse` → `continueStoredSession`. Do **not** "fix" it host-side by
  publishing `awaiting_followup` in `showTaskWithId`: that phase maps to `KeepAlive.WAITING_FOR_USER`, so merely browsing
  history would start the foreground service and pin "Waiting for your answer" over a task that is not running. The host's
  `continueStoredSession` tests stayed green through this bug because they call `bridge.tasks.askResponse` directly and never
  cross the webview's gate — a UI-routing bug needs a UI-side test (`useMessageHandlers.test.tsx`).
- **Cancel has three windows, and each needs its own guard** (`agent/cline-core-adapter.ts`). Pressing Cancel used to leave
  the footer on **Start New Task**, and it took three separate fixes because the run is not abortable in two of them:
  1. *During `startTask`'s warm-up* (`beforeStart`, which snapshots the MCP tool cache — seconds on a cold boot). There is no
     session id yet (`core.start()` resolves only when the turn ends), so `abortTask("")` aborts nothing, and starting anyway
     made Cancel look ignored: the run began seconds later and its own events walked the footer off Resume Task. Matched by
     `startGeneration` / `cancelledStartGeneration` — that start declines to run, returns `""`, and goes idle;
     `TaskService.newTask` then notes "Cancelled before the task started — nothing was sent." (Nothing reached the runtime, so
     there is nothing to resume either — do not publish `resumable` here.)
  2. *After the runtime started but before an envelope revealed its id*: `pendingStartAbort`, fired when the id is adopted.
  3. *A live turn*: teardown keeps talking — a trailing `status: running`, then `idle`, and `ended` with reason `"aborted"`.
     Following any of them put Thinking… back over a stopped turn and then ended it on Start New Task. `awaitingResume` holds
     the phase until something genuinely starts work (`startTask` / `sendFollowUp` / `retireActiveSession` / `stopTask` clear
     it). The desktop host guards the same straggler in `sdk-session-event-coordinator.ts`.
- **"Start New Task" means the completion tool; the green box does not.** These are two separate desktop rules and
  conflating them caused a wrong fix. (1) *Phase*: `sdk-session-event-coordinator.ts` sets `completed` (→ Start New
  Task) **only** when the turn used the completion tool, else `awaiting_followup`. (2) *The green "Completed" box*:
  the SDK agent normally answers with a plain text block and stops — there is no `submit_and_exit` call to render — so
  `message-translator.ts`'s `done` handler **infers** the final message: on a clean end it retags the turn's last text
  row *in place* (same `ts`, so the store/webview upsert it) to `completion_result`, or `plan_completion_result` in plan
  mode. Every clean reply therefore shows the box on desktop; `enableSubmitAndExit` is off by default and that changes
  only rule (1), never the box. Android had neither, so a normal reply ended with no final-message visual at all while
  the same reply in VS Code showed green. Now: `turnFinalTextTs` + `retagCompletionRows` (`display-mapping.ts`) applied
  by `cline-core-adapter.ts` when `turnEndedQuietly()`. Three traps: promote **only** when the turn is genuinely over
  (mid-stream, cancelled, blocked on an ask, or completion-tool turns must not — the tool already drew its own box);
  re-apply the retag to **every** snapshot via a `ts → say` map, because the runtime transcript still calls the row
  `text` and a projection that forgot it silently strips boxes off earlier answers as the conversation grows (capture
  the mode at promotion time so switching plan/act cannot restyle history); and reopening a stored task must infer
  again — desktop *persists* the retag, Android re-derives rows from core's transcript, so `readSessionTranscript`
  promotes the saved tail or the box disappears the moment the user navigates away and back. Plain stops still land on
  **idle**, not desktop's `awaiting_followup`: identical composer (`buttonConfig.ts` gives neither a primary button), but
  on Android `awaiting_followup` also keeps the foreground service up and posts "Cline has a question" after every
  message. An `ended` envelope means the session is over → completed, except `aborted`/`cancelled` → resumable
  (`phaseForEndReason`) — a dead session must not offer a composer it cannot serve.
- **To find who moved the phase, log a stack from boot.js.** `adb logcat | grep "turn phase"` gives the sequence; to name the
  caller, temporarily log `new Error().stack` inside boot.js's `onTurnState` — the host bundle is unminified, so frames read
  `handleEvent` / `TaskService.newTask` / `TurnTracker.turnStarted`. `frame <- webview` lines rule out the page sending a second
  RPC. Gradle packages `app/src/main/assets` directly, so a boot.js-only change needs no esbuild rerun.
- **A CDP probe's `Runtime.evaluate` must be an IIFE.** A bare top-level `return` fails with `exceptionDetails`, not `error`, so
  a helper that only checks `message.error` reports success while the RPC never went out — one "the button does nothing" report
  was the probe, not the app. Python for these probes is `/c/Python313/python.exe` (has `websocket-client`); the old
  `~/tools/python312` no longer exists.

- **JSch hands back nothing once an exec channel has closed — collect remote output by push, not by pull.** In
  `NativeSsh.exec` the sinks must be attached with `channel.setOutputStream(sink)` / `channel.setErrStream(sink)` *before*
  `connect()`; readers started after `connect()` lose every byte for a short command (`pwd`, `test -d …`), because the
  channel closes inside `connect()` and a closed JSch channel's `getInputStream()` yields no buffered data. The symptom is
  `exit 0` with empty stdout **and no log line anywhere** — JSch only logs connection failures — so it reads exactly like
  "the server ran it and printed nothing". It hid for as long as it did because browsing (bigger, slower output) kept
  winning the race while the folder suggestion never did. Make both transports answerable from logcat: a line per command
  with exit code + stdout length (`ClineWorkspaceCmds`, `ClineSshCommands`).
- **Termux's `RUN_COMMAND` cannot stream, so nothing slow or mutating runs in-app.** Background mode buffers stdout/stderr
  and delivers them through one `PendingIntent` **when the process exits** (read `TermuxService`/`AppShell` in termux-app —
  there is no incremental path, and while a command is running a second one cannot ask how far the first got). So
  `proot-distro install` driven from Cline was a screen that said nothing for 1–20 minutes, which reads as a hang. Every
  command that changes something — `pkg install -y proot-distro`, `pkg install -y openssh`, `proot-distro install/remove`,
  the `allow-external-apps` line — is offered as **Copy the command and open Termux** (`Fix.COPY_COMMAND`,
  `RequirementFixes.copyAndOpenTermux`, which returns false when Termux cannot be opened so the caller does not claim
  "copied"). Only read-only probes run automatically, which is why `TermuxUiRunner` needs no timeout above its 30s default —
  do not reintroduce an install-in-app "because it's more convenient". Cards/rows must therefore say the round trip
  ("run it there, come back here"), and each screen re-probes in `onResume` so a satisfied requirement clears itself.
- **Force a missing-package card without uninstalling anything:**
  `adb shell "run-as com.termux mv files/usr/bin/proot-distro files/usr/bin/proot-distro.hidden"`, reopen the picker, restore
  with the reverse `mv`. These native screens *are* visible to `uiautomator` (unlike the WebView cases):
  `adb exec-out uiautomator dump /dev/tty | tr '>' '\n' | grep -o 'text="[^"]*"'`, and the same pipe gives `bounds=` for taps.
  Two traps while driving them: tapping a copy button brings Termux forward, and Termux's own `POST_NOTIFICATIONS` dialog can
  then steal focus and eat the next tap; `adb shell input text` intermittently dies with `cmd: Failure calling service input`
  on this AVD, so don't build a check that depends on typing into the terminal.
- **Termux has three gates, and the Android permission is not one of them.** (1) `com.termux.permission.RUN_COMMAND`
  granted (`dumpsys package ai.cline.host | grep RUN_COMMAND`); (2) Termux's own `allow-external-apps=true` in
  `~/.termux/termux.properties` — default false, no per-app UI switch; (3) **Termux must have been opened once**, or
  `$PREFIX` (`files/usr`) does not exist and there is no bash to exec. Failure shapes: gate 2 → errmsg "RunCommandService
  requires `allow-external-apps`…"; gate 3 → the useless `Error Code: 150`. Check with
  `adb shell "run-as com.termux ls /data/data/com.termux/files/usr/bin/bash"`; fix 2 and 3 from adb / by launching Termux
  (`monkey -p com.termux -c android.intent.category.LAUNCHER 1`). Every workspace file read goes through Termux too, so
  when it is blocked the agent loses `AGENTS.md`/rules silently.
- **`requestPermissions` for Termux's `RUN_COMMAND` can answer without ever showing a dialog** — which is what "I tap
  Grant permission and nothing happens" means. Three ways in: Android remembers a refusal (`Don't allow`) and answers the
  next request instantly with no UI; no installed app declares the permission (the stale Google Play Termux), so there is
  nothing to ask about; or two Activities race — `MainActivity` asked on create while opening the picker, which asks too,
  and only one request per app can be pending. `android/app/src/main/kotlin/ai/cline/host/RunCommandPermission.kt` owns
  all three: `declaration()` reads who defines the permission and at what protection level (use the deprecated
  `protectionLevel` field — `getProtection()` is API 29 and the floor here is 26), `resolve()` splits a denial into
  refused-in-a-dialog vs answered-silently from elapsed time plus `shouldShowRequestPermissionRationale`, because Android
  reports neither, and every permission card carries **Open permission settings** beside Grant. That page's action
  `android.intent.action.MANAGE_APP_PERMISSIONS` is *not* a public constant at `compileSdk = 34` (`javap` against
  `android.jar`), so it is a literal string with an `ACTION_APPLICATION_DETAILS_SETTINGS` fallback, launched without
  `resolveActivity` — package visibility can hide Settings from the query while still letting the intent launch. With no
  adb, the only other way back from a remembered refusal is uninstall + reinstall, which resets the answer.
- **Host→webview state frames carry their payload as a JSON *string***: `{type:"grpc_response",grpc_response:{message:
  {stateJson:"…"}}}`, and outbound is `{type:"grpc_request",grpc_request:{service:"cline.TaskService",method,text,…}}`.
  A CDP hook that walks the frame for `clineMessages` finds nothing and reports "no rows" — parse `stateJson` first. Same
  trap for measuring streaming: count frames whose parsed state has a `partial:true` row.
- **Streaming deltas do reach the local runtime** (`AgentConfig.onEvent` → `AgentEventBridge` → `emit({type:"agent_event"})`,
  and `toHostEvent` maps `content_start` → `stream_delta`). If no partial rows ever appear on device, suspect the
  provider buffering whole messages (one `content_start` with the full text, then `content_end`) — verify by counting
  partial frames on a long reply before touching the mapping.


## Searching the Codebase — Avoiding Build Output

Several directories contain build output or generated code that produces
noisy or unusable results with `search_files` / `grep`:

| Directory | What it is | Why it's a problem |
|-----------|-----------|-------------------|
| `out/` | esbuild bundle output | Mirrors `src/` structure as minified JS — every search gets duplicate hits on single-line files |
| `dist/` | Packaged extension | Entire extension bundled into one minified `extension.js` (~1 long line) |
| `dist-standalone/` | Standalone build output | Same minification issue |
| `src/generated/` | Generated protobuf code | Auto-generated from `proto/`; not the source of truth |
| `src/shared/proto/` | Generated proto type defs | Auto-generated from `proto/`; not the source of truth |
| `node_modules/` | Dependencies | Huge, not project source |

### How to skip build output

**`search_files`** — Point at `src/` (not the project root) and use `file_pattern`:
```
search_files(path="src/core", regex="myFunction", file_pattern="*.ts")
```
The `file_pattern` parameter is the most effective filter — e.g. `"*.ts"`,
`"*.tsx"`, `"*.proto"`.

**`grep` directly** — Exclude build dirs and restrict to source extensions:
```bash
grep -rn "myFunction" src/ --include="*.ts" --exclude-dir={out,dist,node_modules,generated}
```

### When you must search minified files

Sometimes you need to verify what got bundled (e.g., checking if a change
made it into the build). Minified files are typically one long line, so
normal `grep` shows the entire file as context. Use these approaches:

- **`grep -oP`** to extract just the match with limited surrounding context:
  ```bash
  grep -oP '.{0,40}myFunction.{0,40}' dist/extension.js
  ```
- **`read_file`** on files in `out/src/` — these have source maps and are
  more readable than `dist/extension.js` (which is the fully bundled output).
- **Source maps** — `out/src/*.js.map` and `dist/extension.js.map` can be
  used to trace minified output back to original source locations.

## gRPC/Protobuf Communication
The extension and webview communicate via gRPC-like protocol over VS Code message passing.

**Proto files live in `proto/`** (e.g., `proto/cline/task.proto`, `proto/cline/ui.proto`)
- Each feature domain has its own `.proto` file
- For simple data, use shared types in `proto/cline/common.proto` (`StringRequest`, `Empty`, `Int64Request`)
- For complex data, define custom messages in the feature's `.proto` file
- Naming: Services `PascalCaseService`, RPCs `camelCase`, Messages `PascalCase`
- For streaming responses, use `stream` keyword (see `subscribeToAuthCallback` in `account.proto`)

**Run `bun run protos`** after any proto changes—generates types in:
- `src/shared/proto/` - Shared type definitions
- `src/generated/grpc-js/` - Service implementations
- `src/generated/nice-grpc/` - Promise-based clients
- `src/generated/hosts/` - Generated handlers

**Adding new enum values** (like a new `ClineSay` type) requires updating conversion mappings in `src/shared/proto-conversions/cline-message.ts`

**Adding new RPC methods** requires:
- Handler in `src/core/controller/<domain>/`
- Call from webview via generated client: `UiServiceClient.scrollToSettings(StringRequest.create({ value: "browser" }))`

**Example—the `explain-changes` feature touched:**
- `proto/cline/task.proto` - Added `ExplainChangesRequest` message and `explainChanges` RPC
- `proto/cline/ui.proto` - Added `GENERATE_EXPLANATION = 29` to `ClineSay` enum
- `src/shared/ExtensionMessage.ts` - Added `ClineSayGenerateExplanation` type
- `src/shared/proto-conversions/cline-message.ts` - Added mapping for new say type
- `src/core/controller/task/explainChanges.ts` - Handler implementation
- `webview-ui/src/components/chat/ChatRow.tsx` - UI rendering

## Adding New Global State Keys
Adding a new key to global state requires updates in multiple places. Missing any step causes silent failures.

Required steps:
1. Type definition in `src/shared/storage/state-keys.ts` - Add to `GlobalState` or `Settings` interface
2. Add any default value or transform in `src/shared/storage/state-keys.ts` if the key needs one
3. Read and write the value through `StateManager` (`setGlobalState()` / `getGlobalStateKey()`) after initialization

Persistent state is file-backed through `StateManager`; do not add new runtime reads or writes against VS Code `ExtensionContext` storage. That storage is only a legacy migration source.

Settings plumbing gotcha: if a key is user-toggleable from settings, wire both controller update paths:
- `src/core/controller/state/updateSettings.ts` for webview `updateSetting(...)`
- `src/core/controller/state/updateSettingsCli.ts` for CLI/ACP settings updates
Missing one path causes a toggle to appear to change in one surface while the backend state stays unchanged.

Webview toggle gotcha: settings changes must also round-trip back in state payloads.
- Add the field to `UpdateSettingsRequest` in `proto/cline/state.proto` (for webview update requests), then run `bun run protos`
- Include the key in `Controller.getStateToPostToWebview()` (`src/core/controller/index.ts`)
- Ensure `ExtensionState` and webview defaults include the key (`src/shared/ExtensionMessage.ts`, `webview-ui/src/context/ExtensionStateContext.tsx`)
If this round-trip wiring is missing, the backend value can update but the toggle in webview appears stuck or reverts.

## StateManager Cache vs Direct globalState Access
StateManager uses an in-memory cache populated during `StateManager.initialize()` from file-backed storage. For most state, use `controller.stateManager.setGlobalState()`/`getGlobalStateKey()`.

Exception: host migration code may read legacy VS Code storage before file-backed storage is initialized.

Example pattern:
```typescript
// Writing (normal pattern)
controller.stateManager.setGlobalState("myKey", value)

// Reading after initialization
const value = controller.stateManager.getGlobalStateKey("myKey")
```

Use `context.globalState` only in VS Code migration code that copies legacy ExtensionContext values into the shared file-backed stores.

## ChatRow Cancelled/Interrupted States
When a ChatRow displays a loading/in-progress state (spinner), you must handle what happens when the task is cancelled. This is non-obvious because cancellation doesn't update the message content—you have to infer it from context.

**The pattern:**
1. A message has a `status` field (e.g., `"generating"`, `"complete"`, `"error"`) stored in `message.text` as JSON
2. When cancelled mid-operation, the status stays `"generating"` forever—no one updates it
3. To detect cancellation, check TWO conditions:
   - `!isLast` — if this message is no longer the last message, something else happened after it (interrupted)
   - `lastModifiedMessage?.ask === "resume_task" || "resume_completed_task"` — task was just cancelled and is waiting to resume

**Example from `generate_explanation`:**
```tsx
const wasCancelled =
    explanationInfo.status === "generating" &&
    (!isLast ||
        lastModifiedMessage?.ask === "resume_task" ||
        lastModifiedMessage?.ask === "resume_completed_task")
const isGenerating = explanationInfo.status === "generating" && !wasCancelled
```

**Why both checks?**
- `!isLast` catches: cancelled → resumed → did other stuff → this old message is stale
- `lastModifiedMessage?.ask === "resume_task"` catches: just cancelled, hasn't resumed yet, this message is still technically "last"

**See also:** `BrowserSessionRow.tsx` uses similar pattern with `isLastApiReqInterrupted` and `isLastMessageResume`.

**Backend side:** When streaming is cancelled, clean up properly (close tabs, clear comments, etc.) by checking `taskState.abort` after the streaming function returns.

## Debug Harness: clear inherited VSCode/Electron env vars before launching

The debug harness (`apps/vscode/src/dev/debug-harness/server.ts`) launches a child
VSCode via Playwright's `_electron.launch({ env: { ...process.env, ... } })`. If you
run the harness from a process that was itself spawned by VSCode (e.g. the Cline
extension host, an integrated terminal, or an agent running inside VSCode), the
parent's VSCode/Electron env vars leak into the child and break the launch.

The fatal one is **`ELECTRON_RUN_AS_NODE=1`**: it makes the child VSCode binary run
as plain Node, so it rejects every VSCode CLI flag. Symptom:

```
.../Visual Studio Code.app/Contents/MacOS/Code: bad option: --extensionDevelopmentPath=...
Error: Process failed to launch!   (Playwright _electron.launch)
```

This is NOT the macOS Playwright flakiness mentioned in the harness README — it's
env inheritance. Fix: strip the inherited vars before starting the harness:

```bash
env -u ELECTRON_RUN_AS_NODE -u ELECTRON_NO_ATTACH_CONSOLE \
    -u VSCODE_CLI -u VSCODE_CODE_CACHE_PATH -u VSCODE_CRASH_REPORTER_PROCESS_TYPE \
    -u VSCODE_CWD -u VSCODE_ESM_ENTRYPOINT -u VSCODE_HANDLES_UNCAUGHT_ERRORS \
    -u VSCODE_IPC_HOOK -u VSCODE_NLS_CONFIG -u VSCODE_PID -u VSCODE_L10N_BUNDLE_LOCATION \
    bun src/dev/debug-harness/server.ts --auto-launch --skip-build
```

Check your own env with `env | grep -iE 'electron|vscode_'` first; `ELECTRON_RUN_AS_NODE=1`
present means you must scrub before launching.

Other harness notes confirmed in practice:
- The extension host is **ESM** (`VSCODE_ESM_ENTRYPOINT`), so `ext.evaluate` has no
  `require` and module-internal functions aren't reachable as globals. To inspect
  internal builders (e.g. `buildBedrockProviderConfig`), set a breakpoint with
  `ext.set_breakpoint` and read locals via `ext.evaluate` with the paused `callFrameId`
  — don't try to `require()` the bundle.
- `web.evaluate` wraps the expression as a single returned expression; multi-statement
  snippets must be an IIFE `(() => { ...; return x; })()`, otherwise you get
  `SyntaxError: Unexpected token ';'`.
- Webview settings inputs are `vscode-text-field` web components with debounced React
  onChange. Setting `.value` + dispatching events via `web.evaluate` is unreliable for
  some fields; focus the inner shadow `input` then use real keystrokes (`ui.type` +
  `ui.press Tab`, or click the dropdown option) to make the value persist.


- **Resume must verify the page absorbed the resync, not just that it is alive.** "Alive" (renderer probe, render health check) and "current" are different questions, and the stale transcript after a long minimize — missing reply rows, a voice note that never appears, old context meter — was a page one step behind the store while answering every liveness check: the phone logcat of 2026-12-16 23:39/23:47 shows the resync frame delivered (1.86 MB right after `resyncing the page on resume`) with the page still stale until the user reopened the task or refreshed (both reseed; a fresh page renders the final state once). The repair: `ExtensionStateContext` publishes two numbers on `window` (`__clineReplicaRows` = replica length, `__clineLastSnapshotRows` = the store-side count the last snapshot carried, captured before the merge replaces `clineMessages`), and `MainActivity.verifyPageCaughtUp` pings them 2.5 s after the resume resync; replica below snapshot means the snapshot did not land → one more resync, then still behind → `rebuildWebView()` around the running host (the refresh-shaped recovery, capped at 2 via `behindRebuilds`, reset whenever the page is current). A page without the hook (older bundle) reports no numbers and is left alone. **The store side of that comparison is the store's live row count, not the count of the last snapshot the page applied**: the 2026-12-24 recurrence on the user's device (stale tail after returning, fixed by reopening) was a shape the old comparison could not see — a repair frame that never reached the page leaves `replica == snap`, and it answered "current" over a stale screen. The host now exposes `storeRowCount()` / `lastReseedVerdict()` (`__clineHost` in javet-entry, forwarded by boot.js), `ClineHostEngine.readHostSync` reads them on the host thread behind a 2 s latch, and `decidePageCaughtUp` compares the replica against the live count (falling back to the snapshot count when the host does not answer), logging both plus the reseed verdict. Two 2.8 MB-scale emulator repros (a turn finishing while hidden, one going through a mid-hidden compaction) converged even before this fix, so the failing link on the device is still unproven — this closes the blind spot and leaves the verdict in logcat for the next occurrence. Verified on emulator-5554 with the reorder build: `resume repair check: the page is current (replica=2, snapshot=2)` two seconds after the resume resync, DOM tail equal to the store's last row, 55 live partial frames on the follow-up turn. This check is what makes the two resume fixes (resync-before-flush, and the resync itself) self-proving on device instead of assumed.
- **The resume "resync before flush" ordering has to survive an async hop, and a turn that settles hidden can keep its last rows un-persisted past every resume repair.** Device logcat 2026-12-24 (app TO_BACK 13:26:06 → TO_FRONT 13:36:51, `back after ~645s away`; turn idle 13:36:44.85 while hidden): `onResume` dispatched `resyncStateToPage()` — a hop to the host thread — and flushed the 300-frame hidden-period queue on the main looper in the *same millisecond*; the resync's whole snapshot did not emit until .504, so the page applied 300 stale frames **first**, each passing the version gate against the pre-background state = 300 sequential full re-renders of a 2306-row transcript. The screen sat on the stale tail while `verifyPageCaughtUp` (row counts: `replica=2306, store=2306, snapshot=2306, reseed=nothing-missing`) and the renderer probe ("alive and rendering", answering 5 s late — a backlog answers late, it does not fail) both vouched for it; only the user reopening the task (new epoch → `resetTo`, which gates the still-pending replay) converged the screen. Worse, the turn's final rows were not in the store *or* the session file at the resume reads (the resync frame's tail was a compaction divider — the host-appended event row that sits past the reply — and the local copy served at 13:37:01 held 2305 rows including the reply): the persist landed ~16 s after turn-end, past the reseed reads at +6/+8.5 s. Two fixes: `ClineHostEngine.resyncStateToPage(afterResync)` runs the script on the host thread and posts [afterResync] to the main looper afterwards, so `MainActivity.onResume` hands the flush + `acknowledgeDrops` + caught-up verify to that callback (a null argument keeps the fire-and-forget shape; the failure path still flushes at once); and `HistoryService.lastReseedTailRecent` flags a `nothing-missing` verdict whose session tail settled within 2 minutes, with `runReseedWithRetry` re-asking up to three times on a 2.5 s / 7.5 s / 20 s backoff only while that flag or a failed read is true — a healthy old store pays no extra session reads, and `streaming` is still skipped outright. Log markers for the next occurrence: `resyncing the page on resume` / `flushed … early frames` / `resume repair check:` / `[history] appended … row(s) the runtime held but the store did not`.
- **Minimizing mid-run (not resume) is verified separately on device — both shapes converge, and the attention-notification contract holds.** Returning to a turn that was mid-stream when minimized: the reseed gate is off during `streaming` and the resume resync plus the flush-after-resync deliver the complete, de-duplicated transcript (one task row, one reply row with its `completion_result` retag, phase idle) — `android/tmp/cdp/running-hidden.py streaming` minimizes mid-stream, dumps on return and again after the turn ends. With the approval gate firing *while* hidden: `applyPhase`'s WAITING_FOR_USER branch posts the 4713 heads-up while hidden (confirmed via `dumpsys notification --noredact` before returning), returning shows the card on screen with the phase anchored to the card's own ts, and `onResume`'s dismissAttention clears 4713 — a posted heads-up always matches a question that is on screen; the phantom "has a question, no card" was the pre-fix reseed deleting the card, never a notification bug. `android/tmp/cdp/gate-hidden.py` drives it (cancelTask, fire newTask without awaiting its response, minimize before the gate). Two probe traps: the `newTask` RPC *response* frame is lost in the boot-time webview reload, so probes must not await it (the turn runs regardless); and a *rejected* `newTask` (e.g. over a session stuck awaiting approval) is invisible — clear it with `cancelTask` first or the probe measures the old conversation.
- **The store is a cache of the runtime's session file, and a turn that settled while hidden can leave the cache behind — a page-vs-store check cannot see that.** Phone logcat 2026-12-17 00:40 (screen off, turn finished, completion notification tapped): at the resume resync the store's whole transcript ended at the compaction divider (`[frame] transcript rows=269 last={"say":"compaction"…}`) while the runtime's session file held the reply; the page rendered the stale store faithfully and the replica-vs-snapshot check compared the page against that same stale store, answered "current", and nothing repaired a screen that stayed stale until the task was reopened (reopen = reseed from the session file). Fix: `HistoryService.reseedOpenTranscriptIfStale()` reseeds the store from `agent.readSessionTranscript(openSessionId)` ahead of the resume resync — javet-entry's `resyncState` calls it fire-and-forget — gated to skip a `streaming` turn, a missing agent or open session, and a store whose length and tail row already match (same `ts`, same say/ask with the display-side completion retag folded onto `text` — the store holds the retagged row while a fresh read of the session file promotes the tail at publish, so comparing raw `say` reseeds every resume); `[history] reseeded the open transcript from the runtime: the store held N rows, the session holds M` is the line to look for when it fires. Two reading traps from the same log: the `[frame] transcript rows=N` lines during a turn are per-subscriber **delta** counts (SnapshotEmitter ships only unseen rows), so 0–5-row lines mid-turn are deltas and a whole-store number appears only on fence/resync frames — not a truncated transcript; and a state frame carrying no `clineMessages` key digests as `rows=0 last=null`, which is a partial patch, not an emptied transcript.
- **Resume must resync BEFORE flushing the early-frame queue, or the flush is 300 re-renders of a huge transcript.** The queue (`EarlyFrameQueue`, cap 300 frames / 8 MiB) holds everything a hidden page was not reading; `onResume` used to flush it and *then* ask for the whole-snapshot resync. Flushed first, every queued frame is **newer** than the page's applied `stateVersion`, so every one passes `applyStateSnapshot`'s version gate and renders — 300 queued frames on a long conversation is 300 sequential full-tree React re-renders on a phone CPU, minutes of main-thread backlog during which the transcript and context meter look frozen-stale while nothing is actually lost. The resume probe answers "the page is alive and rendering" between those renders (it runs on the main thread between paints), so the probe, the health check and the crash buffer all stay clean — the 2026-12-16 23:39/23:47 phone logcat showed exactly that: 409 s and 405 s away, 542 frames evicted, `flushed 300 … after dropping 542`, `resyncing the page on resume`, `renderer probe round 1: the page is alive`, no OOM, no ANR — and the user still saw a stale transcript until they refreshed (a fresh page renders the final state once). Flushed **after** a successful resync, every queued frame is **older** than what the resync just applied: the version gate (`snapshotVersion <= stateVersion`) and `applyMessage`'s seq gate (`seqOf(incoming) < existingSeq`) return the *identical* state object, React skips the render, and the replay costs marshalling only. The flush still runs because the queue also holds unary and native responses the resync cannot carry; on a resync throw the flush stays the fallback repair. Verified mechanism from the phone log + `messageReducer.ts` gates; the fix is the order swap in `MainActivity.onResume`. Related hazards measured the same day: the partial stream re-sends the **whole accumulated text per delta** (10 MB then 15 MB frames for one row in `android/tmp/cdp/huge-resync-probe.py`), and a changed row re-ships whole in a delta — on a constrained heap those are the O(n²) spikes the `HUGE_FRAME_CHARS` comment remembers crashing the app; a 1.86 MB resync crossed fine on both emulator and phone, so size alone is not the failure.
- **The resume reseed of an open transcript compares rows by CONTENT and only ever APPENDS — and a pending approval card and the session's tool row for the same call are the same row in two spellings.** `HistoryService.reseedOpenTranscriptIfStale` repairs a store the runtime left behind, but three properties keep it from doing damage: (1) the content key carries no `ts` — every fresh `readSessionTranscript` read mints new row ids, so a ts in the key called a healthy cache stale on every resume and the wholesale replace wiped host-only rows (cards, their feedback retags, compaction dividers, an aborted turn's closed paragraph) and demoted completion retags (device logcat 2026-12-20: store 6 rows == session 6 rows, contents identical, reseed fired anyway); (2) the key folds the card's kind onto the row's kind (`type === "ask" ? ask : say`), because the session file spells a gated tool call as a plain `say:command` row while the `ask:command` card waits for an answer — keeping the kinds apart made the walk call the twin missing and append a duplicate "Skipped" row beside the still-open card on every resume; (3) the lockstep walk never shrinks: a store row the session lacks is what those rows are, not staleness. Verified on emulator-5554 (`android/tmp/cdp/resume-repro.py approval|turns`, `turns-clean.py`): resume with a pending approval leaves epoch, ts and the phase anchor untouched with exactly one card in the DOM, and a clean three-turn resume keeps all three `completion_result` retags (pre-fix: 3→1). Log marker when it does fire: `[history] appended N row(s) the runtime held but the store did not`.
- **A turn's tail only reaches the store through ONE read at the boundary, and one transient failure there lost it for the rest of the conversation — the stale-tail-on-resume screenshot (transcript ending at `overflow-recovery-compacted`, the context meter 26k tokens behind, fixed only by reopening the task).** `doRefresh` is the only path that commits persisted rows to the store; the interactive boundary (`status: idle` → `settleAfterRead`) and `ended` call it exactly once, and the rejection was swallowed (`void doRefresh().finally(...)`), so a bridge/Termux/SSH hiccup while minimized (doze, reconnect) left the store one message behind the session file while the runtime and the session file moved on — and every page-side repair compares the page against the store, so they all answered "current" over the stale store. Three fixes, each pinned by a test: (1) `doRefreshWithRetry` — a bounded, loud retry used ONLY by the boundary callers; `startTask`'s read deliberately still propagates (a conversation whose first read fails must reject the start — pinned by "does not put the previous conversation back on screen when the next read fails"). (2) the resume reseed re-asks a meaningful negative once (`runReseedWithRetry` in javet-entry), because a `nothing-missing` from a too-early or flaky read is indistinguishable from a healthy store; `HistoryService.lastReseedVerdict` separates `skipped` (no open session / live turn — no retry can change it, and an agent-less test must stay fast) from `nothing-missing`/`failed`, and `hardResyncState` takes one more fresh read before replacing the page. (3) the reseed reads with `{ quiet: true }`: `readSessionTranscript` is the reopen path and installs a fresh row identity, clears `streamedRows`, drops `eventRows` (compaction dividers, notice info rows) and the completion retags — doing that for a repair read made the next publish lose those rows and re-mint ids the webview never saw before. Log markers: `[host-bridge] the turn-boundary transcript read failed (attempt N)`, `[history] appended N row(s) the runtime held but the store did not`, `[resume] hard resync: …`.
- **Resume resyncs the page unconditionally (`MainActivity.onResume`), verified on device for all three frame paths.** State snapshots carry transcript deltas (`SnapshotEmitter`, `864b21666`), so a frame that never reached the page is a row change nothing resends; the whole-snapshot repair (`HostStateStore.resyncFullTranscript`, merged by `ts`, never truncated) is the only convergence mechanism, and `resyncFullTranscript` no-ops when no page is subscribed, so an unconditional ask per resume costs one serialization only when a page exists. It used to run only when `EarlyFrameQueue.droppedCount > 0` — the observed divergence (stale "Thinking…", stale context meter, kill-the-app-only recovery) came with `droppedCount` at zero, so the condition was the wrong gate. Verification recipe on emulator-5554 with `android/host/scripts/mock-llm-server.ts --port 8123`: no-eviction path = `android/tmp/cdp/repro-resume4.py` plus `--words 60 --delay-ms 1000`; eviction path (queue cap 300) = `repro-resume7.py` (`HIDDEN_SECS = 120`) plus `--words 6000 --delay-ms 30` (~476 frames queued, ~176 dropped); finished-while-hidden path (the turn ends while the app is minimized — the report of a stale chat plus stale meter on return, with "partial messages killed") = `repro-done-hidden.py`: send, hide 75 s so the turn finishes hidden, return, compare the DOM tail against the store ground truth (`StateService/getLatestState` over the page RPC), then run a follow-up turn and count partial frames (the partial channel must still stream live after a resume). Verified convergent on 2026-12-16 at `ee3eb1452` (DOM tail equals the store's last row, completion box present, 55 partial frames on the follow-up); a phone build predating `ee3eb1452` shows exactly the stale-transcript symptom this repairs, and its "streaming is dead" reading is the same lost-frame bug, not a separate partial-channel defect. logcat markers `flushed N early frames after dropping M` and `resyncing the page on resume (M … evicted)`; convergence = DOM tail ends at the final word row. Probing a hidden app hangs (suspended renderer answers nothing) — confirm foreground with `dumpsys window | grep mCurrentFocus` before attaching CDP, and never put a `pkill -f <pattern>` and the launch of that same pattern in one shell line (pkill matches the launching shell's own cmdline and kills it mid-chain).
