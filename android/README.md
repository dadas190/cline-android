# Cline Android host

Runs the Cline agent on an Android phone. The app shell is Kotlin; the agent logic
is JavaScript running in a **Javet** V8 isolate (`com.caoccao.javet:javet-node-android`),
and every tool that touches a filesystem or a shell executes on a target reachable
through Termux's `run-command` broadcast — the phone's own Termux, a proot distro
inside it, or an SSH host on the LAN.

The VS Code extension's webview UI is reused unchanged: it talks JSON over
`window.postMessage`, and `src/protocol.ts` + `src/rpc/router.ts` implement exactly
the envelope `webview-ui/src/services/grpc-client-base.ts` expects.

## Layout

```
src/
  protocol.ts             postMessage envelopes (grpc_request / grpc_response)
  rpc/router.ts           unary + streaming dispatch, cancellation, error frames
  exec/types.ts           ExecutionBackend: the one interface every target implements
  exec/channel.ts         thin bridge over the Termux run-command broadcast
  exec/shell.ts           quoting, path containment, CLINE_META frame parse/emit
  exec/payload.ts         base64 chunking + UTF-8-safe budget truncation
  exec/termux.ts          ExecutionBackend for a Termux channel (read/write/search/stat)
  exec/tool-executors.ts  ExecutionBackend -> SDK ToolExecutors (readFile/search/bash/editor)
  agent/                  ClineCore port, transcript projection, approvals, streaming rows
  javet-entry.ts          startHost(): the string-only surface Kotlin calls into
  index.ts                public surface
test/
  support/minishell.ts    POSIX-shell interpreter over an in-memory filesystem
  support/harness.ts      backend + fake wiring used by the tests
esbuild.mjs               bundles javet-entry.ts -> dist/cline-host.cjs (CJS, node20 target)

app/                      the Android APK shell (Kotlin; not yet compiled in CI — see below)
  src/main/kotlin/ai/cline/host/
    MainActivity.kt         WebView + document-start shim + frame delivery
    ClineHostEngine.kt      owns the Javet runtime on one thread; stages the bundle
    ClineNativeBridge.kt    the four JS-visible callbacks (strings only)
    TermuxRunCommandClient.kt  RUN_COMMAND service call, watchdog, result correlation
    TermuxResultReceiver.kt    receives the PendingIntent reply
  src/main/assets/host/boot.js  evaluated inside Javet: wires ClineNative to startHost()
build-assets.sh           builds host bundle + standalone webview with bun, for the APK
```

## Why a shell interpreter in the tests

`TermuxRunCommandBackend` builds POSIX shell scripts and parses their framed output.
Asserting on generated strings would only prove we can repeat ourselves, so the test
target actually *executes* those scripts against an in-memory filesystem
(`test/support/minishell.ts`). It supports the subset the backend emits — pipelines,
`&&`/`||`, `;`, `if … then … fi`, assignments, `$((…))`, `$(…)` substitution,
`>`/`>>`/`<` and `2>/dev/null`, and the commands `printf echo wc tr head tail sed
base64 dd mkdir rm mv cat cd pwd test/[ command sort find grep rg stat`.

Anything unsupported throws instead of returning something plausible: a fake that
silently guesses is worse than no fake. This caught four real backend bugs —
single-quoted frame fields that froze `$size` as literal text, a duplicated
`CLINE_BODY_BEGIN` marker, a trailing-newline test that was always true, and output
clipping that hid genuine truncation.

## Frame protocol

Scripts print `CLINE_META\t<fields>` (then optionally `CLINE_BODY_BEGIN\n` followed by
raw bytes) so machine-readable metadata and file content can share one broadcast
reply. `frameEmit` double-quotes its fields so shell variables expand, and rejects any
field containing a backtick or `$(` — expansion means evaluation, so only this module's
own fixed strings may reach it.

## Running the checks

This package is standalone (not yet in the root workspace), with its own lockfile:

```bash
cd android/host
bun install
bun run typecheck   # tsc --noEmit
bun test            # 90 tests, no device or emulator needed
```

Under WSL the `.bin` shims are Windows executables, so run the compiler through bun
directly: `bun ./node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`.

The conformance gate needs a built `@cline/core`, and building it needs a modern Node as the
*runtime*: this WSL defaults to Node 12, which cannot even parse TypeScript 5.9. Prepend nvm's
version, and put bun on `PATH` because nested npm scripts invoke `bun` by name:

```bash
export PATH="$HOME/.nvm/versions/node/v26.7.0/bin:$HOME/.bun/bin:$PATH"
cd ../.. && bun install --ignore-scripts && bun run build:sdk
```

`--ignore-scripts` skips `grpc-tools`, whose install script fails under this WSL; the gate only
needs types, not native modules.

`@cline/core` is deliberately **not** a dependency in `package.json`: bun's `link:` protocol fails
on drvfs (`FileNotFound`, and it leaves `node_modules/@cline` empty), which would break
`bun install` for the whole package. The gate symlinks `node_modules/@cline/core` itself and prints
the manual `ln -s` / `mklink` command if creating one is not permitted.

### Building the APK

Both artifacts the APK carries are built with bun, then staged by gradle:

```bash
cd android
./build-assets.sh                       # host bundle + PLATFORM=standalone webview
./gradlew :app:assembleDebug            # or -PclineAbi=x86_64 for an emulator-sized APK
```

Verified on Windows with the Android SDK at `~/AppData/Local/Android/Sdk` (platform `android-34`,
build-tools 34/35, Gradle 8.9): `./gradlew :app:assembleDebug -PclineAbi=x86_64` produces a ~129 MB
debug APK that boots on an API 35 x86_64 emulator.

- **A JS toolchain is required for the staged artifacts.** `build-assets.sh` needs bun (with the workspace
  installed) to produce `host/cline-host.cjs` and the standalone webview. This Windows machine currently has
  neither bun nor node on PATH and no esbuild binary anywhere in the repo, so gradle only stages whatever
  bundle already sits in `android/host/dist`: Kotlin and asset changes (`boot.js`) take effect on reinstall,
  but a change under `android/host/src` does not reach a device until the bundle is rebuilt where a toolchain
  exists. Check with `bun --version` before trusting that a host-side fix is running.
- **JDK:** Gradle 8.9 does not run on JDK 26 (the machine's default here). Point `JAVA_HOME` at a
  JDK 17–21; Android Studio's bundled JBR works:
  `JAVA_HOME="C:/Program Files/Android/Android Studio/jbr" ./gradlew :app:assembleDebug`.
- **compileSdk is 34** because that is the platform installed here and there are no `cmdline-tools` to
  fetch another. Raise it together with an installed `android-35`.
- `-PclineAbi=x86_64` packages one ABI. Javet's `.so` is ~120 MB per ABI and an emulator's `/data`
  (~800 MB free after a few installs) will not hold two; the same APK size also makes streamed
  reinstalls fail with `INSTALL_FAILED_INSUFFICIENT_STORAGE` — uninstall before reinstalling when the
  full two-ABI build is in play.
- Staging writes into `app/build/generated/assets`, which is registered as an assets source root. It
  must never target `src/main/assets`: `Sync` deletes whatever in its destination is not part of its
  input, and pointing it there erased the committed `host/boot.js` (the app then died with
  `FileNotFoundException: host/boot.js`).

## Boot-path RPC services

`registerBootServices(router, seed)` installs what the reused webview needs to paint a
first screen:

- `StateService.subscribeToState` — sends `{ stateJson }` immediately, then on every host
  state change. The webview replaces its whole state object with each snapshot (not a
  merge), so `HostStateStore` always emits a complete `ExtensionState`; a missing field
  silently becomes `undefined` in the UI. `test/state-contract-drift.test.ts` guards that
  contract by diffing the snapshot against the webview's own initial state.
- `UiService.initializeWebview`, `scrollToSettings`, `onDidShowAnnouncement`, and the
  navigation event streams (`subscribeToHistoryButtonClicked`, …) fed by `UiEventBus`, so
  the Kotlin layer can post navigation events without touching protos.
- Parked streams: `subscribeToPartialMessage` and `subscribeToMcpServers` stay open and
  emit nothing (the webview keeps its defaults instead of getting an error frame), and log
  once at registration so the gap stays visible until the turn-state and MCP adapters land.
- `TaskService.newTask` / `cancelTask` / `clearTask` / `askResponse` drive an `AgentClient`
  port (`src/agent/agent-client.ts`). The only implementation that imports `@cline/core`
  will be `cline-core-adapter.ts`, so everything else — RPC services included — runs and is
  tested without the SDK installed. With no agent attached, task RPCs fail with
  "No agent client attached" rather than pretending a task started; cloud targets are
  refused outright instead of silently running locally.
- `TurnTracker` owns `ExtensionState.turnState`, which is what the webview renders
  Thinking/Cancel/Resume from (not the tail of `clineMessages`). Every transition carries a
  strictly increasing `seq`, because the webview keeps the highest seq and ignores older
  ones — a reused or reset seq freezes the spinner or hides Cancel.

Auto-approval defaults here are stricter than the VS Code host: reads are allowed, edits
and command execution require the user to opt in.

## Javet entry point (`startHost`)

`src/javet-entry.ts` is the only module Kotlin evaluates. It composes the transport over a
`NativeBridge`, builds a `TermuxRunCommandBackend` from the injected shell, attaches the SDK agent
when a core factory is supplied, and returns `{ receive, agentAttached, dispose }`. Everything at
that boundary is a string or a plain object — Javet marshals those cheaply, while class instances and
promises across the V8 &lt;-&gt; JVM edge are a source of subtle breakage.

`esbuild.mjs` bundles it to `dist/cline-host.cjs`: CommonJS (what Javet's Node runtime loads most
reliably on Android), `target: node20`, and the SDK packages marked external so this package never has to
install the SDK's dependency tree to build or test — the app injects `newCore` when a core bundle exists.
That is a packaging decision, not a platform limitation: the SDK needs no native SQLite build, because its
local backend falls back to file-backed session storage when `node:sqlite` is missing (Javet's case).
esbuild itself is not a dependency of this package; the script reuses the copy in `apps/vscode` so the host
cannot drift onto a different bundler than the extension it mirrors.

The artifact is verified outside the test suite: requiring `dist/cline-host.cjs` in plain Node,
calling `startHost` with a fake bridge and driving a real `StateService/getLatestState` frame through
it must return the seeded snapshot. That catches bundling regressions (format, externals, top-level
side effects) that typechecking cannot see.

## Host entry point

`createAndroidHost()` is the composition root the Javet/Kotlin layer calls. The transport is
an interface, so the whole host runs and is tested on plain JS:

```ts
const host = createAndroidHost({
  transport: {
    postFrame: (frame) => nativeBridge.postMessage(JSON.stringify(frame)),
    onMessage: (handler) => { nativeBridge.onMessage = handler; return () => { nativeBridge.onMessage = null; }; },
  },
  seed: { platform: "android", version: BuildConfig.VERSION_NAME, workspaceRoot: "/sdcard/projects/app" },
});

// Once ClineCore is wired in:
host.bridge.attachAgent(
  createClineCoreAgent({ core, store: host.bridge.store, tracker: host.bridge.tracker, buildConfig }),
);
```

The agent transcript comes from `core.readDisplayMessages()`, which returns the SDK's own display
projection; `src/agent/display-mapping.ts` turns that into `clineMessages` with the unique-`ts` /
monotonic-`seq` / `epoch` stamps the webview merges on, including tool, command and error rows
(see **Transcript rows**).

### Four `@cline/core` shape traps

All four were found by `bun run check:sdk-conformance`, which typechecks the real class against
the structural port:

- `ClineCore` exposes **`stop(sessionId)`**; `stopSession` is the `RuntimeHost` method it wraps.
- `send` takes a **single** `SendSessionInput` (`{ sessionId, prompt, userImages?, delivery? }`).
  The JSDoc example on `ClineCore.send` shows `(sessionId, { type: "user_message", text })` —
  that example is stale; the type is the source of truth.
- The port's `start` parameter cannot be `Record<string, unknown>`. Interfaces get no implicit
  index signature, so the real `StartSessionInput` is not assignable to it and `ClineCore` fails
  to satisfy the port. Name the fields (`ClineCoreStartInputLike`).
- Events are **envelopes**: `{ type, payload }` with eight variants, not a flat host union. A port
  declaring only the three variants the host cares about is not assignable *from* the wider real
  union — see `toHostEvent()`.

Because the port in `cline-core-adapter.ts` is structural, drift like this stays invisible until
someone wires the real SDK. `bun run check:sdk-conformance` closes that gap: it typechecks
`ClineCore` against `ClineCoreLike` and hard-fails (with exact remediation) when the SDK isn't
installed and built, so the check can't quietly rot. Pass `--allow-skip` for an advisory run.

## Approval prompts

`AskCoordinator` (`src/agent/approvals.ts`) turns SDK capability callbacks into webview rows.
Hand its bound methods to `ClineCore`:

```ts
const core = new ClineCore({
  clientName: "cline-android",
  capabilities: {
    requestToolApproval: host.bridge.interactions.requestToolApproval,
    askQuestion: (question, options) => host.bridge.interactions.askQuestion(question, options),
  },
});
```

The rules that make this render and not hang:

- `requestToolApproval` **blocks the agent loop until it resolves**, so every exit settles it —
  including `cancelTask`/`clearTask`, which call `cancelPending` (an unanswered prompt would
  otherwise block forever on a row the user can no longer see).
- The ask row and its `awaiting_approval` phase publish in **one** snapshot: the webview replaces
  state wholesale, so an intermediate snapshot anchored to a row it doesn't have yet would render
  buttons against nothing.
- The resolver is installed **before** the row is emitted, because `store.patch` notifies
  synchronously and a reply arriving mid-post must not be dropped.
- A typed reply (`messageResponse`) is *not* an approval decision — the prompt stays open and the
  text routes to the agent as a follow-up. Questions are the opposite: whatever the user types is
  the answer.
- Denials return a reason stating the call "did NOT run", because feedback alone reads like
  iteration on a change that was already applied.

## Transcript rows

`projectDisplayMessages()` turns `ClineCore.readDisplayMessages()` into `ClineMessage` rows. This
projection is the only consumer of that API in the repo, so the choices below are deliberate:

- **Document order is preserved.** A turn interleaves narration, reasoning, tool calls and
  results; grouping by block kind would show every tool call after the prose that explained it.
  Consecutive text blocks join into one row.
- **Tool rows come from `tool-row.ts`**, shared with approval prompts so the pending prompt and
  the transcript entry for the same call cannot drift apart. MCP tools render as
  `use_mcp_server`, shell tools as `command`, the rest as a JSON `ClineSayTool`.
- **Successful non-command results render nothing.** The tool row already names the action, and
  pasting file contents into chat would bloat every snapshot (state is replaced wholesale). They
  are counted in `unrenderedToolResults` and logged once rather than vanishing silently. Command
  output does render, truncated at 4 KB with a visible `[truncated N chars]` suffix.
- **Failed results become `error` rows** carrying the tool name and output, because "it failed"
  without the reason is unactionable on a phone where you cannot easily open a log.

## SDK event envelopes

`ClineCore.subscribe()` emits `{ type, payload }` envelopes with eight variants
(`sdk/packages/core/src/types/events.ts`). `toHostEvent()` maps the three the host acts on
(`chunk`, `status`, `ended`) into host vocabulary and returns `undefined` for the rest
(`agent_event`, `hook`, `session_snapshot`, `pending_prompts`, `pending_prompt_submitted`,
`team_progress`). Unmapped envelopes still refresh the transcript — they carry nothing to switch
on, which is a normal outcome rather than an error.

Host subscribers receive mapped events only. Forwarding raw envelopes was the original code (behind
a cast that hid it), and every host-side `switch` would have missed them silently.

## The Kotlin app shell (`app/`)

Four rules keep the V8 &lt;-&gt; JVM boundary from becoming the bug tracker:

1. **One thread owns the runtime.** A Javet `V8Runtime` may only be entered from the thread that
   created it, so `ClineHostEngine` creates a single `HandlerThread("cline-host")` and posts
   everything to it: bootstrap, frames in, command results in. Frames leaving for the WebView are
   posted back to the main thread, because `evaluateJavascript` is a UI-thread call.
2. **Only strings cross.** Kotlin exposes four callbacks (`postToWebView`, `log`, `beginCommand`,
   `onStarted`) bound with `IJavetDirectCallable`, and JS calls them with JSON text. Nothing returns a
   Java object, and Java never creates the promise the agent awaits: `boot.js` owns that promise and
   Kotlin settles it through `__clineSettleCommand(id, resultJson, errorMessage)`. That removes every
   question about Javet value lifetimes on this path.
3. **Frame order survives a cold page.** Outbound frames produced while the WebView is still loading
   are queued and flushed on `onPageFinished`. Dropping them loses the first state snapshot and shows
   a blank chat next to a perfectly healthy host. The same applies inbound: the page posts its boot RPCs
   as soon as it loads, which always beats an async `startHost()`, so `boot.js` buffers frames until the
   entry point exists and replays them in arrival order (`__clineHost.state()` reports how many are held).
4. **Nothing async happens unless Kotlin drains microtasks.** Javet's Node runtime rejects
   `setMicrotasksPolicy` ("Setting the microtasks policy in the Node.js mode is not supported"), so a
   continuation queued by an `evaluate` never runs until `performMicrotaskCheckpoint()` is called. Every
   entry point goes through `ClineHostEngine.evaluate`, which does exactly that — without it `startHost()`
   never settles, its `.then` never fires, and the app sits at a blank screen with a runtime that looks
   fine in logcat. Note this drains *microtasks* only; see Constraints for the `setTimeout` consequence.

The webview is served through `WebViewAssetLoader` at
`https://appassets.androidplatform.net/assets/webview/index.html`, never `file://`: the build is ES
modules with absolute `/assets/…` URLs, which a `file://` origin will not import. The host must be the
loader's **own** configured domain — `WebViewAssetLoader` only intercepts requests for it, so a made-up
host like `https://cline.local` falls through to DNS and dies with `ERR_NAME_NOT_RESOLVED`. The bridge
goes in via `addDocumentStartJavaScript` because `platform.config.ts` reads `window.standalonePostMessage`
once at module scope — injecting it later means postMessage silently goes nowhere. That is also why the
APK must carry a **`PLATFORM=standalone`** webview build (`build-assets.sh` sets it); a `vscode`-platform
build looks for `acquireVsCodeApi()` instead.

The Termux facts below were read out of Termux's own sources rather than recalled, because each one is
a silent-failure candidate:

| Fact | Where it comes from |
| --- | --- |
| `com.termux.RUN_COMMAND` starts a *service* (`com.termux.app.RunCommandService`) | `RunCommandService.java` |
| The command must be an executable **path**, so scripts go in as `bash -lc '<script>'` | `EXTRA_COMMAND_PATH` validation there |
| Extras are `…RUN_COMMAND_ARGUMENTS` / `_WORKDIR` / `_PENDING_INTENT`; there is no env extra, so exports are prefixed into the script | `TermuxConstants.TERMUX_APP.RUN_COMMAND_SERVICE` |
| The result arrives as Bundle `"result"` with `stdout`, `stderr`, `exitCode`, `errCode`, `errmsg` | `ResultSender.sendCommandResultDataWithPendingIntent` |
| Termux clips stdout/stderr to a Binder budget and reports pre-clip lengths — that is where the host's `truncated` flag comes from | `RESULT_*_ORIGINAL_LENGTH` keys |
| `com.termux.permission.RUN_COMMAND` is `dangerous`, so it needs a runtime request (plus Termux's own per-app approval) | Termux `AndroidManifest.xml` |

A started command cannot be cancelled, so a watchdog (request timeout + 15 s slack) settles anything
Termux never answers. Without it, a killed task would leave the agent awaiting forever.

**Verified on device (API 35 x86_64 emulator, Termux v0.118.3 installed):** Kotlin compiles and links
against `javet-node-android:6.0.3`; `libjavet-node-android.v.6.0.3.so` loads straight out of the APK;
`require()` of the staged bundle works; the bound callbacks really appear as `globalThis.ClineNative`;
the page boots, its RPCs reach the router and the reused webview paints its welcome screen with zero
handler errors. Termux's contract was confirmed against the installed package too —
`dumpsys package com.termux` shows `com.termux/.app.RunCommandService` behind
`com.termux.permission.RUN_COMMAND`, and the runtime permission prompt appears as expected.

Still unproven on hardware: arm64 (only x86_64 was run), and a command actually round-tripping through
Termux from an agent turn — that needs `newCore`, since nothing calls the tool executors without an
agent. The Termux plumbing itself is exercised by the fake-shell-target test suite.

### Debugging a device run

```bash
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb shell am start -n ai.cline.host/.MainActivity --es cline_probe dom   # or: bridge
adb shell am start -n ai.cline.host/.MainActivity --es cline_host_probe host
adb logcat | grep -E 'ClineHost|ClineWeb|ClineDebug'
```

`cline_probe` evaluates a script in the page (`dom` dumps `#root`, `bridge` checks that
`window.ClineAndroid` / `standalonePostMessage` installed); `cline_host_probe host` reports
`{started, bufferedFrames}` plus whether a promise and a `setTimeout` callback ran. Both are gated on
`FLAG_DEBUGGABLE`. `WebChromeClient` forwards page console output (info at `D`, so the webview's chatty
postMessage logging stays out of the default filter), and debuggable builds enable
`setWebContentsDebuggingEnabled` for chrome://inspect over
`adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`.

## Status

- **Done:** execution abstraction, Termux backend (stat/read/write/search/exec), payload
  chunking, frame protocol, ToolExecutors adapter, webview RPC router, boot-path RPC
  services (state snapshot stream + UI event streams), task lifecycle over the `AgentClient`
  port, the `ClineCore` adapter and transcript mapping including tool/command/error rows,
  SDK envelope normalization, approval/question prompts with `awaiting_approval` anchoring, streamed
  partial text/reasoning rows that survive a transcript refresh, the composition layer that builds
  real `ClineCore` options with Android-safe tool policies, the `createAndroidHost` root, the
  `startHost` Javet surface, the esbuild bundle (checked by requiring it in Node and driving an RPC
  frame through it), and the executable fake-target test suite (155 tests). The conformance gate runs
  green against a built `@cline/core`, so the port matches the real SDK today rather than in principle.
  The Kotlin shell now compiles, installs and runs on an emulator, and the reused webview renders and
  talks to the host over the bridge end to end.
- **Next:** supply `newCore` with a bundled `@cline/core`. The "Android SQLite native module" that earlier
  notes listed as the prerequisite is **not** one: `loadSqliteDb`
  (`sdk/packages/shared/src/db/sqlite-db.ts`) requires `node:sqlite`, and `resolveSessionBackend` already
  falls back to `FileSessionService` when that module is absent — which is exactly Javet's case. What *is*
  missing here is a JS toolchain (see "Building the APK"): with no bun or node on PATH, no esbuild binary in
  the repo and only `typescript` + `bun-types` under `android/host/node_modules`, the SDK's dependency tree
  cannot be bundled into a `cline-core.cjs` on this machine. After that: provider credentials plus the
  settings RPC surface the reused webview expects, then MCP host integration. Until `newCore` lands the UI,
  approvals and tool plumbing run end to end and task RPCs answer "no agent client attached". Also re-run on
  arm64 hardware, which no build here can execute.

## Constraints worth knowing

- The Termux broadcast caps a reply around 96 KB, so reads are paginated and large writes
  go through chunked base64 temp files rather than one command line.
- Budgets belong to the caller: `exec` does not clip, because a read frame reserves room
  for its header and clipping at one global size makes truncation undetectable.
- Javet's Node runtime is the only credible way to run the SDK on-device; V8 alone cannot
  provide the Node built-ins ClineCore expects.
- **libuv never runs, so timers are ours.** Nothing in `javet-node-android:6.0.3` pumps the event loop: a
  bare `setTimeout(fn, 50)` was still unfired a second later even with `performMicrotaskCheckpoint()`
  called in between, and `process.nextTick`/`setImmediate` (also loop phases) never fired either. So
  `boot.js` replaces `setTimeout`/`setInterval`/`clearTimeout`/`clearInterval` with a JS queue plus
  `__clineTick()`, and `ClineHostEngine.timerTick` evaluates that on the host thread — cadence comes from
  the queue itself (`"<pending>,<msToNextDue>"`): ~1 tick per ms-to-due while something is waiting
  (clamped 1–250 ms), 400 ms when idle. `process.nextTick`/`setImmediate` are routed to microtasks instead,
  which keeps them ahead of any timer the way Node orders them and drains them at the checkpoint Kotlin
  already performs after every evaluation. Measured on device with `cline_host_probe timers`:
  `{timeout: "ran", interval: 4, sleep: "ran", nextTick: "ran", immediate: "ran"}` — including
  `await new Promise(r => setTimeout(r, 80))`, the shape everything downstream waits on. Two consequences:
  timer precision is only as good as the tick, and a slow callback delays inbound WebView frames because
  they share the thread (hence the 64-callback cap per tick).
- **Service names arrive fully qualified.** The generated webview client sends `cline.StateService`
  because every proto declares `package cline;`, while handlers register as `StateService`. `RpcRouter.key`
  strips the package so both spellings match; without it, *every* request from a real page failed with
  "No streaming handler for …", which the unit tests missed because they used bare names.
