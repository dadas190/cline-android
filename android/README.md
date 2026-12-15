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
bun test            # 313 tests, no device or emulator needed
```

`.github/workflows/android-host-test.yml` runs this package's typecheck and tests, the SDK conformance gate (against a built
`@cline/core`), and `:app:assembleDebug` for the Kotlin app on any change under `android/` — the app is compiled against real
staged assets (`./build-assets.sh`), not stubs, so a missing bundle or a webview that fails to build shows up there rather than
on a phone.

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
  installed) to produce `host/cline-host.cjs`, `host/cline-core.cjs` and the standalone webview; gradle only
  copies them and fails if the host bundle is missing. Kotlin and `boot.js` changes take effect on reinstall,
  but a change under `android/host/src` does not reach a device until the bundle is rebuilt — check
  `bun --version` before trusting that a host-side fix is running.
- **The SDK bundle is optional, and linking it is a one-time setup.** `esbuild.mjs` builds
  `dist/cline-core.cjs` only when `@cline/core` resolves from this package:

  ```bash
  cd android/host && bun install                       # esbuild + the Babel plugin below
  mkdir -p node_modules/@cline
  ln -s ../../../sdk/packages/core node_modules/@cline/core      # Windows: mklink /J ... sdk\packages\core
  cd ../.. && bun run build:sdk                        # repo root, once
  ```

  On Windows the links bun leaves behind from a copied tree may be unreadable to native binaries
  (`EACCES` / "cannot be accessed by the system"); replace them with junctions — `New-Item -ItemType Junction`
  — rather than symlinks. Without the link everything still builds and runs; the app boots with no agent.
- **JDK:** Gradle 8.9 does not run on JDK 26 (the machine's default here). Point `JAVA_HOME` at a
  JDK 17–21; Android Studio's bundled JBR works:
  `JAVA_HOME="C:/Program Files/Android/Android Studio/jbr" ./gradlew :app:assembleDebug`.
- **compileSdk is 34** because that is the platform installed here and there are no `cmdline-tools` to
  fetch another. Raise it together with an installed `android-35`.
- `-PclineAbi=x86_64` packages one ABI. Javet's `.so` is ~120 MB per ABI and an emulator's `/data`
  (~800 MB free after a few installs) will not hold two; the same APK size also makes streamed
  reinstalls fail with `INSTALL_FAILED_INSUFFICIENT_STORAGE` — uninstall before reinstalling when the
  full two-ABI build is in play.
- **An uninstall costs two things that are invisible afterwards.** `com.termux.permission.RUN_COMMAND`
  is a runtime grant, so it is gone with the app: without it every workspace read answers ENOENT and
  the only clue is `Termux RUN_COMMAND permission has not been granted` in Logcat. Re-grant headlessly
  with `adb shell pm grant ai.cline.host com.termux.permission.RUN_COMMAND`. The provider config lives
  in the app's own `files/host/provider.json`, so copy it out first (`adb exec-out run-as ai.cline.host
  cat files/host/provider.json`) and push it back after installing, or the next turn starts unconfigured.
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
- `UiService.subscribeToPartialMessage` — streaming text/reasoning rows, one frame per row (`agent/partial-bus.ts`).
  This is the desktop's channel and it exists to keep repaints cheap: patching `clineMessages` into a state snapshot
  re-serializes the whole conversation for one paragraph of new text, which on a phone made typing look choppy even
  though the provider batches were identical to VS Code's (~20 tokens per flush). Rows carry the current transcript
  `epoch` (an unstamped row reads as epoch 0 to `messageReducer.applyMessage` and is dropped as stale once any task
  has raised the fence) and a `seq` from the adapter's own counter, so each publish wins over the last for that `ts`.
  With no subscriber — the page not mounted yet, or recreated mid-turn — `publish` returns 0 and the adapter patches
  snapshots instead, so streaming cannot silently stop.
- Parked streams: `subscribeToMcpServers` is live — see **MCP on a phone** below; parked ones stay open and emit
  nothing (the webview keeps its defaults instead of getting an error frame) and log once at registration.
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

## MCP on a phone

The webview's MCP panel works, over two halves that meet at a plain-object port:

- `src/mcp/` (host bundle, no SDK): `types.ts` is the port (`McpPort`), `payload.ts` builds the `McpServers` message the
  page decodes and validates what it sends back, `service.ts` registers every RPC in `proto/cline/mcp.proto`. This half is
  unit-tested with a fake port — no network, no SDK, no device.
- `src/mcp/core-runtime.ts` (core bundle, imports `@cline/core`): an `InMemoryMcpManager` whose client factory is handed the
  app's bridged `fetch`, plus the SDK's locked read-modify-write over the settings file. It is excluded from the package
  typecheck like `core-entry.ts` and covered by `check:sdk-conformance`.

**Config lives in the file every Cline client reads**: `<CLINE_DIR>/data/settings/cline_mcp_settings.json`, i.e.
`/data/data/ai.cline.host/files/.cline/data/settings/cline_mcp_settings.json` (`CLINE_MCP_SETTINGS_PATH` overrides). A
server added on a desktop therefore appears on the phone after the next `probe=mcp`, and one added on the phone
(`AddRemoteServerForm` → `addRemoteMcpServer`) is written in the same shape. Read it with
`adb shell run-as ai.cline.host cat files/.cline/data/settings/cline_mcp_settings.json`.

**A stdio server runs on Termux and dials back to the app.** The app cannot fork a child into Termux's UID and libuv never
runs here, so the process is not spawned *from* the isolate — it is launched with `RUN_COMMAND` and pointed **inward**:
`McpPipeServer.kt` binds a `ServerSocket(0)` on `127.0.0.1` per server, and `exec/pipe.ts` generates the script that dials it
(`exec 3<>/dev/tcp/127.0.0.1/<port>`, token on the first line, then `exec <runtime> <&3 >&3`). Bash's `/dev/tcp` is why the
dial happens in native Termux; a proot guest needs none of it, because `proot-distro login <distro> -- node server.js <&3 >&3`
inherits the connected socket as stdin/stdout. Closing the socket is the kill: EOF exits a well-behaved server. Stderr goes to
`~/.cline/mcp/<server>.log` in Termux's home, because stdout belongs to the protocol. Three things are load-bearing and tested
in `test/pipe-transport.test.ts`: the port comes from the kernel (`ServerSocket(0)` + `localPort`), nothing is honored until the
token line matches (any app can dial another app's loopback port), and the runtime is reached through `exec` so no wrapper is
left holding the socket. `src/mcp/stdio-process.ts` then presents that pipe as the handful of `ChildProcess` members the SDK's
client uses, injected through the launcher seam (`McpStdioLauncher`) added to `sdk/packages/core/src/extensions/mcp/client.ts`.
**Which members those are is load-bearing and unchecked**: `request()` gates every JSON-RPC call on `child.stdin.writable`, so a
handle that omits it fails `initialize` before a byte is written — and the client then respawns for its framed-protocol retry,
which on device looked like two servers dialing in plus an instant *"not connected"* over a healthy socket. `@cline/core` is
external in both bundles, so nothing compares this object to `ChildProcessWithoutNullStreams`;
[`test/mcp-stdio-process.test.ts`](host/test/mcp-stdio-process.test.ts) (fake socket, no SDK needed) is what pins it, including
that `stdin.end()` really closes the socket — `disconnect()` ends stdin and waits 250 ms for a `close` that never comes otherwise.

**On an SSH workspace the channel *is* the pipe.** The dial-in above exists only because Termux and the app are separate
processes that still share a machine; across a network there is nothing to dial back to, so the socket disappears and the
direction inverts. `McpSshPipeServer.kt` opens a JSch `ChannelExec` on the session the workspace already holds and makes it the
server's stdin and stdout. Two JSch details are load-bearing and neither is visible from the call site: `getOutputStream()`
allocates a *new* buffering stream per call, so `NativeSsh.openStdioChannel` fetches it once and holds it, and `flush()` is
what puts bytes on the wire, so it is called after every write. There is no port, no token and no log file — the command is the
loopback script minus its `/dev/tcp` dial and minus its `2>` redirect (`remoteStdioScript`, handed over as one quoted `sh -c`),
and the tail of the channel's stderr (the last 4 000 characters, `StderrTail`) is what says *why it died*, which is the
question the Termux log file exists for. Two behaviours are pinned in `McpSshPipeServerTest.kt`. `open` answers
`{channel: true}` **at once** and opens on a daemon worker, because a channel is a TCP connection plus a key exchange and the
caller is the host thread that carries webview frames; a failure arrives through `closer`, the seam a dial-in that never
connected already uses. And `write` has to answer **non-empty** while the channel is still coming up, and empty once it is
up: the queue in `exec/pipe.ts` buffers against any refusal until the first write lands and reads that first success as
"connected", after which a refusal is fatal. Backwards is the silent failure — a write answered with `""` before the channel
exists marks the pipe live and hands the SDK an `initialize` that went nowhere, with nothing on either side of the wall to
say so. The wording is the loopback server's, kept so a failure reads the same on either transport, and pinned for that
reason rather than because anything branches on it. Which side of the wall a server belongs on is **told, not guessed**: the
engine writes
`__clinePaths.stdioTransport` (`"ssh"` | `"loopback"`) and `boot.js` reads it, so the two halves cannot disagree about which
machine a server is on. The channel itself is not covered by any of this — see the scope note under *Three things this does not
do yet*.

**What was ruled out first, and why it stayed ruled out.** *Redirecting stdio through files* cannot work: `RUN_COMMAND` returns
output only when the command exits, inside a Binder bundle capped at 96 KiB (`TERMUX_MAX_OUTPUT_BYTES`), there is no fd on our
side of the intent to redirect, and a regular-file stdin gives EOF immediately — the MCP transport closes and appending later
does not revive it. A FIFO would fix the EOF semantics but cannot be shared: Termux's `$HOME`/`$TMPDIR` belong to another UID
under 0700 and sdcardfs/FUSE has no FIFO support. *An SSH execution target* (`RemoteEnvironmentService` +
`backendMode: "remote"`, proven by `apps/examples/desktop-app/scripts/verify-ssh-poc.ts`) still genuinely works and is still
declined for the same reason — connecting uploads a helper binary into `~/.cline/remote` on someone else's machine.

http(s) servers are unchanged: `sse` and `streamableHttp` go through the same HTTP bridge as provider traffic, where a response
accepted as `text/event-stream` is marked `"stream": true` so Kotlin reads with a long but **finite** read timeout (an idle SSE channel between
server-initiated messages is normal, and the 180 s default was killing it — but leaving it unbounded let a half-open provider socket park a turn
forever, so the stream idle bound sits well above 180 s and still expires), capped at 4 concurrent (`HTTP_MAX_STREAMS`) because
each parks a thread while idle. Someone who would rather keep a server on a laptop can still wrap it there — `npx -y supergateway
--stdio "npx -y <server>" --outputTransport streamableHttp --port 9321` — and reach it as `http://10.0.2.2:9321/mcp` from an
emulator, or over USB with `adb reverse tcp:9321 tcp:9321` then `http://127.0.0.1:9321/mcp`.

> **Connection lifecycle** (Phase 0 of [`docs/background-execution.md`](docs/background-execution.md), now done): remote servers
> connect at boot; **stdio bridges are deliberately not started then** — each one costs a Termux launch, and most conversations
> never touch MCP. They come up when something asks for them: opening an MCP screen (`getLatestMcpServers` → `wakeForUi`, so the
> rows report what a server can do instead of sitting on "not connected") or sending a message (`verifyBeforeTurn`, capped at 5 s,
> with a 60 s backoff per server that failed). Both mark the runtime busy, and the sweep then closes a bridge that has carried
> nothing for **five minutes** provided nothing has used MCP for **45 s** — so the next message of one conversation reuses it,
> and an abandoned one does not hold a process (and, inside a distro, a mount) for the rest of the battery. Five minutes rather
> than one because this sweep is the *only* teardown: nothing closes bridges when the app leaves the foreground — a turn keeps
> running minimized (`ClineForegroundService`), and cutting its sockets to save battery would just fail the request — while
> reading the panel produces no activity at all, so at 60 s the sweep closed a bridge in front of the user reading its row. An
> entry that is expensive to start sets `"persistent": true` in the settings file to sit out the sweep.

**The MCP screen on a phone is `MarketplaceView`, not `McpConfigurationView`**: `navigateToMcp()` sets `showMarketplace`
(`apps/vscode/webview-ui/src/context/ExtensionStateContext.tsx:182`), so the phone gets the redesigned screen — including its
catalog browser. That browser is served here now (`host/src/mcp/marketplace.ts`, registered next to `McpService` in
`javet-entry.ts`): reading the catalog is one HTTPS GET through the app's bridge, and installing an entry is a settings-file
write this host already performs, so **MCP entries browse, install, toggle, and uninstall on device**. **Skills do too** — but
not the way desktop does it. Desktop runs `npx -y skills-cli add … -g`, which needs npm and lands in a prefix a Termux turn would
never read back; a catalog skill is markdown in a GitHub repository, so `host/src/mcp/skills.ts` asks
`git/trees/HEAD?recursive=1` for the layout (one call, and it carries every blob's size, so the byte budget is settled before
anything downloads) and pulls the files by raw path **at that commit sha** into `<CLINE_DIR>/skills/<name>/` — a directory
Cline's skill loader reads on every host, app-private so this process may write it directly (the workspace belongs to the
execution target's UID), and global so changing workspaces keeps what was installed. Nothing is executed, which matters because
a skill is somebody else's text. The panel lists **both** app-global directories the loader searches — that one and
`$HOME/.agents/skills`, which boot.js points into app storage — with `<CLINE_DIR>/skills` first, so an install lands there and a
switch acts on the copy that would win; workspace skill directories stay out because reading them means a transport round trip
per panel open (`defaultSkillRoots`). Because installs only ever land in the first root, a name that already exists in the second
one — a skill the user wrote by hand or synced from a desktop — is **refused**: once before any download, and again once the tree
names the destination, since a deep link can pick a directory the row's own names never mention. Installing there would load ahead
of their file and leave it with no row to switch off; its row's trash button is the way through. A copy this host put in the first
root is not that file: re-installing replaces it wholesale, so what the new version deleted does not linger. Rows then act on
**their own `path`** instead of a name lookup, which is what lets two same-named copies in different roots switch and delete
independently. That path is the `SKILL.md` file the lister read rather than its directory, so `claimedSkillDirectory` normalizes it
through the `SKILL_FILE` constant — getting that wrong reads as every row answering "no skill named …", which is exactly what a
device run caught after unit tests passed. A path outside the managed roots, or one naming a root itself, is refused outright rather
than falling back to the name, because this module is the only place the host deletes files. The Installed tab's switch rewrites the skill's own **top-level** `disabled:` frontmatter —
the flag the loader reads, so it takes effect on the next turn with no reload — following core's
`updateSkillMarkdownEnabledState` (an author's `enabled: true` stays; an indented `metadata.disabled` is not this switch) while
keeping the comments and line endings a YAML re-serialization would lose, and its trash removes the directory. An install holds one
attempt at a time per skill and races a 90 s deadline built on the global `setTimeout`, because the bridge's own read timeout is
per request rather than per skill. A **plugin** stays
refused: it clones a repository into `~/.cline` and brings a process model this runtime does not run. Hence three consistent
edges: the host's catalog carries **`mcp` and `skill` rows** and drops plugins, a plugin mutation throws a sentence saying what
to do instead, and `MarketplaceView`'s `standaloneHost` gate hides only the Plugins tab (opening the phone on MCP, since that is
the screen it is reached from). Install args are
parsed by `parseMarketplaceMcpInstall`, which mirrors `@cline/core`'s `parseMcpInstallArgs` rather than importing it — `@cline/*`
is external in this bundle, and an RPC service file that pulled the SDK in would fail on device while typechecking on a laptop.

**What installing a marketplace row does on a phone, measured 2026-11-22.** The catalog arrives over the app's HTTP bridge
(187 rows published: 149 `mcp`, 38 `skill`), an install lands in the shared `cline_mcp_settings.json` in the shape desktop reads,
the card shows up under **Installed** with its live status, and both switches work — disable drops its tools, re-enable brings
them back, and uninstall (the card's *Delete Server* or the RPC) removes it from the file. A stdio row installed this way is a
working server: pointed at a command the workspace actually has, it reached *connected* with its six tools listed. **Whether a
row can run depends on what the workspace target carries**, and two thirds of the catalog cannot run on a phone as shipped:

- **Rows that need sign-in have no path here.** A remote server answering 401 reports core's sentence — `MCP server "x" requires
  OAuth authorization. Run authorizeMcpServerOAuth for this server.` — and that is `@cline/core`'s SDK function
  (`sdk/packages/core/src/extensions/mcp/oauth.ts`), not an RPC: nothing on Android calls it, because MCP OAuth is out of scope
  (see the scope note above). The row installs, retries fail the same way forever, and the instruction cannot be followed. Treat
  "needs sign-in" as a platform gap to fix in one place — a status flag from core that the page can render honestly — rather than
  rewriting core's prose here by string match.
- **Rows that need a package runner have no runtime.** Stock Termux ships no `node`/`npm`/`npx`, and an Alpine guest has only what
  was installed into it, so the catalog's 37 `npx` rows and 8 `uvx` rows start and die at once with
  `MCP process exited for "x" (code=null, signal=null)` — which never says *command not found*. Improving that means distinguishing
  a missing executable from a crashing server before the message is written, not matching on it afterwards.

Adding a server by hand is one button — **Add MCP Server** — whose transport radios cover a URL (streamable HTTP / SSE) and,
on this platform only, **Local process (stdio)**: command, args, and `KEY=value;…` env, written through
`McpService/addLocalMcpServer` into the same `cline_mcp_settings.json` shape desktop and CLI read. There is no **Edit
Configuration** button on a phone: it existed to open that file in an editor, which this host has no way to do (the RPC answers
with the path plus an adb hint), and every field the file can hold now has either a form control or a marketplace row. Desktop
keeps it. The parity test listing a method as unavailable does **not** make it unreachable; the webview still calls it unless a
gate like `standaloneHost` says otherwise.

**Tools reach the model through the per-turn config**, not create options: `createMcpTools` output is cached by the runtime
and appended as `config.extraTools` at turn start, because `buildConfig()` runs synchronously inside `startTask` and cannot
wait on a `tools/list` round trip mid-message. A server that connects after boot therefore contributes to the next message
without a restart. Names come out namespaced (`<server>__<tool>`), which is why `normalizeServerName` rejects a name
containing `__`.

Two things that sentence hides, both found by running it on a device rather than reading it:

- **`config.disableMcpSettingsTools: true`.** The SDK also loads MCP servers from the same file when a session starts, through a
  client factory built *without* a fetch. From this runtime that connect can never open a socket, so every turn waited out the
  server's timeout first — measured as `MCP request to "loopback" (connect) timed out after 30s`, thirty seconds before the
  first model request, and then ran with no MCP tools at all. With one client per device there is nothing left for it to load,
  so `buildTurnConfig` turns it off; the first request now leaves ~2 s after the task instead of ~31 s.
- **The first turn waits for boot's connects.** Because `extraTools()` is read synchronously, a task started in the second after
  launch built its session from a cache the boot connect had not filled yet, and the model reported — accurately — that no MCP
  tools existed. `McpRuntime.waitForInitialConnect(cap)` resolves once per process when nothing is connecting any more, and the
  adapter awaits it before the config is read (`beforeStart`). The cap is 2.5 s and a reachable server settles inside it; later
  turns return immediately, so an unreachable server costs one capped pause instead of slowing every message.

**An untyped URL entry means SSE.** `config-loader.ts` resolves `value.type ?? transportType ?? "sse"`, and VS Code and the CLI
read this same file — so defaulting to streamable HTTP here would show one transport in the panel while connecting with another.
`transportOf` follows the SDK's rule, and a test pins it.

### Verified against a real server, on a device: streamable HTTP

`scripts/mcp-loopback-server.ts` is a dependency-free MCP fixture that speaks JSON-RPC by hand — deliberately not the SDK, so a
bug in it cannot hide behind a matching bug in our client. Every request prints (credentials masked), which is how you see that
traffic came from the phone. It serves both remote transports at once, and has its own test suite
(`test/mcp-loopback-server.test.ts`) — a fixture that lies wastes an emulator session:

```bash
cd android/host && CLINE_LOOPBACK_MARKER=EMBER-7391 bun scripts/mcp-loopback-server.ts --port 9321 --keepalive-ms 5000
adb reverse tcp:9321 tcp:9321                      # emulator alone can use http://10.0.2.2:9321 instead
# streamable HTTP: {"mcpServers":{"loopback":{"type":"streamableHttp","url":"http://127.0.0.1:9321/mcp"}}}
# legacy SSE:      {"mcpServers":{"loopback":{"type":"sse","url":"http://127.0.0.1:9321/sse"}}} — see the next section
adb shell "am start -n ai.cline.host/.MainActivity --es cline_host_probe mcp"
adb shell "am start -n ai.cline.host/.MainActivity --es cline_host_probe 'task:Call loopback__loopback_marker once and reply with its text'"
adb shell am start -n ai.cline.host/.MainActivity --es cline_host_probe approve
```

Confirmed on `emulator-5554` (API 35, x86_64): `initialize` → `notifications/initialized` → `tools/list` arriving over
`Dalvik/2.1.0` with the configured header intact; the panel reaching `state:"connected"`, `toolCount:2`; the model asking
`use_mcp_server`; and after approval a `tools/call` whose reply — `LOOPBACK_OK marker=EMBER-7391`, a value the model could not
have invented — lands in the transcript. Both cold (launch, then task immediately) and warm turns work.

It also caught the bug that section above would otherwise conceal: the HTTP bridge read `.url` off the fetch input, but the MCP
SDK passes a **`URL` instance**, which carries `href`. Every remote connect therefore failed as
`MalformedURLException: no protocol:` — an empty URL with nothing pointing back at the cause. Provider traffic had always passed
a string, which is why no amount of provider testing surfaced it.

### Legacy SSE on the same device

SSE inverts the shape of the connection — the GET *is* the channel, it stays open for the whole session, and POSTs carry no reply
body — so it puts a different demand on the bridge than a request that answers and closes. Nothing in the app changed for it:
`Accept: text/event-stream` already selects long-lived mode (a long but finite read timeout, one parked thread per session, cap of four). Which is
precisely why it was worth running rather than assuming. Point the same fixture at `{"type":"sse","url":"http://127.0.0.1:9321/sse"}`:

- **Handshake.** `GET /sse` logged by the app as a long-lived stream → 200 → `event: endpoint`; then `initialize`,
  `notifications/initialized` and `tools/list` as POSTs, each answered `202` with an empty body and its reply arriving on the stream.
- **Headers** reach both the stream request and every POST (`x-cline-probe=ember-8102` on all of them), over `Dalvik/2.1.0`.
- **An idle channel survives.** 32 keep-alive comment frames across ~90 s with no close, and a tool call afterwards still returned
  its marker. The `--keepalive-ms` flag exists for exactly this question; the transport itself goes quiet by design.
- **An untyped entry means SSE** — `{"url":"…/sse"}` with no `type` reported `transport:"sse"` and connected, which is the
  cross-client rule above confirmed against a live server rather than a unit test.
- **Death and recovery.** Kill the server: the client retries every few seconds, each attempt failing `IOException: unexpected end
  of stream`. Restart it: it reconnects on its own and the next call returned the *new* marker (`EMBER-9007`) with no app restart.

Two details there matter to anyone writing another SSE server for this client:

- **A reconnect does not re-run `initialize`.** The transport replays only the endpoint handshake, so the JSON-RPC session
  continues across the new HTTP stream. A server that insists on a fresh `initialize` per connection will look broken from here.
- **`state:"connected"` means "the last connect succeeded", not "the channel is live."** With the fixture dead the panel still read
  connected and listed both tools, because `McpManager.connectState` sets status around `client.connect()` and nothing in the core
  observes a transport closing — `manager.ts` has no close handler, and it early-returns when status already reads `connected`, so an
  explicit reconnect is a no-op. That is core behaviour shared with VS Code and the CLI, not something Android adds, and the failure
  itself lands honestly: a call on a dead channel errors immediately instead of hanging, and the model says so — *"The tool returned
  no marker text — it failed with `IOException…` (want me to retry it?)"*. Making the panel live would mean hooking
  `client.setOnClose` in the core and deciding what to display during the few seconds eventsource spends retrying a server that is
  about to come back; that is an SDK decision, not a patch to slip in here.

Three things this does not do yet, each stated where the user would otherwise guess:

- **stdio on an SSH workspace has never met a device.** Both routes are built and unit-tested on this side of the wall — Termux dials a loopback socket, a remote workspace gets an exec channel — but nothing here can reach the far side: that bytes written to a channel's output stream reach the process, that `flush()` is what puts them on the wire, and that closing the channel kills the server. Those are JSch's contract and sshd's behaviour, and the first device run is what will say whether they hold. What *is* known is that the plumbing around the channel behaves: a pipe is registered before its channel opens, a channel that never comes up is reported through the close rather than thrown, and a stale worker cannot drop the pipe that replaced it.
- **OAuth sign-in** (`authenticateMcpServer`) throws a sentence instead of failing silently: the redirect needs a local
  listener to receive the code, and this runtime cannot serve a socket. Put an access token in the server's `headers` and it
  works today.
- **Per-tool auto-approve** persists to the settings file (so VS Code and the CLI honour it), but on Android every MCP tool
  call still asks: policies are set when the core is created, not per turn, and MCP tools appear after that point.

`openMcpSettings` has no editor to open on a phone, so it answers with the file path and the `adb run-as` command rather
than doing nothing. `cline_host_probe mcp` logs what the panel would show — transport, state and tool count per server,
never a header value — plus `agentToolNames`, the list a turn would actually receive from `extraTools()`. The two are built by
different calls, so when a model claims it has no MCP tools while the panel shows two, that field says which side is wrong.

## Javet entry point (`startHost`)

`src/javet-entry.ts` is the only module Kotlin evaluates. It composes the transport over a
`NativeBridge`, builds a `TermuxRunCommandBackend` from the injected shell, attaches the SDK agent
when a core factory is supplied, and returns `{ receive, agentAttached, dispose }`. Everything at
that boundary is a string or a plain object — Javet marshals those cheaply, while class instances and
promises across the V8 &lt;-&gt; JVM edge are a source of subtle breakage.

`esbuild.mjs` bundles it to `dist/cline-host.cjs`: CommonJS (what Javet's Node runtime loads most reliably on
Android), `target: node20`, and the SDK packages marked external so this package never has to install the
SDK's dependency tree to build or test. The same script also produces the **optional** `dist/cline-core.cjs` —
`src/core-entry.ts` bundled *with* `@cline/core` (see "Building the APK" for the one-time link) — which is what
turns task RPCs from a clear error into real sessions; with no bundle in the APK, `boot.js` passes
`newCore: undefined` and everything else behaves identically.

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
- **`ts` decides order as well as identity, so a row must be minted before anything that follows it.**
  `messageReducer.applyMessage` appends any unseen `ts` and never re-sorts within an epoch: whichever
  row reaches the webview first keeps the higher slot. That is why both `startTask` (prompt) and
  `sendInput` (follow-up) publish their user row *before* handing the text to the runtime — streaming
  mints ids as it goes, and display messages only land at `iteration_end`, so a user message left to the
  projection always arrives after its own answer and renders above it, permanently. Each of those rows is
  registered for `adoptTs` so the projected copy takes the same id instead of adding a second bubble.

## Reviewing an edit: inline diffs, readable paths, opening the file

Three things decide whether an approval card can actually be decided on a phone. All three were missing at once, and
none of them needed new webview code — the reused page already had the renderer, the field, and the tap handler.

- **Inline diffs are on by default** (`backgroundEditEnabled: true`, `rpc/host-state.ts`). `ChatRow.tsx` renders
  `DiffEditRow` when that flag plus `tool.path` plus `tool.diff || tool.content` hold; the host already sent the patch,
  so the only thing between a SEARCH/REPLACE blob and a diff view was a seed value. Defaulting it on is safe because
  nothing *executes* on it — no tool policy, no approval rule, no `@cline/core` path — unlike the auto-approval
  defaults, which stay ask-first. `test/inline-diff-defaults.test.ts` pins that: it greps the SDK's tool layer for the
  flag (if the SDK ever consumes it, this default becomes a permission and has to be re-argued), pins the webview's gate
  expression, and asserts the rows we send satisfy the rest of that gate — a flag on and a row without `path`/`content`
  still renders the plain accordion, which no amount of state assertions would catch. It remains in
  `PERSISTED_STATE_KEYS`, so turning it off survives a restart.
- **Paths are shown relative to the workspace** (`agent/display-path.ts`, the port of the desktop's `toDisplayPath`). A
  Termux absolute path spends its first 45 characters on `/data/data/com.termux/files/home/` before any real name, and
  repeats that prefix on every row. Two asymmetries are load-bearing: a file *outside* the workspace stays absolute (one
  that is not in the project must not be shown as if it were), and a read row keeps an **absolute** `content` while its
  displayed `path` shrinks — its card opens the file through `FileService/openFile` with `content`, never with `path`.
  The mapping happens inside `toolRowPayload`, so approval cards and transcript rows get it from the same place (they
  share `buildToolRow`); that is why `cwd` threads through `ProjectOptions` and `AskCoordinatorDeps` instead of being
  applied at each call site.
- **Tapping a filename opens it.** `FileService/openFile` and `openFileRelativePath` (`rpc/services/file-service.ts`)
  resolve against `primaryWorkspaceRoot` — the same value the rows were shortened against, which is why both sides read
  it out of `HostStateStore` rather than each holding a copy — and the wiring then streams the bytes off the execution
  target into one copy in the app's private storage: over a loopback slot whose body lands on disk for a Termux or
  distro workspace, over a streaming sftp fetch for a remote one. Closing the Kotlin bridge's attachment session raises
  `ACTION_VIEW` through a `FileProvider` content URI, so Android raises the default app for that type — a PDF in the
  PDF app, an image in the photo app. The bytes go to disk as they arrive, so no whole file ever waits in memory and no
  ceiling stands between a tap and a viewer; an image tap rides the same session with the data URL's own base64 cut
  into chunks and pushed in. Nothing about the workspace's location survives the transfer, so an SSH server's file and
  a distro's guest path open the same way, and no Termux setup gate stands between a tap and a viewer. A relative path
  that walks out of the workspace is refused: the row that displayed it claimed the file belonged to the project, and
  fetching bytes for a path outside it would be laundering that claim. Absolute paths are taken as given, because a
  read card legitimately points at a home-directory `AGENTS.md` and the desktop opens those from the same RPC.

`test/tool-row-parity.test.ts` guards the mapping all of this rides on: it parses the desktop's `sdkToolToClineSayTool`
and fails unless every tool it maps is mapped here too, to a kind that same branch can produce. The mapping cannot be
shared — `@cline/*` is external in the host bundle — and when it drifted once, four tools fell through to the edit label
and rendered an empty card on the screen the user was deciding from.

## SDK event envelopes

`ClineCore.subscribe()` emits `{ type, payload }` envelopes with eight variants
(`sdk/packages/core/src/types/events.ts`). `toHostEvent()` maps the three the host acts on
(`chunk`, `status`, `ended`) into host vocabulary and returns `undefined` for the rest
(`agent_event`, `hook`, `session_snapshot`, `pending_prompts`, `pending_prompt_submitted`,
`team_progress`). Unmapped envelopes still refresh the transcript — they carry nothing to switch
on, which is a normal outcome rather than an error.

Host subscribers receive mapped events only. Forwarding raw envelopes was the original code (behind
a cast that hid it), and every host-side `switch` would have missed them silently.

## One session per conversation: sessions are interactive

`startTask` passes `interactive: true`. That flag is the difference between a chat and a one-shot run,
and getting it wrong made the composer look dead:

- A **non-interactive** session ends with its turn. `local-runtime-host.finalizeSingleRun()` shuts it
  down and `sessions.delete()`s it, so the next message — which the webview sends as
  `TaskService.askResponse` → `core.send` — fails in `getSessionOrThrow` with `SessionNotFoundError`.
  The RPC rejects, the webview only rolls its optimistic bubble back, and nothing is said: typing a
  second message appeared to do nothing at all.
- An **interactive** session goes `running` → `idle` per turn (`completeInteractiveTurn` →
  `markTurnIdle`) and stays alive until the host stops it. So there is no `ended` between turns: the
  turn boundary the footer needs comes from the `status` envelope, which the adapter maps
  `idle` → `completed`, `running`/`starting` → `streaming` — never over an `awaiting_approval` /
  `awaiting_followup` phase, or a status flip would steal the pending prompt's buttons.
- Because interactive sessions outlive their turn, `startTask` stops the previous session first (and
  unsubscribes while doing it, since `stop` emits `ended` and that refresh would read the old
  conversation back into the new one).

`core.start()` resolves only when the *first* turn ends, so `TaskService.sessionId` lags reality by a
whole reply. The adapter adopts the id from the first session event and exposes it as
`currentSessionId()`, which is what `askResponse`/`cancelTask`/`clearTask` route through — otherwise a
message typed during or right after the first reply hits the "no active session" guard. A message sent
while the agent is still working is queued by the runtime and drained when that turn ends, matching
desktop.

**`core.send()` has the same shape as `start()`:** for an idle interactive session, `runTurn` awaits
`completeInteractiveTurn` before resolving, so a follow-up's whole turn — boundary envelope included —
runs inside that promise. Anything that stamps the footer must do it *before* awaiting, not after:
`askResponse` used to call `tracker.turnStarted()` on the far side of the await, which stamped
`streaming` over the `completed` the turn had just reported, and nothing flipped it back — Thinking… +
Cancel under a reply that finished minutes ago. The adapter keeps `turnInFlight` (owed a boundary; cleared
by `status: idle` / `ended`) so `sendInput` can tell "the reply is over" from "queued into a turn still
running" and close the phase only in the first case.

### New Task over an unanswered ask

An unanswered approval/question blocks the agent loop, and stopping that session does not finish until the
prompt settles — while `startTask` stops it first, after `newTask` had already bumped the fence. That was a
blank chat with no request in flight and no error to act on. So `newTask` settles the prompt
(`interactions.cancelPending`) and drops its rows before starting, and `startTask` gives the stop a bounded
wait (`stopPreviousSessionMs`, 5 s) rather than blocking forever.

Two things measured on device, which constrain any further work here:

- **Denying a prompt once does not end the abandoned turn.** The loop takes the denial as a tool result and asks
  again (~100 ms later), parking the stop on the new prompt. Settling it *repeatedly* while waiting makes that
  session tear down fast — and then `core.start()` throws `Cannot read properties of undefined (reading
  'pending')`, because a new session is being created while the runtime is still tearing the old one down. That
  turned a stuck card into a failed task, so it was reverted (`61d0f79`); do not re-add the retry loop without
  addressing the start/stop race first.
- **A stopped session keeps producing events**, and because the new session's id is unknown until its first
  envelope, the adapter adopted the dying one and republished its transcript into the fresh epoch (stale rows,
  plus a footer that flipped back to Thinking under a task that had already answered). `abandonedSessionId`
  drops those envelopes. **Residual:** rows from the replaced conversation can still surface ~20 s later in the
  same session (`text`/`command`/`error`, minted consecutively by one refresh) — the leak has a second source
  not yet identified, and it is cosmetic: the new task answers correctly. Fixing it needs approval prompts to
  carry their session id, or the SDK to serialise stop-then-start.

## Choosing where the work happens: Termux, a distro, or a remote host

The user picks an execution workspace on first launch, and the choice is remembered. Three kinds are supported, all
of them "one POSIX shell that may not be the one `com.termux.RUN_COMMAND` hands us":

| Kind | Where commands run | How it is reached |
| --- | --- | --- |
| `termux` | Termux on the phone | the raw shell channel |
| `termux-proot` | a proot-distro guest (Ubuntu, Debian, Arch…) | `proot-distro login <distro> [--user u] -- sh -c '<script>'` |
| `ssh` | another machine | `ssh -o BatchMode=yes -T <host> 'sh -c "<script>"'`, run *inside Termux* |

**The composition above the channel never changes.** `TermuxRunCommandBackend` builds POSIX scripts and parses their
framed output; a transport only changes how that script is delivered, which is why reads, writes and search work in a
distro or over SSH without touching the backend. `exec/target-transport.ts` owns the wrapping, and
`createTargetChannel()` wraps a `ShellChannel`. A `termux` transport returns the channel untouched, so the common case
keeps exactly the call path it had before this existed.

### The picker lists what actually exists

**Every launch goes through it.** `MainActivity` used to boot straight into the stored workspace and show this screen only
when nothing had ever been chosen, which made an unusable workspace a silent trap: uninstall Termux and the app still
opened into the Termux workspace, with every command failing and nothing on screen to explain. `WorkspaceLaunch.decide` now
answers the question at create time — ask, unless this instance exists because the picker just answered (the `recreate()`
that rebuilds the engine around a new choice) or because a session running in *this process* is being recreated by a
configuration change Android does not deliver in place. A restore after the process was killed asks again: nothing is
running any more, and the workspace may have gone away in the meantime. Covered by `WorkspaceLaunchTest`, which is the
first time this rule could be tested without a device.

A picker closed without an answer asks again rather than leaving a chat with no host behind it (once only, so a screen that
cannot stay open does not loop) — unless a session is already running, in which case Back out of the picker returns to that
turn. For automation there is one debug-only escape hatch, `am start -n ai.cline.host/.MainActivity --ez
cline_skip_workspace_picker true` (`--es cline_skip_workspace_picker 1` works too), because a cold-started
`--es cline_host_probe` has no finger to tap with; it is gated on `FLAG_DEBUGGABLE` and on readiness, so a shipped build — or
a workspace whose Termux is gone — always asks.

`WorkspaceSelectorActivity` ("Where do you want to work?") offers two groups: **Remote machine over SSH** first, because it
installs nothing, and **On this phone** — Termux, with the distros `proot-distro list -q` reports as choices inside it. Neither
is a free-text form: rows come from what is really there, read at `onResume` through Termux or from `SshConnectionStore`, so a
name that cannot work is not selectable. Each option is a tile (`ScreenUi.tileBackground`) — kind glyph, name, one line of
substance, status mark on the right — and there is no radio button: the tile is the tap target, and a greyed one must stay
tappable so it can open its own explanation. The action that changes a group rides on its header (`ScreenUi.headerAction`:
*+ Add* / *Manage* for SSH; *+ Manage Linux distros* under the distro rows) instead of a full-height button per group, which is
both clearer about what the next tap is when nothing is saved and shorter — two 48dp buttons were part of why this screen ran off
the bottom. They open `DistroManagerActivity` and `SshConnectionsActivity`. Both are `exported="false"` (they install packages
and rewrite saved connections); the picker stays exported because starting it from a shell is the documented way to recover a
device whose stored workspace has gone bad.

The chosen workspace carries a **Current** pill on its own row rather than a sentence above the list saying which one is in use,
and the confirm action sits in a sticky footer with a one-line destination summary (`Alpine · /root/code`): the folder row scrolls
away behind chips and distro rows, and committing a path you cannot currently see is not a decision worth asking for.

### Installing a distro cannot start from a stray tap

`DistroManagerActivity` used to open with `ubuntu:24.04` already in the image field and a copy button under it — one tap on entry
handed over the largest download on the list, on a metered connection. That state is no longer representable: offered images are
tiles (`DistroInstallModel.SUGGESTIONS`, smallest first so the cheap option is under the thumb), and `commandFor` answers `null`
until an image is both present and valid, so **there is no preview or copy control to tap before something is chosen**. Choosing a
tile fills the hidden field, reveals the panel, and shows the exact line — the same string `copyInstall()` puts on the clipboard,
because a preview of something else is decoration. Invalid input shows `problem()` in the panel in red with the copy button dimmed
rather than refusing silently; quoting, the image/name regexes and both messages live in `DistroInstallModel` where
`DistroInstallModelTest` can reach them, since they decide what reaches a shell.

*Use another image* reveals the two fields behind the tiles (a private registry, a rootfs URL, another tag — suggestions, not a
whitelist) and scrolls to **the fields**, not to the preview: whoever tapped it came to type. Only typing then reveals the preview,
which is when it becomes the news. Neither direction takes focus, so no keyboard lands on a list someone is still reading.

### Searching Docker Hub covers the rest of the catalogue

Four tiles cannot name every image `proot-distro install` accepts, so the screen asks the tool's own discovery command:
`proot-distro search --quiet --limit 20 -- <term>`. It only reads, which is why it runs through Cline like `list -q` does while
installing still goes out as a copied command. A result is chosen through the same `choose()` as a curated tile — one path to the
preview, one path to the clipboard.

- **`--quiet` because it is the only parseable output.** The human-readable form is a column table whose description column
  truncates with an ellipsis and which stops being a table at all on a terminal too narrow for its columns; `-q` prints exactly one
  repository name per line and drops the trailing info line. The cost is that no description comes back, so the tile says where the
  name came from instead of inventing one.
- **Submit-driven, never per keystroke.** Termux answers one `RUN_COMMAND` at a time and each costs a round trip before it does
  anything, so searching on every character would queue behind the distro listing and behind whatever the agent is running mid-turn.
  The keyboard's search action and the *Search* button are the trigger, and repeating the term already on screen does not ask again.
- **The three answers are different states.** `DistroSearchModel.classify` returns found / no-matches / failed rather than a list
  plus a boolean: nothing-found is an answer about a typo, not an error, while a failure keeps the tool's own stderr next to "needs a
  network connection". A missing proot-distro is recognised from **exit 127** — bash's "command not found" — rather than by matching
  wording that changes between releases, and its message names `pkg install -y proot-distro`.
- **Results are untrusted input.** They arrive from a network service and later become the argument of an install command, so
  `parse()` keeps only lines that pass `DistroInstallModel.IMAGE` and drops anything with a space (which also removes stray info
  lines like "Showing 3 of 291103 matches."). Quoting, the parser and every message are pinned by `DistroSearchModelTest`.
- **Operating systems first, the rest one tap away.** Searching `rust` returned twenty application images and no distro, because
  Hub ranks by popularity — and Hub cannot be asked to filter: its search has no operating-system facet, `search` exposes only
  `--limit` and `--quiet`, and every container image reports `os=linux`, nginx included. So `looksLikeDistribution()` compares the
  name against what the tool itself vouches for: the **RECOMMENDED IMAGES** list that closes `proot-distro install --help` (read off
  5.10.3 on a device) and the fifteen aliases proot-distro 4.x shipped rootfs tarballs for, plus the official base images of
  distributions people search for by name. **Matching is exact, per repository — never by namespace**, because that was measured:
  `suse` answers with `opensuse/portus`, `opensuse/clair` and `opensuse/python`, `gentoo` with `gentoo/portage`, `rockylinux` with
  `rockylinux/rocky-toolbox`, and `alpine` with helm, git and socat. A distribution's Docker organisation ships its tooling next to
  its root filesystems, so "under the opensuse org" says nothing; every image the tool recommends is spelled out in full anyway
  (`opensuse/leap`, `gentoo/stage3`, `archlinux/archlinux`). Whatever does not match moves under *Show N more images* rather than
  disappearing: the classification is a guess made from a repository name, and hiding the image someone came for is worse than a
  longer scroll. When nothing matches, the note explains what Hub actually did — searching `suse` finds twenty personal repos named
  `someone/suse`, and `void` finds none of Void's images because they live on ghcr.io — and says to search the **publisher's** name.

What searching cannot know goes behind the group's info glyph rather than into a paragraph: Hub does not say which CPU architectures
an image was built for, nor whether it holds a usable root filesystem — both surface when the download runs, and learning that after
400 MB charges someone twice.

### How loud each Termux problem is

The picker is the first screen a fresh device sees, and on that device Termux is simply not there. Saying so in a red card pushed the SSH rows — the workspaces that actually work with no Termux at all — off the screen, so the reporting is tiered by whether the phone itself can do anything about it:

| State | What is always on screen | What the one tap opens |
| --- | --- | --- |
| Termux absent (no `com.termux` package at all) | one link under the phone group: *Tip: Install Termux to work directly on your phone*, rows greyed with no per-row hint, **no chip** | — |
| Termux installed but too old to declare `RUN_COMMAND` (the Google Play build) | a red chip: **This Termux is too old for Cline** | the sheet that says why there is nothing to grant, names the build actually on the phone (*On this phone: 0.65-play, updated 19 Nov, 15:49*), and offers *Uninstall this Termux* → *Install Termux from its releases*; no tip, since something called Termux is plainly installed |
| Termux installed and refusing — no grant, `allow-external-apps` off, never opened | a red chip naming it in one line (*Termux permission not granted*, *Open Termux once to finish setup*, …) | the full sentence plus the buttons that fix it (grant, permission settings, open Termux, paste the command); for `allow-external-apps` the sheet also shows the exact line before it is copied |
| An optional package one group needs (`proot-distro`) | a muted chip: *proot-distro is not installed* | why that group is grey, its `pkg install -y proot-distro` line, and *Copy the command and open Termux* |
| Saved SSH servers that rejected this phone's key | one counted muted chip (*2 servers reject this phone's key*) plus an alert glyph on each affected row | which destinations refused, and both ways to authorize the key |
| Grant answered without a dialog because Android remembered "Don't allow" | one status line naming that, plus the settings route | — |

**The tiering lives in `PickerStatus`, not in the view.** It maps `(blocker, checking, environment, broken hosts)` to a list of `PickerIssue` — chip line, sheet title, sheet body, command, fixes, tone — and `PickerStatusTest` pins it, including the two states that must produce nothing at all (a probe still in flight, and Termux absent). Those rules used to be decided inside `renderRequirements` while building Views, which meant an emulator was the only way to check a change to them.

Only the *explanation* moved behind the tap; the fact never does. A blocker's one-line chip stays on screen for as long as the blocker does, and **tapping a greyed row opens the same sheet its chip does** (`openDetailFor`, keyed on `termux:` / `ssh-key:`), so no disabled control is silent. That is the trade stated plainly: details behind a tap are details someone may not tap, and pairing every dead end with its own way out is what keeps it from becoming a way of hiding bugs.

Two booleans decide it: `termuxAbsent` (`NOT_INSTALLED`) keeps the screen quiet, `termuxWrongBuild` (`PERMISSION_UNAVAILABLE`) makes it loud. They were one boolean until it mattered which was true — "nothing declares this permission" reads identically from Android's side whether or not Termux is installed, but a user staring at a Termux icon needs to be told *that install* is the problem, and the permission-settings page is a dead end in that state (the permission is not on it and cannot be), so its button is the release page instead of `OPEN_PERMISSION_SETTINGS`.

**Quiet means the row as well as the chip.** `phoneBlockGlyph` returns nothing when Termux is absent: red on a tile says *this phone is refusing you*, which is the wrong sentence on the first screen of a device where nobody has decided to want Termux yet — the accent-coloured tip under the group carries it, with the install route. Every other blocker keeps its glyph at full strength even though the tile's text column is dimmed (`DISABLED_TEXT_ALPHA`), because the tile is never Android-disabled: it must keep receiving taps so a dead end can open its own sheet. A dimmed alert would say nothing; a full-strength one inside a plain border says *there is a reason here*.

**The accessibility label is the row's sentence, not its parts.** Each tile sets one `contentDescription` — name, subtitle, `current workspace` when it is the one in use, `not available` when it cannot be used — so TalkBack speaks the fact a sighted glance takes in at once instead of stopping on the Current pill and each glyph. Chips append "— double-tap for what to do about it", and every info glyph reads "How <group> works". Check with `uiautomator dump /dev/tty | tr '>' '\n' | grep content-desc`, which also shows a greyed tile as `enabled="true"` — deliberate, since an Android-disabled row could not explain itself.

**The wrong-build state cannot be reproduced with a downloaded Termux.** `RUN_COMMAND` was added in termux-app v0.95, and GitHub only began attaching APKs to releases at v0.118 — every build you can fetch declares it. The builds that lack it are the Play Store ones, which no trustworthy mirror carries, so `android/tools/termux-fixture/` (`./build.sh`) links a manifest-only `com.termux` package instead: the same `getPackageInfo` success and `getPermissionInfo` failure Android reports, and nothing else. Install it on a scratch AVD only (it replaces a working Termux and its data); `adb uninstall com.termux` returns to the absent state, which is how both branches got verified side by side.

**Installing a new Termux over an old one does nothing, and says almost nothing while doing it.** The Play build and the GitHub/F-Droid APK are signed with different keys, so the update is refused — `INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package com.termux signatures do not match newer version; ignoring!` — Android keeps the app that was already there, and a file manager reduces that to a toast. The user has "installed Termux", Cline still says it is too old, and *Check again* appears to do nothing because the state genuinely has not changed. Reproduced exactly by installing the fixture and then `adb install`-ing a real Termux over it: the command fails and `dumpsys package com.termux` still reports `versionName=0.65-play`. So the sheet carries what Android reports about the installed package (`TermuxRunCommandClient.installed()` — version name and `lastUpdateTime`) under its verdict: those two numbers are Android's own answer to *did the new one land?*, readable without adb, and both move the moment an install takes. The two steps are buttons in order — `Fix.UNINSTALL_TERMUX` (`ACTION_DELETE`, which puts Android's own confirmation in the user's hands) then `Fix.INSTALL_TERMUX_APK` — since removing the old package is what lets the new one land.

**The picker re-reads Android while it is open.** Until this existed, `onResume` was the only re-probe, so a Termux that changed without an Activity transition left the card asserting what was true when the screen first drew itself — uninstalling from the sheet this card opens, or installing from a download notification, both keep the picker in the foreground. `PACKAGE_ADDED`/`CHANGED`/`REMOVED` for `com.termux` (the manifest's `<queries>` entry is what makes them deliverable) debounce into `lookAtTermuxAgain`, which acts only if the local verdict actually moved; a two-second poll, running only while a blocker is on screen and reading PackageManager without ever issuing a Termux command, covers a re-check that had to be skipped because a probe owns Termux's single runner. `adb logcat -s ClineWorkspacePicker` logs each change with the reason it looked. Worth knowing when a card seems stuck: every flag here is a live getter (`installed()`, `isTermuxInstalled()`, `hasPermission()`, `RunCommandPermission.declaration()`) and nothing caches, so a card that will not move is a screen that has not re-probed — not a stale value. Which is also why **no card carries a *Check again* button** (`Fix.RECHECK` is gone): every fix on this screen means leaving the app for something only the user can do and coming back, `onResume` re-runs the whole check on that return, and the watcher above covers the installs that happen without one. A button that only repeats what the screen does by itself invites being tapped twice when the real news is that nothing out there changed. The same reasoning cleared recorded SSH health on resume — a key authorized in the manager a minute ago gets asked again rather than staying marked broken.

**A detail sheet holds repaints, not the app.** `renderOptions` rebuilds both containers wholesale, and it runs on that two-second poll exactly while a blocker is up — which is exactly when someone has the sheet explaining that blocker open and half-read. So `WorkspaceSelectorActivity` owns the live `PopupWindow`, folds repaint requests into `pendingRepaint` while it is showing, and flushes them on dismiss; `onPause` closes the window, because a popup that outlives its window throws rather than vanishing quietly. Any change to how often this screen repaints has to keep that guard, or the option list reshuffles under a reader mid-sentence and the popup ends up anchored to a detached View.

**A device whose permission cannot be asked about is never asked.** `RunCommandPermission.declaration()` reads who defines `com.termux.permission.RUN_COMMAND` and whether Android treats it as runtime; when it can't be, both Activities skip `requestPermissions` entirely. Asking anyway produced an instant denial with no dialog, which the picker then reported as a stalled grant — an error about a refusal nobody was shown, in the space where the workspace was about to be chosen.


A screen-side command runs through `TermuxUiRunner`, not the engine: these screens exist *before* a host does, and one
of them may be the thing that has to fix a host that will not start. Termux answers every `RUN_COMMAND` with a single
`BroadcastReceiver`, so `TermuxRunCommandClient` keeps a static set of "screen clients" and fans each reply out to all of
them; the engine routes its own results first and a screen client only sees what it asked for (matched by request id).
Register in `onCreate`, unregister in `onDestroy` — a screen that is gone must not answer commands, and building the
runner as a field initializer crashes because `applicationContext` is null before `onCreate`.

### Getting back out: an arrow on every screen the picker opens

`DistroManagerActivity`, `SshConnectionsActivity` and `FolderPickerActivity` each lead with `ScreenUi.backButton` — a 24dp
arrow (`res/drawable/ic_arrow_back.xml`) inside a 48dp outlined box, tinted link-blue and sharing `ScreenUi.boxedSurface`
with the picker's Browse button so the two read as one family. There is deliberately no label beside it: the heading
underneath already names the screen, so `contentDescription = "Back to workspace picker"` carries the words for TalkBack and
for anything driving the app from outside, and the padding (not the glyph) is the tap target.

It always calls `finish()` — never disabled, never conditioned on a command being in flight, because system Back has always
been able to leave mid-command and the picker only accepts a path on `RESULT_OK`, so leaving cannot lose a choice. In the
folder browser the arrow *leaves*; `↑ Parent folder` inside the list is what walks up the tree.

### Picking the folder: browse the target, do not type into it

The project folder is a boxed **Browse** button — outlined, lifted off the surface and rippled to its own corners, because a
path with a chevron on the end read as more body text and nobody tapped it. Tapping it opens `FolderPickerActivity`, which
lists the **target's** directories, makes a missing folder on the spot ("New folder"), and returns the chosen path with
`RESULT_OK`. There is no free-text path field: retyping `/data/data/com.termux/files/home/…` on a phone is not a thing anyone
does, and a folder that does not exist yet is reached by browsing to its parent and creating it there.

Android's own storage UI cannot do this job. The app's UID cannot read Termux's private home, let alone a proot guest or a
remote disk — a native picker would offer an empty sandbox and hand back a path nothing can enter. So the browser lists
with a POSIX script sent through `TargetCommands`, which composes exactly what `host/src/exec/target-transport.ts` uses at
runtime: raw shell for Termux, `proot-distro login <distro> -- sh -c '<script>'` for a guest, and
`ssh … '<user@host>' '<script>'` for a remote box. **Keep the two in step**: if the browser's wrapping drifted from the
runtime's, browsing would list one filesystem and hand back a path that fails every tool call with "cannot enter
workspace".

What one listing does:

- Lists directories only (`[ -d "$f" ]`, so a symlinked project is offered like any other), one name per line. Termux
  answers one command at a time (see `TermuxUiRunner`), so navigation shows `Reading <path>…` rather than an empty list.
- Walks *up* to the nearest existing ancestor and reports it on a `CLINE_DIR <path>` line. The picker's suggestion is
  `<home>/cline-workspace`, which by definition does not exist until **Use this workspace** creates it; without the walk
  the browser would open on an error exactly when the user wants to start a new project.
- Hides dot-directories behind a "Show hidden folders" checkbox (they sort last when shown), offers `↑ Parent folder`, and
  "New folder" runs `mkdir` on the target — refusing a name that already exists rather than reporting a silent no-op —
  then moves into what it made.

Verified on a device against `ls -p`: Termux (`/data/data/com.termux/files/home` → `cline-workspace/`, `debs/`, `.ssh/`,
`.termux/`) and SSH to a WSL box (`/` → `bin/ … usr/`, `/home` → the real users), with a created folder appearing on each
target and the picker showing whatever "Choose this folder" returned.

A chosen path belongs to the target it was browsed on, so switching rows clears it and lets the new target suggest its own
— a Termux path is not a distro path, and neither of them is a path on someone else's machine. The stored workspace's own
folder survives this: opening the picker again shows what the active workspace actually uses.

### Saving an SSH connection

`SshConnectionsActivity` takes name / host / port / user, then authenticates before it saves:

1. Probe with the posture of `SshTarget` — `BatchMode=yes -i ~/.ssh/cline-<id>`, `ConnectTimeout=15`,
   `StrictHostKeyChecking=accept-new`. The probe script first makes sure that key exists (`ssh-keygen -t ed25519` inside
   Termux when it does not), so a first-time connection is generated and tried in one round trip. If the server accepts
   it, the connection is saved as written.
2. Otherwise ask for the password **once** and authorize that key: append its public half to the far side's
   `authorized_keys` over one password-authenticated ssh, then re-probe with the key. Nothing secret is left behind in
   this app either way.

The password never reaches storage: it is spent on that one command, through an `SSH_ASKPASS` helper (`umask 077`, a 0600
file plus a two-line script that prints it, both removed on every path out of the script, `SSH_ASKPASS_REQUIRE=force`
because there is no tty here). What is stored is id / name / host / port / user (`SshConnection` has no secret field by
construction), and the private key lives where SSH secrets belong — inside Termux, mode 600, next to the client that uses
it. The one-time exposure worth naming: the password travels inside the command string handed to Termux's `RUN_COMMAND`,
where Termux's own process (the same UID as the shell consuming it) can see it; it is never written to this app's files and
never logged. **Test** re-runs the BatchMode probe; **Forget** removes the record and leaves the key file alone (deleting
files in someone's `~/.ssh` is not ours to do silently).

Every ssh invocation in the app — both probes here, the picker's remote-home check and project-folder creation, and the
host's own transport — goes through `SshTarget.command()`. That centralization exists because when each screen assembled
its own option string, the picker's copy left out `-i <device key>` and every SSH workspace failed with
`Permission denied (publickey,…)` while the screen that had the flag had connected fine minutes earlier.

### Installing things: the command is copied, never run

Nothing that changes the device runs from inside Cline. `pkg install -y proot-distro`,
`proot-distro install [-n name] <image>` and `proot-distro remove <distro>` are all offered as **Copy the command and open
Termux** (`Fix.COPY_COMMAND`, `RequirementFixes.copyAndOpenTermux`): the line goes on the clipboard, Termux comes to the
front, and the user pastes it. The same rule covers the `allow-external-apps` setup line, which always worked this way.

The rule's real reason is not caution about writing — it is that `RUN_COMMAND` reports output only when the process exits, so
a ten-minute install shows the user nothing at all. That constraint has a documented way out (detached jobs with a log to
poll), and [`docs/background-execution.md`](docs/background-execution.md) decides case by case what may run in-app once it
exists; `proot-distro install` is meant to stay manual either way.

`pkg install -y openssh` used to be on that list, with a card under the picker saying *the OpenSSH client is not installed*.
Remote workspaces have not needed it since `NativeSsh` took those connections over — its own socket, its own keys — so the
probe stopped asking for a binary nobody called and the warning went with it.

The reason is a hard limit in Termux's `RUN_COMMAND` service, read from its source rather than guessed: a background
command's stdout and stderr are buffered and delivered through one `PendingIntent` **when the process exits** — there is no
streaming path, and while a command runs the app cannot ask a second one what the first has downloaded. So an install driven
from here was a screen that said nothing for one to twenty minutes (`proot-distro install` pulls an image: Alpine tens of MB,
Ubuntu hundreds), which reads as a hang. Pasted into Termux the same command shows its download bar, and answers anything it
wants confirmed. Removal keeps a confirmation dialog *before* the copy, because proot-distro 5.x asks no confirmation of its
own and that command deletes the distro's data.

Only read-only commands still run through Cline (`proot-distro list -q`, the environment probe, SSH probes), so nothing here
waits on a download and `TermuxUiRunner` needs no timeout beyond its default 30 seconds. Each screen re-reads the truth when
it is next resumed — `WorkspaceSelectorActivity.onResume` re-runs the probe, `DistroManagerActivity.onResume` re-lists — so a
card that was offering an install disappears on its own once the command has finished in Termux.

Everything here is still the CLI a user could run by hand, so nothing about the screens is a private contract that can drift
from it — failures surface as proot-distro's own output (a TLS failure on an emulator, for instance, reads exactly like
`proot-distro` says). Image references and container names are validated before anything is copied: a bad name should fail on
this screen where it can be corrected, not three minutes later in a Termux scrollback.

Things that are deliberate, and easy to undo by accident:

- **No credentials in app storage.** `ExecutionTargetProfile.ssh` carries host/port/user only, and `SshConnection` has no
  password field. Authentication uses the keys inside Termux — the ones already there, plus the per-connection device key
  the save flow authorizes (see "Saving an SSH connection"). The app cannot keep a private key safely, and handing a
  password to a shell on every command widens its exposure for no gain.
- **Nothing installed on the far side.** A shell plus coreutils. No helper binary or daemon — see also the rejected
  `RemoteEnvironmentService` route under "MCP on a phone".
- **Everything the user typed is data.** Distro names, guest users and SSH hosts are matched against an allow-pattern
  *and* quoted; a name that fails throws rather than reaching a command line. An SSH host is the field where
  "unexpected characters" means someone else's shell.
- **`cwd` and `env` are folded into the script** and removed from the request handed to Termux — otherwise the Termux
  layer tries to enter a path that exists only in the guest or on the remote host, and refuses before anything runs.
- **The far side always gets an explicit `sh -c`.** `ssh host cmd` would run through the user's login shell (fish, csh)
  and a motd or a `.bashrc` that echoes corrupts a frame parsed byte for byte. Hence `-T` as well: no tty, no CRLF.
- **Never prompt.** `BatchMode=yes` plus `ConnectTimeout`: a password or host-key question inside `RUN_COMMAND` has no
  terminal to answer on, so the command would hang until Termux's watchdog killed it.
- **Tapped files are streamed, not handed a path.** Opening one used to mean `termux-open` on the phone, which no
  server-side "device" channel has; now the bytes stream into one copy in the app's private storage — a loopback slot
  whose body lands on disk for Termux and its distros (`bulkFetchScript` + `LoopbackTransferServer.openSink`), a
  streaming sftp fetch (`NativeSsh.sftpFetchToFile`) for a remote machine — and closing the session raises Android's
  default app (`beginAttachmentStream` and friends in `ClineHostEngine`). The distro rootfs translation
  (`$PREFIX/var/lib/proot-distro/containers/<distro>/rootfs/…`, proot-distro 5.x) survives only for bulk transfers out
  of a guest, where the destination really is a Termux-side path.
- **The fs shim follows the workspace.** `boot.js` builds the same transport from `targetJson` and routes the shim's
  reads through `runProjectCommand`, because `.clinerules` and skills live where the project does. `runCommand` itself
  stays raw because a bulk transfer out of a guest addresses a Termux-side path the target channel cannot see — which is
  why both exist side by side, pinned by `test/boot-host-options.test.ts`.

Kotlin side: `WorkspaceProfile` (the descriptor and its validation), `WorkspaceStore` (SharedPreferences — readable
before a runtime exists, unlike the host's own JSON state), `SshConnection` + `SshConnectionStore` (saved hosts, no secret
field), `SshTarget` (the one ssh command builder), `TargetCommands` (the one place a screen's shell script is composed for
a target — `wrap`, `homeProbe`, `ensureFolder`, `listDirectories`, `createDirectory`), `ScreenUi` (the plain-`android.widget`
pieces these screens share — the app has no layout XML or Material dependency), `TermuxUiRunner` (one command for a
screen), and four activities: `WorkspaceSelectorActivity`, `FolderPickerActivity`, `DistroManagerActivity`,
`SshConnectionsActivity`.

Two guards keep a stored workspace from pointing at something that is gone. `WorkspaceReadiness.problem` is the first: it
refuses a Termux or distro workspace when `com.termux` is no longer installed, and an SSH workspace whose `sshConnectionId`
no longer resolves in `SshConnectionStore`. Both are PackageManager / SharedPreferences reads, so they can decide before any
runtime exists, and whatever they find is handed to the picker as `EXTRA_REASON` and shown on its status line rather than
swallowed. The second guard is the host itself: a distro removed since the choice was made or a host that stopped resolving
can only be seen by trying, so `onHostWarn` matches `WORKSPACE_UNUSABLE` and reopens the picker with what the host said.
Rule and readiness are pure functions over booleans for exactly that reason — `WorkspaceLaunchTest` covers them on the JVM,
where an emulator used to be the only way to find out. To switch deliberately:

```bash
adb shell am start -n ai.cline.host/.WorkspaceSelectorActivity
```

An in-app affordance still needs shared-webview work (and a line in `test/rpc-surface-parity.test.ts`), so the picker is
exported for now rather than unreachable.

### Do the tools work on all three targets?

Yes — because none of them touches a filesystem directly. Every world-touching tool goes through `ExecutionBackend`, whose
operations are POSIX scripts handed to the target transport, so a distro or a remote box is a delivery difference rather
than a missing feature. What varies with the target is only what is installed at the far end.

| Tool / capability | How it reaches the world | Same on Termux, distro and SSH? |
| --- | --- | --- |
| `read_files` | size via `wc -c`, paged bytes via `dd … \| base64`, framed reply | yes |
| `editor` (create / replace / insert) | read, edit in JS, write base64 to a temp file then `base64 -d` + move | yes |
| `apply_patch` (add / update / move / delete) | SDK's patch engine in memory over `exec/patch-fs.ts`: bytes in via `readBytes`, bytes out via the chunked `writeBytes` transfer | yes |
| `run_commands` | the script itself, with cwd and exit code reported back | yes |
| `search_codebase` | `rg` when the target has it, otherwise `grep -rIn --exclude-dir=…` (probed once) | yes; better where `rg` exists |
| rules / skills / workflow discovery | boot.js's project-command reader, wrapped like everything else | yes — a guest's or a remote repo's `.clinerules` are read where they live |
| `fetch_web_content` | the app's HTTP bridge (`ClineNative.requestHttp`) | target-independent: it uses the phone's network, never the far side's |
| `ask_question`, approval cards | a row in the webview | target-independent |
| MCP tools | HTTP / SSE through the same bridge; stdio over a loopback socket that Termux dials into | target-independent (stdio needs Termux, so a remote workspace is refused) |

Gaps, none of which depends on the target:

- **`apply_patch` runs on the SDK's 30-second budget.** It works on every target now (`exec/patch-fs.ts`, and see "Every
  tool must be implemented or disabled" further down), but each file costs a read plus a chunked write, so a patch over many
  large files can hit `applyPatchTimeoutMs` part-way through with the earlier files already written. Patches are not atomic
  across files on any host; on a phone transport, keep them small.
- **No shared shell state.** Each call composes a fresh script, so `cd` and `export` do not survive to the next command on
  *any* target, and a process left in the background dies with the shell that started it. That is Termux's `RUN_COMMAND`
  contract; the transports cannot make it otherwise.
- **Only `open_file` is target-shaped.** It raises Android's viewer, so it runs on the phone: a guest path is translated
  with `prootRootfsPath`, and an SSH workspace refuses instead of inventing a local path (`exec/open-file.ts`).
- **The far side needs a shell plus coreutils** (`wc`, `dd`, `base64`, `stat`, `find`, `mkdir`) — no helper binary is ever
  installed. A host without GNU `stat -c` loses mtimes in listings; nothing else degrades.

Device-verified for this change: browsing, folder creation and "choose" on Termux **and** over SSH. The distro row uses the
same composition with `proot-distro login`; installing a guest on an emulator currently fails on Docker Hub TLS, so a fresh
guest is "same code path", not "just re-run".

`apply_patch` was verified on a device the same way: an `*** Add File:` patch created a file under the Termux workspace and a
follow-up `*** Update File:` changed one line in it, with `[tools] apply_patch wrote … (n bytes)` in Logcat and the bytes read
back through `run-as com.termux`. To get a device to route to `apply_patch` rather than `editor`, point it at a provider id of
`openai-native` (or a model id containing `gpt`/`codex`) — see the rules in `model-tool-routing.ts`; the workspace can stay an
OpenAI-compatible endpoint, only the routing key matters.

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
| There is **no timeout extra** — `RUN_COMMAND` cannot be told how long to wait, and cannot cancel a command once started | The full extra list in `TermuxConstants.TERMUX_APP.RUN_COMMAND_SERVICE` has no duration key |
| The result arrives as Bundle `"result"` with `stdout`, `stderr`, `exitCode`, `errCode`, `errmsg` | `ResultSender.sendCommandResultDataWithPendingIntent` |
| Termux clips stdout/stderr to a Binder budget and reports pre-clip lengths — that is where the host's `truncated` flag comes from | `RESULT_*_ORIGINAL_LENGTH` keys |
| `com.termux.permission.RUN_COMMAND` is `dangerous`, so it needs a runtime request (plus Termux's own per-app approval) | Termux `AndroidManifest.xml` |

A started command cannot be cancelled, so a watchdog (request timeout + 15 s slack) settles anything
Termux never answers. Without it, a killed task would leave the agent awaiting forever.

### Keeping a turn alive when the user leaves the app

Minimizing Cline used to end the turn: the process becomes cached (the low-memory killer's first target, and it holds the
Javet runtime), and once the device dozes the CPU stops running our timer queue — `ClineHostEngine.timerTick` is a
`Handler.postDelayed` loop with no wake lock, so `await sleep()`, retry backoff and the streaming flush simply stop firing.
The turn does not pause; it sits unfired until something wakes the device, while provider network access is suspended in the
same breath. So `ClineForegroundService` runs for as long as a turn is live.

**What decides it is one string per transition, from the place phases are actually decided.** `TurnTracker.plan` is the only
method that ever sets a phase — including the transitions published inside an `agent_message` snapshot, which never go
through `setPhase` — so it now calls `onPhase`, which travels: `registerBootServices({ onTurnState })` →
`createAndroidHost({ onTurnState })` → `startHost({ onTurnState })` (`javet-entry.ts`) → `boot.js` →
`ClineNative.onTurnState` → `ClineNativeBridge` → `ClineHostEngine.onTurnPhase` → the service. Kotlin never reads transcript
frames to guess whether work is running, and the CLI/desktop hosts simply omit the hook.

The transition travels with one more value: Cline's own alert preference (`AutoApprovalSettings.enableNotifications`, the
same toggle the desktop's notification setting writes), read from the live snapshot so a flip applies to the next transition.
Keeping a turn alive is not consent to interrupt someone about it, so that flag gates **only** the heads-up — the ongoing
notification stays whatever it says, because Android requires one of a foreground service and it makes no sound; gating it
would mean giving up the keep-alive the user asked for. A Javet argument that is missing (an app build older than the flag)
defaults to alerting, which is what every existing install did.

| Phase | Notification | Process | Wake lock (backgrounded) |
| --- | --- | --- | --- |
| `streaming` | ongoing "Cline is working · X min" | foreground-service | **held** |
| `awaiting_approval` / `awaiting_followup` | heads-up "Cline needs your approval" (unless Cline's notifications are off) | foreground-service | released |
| `completed` / `error` / `resumable` | one-shot summary, service stops | cached | none |

Four rails keep this from costing battery or lying to the user: the lock is `PARTIAL_WAKE_LOCK` (screens off, CPU on) and is
**never taken while an Activity is resumed** — foreground apps get CPU anyway; it is acquired with a 5-minute timeout and
re-taken while work continues, so a leaked lock dies with the timeout instead of draining a phone overnight; an
unrecognized phase maps to "stop", because holding a lock for a name this file has never heard of is the worse way to be
wrong; and `dispose` (both the JS runtime's and the engine's) reports `idle`, since a torn-down isolate never emits another
transition and would otherwise leave the notification claiming work that ended with it.

**A turn is not the only work the phone has to survive.** The phase a footer shows describes a conversation, not the
provider request the host makes beside it — and a compaction is exactly that: `manualCompaction` and the auto summarizer
each stream for tens of seconds with no turn phase of their own. Measured before this was fixed, a `/compact` on a device
posted **no notification, started no service and held no wake lock** (`Wake Locks: size=0`) for its entire 40 s run, so
minimizing the app at that moment handed the process to the low-memory killer mid-request — which is what "the notification
comes back but not while it compacts" actually was. `TurnTracker.holdWork()` covers it: a ref-counted hold that reports
`streaming` to `onPhase` alone, leaving the store's phase (and therefore the footer) whatever the transcript is in. Only a
*settled* phase is masked, so an approval or a question mid-compaction still interrupts; the real phase is reported again on
the last release, which makes a heads-up late rather than lost. Both roads take it — `compactConversation` holds from before
it hydrates the conversation to the `finally` that ends the call, and an auto-compaction's divider claims the hold when it
opens (`handleStatusNotice`) and hands it back on its terminal notice or on `finalizeOpenCompaction`. Reopening a
conversation Android reclaimed (`reopenAndSend`) likewise claims the turn, since hydration of a long transcript is both the
slowest and the most compaction-prone stretch before a first token.

**The stop waits two seconds.** `stopSelf()` is unconditional while the companion's `instance` still answers, so a turn
starting inside Android's teardown window posts its notification on a service already doomed, sees an instance and so never
starts another, then dies with it — an entire turn unshielded, symptomless. A settled phase now releases the notification
and the lock at once (nothing owes them) and stops only if nothing claimed work in `SETTLE_BEFORE_STOP_MS`; a live phase
removes that stop from `applyPhase`/`onStartCommand`, and `stopSelfResult` refuses it for any start the service has not seen.
Observed on device: `turn phase -> idle` at 20:21:02.141, `-> streaming` two milliseconds later, no stop; the next settle at
20:21:04.205 stopped it at 20:21:06.207. `isRunning()` reports false for a service in that window — it keeps nothing.

Verification lives in `host/test/keep-alive.test.ts`, which pins each link of that chain — every boundary is stringly typed,
and a broken one looks exactly like a working feature until the phone leaves your hand (the same failure class as
`boot-host-options.test.ts`). On a device: `adb logcat -s ClineKeepAlive` shows the phase transitions, lock changes and any
suppressed heads-up; `adb shell dumpsys power | sed -n '/Wake Locks/,+3p'` shows whether `'Cline::TurnWork'` is held; and
`adb shell dumpsys notification --noredact | grep -A2 ai.cline.host` says which channel is posted (4712 ongoing, 4713 the
attention one). Reproduce a long turn with `bun host/scripts/mock-llm-server.ts --port 8123 --words 60`, and an approval with
its `--tool run_commands` mode plus `"enabled": false` in `<filesDir>/host/approvals.json`. A compaction needs no long chat:
drive `SlashService/condense` through the debug host probe and check that `ClineKeepAlive` logs `keep-alive service created`
the moment the divider opens — before it, that transition was simply absent, which is how the gap read as "no notification
while compacting".

One known gap, inherited rather than introduced: when a turn dies inside the agent loop (a provider error mid-stream), the
host's last transition is `completed`, not `error`. `cline-core-adapter.ts` lands `tracker.turnCompleted()` once the awaited
run settles if nothing else claimed the boundary — and it settles the same way whether the reply succeeded or the loop gave up;
`turnFailed()` only runs on the RPC-level failures in `task-service.ts`. The heads-up therefore reads "Cline finished the task"
over a transcript whose last row is the failure. Fixing that belongs with the turn-state machine (it also drives the footer's
Resume button), not here; Kotlin deliberately does not re-derive failure by reading transcript rows.

### When "Grant permission" does nothing

`com.termux.permission.RUN_COMMAND` is declared `dangerous` by Termux, so asking for it is an ordinary
`ActivityCompat.requestPermissions` — but **that call does not always show a dialog**, and every silent path looks the
same on screen: the callback arrives denied, the chip repaints, and the button reads as broken. Three ways in:

| Cause | What Android does | The fix on screen |
| --- | --- | --- |
| The user refused once and it was remembered (`Don't allow`) | answers denied immediately, no dialog | `Open permission settings` → `Settings → Apps → Cline → Permissions`; uninstall + reinstall also resets the answer |
| No installed app declares the permission (the stale Google Play Termux) | answered denied — there is nothing to ask about | the red chip becomes `PERMISSION_UNAVAILABLE` and its sheet points at F-Droid / GitHub releases |
| Two requests race: `MainActivity` asks on create while opening the picker, which asks too | one pending request per app; the loser gets no dialog | `RunCommandPermission.request` debounces, and `MainActivity` stays quiet whenever the picker is opening anyway |

`RunCommandPermission` owns all of it. `declaration()` reads who defines the permission and at what protection level
(`protectionLevel`, not the API 29 `getProtection()` — the floor here is 26); `resolve()` splits a denial into *refused
in a dialog* versus *answered with no dialog*, because Android reports neither, using elapsed time plus
`shouldShowRequestPermissionRationale`; and the picker turns the second case into
`RequirementFixes.permissionStallMessage` next to an `Open permission settings` button. That page is
`android.intent.action.MANAGE_APP_PERMISSIONS`, which is **not** a public constant at `compileSdk = 34` (checked with
`javap` against `android.jar`), so its action string and extra are spelled out, with `ACTION_APPLICATION_DETAILS_SETTINGS`
as the fallback. Neither is probed with `resolveActivity`: Android 11+ package visibility can hide Settings from a query
while still letting the intent launch.

The grant is only the first of Termux's gates — `allow-external-apps` and "opened once" follow, each with its own card.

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
adb shell am start -n ai.cline.host/.MainActivity --es cline_host_probe timers
adb shell am start -n ai.cline.host/.MainActivity --es cline_host_probe runtime
adb logcat | grep -E 'ClineHost|ClineWeb|ClineDebug'
```

`cline_probe` evaluates a script in the page (`dom` dumps `#root`, `bridge` checks that
`window.ClineAndroid` / `standalonePostMessage` installed, `chat` prints the tail of the rendered text — what a
turn is verified against). `cline_host_probe` takes a name:

| Name | What it answers |
| --- | --- |
| `host` | `{started, bufferedFrames, agentAttached, coreBundle, providerFile, clineDir, provider}` — `provider` is redacted, never the key |
| `timers` | schedules a timeout, an interval, an `await sleep()`, `process.nextTick` and `setImmediate`, reads them back (all five must report `ran`) |
| `runtime` | what the V8 build actually provides (`icu`, `Intl`, `fetch`, `node:sqlite`, `Response`, `ReadableStream`, …) — the most useful line when the SDK bundle refuses to load |
| `async` | which async primitives complete here. Anything still `pending` after 15 s never will: that is how `fs/promises` was proven to hang, and why it is shimmed |
| `net` | runs boot.js's `__clineNetCheck()` — a request to `<baseUrl>/models` through the *bridged* fetch, reporting status and latency. Separates "the phone cannot reach the provider" from "the agent never asked" |
| `models` | replays the two RPCs the settings panel issues on open — `readProviderConfig` (base URL, key **length**, selected model) and `refreshOpenAiModels` (the real listing from `<baseUrl>/models` over the bridged fetch). Answers "the model dropdown is empty" without a finger on the screen |
| `rules` | what a turn would find in the workspace, read through the SDK's own fs shim: `{workspace:{entries…}, rulesDir:{entries, ruleBytes}}`. A passing probe means discovery works, not that a second read path works |
| `syncfs` | the same question for `node:fs`'s **synchronous** API — `existsSync`, `readdirSync`, `readFileSync` — answered in one line with a round-trip time per answer, because those calls park the host thread and cannot come back "pending" |
| `writebig`, `writebig:<kb>` | does a large file survive the chunked write path `editor` uses? Writes `<kb>` KiB (default 256) through `writeBytes` — base64 chunks under the kernel's argv limit, then decode and rename — reads it back and compares every byte, then writes a second 8 KiB file with NULs in it and reads *that* through `node:fs`, so one report answers both "did Termux store it" and "could a turn read it unchanged". Cleans both up; `{ok:true,…,shim:{ok:true,summary:{byteLength:8192,nulCount:32}}}` is the pass. The chunking, dash parsing and argv ceiling are all device-side, which is why no unit test stands in for this |
| `frames` | the last frames leaving for the page as digests (kind, transcript row count, tail of the last row) — a 4 KB Logcat entry cannot hold one state snapshot, so these are summarised in JS |
| `task`, `task:<text>` | injects a `TaskService.newTask` frame exactly as the webview sends one and dumps frames back at +3/10/25/60/120 s. One command drives a whole turn with no keyboard and no settings screen |
| `approve`, `reject` | answers whatever the session is asking right now (`TaskService.askResponse` with `yesButtonClicked` / `noButtonClicked`). Every tool asks, so without these a headless turn stops at its first tool call and the interesting part — does the executor reach Termux — never happens |
| `respond:<type>`, `reply:<text>` | the same call with an explicit response type, or a `messageResponse` carrying text (answers a `followup`/`recall_user` ask) |
| `saveprovider:<providerId>\|<modelId>[ \|<baseUrl>]` | drives `ModelsService.updateApiConfigurationProto` — the RPC the settings screen's Save button sends — and logs the redacted result. Confirms field mapping, the merge with what is on disk (a key the form did not resend survives) and the 0600 write, without a keyboard |

Since `MainActivity` is `launchMode="singleTask"`, a second `am start` delivers a fresh probe to the **running** app
(`onNewIntent`) instead of spawning another Javet runtime — that is what makes `task:` … wait … `approve` work as two
adb commands against one in-flight turn.

Anything else is evaluated as a JS expression, though through `adb shell` that needs nested quoting — which is
why the named probes exist:

```bash
adb shell "am start -n ai.cline.host/.MainActivity --es cline_host_probe 'task:Reply with one short sentence'"
```

Both probes are gated on `FLAG_DEBUGGABLE`. `WebChromeClient` forwards page console output (info at `D`, so the webview's chatty
postMessage logging stays out of the default filter), and debuggable builds enable
`setWebContentsDebuggingEnabled` for chrome://inspect over
`adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`.

## Provider selection and the network path

A turn needs three things the phone does not get from a desktop install: which model to call, a way to reach
it, and somewhere writable to keep sessions. Each has one answer on Android, and none of them is a default.

**`provider.json` — which model.** `ClineCore.start` takes provider config per turn, so the selection is read
per turn from `<filesDir>/host/provider.json`:

```json
{ "providerId": "openai-compatible", "modelId": "unsloth/Qwen3.8-Flash-Next-GGUF",
  "apiKey": "sk-…", "baseUrl": "https://example.test/v1",
  "contextWindow": 32768, "maxOutputTokens": 2048, "temperature": 0.3,
  "headers": { "X-Request-Tags": "phone" } }
```

`parseProviderSelection` accepts the flat form above and the SDK's own record shape (`id` plus a `settings`
object), trims blanks, and returns undefined for anything unusable — a half-written file must not stop the host
from booting. Values it cannot use are dropped rather than guessed at: `"contextWindow": "8k"` becomes unset (a
NaN budget is worse than a default one), an unknown `reasoningEffort` becomes unset, and a header with an empty
value disappears.

Beyond provider/model/key/baseUrl, the file can declare what the model can actually do, because the SDK's
per-provider defaults are wrong for most local GGUFs:

| Field | Becomes | Why it matters here |
|---|---|---|
| `contextWindow`, `maxInputTokens` | `knownModels[modelId]` | What compaction and request budgets are computed against. Undeclared, a 8K model is treated like a 128K endpoint and the turn dies on a provider error. |
| `maxOutputTokens` | `maxTokensPerTurn` + `knownModels[modelId].maxTokens` | Caps reply length; the one knob that fixes a model that truncates mid-sentence. |
| `temperature` | `temperature` | Passed through, including `0`. |
| `thinking`, `reasoningEffort` | same names | Only `low`/`medium`/`high` are accepted. |
| `headers` | `headers` | Gateway/proxy headers on every call. |

`buildTurnConfig` then composes the session config: provider fields at the top level *and* in `providerConfig`
(different parts of the SDK read each, so the model knobs go into both), the workspace as `cwd`, Cline's system
prompt from the core bundle, checkpoints off (they need a git the shell target may not have), and
sub-agents/agent teams off (they need a hub). Editing the file takes effect on the next message — no restart.

To point the phone at a laptop-side mock instead of a real provider, set `baseUrl` to `http://10.0.2.2:<port>/v1`
(emulator) or run `adb reverse tcp:<port> tcp:<port>` and use `http://127.0.0.1:<port>/v1` (emulator or USB). Note the
direction: `adb forward` maps a laptop port *into* the device, which is the wrong way round for a server on the laptop —
the symptom is a POST that never reaches the mock's request handler. The mock must also speak framed HTTP/1.1: an OpenAI
SDK call wants `Content-Type: application/json` and, for `stream: true`, real `Transfer-Encoding: chunked` bodies (hex
length lines). A raw hand-written `HTTP/1.0` response with unframed SSE text fails as
`ProtocolException: expected chunk size and optional extensions`, which looks like an app bug but is the mock.

**The webview can write this file now.** `ModelsService.updateApiConfigurationProto` / `updateApiConfiguration`
(the settings screen's Save button) map `ModelsApiOptions` onto a selection and merge it into what is on disk:
`selectionFromApiConfigurationPatch` reads the provider-specific slots (`actModeOpenAiModelId`, `ollamaBaseUrl`, …)
for the mode the session is in, and `mergeProviderSelection` fills the rest from the stored file — so an options-only
save does not erase a key the page keeps to itself. A save that would leave no provider or no model is refused and
the previous file survives; what gets logged is the redacted status. The snapshot carries the current selection as
`apiConfiguration`, so the panel opens showing what is configured instead of an empty form. Still missing: a model
catalog, so the picker cannot list anything — typing an id works, browsing does not.

To provision or script a device instead of using the screen:

```bash
adb push provider.json /data/local/tmp/provider.json
adb shell run-as ai.cline.host mkdir -p files/host
adb shell run-as ai.cline.host cp /data/local/tmp/provider.json files/host/provider.json
adb shell run-as ai.cline.host chmod 600 /data/data/ai.cline.host/files/host/provider.json
```

A file rather than an intent extra on purpose: intent arguments show up in `dumpsys` and Logcat. The credential
never goes to Logcat either — `providerStatus()` reports only `{configured, providerId, modelId, baseUrl,
credential: "provided" | "none"}`, which is what the `host` probe and the boot line print.

**Home directory.** The SDK resolves its storage from `$CLINE_DIR` / `$HOME/.cline` at module load. Under Javet
there is no `HOME`, so libuv falls back to the passwd entry and home becomes `/data`, which the app cannot
write: a session start dies with `EACCES: permission denied, mkdir '/data/.cline/data/sessions'`. boot.js sets
`HOME=<filesDir>` and `CLINE_DIR=<filesDir>/.cline` before it requires the core bundle, so sessions land in
`files/.cline/data/sessions/<id>/` like any other host.

**HTTP is bridged, not native.** Javet's Android Node build never pumps libuv's event loop. Timers were the
first symptom (hence boot.js's queue), but it also means `fetch` never settles and every
`node:fs/promises` call stays pending forever — no result, no rejection, no timeout. A turn made of those calls
simply stops, with nothing in the log to read. So:

- **Provider HTTP goes through the app.** `ClineNative.requestHttp(id, json)` starts a request on a Kotlin
  thread (`HttpURLConnection`); Kotlin answers with `__clineHttpHead` / `__clineHttpChunk` (base64) /
  `__clineHttpEnd` / `__clineHttpFail`. That turns into a real `Response` over a `ReadableStream` and is handed to
  the SDK as `providerConfig.fetch` — the same hook proxy support uses on every other host, so no SDK change was
  needed. The JS half lives in `host/src/net/http-bridge.ts` (boot.js only wires it up), because three things
  about it are easy to get wrong and none of them fail loudly:
  - **Backpressure.** Kotlin reads the socket flat out and posts every chunk onto the one host thread that also
    carries webview frames, so an unbounded stream buffers the whole response and starves the UI. The bridge
    counts undelivered bytes and calls `ClineNative.pauseHttp` / `resumeHttp` around a 1 MiB / 256 KiB mark; the
    Kotlin read loop parks in between.
  - **Cancellation.** A cancelled turn rejects with `name === "AbortError"` — otherwise the SDK files a user's
    Stop press as a provider failure. Aborting also disconnects the socket via `cancelHttp`.
  - **Bodies keep their bytes.** Text goes as `body`, `Uint8Array`/`ArrayBuffer` as base64 in `bodyBase64`; a body
    that is neither (a stream, a plain object) is rejected rather than stringified into `[object Object]`.
  Kotlin also drops any caller-supplied `Accept-Encoding` — `HttpURLConnection` only inflates transparently when
  *it* added that header, so honouring the SDK's gzip request would feed compressed bytes to a JSON parser — and
  reports the post-redirect URL in the head. Headers are never logged: they carry the key.
- **`node:fs/promises` is shimmed over the sync API** by `src/shims/fs-promises.ts` + `fs-promises-impl.ts`,
  wired in by esbuild's `fsPromisesShim` plugin (which also redirects `node:fs` so `.promises` reached through
  the module object cannot hang either; both keep the real synchronous exports). Each `*Sync` call gets a
  promise-returning twin automatically; `open()` returns a `FileHandle`-shaped object over an fd; `watch` throws
  with an explanation instead of registering a handle nobody will ever poll. Blocking is fine here — the runtime
  is single-threaded and Kotlin drives it tick by tick, so nothing else could progress during the write anyway.

**Every tool must be implemented or disabled.** The SDK builds executors as
`{ ...createDefaultExecutors(), ...(host overrides ?? {}) }` (`sdk/packages/core/src/extensions/tools/index.ts:217`),
so a tool the host does not implement silently gets the **desktop** implementation rather than nothing. Two of
those mattered here:

- `fetch_web_content` → the built-in uses global `fetch`, which never settles on this runtime; it would stall for
  its own 30 s timeout and then fail, every time. `src/exec/web-fetch.ts` implements it over the same bridged
  fetch (HTML reduced to prose, byte cap, readable failures), and `buildAndroidToolPolicies({ webFetch })`
  disables the tool when no bridge exists — an absent tool beats a fake one.
- `apply_patch` → the built-in reads and writes `node:fs/promises`, which runs as the **app's** UID while the
  workspace lives in Termux's private home, so a patch would land where neither the user nor their shell can see
  it. It is implemented now: the engine accepts an injectable filesystem (`PatchFileSystem` in
  `sdk/packages/core/src/extensions/tools/executors/apply-patch.ts`, its only four disk-touching operations), and
  `src/exec/patch-fs.ts` backs those with `ExecutionBackend` — copy the file off the target, rebuild it in memory with the
  same parser every other Cline host uses, write it back over the chunked base64 transfer with its atomic rename. No local
  scratch file: this app's own storage would just be another place workspace bytes sit. Every operation re-checks containment
  under `workspaceRoot`, because `exec()` takes a script and checks no paths — that is the one place the host deletes files.
  Leaving the tool off was not a safe default either: `model-tool-routing.ts` turns `editor` **off** for GPT/Codex and every
  `openai-native` model in favour of `apply_patch`, so a host with neither offers those sessions no writer at all.
**Two filesystems, and only one of them is the workspace.** The JS runtime and the execution target do not share
a view of storage: `node:fs` (including the sync shim) runs as `ai.cline.host`, while the default workspace root
is Termux's home, `/data/data/com.termux/files/home/cline-workspace`, which belongs to `com.termux`:

```
$ adb shell run-as ai.cline.host ls -d /data/data/com.termux/files/home/cline-workspace
ls: Permission denied
```

Everything that reaches a file *through an executor* (`read_files`, `search_codebase`, `editor`, `run_commands`)
is fine — those commands run as Termux. Anything in the SDK that touches a workspace path with `node:fs` directly
gets `EACCES`, or sees nothing at all. Both halves of that API are now bridged: async reads retry in the execution
target (below), and sync reads do too — which needed its own transport, because `existsSync` has no promise to await
and no loop to pump while the caller blocks.

**A synchronous command round trip, and why it cannot deadlock.** `ClineNative.runCommandSync` is a Javet callback that
returns a value: it starts a Termux command and parks the host thread until the answer arrives. That is safe here for one
reason — the answer comes back on Android's **main** thread (Termux's `PendingIntent` receiver, and the watchdog is posted
to the main looper too), while every script evaluation in the engine is *posted* to the host thread rather than run from
it. Nothing can try to enter V8 while it is held, so the parked thread simply queues work behind itself. The wait is
capped at 6 s (`SYNC_COMMAND_WAIT_MS`) and any sync read slower than 1.5 s logs a warning, because that queue also carries
the webview. It serves reads only: a write that has to be synchronous belongs on the async command channel, where a
timeout is recoverable.

**Workspace reads that fail here go and ask Termux.** `src/shims/fs-promises-impl.ts` accepts an optional reader
(`setRemoteFsReader`, installed from `core-entry.ts` at boot) and consults it when a read of a path under the workspace
root fails with `EACCES` / `EPERM` / `ENOENT` / `ENOTDIR`. boot.js implements that reader over `runCommand` — `cat` for
a file, `find -maxdepth 1 -printf '%y\t%f\n'` for a directory, and a `[ -d ] / [ -e ]` test with `wc -c` plus `stat -c %Y`
for `stat`, so kind, size and mtime arrive in one round trip — plus a `sync` half over `runCommandSync`, so `readFile`,
`readdir`, `stat`, `access` and `realpath` answer for the workspace. `shims/fs.ts` shadows the seven synchronous read names
(`existsSync`, `readFileSync`, `readdirSync`, `statSync`, `lstatSync`, `accessSync`, `realpathSync`) and eleven write names
(`writeFileSync`, `appendFileSync`, `copyFileSync`, `mkdirSync`, `mkdtempSync`, `renameSync`, `rmSync`, `rmdirSync`,
`unlinkSync`, `truncateSync`, `symlinkSync`) that a caller importing `node:fs` directly would otherwise take from the
builtin. What that buys, and what it costs:


- **Project rules, workflows and skills are found.** The user-instruction loader imports `node:fs/promises` at module
  top (`sdk/packages/core/src/extensions/config/user-instruction-config-loader.ts:1`) with no injectable filesystem, so
  the shim is the only place this fix could live. Rules reach the model because `composeSystemPrompt` merges discovered
  rules onto the host's own `systemPrompt` (`runtime/orchestration/session-runtime-orchestrator.ts`) and every extension
  kind is enabled unless a caller narrows the list (`DEFAULT_RUNTIME_CONFIG_EXTENSIONS`).
- Only paths under the declared root are ever routed out, so a mistyped `CLINE_DIR` cannot turn into shell chatter, and
  a read that works locally never pays a round trip. Each remote one costs a Termux command (~0.5 s), which is why this
  serves discovery at session start rather than bulk file reads — those still belong to the executors.
- A remote `stat` reports kind, size and mtime — one round trip: `wc -c <"$p"` for bytes, `stat -c %Y` (BSD `-f %m` as the
  fallback) for the timestamp. Kind is what callers branch on; size and mtime are what a token estimate or an mtime-keyed
  cache reads, and both used to be hardcoded `0`, which read every workspace file as empty and never expired anything. Where
  the target cannot measure (no `wc`/`stat`, or a directory), the field stays `0` meaning *unknown*, and `atime` / `ctime` /
  `birthtime` stay zero rather than being copied from mtime — a guess presented as a measurement is worse than an admitted gap.
- Byte reads are byte-exact. `readFileSync(path)` with no encoding asks the target for base64 (`base64 "$p" | tr -d '\n'`) and
  decodes it here, so NULs and high-bit bytes survive; `{ encoding: "base64" | "hex" | "latin1" }` re-encode from those bytes
  rather than from a UTF-8 guess. Text reads keep using `cat`, which is cheaper and what rules and settings need. When the
  channel has to cap the output, the read **fails** instead of returning half a file: a truncated image still decodes, and
  nothing downstream could tell it was short. A reader that implements only the text method still gets the old UTF-8 behaviour
  — exact for text, lossy for the rest — which is why the interface documents both halves.

Verified on device with `cline_host_probe rules`, which reads through the same shim a turn uses: before, it reported
`{rulesDir:{ok:false,error:"ENOENT … scandir"}}`; after creating `.clinerules/style.md` in the workspace it reports
`{rulesDir:{ok:true,entries:[{name:"style.md",bytes:36}]}}`, and `cline_host_probe syncfs` shows the same file's stat as
`{size:36,mtimeMs:…}` where it used to be `{size:0,mtimeMs:0}`.

**Workspace writes are refused, not attempted.** The root that makes reads fall back makes writes a policy question: this
process has no route into another UID's home, and letting the builtin discover that on its own yields a half-true result
rather than an error. `rmSync(path, { recursive: true, force: true })` swallows ENOENT, so it answers *success* while every
file stays in Termux; `mkdirSync(root, { recursive: true })` really does create the directory **here**, in the app's private
mount, at a path that also names a Termux one — after which local reads succeed and answer "empty", shadowing the fallback for
the life of the process. So `refuseWorkspaceWrite` in `fs-promises-impl.ts` throws before the syscall, naming the way out
(edits belong to the tool executors, which run inside the target where a timeout is recoverable), on both the sync API and its
promise twins. The refusal does not depend on the sync transport existing — policy, not a missing capability — and paths
outside an installed root pass straight through, so `CLINE_DIR` and `/tmp` keep behaving like Node's.

`cline_host_probe syncfs` reports `writeAttempt`, because three answers are possible and only one is right:
`refused by the shim` (correct), `syscall only: EACCES` (the guard stopped firing) or `ALLOWED` (this process wrote into the
workspace). A turn is unaffected: an `editor` create on a workspace path still lands in Termux — `guard-check.txt` appeared in
the listing while `writeAttempt` stayed `refused by the shim`.

`cline_host_probe writebig` closes the two claims that only a device can make. On the emulator it returned
`{ok:true, sizeBytes:262144, writtenBytes:262144, readBackBytes:262144, statSizeBytes:262144, mismatchAt:-1, ms:668,`
`shim:{ok:true, summary:{byteLength:8192, nulCount:32, firstByte:7, lastByte:247}}}` — 256 KiB through four base64 chunks and
an atomic rename, byte-identical on the way back, plus an 8 KiB file with NULs read through `readFileSync` in 24 ms. Before the
byte channel existed that second half could not be asked: the same read returned 8 192 bytes of UTF-8 replacement characters
and a length that no longer matched.

Two traps here, both paid for on device:

- **An override has to forward every argument.** `statSync(path, { throwIfNoEntry: false })` is how `@cline/core` probes
  an *optional* file (`getCachedSettings` for `global-settings.json`). A first cut of the workspace override called
  `statSync(path)` and dropped the options, so a missing-but-optional file threw ENOENT instead of returning `undefined`,
  plugin discovery caught it, and the session reported that as its start error — every task failed inside 70 ms with
  something that read like a plugin bug. The same care applies to "no entry" answers that do not throw: `{ throwIfNoEntry:
  false }` returns `undefined`, which is only *this process's* opinion, so the sync overrides treat it as a miss and ask
  the target before answering.
- **The fake target cannot catch a script that only a real shell rejects.** `test/support/minishell.ts` interprets
  loosely, so `mkdir -p … || { …; exit 0; fi }` — a `{ …; }` group closed with `fi` — ran green while dash answered
  `Syntax error: "fi" unexpected (expecting "}")`. That line guards the first chunk of every write in `writeBytes`, so
  **every** file write from `editor` failed and the model worked around it with `printf`, which is what looked like a
  sync-fs verification problem. Two things keep it from recurring: `test/support/shell-syntax.ts` + `generated-shell-syntax.test.ts`
  check that every script the backend generates closes the clause groups it opens, and the executors now log what they
  told the model (`[tools] editor failed: …`, `[tools] editor created …`) — a tool result returned as text used to leave
  no trace in Logcat at all.


With those three in place a turn runs end to end on an API 35 x86_64 emulator: `POST …/v1/chat/completions`
through the bridge, the answer streamed into transcript rows (`[frame] transcript rows=2 last={"say":"text",…}`)
and persisted to `files/.cline/data/sessions/<id>/<id>.messages.json`.

**Three bugs stood between a turn and a real Termux command, and all three were ours.** Worth writing down because
each one failed silently, in a direction that looked like the *other* party's fault:

1. **Termux must have been opened once.** Its `$PREFIX` (`files/usr`) is unpacked on first run, so on a freshly
   installed Termux `/data/data/com.termux/files/usr/bin/bash` does not exist and `RunCommandService` answers
   `The executable regular file not found at path …` (err 150). Granting `com.termux.permission.RUN_COMMAND` changes
   nothing — the gate is a missing filesystem, not a permission. On an emulator:
   `adb shell am start -n com.termux/.app.TermuxActivity`, wait for `Bootstrap packages installed successfully.`
2. **The result `PendingIntent` must be mutable.** Termux returns stdout/stderr/exit code as *fill-in* extras on
   `pendingIntent.send(context, RESULT_OK, resultIntent)` (termux-shared `ResultSender`). Since Android 12 an
   immutable PendingIntent refuses fill-in extras, so our receiver woke with only its own request id and no result —
   every command, including a successful one, came back looking empty. The base intent still names our non-exported
   receiver, so `FLAG_MUTABLE` only lets Termux add extras.
3. **Success is not `err == 0`.** termux-shared fills `err` from `Activity.RESULT_OK`, which is **-1** in Android
   (`RESULT_CANCELED` is 0), and the key is `err`, not `errCode`. Testing `!= 0` turned every success into
   "Termux reported error -1". `onResult` therefore decides on facts instead of that number: no exit code, or a
   non-blank `errmsg`, is the only failure shape.

Also pass `com.termux.RUN_COMMAND_BACKGROUND=true`: without it the command opens Termux's terminal session on screen
and its `[Process completed - press Enter]` trailer arrives inside captured stdout, which the model then reads as
program output.

To see *why* Termux refused, raise its log level (debuggable builds only) and re-run:
`adb shell "run-as com.termux sed -i 's/name=\"log_level\" value=\"1\"/name=\"log_level\" value=\"2\"/' shared_prefs/com.termux_preferences.xml"`.
At verbose level `RunCommandService` prints every result key it is about to use plus the reason — that log line is
what found bugs 2 and 3, after guessing from source had produced a wrong answer (there is no per-app switch in
Termux's settings UI; the gate is `allow-external-apps` in `~/.termux/termux.properties`, whose default is `false`).

**Granting the Android permission does not open that gate.** `com.termux.permission.RUN_COMMAND` can read
`granted=true, flags=[USER_SET]` in `dumpsys package ai.cline.host` while every command still fails — including the
workspace reads for `AGENTS.md`, so the agent silently loses project rules as well as shell access. On a fresh emulator
the whole fix is two commands (Termux is debuggable there):

```bash
adb shell "run-as com.termux sh -c 'mkdir -p /data/data/com.termux/files/home/.termux && echo allow-external-apps=true > /data/data/com.termux/files/home/.termux/termux.properties'"
adb shell am force-stop com.termux   # RunCommandService reads the properties when it starts
```

`TermuxRunCommandClient.describeRefusal()` appends those steps to Termux's own sentence, so a tool result says what to
run instead of ending at "RunCommandService requires `allow-external-apps`…".

Verified on device with all three fixed: a turn calling `run_commands` with
`echo OUT_TOKEN_9; echo ERR_TOKEN_9 >&2; exit 7` came back with stdout `OUT_TOKEN_9`, stderr `ERR_TOKEN_9` and exit
code `7`, and `read_files` on `/data/data/com.termux/files/home/cline-workspace/probe.txt` returned the file. Driving
that from adb needs the approval probes in the table earlier, since every tool asks.

## Status

- **Done:** execution abstraction, Termux backend (stat/read/write/search/exec), payload
  chunking, frame protocol, ToolExecutors adapter, webview RPC router, boot-path RPC
  services (state snapshot stream + UI event streams), task lifecycle over the `AgentClient`
  port, the `ClineCore` adapter and transcript mapping including tool/command/error rows,
  SDK envelope normalization, approval/question prompts with `awaiting_approval` anchoring, streamed
  partial text/reasoning rows that survive a transcript refresh, the composition layer that builds
  real `ClineCore` options with Android-safe tool policies, the `createAndroidHost` root, the
  `startHost` Javet surface, the esbuild bundle (checked by requiring it in Node and driving an RPC
  frame through it), and the executable fake-target test suite. The conformance gate runs
  green against a built `@cline/core`, so the port matches the real SDK today rather than in principle.
  The Kotlin shell compiles, installs and runs on an emulator, the reused webview renders and talks to the host
  over the bridge end to end, and **a real model turn completes on device**: with a `provider.json` pointing at
  an OpenAI-compatible endpoint, the bridged HTTP path, the sync fs shim and a pinned home directory, a cold
  start reports `{ok: true, agentAttached: true}`, the provider answers, the reply streams into transcript rows
  and the session persists under `files/.cline/data/sessions/` (API 35 x86_64 emulator). **A tool call driven from a
  real turn now works on device too**: `run_commands` returned stdout, stderr and exit code `7` from Termux, and
  `read_files` read a file from the Termux workspace — both answered through the debug `approve` probe, since every
  tool asks. What it took is written up above under Termux; two of the three bugs would have looked like Termux's
  fault forever without its verbose log. **Provider settings can be saved from the webview**: an
  `updateApiConfigurationProto` frame on device mapped the field names, merged into the existing file (key and base
  URL preserved), wrote it 0600, and published the new model back in the state snapshot. **The provider panel itself now
  works** — `readProviderConfig` / `writeProviderConfig` / `commitModelSelection` are implemented, so the settings screen
  opens showing the configured endpoint (key as a length, never the key) instead of empty fields that fail to save; note
  that this panel is driven by `useProviderConfig`, *not* by the state snapshot, which is why saving alone was not enough.
  **The model dropdown lists real models**: `refreshOpenAiModels` fetches `<baseUrl>/models` through the bridged fetch and
  `cline_host_probe models` returned `{read:{baseUrl:"https://…/v1",apiKeyLength:43,model:"…"},list:{count:5,first:[…]}}`
  on device. **Project rules are read**: the fs shim now retries failed workspace reads in Termux (see **two
  filesystems**), and `cline_host_probe rules` lists `.clinerules/style.md` with its bytes where it used to report
  `ENOENT … scandir`. **`node:fs`'s synchronous API reaches the workspace too**: `ClineNative.runCommandSync` answers a
  Termux command inside the callback (safe because results arrive on the main thread while every script evaluation is
  *posted* to the host thread), and `cline_host_probe syncfs` returned `{bridge:"present", workspace:{exists:true,
  entries:["probe.txt",".clinerules","sync-check.txt","sync-check3.txt"], …}, rulesDir:{entries:["style.md"], …}}` with
  round trips of 16–70 ms after a 690 ms cold first call. **And file writes now work**: `editor` created a new workspace
  file and the model read it back in the same turn — `[tools] editor created …/sync-check3.txt (6 chars)`, no shell
  fallback. The reason it used to loop was not the filesystem bridge but a typo in the write script's `mkdir` guard
  (`… || { …; exit 0; fi }`), which dash — the backend runs scripts through `sh -c`, not bash — refused to parse, so
  *every* write failed and the model fell back to `printf`; see **two filesystems** for why no test caught it.
  **Reading an edit is now possible, too**: approval and transcript rows carry workspace-relative paths (the Termux prefix no
  longer eats the line before the filename), edits render as an inline `DiffEditRow` (`backgroundEditEnabled` defaults on —
  rendering only, nothing executes on it), and tapping a filename fetches its bytes and hands them to Android's default
  app for the type, failing with a reason rather than looking ignored. None of that needed new webview code; see
  **Reviewing an edit** above. It is unit- and bundle-tested only — nobody has looked at the diff view on a screen yet.
- **MCP host integration landed for remote servers** (see **MCP on a phone**): `McpService` is live over an
  `InMemoryMcpManager` whose transport is the bridged `fetch`, the server list is the same `cline_mcp_settings.json` every
  Cline client reads, and long-lived event streams now survive the HTTP bridge instead of timing out when a server goes
  quiet. **A real handshake on a device is now proven** — `initialize` → `notifications/initialized` → `tools/list`, the panel
  reaching `connected` with two tools, and an approved model turn whose `tools/call` returned a value the model could not have
  invented (`LOOPBACK_OK marker=EMBER-7391`). That run is also what found the empty-URL fetch bug and the SDK's second MCP
  client stalling every turn for 30 s; both are fixed here. stdio servers run on Termux over a loopback dial-in, OAuth
  sign-in refuses with a reason (no local listener for the redirect), and per-tool auto-approve persists without changing
  Android's ask-every-time behaviour.
- **Both remote transports are proven on a device**: streamable HTTP and legacy SSE, each through a full model turn, plus an idle
  SSE channel surviving ~90 s and a server dying and coming back underneath a live session (see *Legacy SSE on the same device*).
- **Next:** an arm64 run, which no build here can execute; and a real provider
  catalog for the pickers that ask `resolveProviderModels` / `listProviders`, which still answer "nothing resolved" rather
  than pretending. Worth doing
  alongside: multi-file and patch-shaped turns (several `editor` calls, edits to existing files) — single new-file writes
  are now proven on device, the rest of that surface is not; and an on-device pass at the review surface above, where the
  checks are two things a unit test cannot make: that a diff fits a phone screen once paths are relative, and that
  a tapped file actually raises the default app for its type.

## Bulk file transfer over loopback

A file that travels through `com.termux.RUN_COMMAND` travels as base64 inside a shell command: the script is one argv
string capped at 128 KiB and the reply is one Binder transaction, so writes chunk at ~72 KiB and reads truncate at ~96 KiB.
The encoding costs nothing — bash starts in ~2 ms and base64 of a megabyte is microseconds — the *round trips* are the
entire cost, and an 8 MB attachment was over a hundred of them, serialized, with nothing on screen while they ran.

So the bytes go somewhere else. `LoopbackTransferServer.kt` holds them on `127.0.0.1:<random port>` under a one-shot
token, and the target's own `curl` moves the whole payload in **one** command: `GET` for a write (the app staged bytes),
`PUT` for a read (the target pushes them back). The host half is `android/host/src/exec/transfer.ts`, which composes the
scripts and maps each framed failure onto a sentence.

The route reaches the tools through one injected object: `createBulkMover()` (`exec/bulk-route.ts`) picks the mover for the
target and `javet-entry.ts` hands it to `TermuxRunCommandBackend` as its `bulk` option. Two movers implement `BulkMover`
(`readBytes` / `readText` / `write`, each answering `null` only for "this target has no bulk route"):
`createLoopbackMover()` for Termux and its distros, and `createSftpMover()` (`exec/sftp.ts`) for a workspace reached through
the app's own ssh session. So patching a file, reading one through the fs shim, and saving an attachment all pick the same
route under the same rule — nothing about bulk-ness is specific to uploads any more. Reads use it whenever the file is bigger
than one command's page (the chunked path truncates at ~96 KiB), and a `readText` range that would have been clipped now
fetches the whole file and slices locally, which is what the model used to get from a desktop.

- **A short read is an error, not content.** The chunked reader used to hand back the truncated buffer, so `apply_patch`
  patched a partial file and reported success — and `readFileStrippingUtf8Bom` on a log made the model believe it had read
  the log. A read now throws unless the target proves the file genuinely shrank between the size check and the fetch.
- **A write that races an edit is refused.** A caller that read the file passes what it saw (`WriteExpectations`: size and
  `stat -c %Y`) into `writeBytes`; the script checks both against the target *before* a payload byte moves and answers
  `changed_on_target` rather than overwriting. The patch engine gets this for free because its reads go through
  `readBytesWithState`.

- **The destination only ever appears via `mv`.** curl writes a sibling temp (`<dir>/.cline-xfer-<token>`), the target
  reports `wc -c`, and only an exact size match renames — so a blocked or truncated transfer cannot leave a half-file at
  a real path. Temps are swept by `sweepScript` (30 min) because an app that is killed never cleans up after itself.
- **`-H 'Expect:'` is not decoration.** curl sends `Expect: 100-continue` on a large body; the server answers it, and the
  client still suppresses it, because either half alone leaves PUT failing with curl error 52 on some devices.
- **A script's stdout is its frame channel — nothing else may print there.** `parseFrame` only recognises a frame at offset
  0, and curl writes a *response body* to stdout unless redirected. The slot answers a PUT with `{"bytes":N}`, so the read
  script needs `-o /dev/null`; without it every bulk read failed with "the transfer did not finish cleanly" while unit tests
  stayed green (the fake bridge never echoes a body). Failure now reports the exit code and a scrubbed excerpt of what the
  target printed, because this route has no fallback to hide behind.
- **Slots are short-lived and loopback-only**: 60 s TTL, dropped by the host the moment its command returns, and a peer
  whose address is not loopback is closed without a response. The token appears in a URL, so it is never logged.
- **A blocked route says so.** `curl` ships in Termux's bootstrap, so failure means something unusual — a firewall app or
  work-profile VPN dropping loopback, a stripped install with no curl — and there is deliberately *no* fallback to chunked
  writes on the bulk path: silently going back to a hundred commands would hide exactly the condition the user needs to see.
- **One size rule, in one place**: `DIRECT_TRANSFER_LIMIT_BYTES` (32 KiB) in `transfer.ts`. At or below it a write rides
  inside the command — a slot costs a round trip of its own; above it the payload goes over loopback. `file-upload.ts`
  reads that constant instead of keeping its own threshold, and the mover answers `null` (chunked path) rather than
  throwing when a target has no listener.
- **A distro's write lands on Termux's filesystem**, at `…/proot-distro/containers/<distro>/rootfs/<guest path>`, and runs
  on the *raw* Termux channel — wrapping it in `proot-distro login` would look for a guest path that is not there.

**A workspace on another machine moves its bytes over SFTP** (`exec/sftp.ts`, `NativeSsh.sftpRead` / `sftpWriteTemp`). Nothing
loopback can reach a remote host, so the second mover uses the sftp subsystem of the session every command already runs on —
no second connection, no second credential, and only for an SSH workspace whose commands this app delivers itself
(`ssh.delivery == "native"` with a `connectionId`; one delivered by Termux's `ssh` binary holds no credential here and stays
on the chunked path rather than getting a mover that would throw).

- **A write is a `put` plus one command on the target.** Bytes land in `<dir>/.cline-xfer-<token>` and
  `sftpPromoteScript` re-checks the caller's `WriteExpectations`, restores the mode of the file being replaced, and renames.
  Same two-step as loopback for the same reason: the guard against clobbering a concurrent edit has to run on the target, in
  the same breath as the rename. A failed upload removes its own temp, because the sweep that catches stale ones is a shell
  command over there.
- **These calls are asynchronous; the loopback slot calls are not.** An sftp round trip to a host across the internet is
  seconds, and the Javet host thread also carries webview frames, so `native.beginSftp(id, json)` answers later through
  `globalThis.__clineSettleSftp` — boot.js keeps a promise map for transfers separate from its command map. The slot calls
  stay synchronous because staging bytes is local work that never touches a socket.
- **A refused channel says which.** `subsystem request failed` maps to `channel_unavailable` and names `sshd_config`, because
  that is a server setting to fix, not a key to re-authorize; `SSH_FX_NO_SUCH_FILE` and `PERMISSION_DENIED` keep their own
  codes so the message can match the advice.
- **`beginSftp` answers, always.** A client closed mid-flight, a worker that dies on an `Error`, a heap that cannot hold the
  base64 of a 32 MB file — each comes back as a failure rather than silence, because JS holds one promise per transfer and an
  unanswered one parks whichever tool call is waiting on it. A phone running out of room is `payload_too_large`, deliberately
  not `too_large`: nothing about the server or the file is wrong in that case.
- **The folder cache is dropped when the server says the folder is gone, and the write is retried.** `ensureParentDirs`
  remembers directories it has confirmed, so a second upload into `.cline/uploads` does not stat every segment again. A `put`
  that comes back "no such file" — or, on servers that report it that way, a bare failure — means the cache was wrong: forget
  the entry, re-create the folder, and stage again. Staging the same bytes at the same path is idempotent, which is what makes
  that retry safe where retrying a command would not be. Verified on device by deleting `.cline` between two uploads:
  `logcat -s ClineNativeSsh` says `lost /…/.cline/uploads mid-write; re-creating and staging again` and the second upload
  lands byte-exact (`ls` shows 65536 of 65536).
- **A new file takes the server's umask — by decision.** Replacing a file keeps its mode (tested); creating one does what
  `fs.writeFile` on a desktop or an editor over ssh does. An explicit `chmod 0644` in the promote script would cost nothing —
  that shell is already running and already carries `preserveModeLines` for the replace case — but it was declined: it would
  make remote SSH writes disagree with both other routes (loopback `curl` and chunked base64 inherit umask too), and on a
  shared host it publishes an attachment to every account where the operator's `077` chose otherwise. `chown` is not on the
  table at all: it needs privilege an unprivileged session does not have, and the owner is already the user whose tools read
  the file.

The seam crosses three languages — Kotlin serves, `boot.js` wraps it as `HostStartOptions.transfer` (and `sftp`, for a remote
workspace), `transfer.ts` / `sftp.ts` drive it — and nothing typechecks any pair, so every name is pinned in
`test/boot-host-options.test.ts` alongside the JS↔Kotlin `ClineNative` calls. Script shapes and failure mapping are in
`test/transfer.test.ts` and `test/sftp-transfer.test.ts`; which target gets which mover is in both of those and
`test/file-upload.test.ts`. The failure codes get the same treatment: a test reads every code Kotlin can put on the wire — out
of its calls *and* the `when` arms of the classifier functions, listed by name there — and requires a message for each.

**Measured on a device** (emulator, Termux workspace): one RUN_COMMAND round trip costs ~380 ms regardless of what it
carries — a 4 KB chunked write took 391 ms, a 2 MB loopback transfer 374 ms. So the win scales with size: 2 MB goes from
~28 commands (~11 s) to one, and an 8 MB pick from ~113 (~44 s) to one. Reads moved the same way and got *correctness* out
of it: `probe=writebig:2048` writes 2 MiB and reads every byte back through the backend in **353 ms**, byte-exact
(`mismatchAt: -1`, NULs intact), where the chunked path could not return more than ~96 KiB at all.

Two ways to re-verify on a device, both without an agent turn: `python android/tmp/cdp/upload_probe.py <bytes> <name>`
drives `FileService/uploadFiles` (the write route through the picker's code path), and
`adb shell am start -n ai.cline.host/.MainActivity --es cline_host_probe 'writebig:<KB>'` runs the write-then-read-back
check. Read logcat for `ClineTransfer` / `ClineSftp` / `[transfer]` / `probe writebig`; a probe delivered while the app is
backgrounded can be dropped, so re-send it if nothing appears. `ClineSftp` prints one line per transfer with its own clock —
`u0_a208@127.0.0.1:2224 write /srv/…/.cline-xfer-9f2c in 57ms -> {"bytesWritten":3145728}` — and never the payload.

**Measured per target.** `python android/tmp/cdp/perf_probe.py --label <target> --upload NAME:KIND:KB` sends a pick through
the page's own channel and times the whole round trip (base64 frame included). Every write landed byte-exact; a *new* file
takes the target's umask (`0600` under Termux, `0644` through that sshd), while replacing an existing file keeps its mode.

| A 3 MiB attachment | Termux direct | proot (alpine) | SSH† | route |
| --- | --- | --- | --- | --- |
| text    | 1.08 s cold / 0.53 s | 0.90 s | **0.66 s** | one transfer: loopback slot, or SFTP `put` + rename |
| binary  | 0.53 s | 0.55 s | **0.52 s** | |
| image bytes | 0.53 s | 0.54 s | — | |

† The emulator's user-mode networking was dead during these runs (no DNS, no route to the host), so the SSH column came from a
real `sshd` running on the device — Termux's own, listening on `127.0.0.1:2224`, sftp subsystem included. That flatters a real
network hop; what it isolates is the route. SSH went from ~2.3–2.4 s chunked (~42 commands for 3 MiB) to ~0.5–0.7 s over SFTP,
which is the last of the four columns to leave the command channel behind — and a 3 MiB *read* there now takes 355 ms
(`probe=writebig:3072` reports `writtenBytes`, `readBackBytes` and `statSizeBytes` all 3145728 with `mismatchAt: -1`), where
the chunked reader could not return more than ~96 KiB at all.

The `@` menu over a folder holding three ~3 MiB files answers in tens of milliseconds everywhere: a listing carries entry
names, not bytes.

| Typing `@…` | Termux | proot | SSH |
| --- | --- | --- | --- |
| `p` — everything at the root | 205 ms | 350 ms | 113 ms |
| `perf/` — scoped `ls` | 35 ms | 153 ms | 44 ms |
| `perf/sc`, `notes` — cache hit | 5 ms, 4 ms | 2 ms, 3 ms | 3 ms, 3 ms |

Through the real `+` sheet rather than the RPC: a 3 MiB text pick reached disk **626 ms** after its frame arrived, and a
3 MiB screenshot attached as an inline data URL in **0.18 s** without touching the workspace — images go to the model, not to
`.cline/uploads` (`chat-view/utils/deviceFiles.ts`). The sheet's accept list is also why `.bin` cannot be picked by hand on
any platform: binary payloads have to be driven through the RPC to exercise that shape.

## Constraints worth knowing

- The Termux broadcast caps a reply around 96 KB, so the *chunked* path paginates reads and splits writes into ~72 KiB
  base64 slots. That path is now the fallback — what an SSH target still uses until native SFTP exists — not the default
  for Termux or a distro, which move payloads over loopback in one command.
- Budgets belong to the caller: `exec` does not clip, because a read frame reserves room
  for its header and clipping at one global size makes truncation undetectable.
- Javet's Node runtime is the only credible way to run the SDK on-device; V8 alone cannot
  provide the Node built-ins ClineCore expects.
- **The runtime has no ICU, and that is a parse-time problem.** `cline_host_probe runtime` reports
  `node: 26.13.0`, `icu: "none"`, `Intl is not defined`, while `fetch`, `WebSocket`, `crypto.randomUUID`,
  `structuredClone`, `node:fs`, `node:child_process` and — contrary to an earlier note in this file —
  **`node:sqlite`** are all present, so the SDK's SQLite session backend works and no native port was needed.
  Without ICU a Unicode property escape is not merely unsupported, it fails to *parse*: `/[\p{L}\p{N}]/gu`
  throws while compiling whatever file contains it, which took down `require()` of the whole core bundle. Three
  mitigations, each covering what the others cannot:
  - **Regex literals** — `esbuild.mjs` runs Babel's `@babel/plugin-transform-unicode-regex` over dependency
    files that contain one (18 in today's bundle). esbuild never rewrites regular expressions, so this has to
    be a plugin; and it must not be gated on `node_modules`, because the workspace links resolve to realpaths
    under `sdk/packages/*/dist`.
  - **Regexes built from strings** — `boot.js` wraps the global `RegExp`: the native constructor is tried
    first, and only an "Invalid property name" failure expands the escapes into explicit ranges. @cline/core
    composes its "did the user mean *continue*?" matcher this way during module init, so without this the SDK
    cannot be required at all. It refuses rather than guesses — unknown properties, astral properties in a
    non-`u` pattern, and a complement inside a character class all rethrow the original error.
  - **`Intl`** — still absent; anything formatting through it fails at call time. Nothing on the boot path or
    the task path does today.
- **No dynamic code generation.** `new Function(...)` and `eval` throw `EvalError: Code generation from
  strings disallowed for this context`. Lazily built functions are fine; a module that calls one at top level
  is not, which is why `node-machine-id` — whose UMD prelude runs `Function("return this")()` — is aliased to
  `src/shims/node-machine-id.ts`. Throwing there is correct rather than a compromise: the SDK's telemetry
  already falls back to a generated id persisted under the data dir when probing fails.
- **Optional peers must stay out of the bundle.** `ai-sdk-provider-claude-code` (and through it
  `@anthropic-ai/claude-agent-sdk`) are marked external: the SDK loads them inside a try/catch, esbuild hoists
  any bundled dynamic import into the output file, and that provider spawns a `claude` executable with ~250 MB
  platform binaries — there is no version of this that belongs on a phone.
- **libuv never runs, so timers, sockets and async fs are ours.** Nothing in `javet-node-android:6.0.3` pumps the event loop: a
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
  The same missing loop silences two louder things than timers: `fetch` never settles, and every
  `node:fs/promises` call stays pending forever — no result, no rejection, no timeout, nothing in the log. A
  turn therefore stops dead rather than failing, which is why provider HTTP is bridged through Kotlin and
  `node:fs/promises` is shimmed over the sync API (see "Provider selection and the network path"). Confirm with
  `cline_host_probe async`: whatever still says `pending` after 15 s cannot work here.
- **Service names arrive fully qualified.** The generated webview client sends `cline.StateService`
  because every proto declares `package cline;`, while handlers register as `StateService`. `RpcRouter.key`
  strips the package so both spellings match; without it, *every* request from a real page failed with
  "No streaming handler for …", which the unit tests missed because they used bare names.
