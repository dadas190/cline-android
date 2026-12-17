# Background execution on Android

**Status (2026-12-17): the primitive shipped; the features around it are still design.** `run_commands` now honours a
trailing `&`, or a leading `nohup` / `setsid`, by launching the job the way stdio MCP dial-ins are — its own native-level
`RUN_COMMAND` task, all three fds redirected, and — since 2026-12-17 — a waiter that records the job's pid, waits it out
and appends `EXITED=<code> at <epoch>` to the log (`host/src/exec/detach.ts`, `launchDetachedOn` in `exec/channel.ts`,
wired from `exec/target-transport.ts` and `exec/termux.ts`). What remains unbuilt is everything above that: the job
registry, `JobBackend.status/output/cancel`, the RPCs, and any UI — so today a detached job's output is read with
`tail`, its exit code read from the log's last line, and it is stopped with `kill`. **One correction to this document from that work:** for a distro workspace the reaper is not Android's
cached-app freeze but `proot --kill-on-exit`, which kills every traced descendant the moment the command that started the
job returns (see "(d)" under [Why backgrounding failed last time](#why-backgrounding-failed-last-time)). Everything below
keeps its original 2026-11-20 framing, where unverified it says so; the failure mode of this design is "worked on my
emulator".

This is the plan for running a shell command **without waiting for it to finish** on every execution target Cline Android
supports, and for the two features that need it: dev servers / daemons the agent starts and leaves running, and stdio MCP
servers. It supersedes the "Why stdio stays a limitation, deliberately" section of
[`android/README.md`](../README.md#mcp-on-a-phone), whose conclusion — http(s) only — was correct for the mechanism we had.

## Why this matters beyond MCP

Today every tool call that runs a command blocks until the process exits, and gives up at 45 s. That single constraint is
what rules out four things:

- **Anything slower than ~30 s.** `npm install`, a build, a test suite, `proot-distro install`. The reason our policy says
  "mutating commands are copied into Termux, never run in-app" ([README: Installing things](../README.md#installing-things-the-command-is-copied-never-run))
  is not caution about writing files — it is that a command which writes for ten minutes shows the user nothing.
- **A process that outlives the call.** A dev server, a watch mode, a database, a long download. There is no way to start
  one and get control back.
- **stdio MCP.** A stdio server *is* a long-lived process with two pipes. See [MCP](#mcp-stdio-servers-over-a-pipe).

Note the ceiling is not ours alone: `run_commands` is built with `config.bashTimeoutMs ?? 30000` and a tool-level
`timeoutMs * 2` (`sdk/packages/core/src/extensions/tools/definitions.ts:511-533`), and **Android passes no tools config at
all**, so core cuts a command at 60 s even if Termux answered later. Raising `bashTimeoutMs`
(`extensions/tools/types.ts:328`) is part of Phase 1 — detaching without raising it just moves where the wait dies.

*(An earlier draft said "proceed while running" needed a new tool contract. It does not, and it is **already built** in core:
`RunCommandExecutionController` tracks processes that can release their tool call
(`extensions/tools/executors/run-command-execution-controller.ts`), `LocalRuntimeHost.proceedWhileRunning` calls it
(`runtime/host/local-runtime-host.ts:1451`), the hub exposes `run.proceed_while_running`, and the webview's button appears only
when the executor emits `emitUpdate({ detachable: true })`. Android cannot honour it because we **replace** the bash executor
(`host/src/exec/tool-executors.ts`) — nothing registers, so nothing is ever detachable; both RPCs sit in the parity test's
unavailable list (`test/rpc-surface-parity.test.ts:288`). Out of scope here; if we want it later, the seam is making that
controller reachable (a `LocalRuntimeHostOptions` injection, or a `register` hook on `AgentToolContext`) — not a schema change.)*

All three need the same primitive, so it is specified once here rather than per feature.

## What `RUN_COMMAND` actually is (measured, not remembered)

The extras that exist (`TermuxConstants.RUN_COMMAND_SERVICE`, termux-app master): `COMMAND_PATH`, `ARGUMENTS`, `STDIN`,
`WORKDIR`, `BACKGROUND`, `RUNNER`, `BACKGROUND_CUSTOM_LOG_LEVEL`, `SESSION_ACTION`, `SHELL_NAME`, `SHELL_CREATE_MODE`,
`COMMAND_{LABEL,DESCRIPTION,HELP}`, `PENDING_INTENT`, `RESULT_{DIRECTORY,SINGLE_FILE,FILE_BASENAME,FILE_OUTPUT_FORMAT,
FILE_ERROR_FORMAT,FILES_SUFFIX}`. Our constants in `TermuxRunCommandClient.kt:49-62` match them exactly.

Three facts that are easy to get wrong:

1. **There is no timeout extra.** Not one. The budget is entirely ours — `DEFAULT_TIMEOUT_MS = 30_000L`
   (`TermuxRunCommandClient.kt:124`) plus `WATCHDOG_SLACK_MS = 15_000L` (`:127`), which is the **45 s** a command actually gets,
   armed in `armWatchdog` (`:301-308`). When it fires we settle
   the promise with an error and **kill nothing**: the command keeps running inside Termux, and its real answer is discarded
   on arrival because `onResult` returns early for an id that is no longer pending (`:311-314`).
2. **`EXTRA_BACKGROUND` does not mean "detach".** It selects the *runner*:

   ```java
   // RunCommandService.java:107-109
   // If EXTRA_RUNNER is passed, use that, otherwise check EXTRA_BACKGROUND and default to Runner.TERMINAL_SESSION
   executionCommand.runner = IntentUtils.getStringExtraIfSet(intent, RUN_COMMAND_SERVICE.EXTRA_RUNNER,
       (intent.getBooleanExtra(RUN_COMMAND_SERVICE.EXTRA_BACKGROUND, false) ? Runner.APP_SHELL.getName() : Runner.TERMINAL_SESSION.getName()));
   ```

   `background=true` means "headless `AppShell`, don't open a terminal window". We already set it. It has never meant
   "run this in the background and return now".
3. **Output arrives once, at exit**, inside a Binder bundle — hence `TERMUX_MAX_OUTPUT_BYTES` (`host/src/exec/types.ts:214`,
   96 KiB) and the chunked pagination in our client. There is no incremental path, and while a command runs a second command
   cannot ask how far the first got.

## Why backgrounding failed last time

Three independent mechanisms. Only two are ours, and none of them is "Termux killed my children".

**(a) The pipe never reaches EOF, so Termux never answers.** `AppShell` gobbles the child's stdout/stderr and only fires our
`PendingIntent` after both gobblers *join*:

```java
// AppShell.java:200-212 (executeInner)
STDOUT.start(); STDERR.start();
...
int exitCode = mProcess.waitFor();
STDOUT.join();   // blocks until EOF on the pipe
STDERR.join();
```

and `StreamGobbler.run()` reads *"until it ends"* — `while ((line = reader.readLine()) != null)`. So a job started as
`nohup foo &` that **inherits stdout/stderr** keeps the write end of the pipe open: `waitFor()` returns, the join never does,
and no result is ever sent. Our side reports "Termux did not answer within 45000ms". That is the bug we hit.

**(b) Because we hand back a PendingIntent, Termux is designed to SIGKILL us on teardown.** Its own comment:

```java
// TermuxService.java:236-239 (killAllTermuxExecutionCommands doc)
// For TermuxTasks, only tasks that were started by a plugin which **expects** the result
// back via a pending intent will be killed ... The remaining processes will keep on
// running until the termux app process is killed by android, like by OOM, so we let them run
// as long as they can.
```

We always pass one (`TermuxRunCommandClient.kt:273`), which puts every command we run in the "will be killed" bucket —
including when the user taps **Exit** on Termux's notification (`actionStopService()`). Note how narrow the kill is:
`AppShell.kill()` is `Os.kill(pid, SIGKILL)` on the direct child (`AppShell.java:280-286`), and grepping
`setsid|killProcessGroup|pgid` across `RunCommandService`/`TermuxService`/`AppShell` returns **zero hits**. Grandchildren are
never killed by Termux.

**(c) What reaps a detached job is Android.** The instant the task list empties:

```java
// TermuxService.java:853-855 (updateNotification)
if (mWakeLock == null && mShellManager.mTermuxSessions.isEmpty() && mShellManager.mTermuxTasks.isEmpty()) {
    requestStopService();   // stopForeground(true); stopSelf();
```

No foreground notification → Termux drops to cached → on Android 12+ its cgroup is frozen and the phantom-process killer can
reap descendants. **Our own `ClineForegroundService` does not help**: those processes run under Termux's UID, and the freezer
works per-app importance, not "is the CPU awake".

**(d) On a distro workspace, proot is the reaper — and it was the one users actually hit.** Added after measuring on
2026-11-22: `proot-distro login` starts `proot --kill-on-exit` (read out of `/proc/<pid>/args`, not from upstream docs),
which ptraces everything below it and kills the whole tree when its main program exits. Nothing a command does to itself
escapes that — `&`, `nohup`, `disown` avoid SIGHUP and process-group signals, and `setsid` gets the child reparented to
init (`Ss`, ppid 1) *and still killed* — so all four attempts died identically and instantly, which no amount of shell
cleverness on the user's side could fix. The escape is positional, not syntactic: launch from **outside** the dying proot,
as its own `RUN_COMMAND` task (verified alive minutes later as a sibling proot, dead as a descendant).

## The recipe

Six rules, each traceable to the code above. A detached job is:

```sh
mkdir -p "$JOBDIR"
nohup sh -c "$SCRIPT" >"$JOBDIR/$ID.log" 2>&1 </dev/null &
echo $! >"$JOBDIR/$ID.pid"
echo "$JOBDIR/$ID.log"
```

1. **Redirect all three fds.** This alone fixes (a). The parent shell then exits cleanly, the gobblers see EOF, and Termux
   answers immediately with whatever the launcher printed.
2. **Omit the PendingIntent for fire-and-forget**, or keep it and make `onResult` tolerate a late answer instead of dropping
   it (`:311-314`). Keeping it is better — we learn the exit code — but only once late results are accepted. (Since
   2026-12-17 the exit code no longer depends on this: the waiter writes it to the log — see the addendum below.)
3. **Hold a wake lock while any job lives**: `termux-wake-lock` (verified present in a stock Termux `$PREFIX/bin`) keeps
   `mWakeLock != null`, so `updateNotification()` does not stop the service and the cgroup stays unfrozen. Release when the
   job set empties, and bound it — reuse the four lessons from
   [README: keeping a turn alive](../README.md#keeping-a-turn-alive-when-the-user-leaves-the-app): partial lock only, bounded
   timeout that gets re-taken, an unknown state means *stop*, and every teardown reports idle.
4. **Registry of jobs** so state survives an app kill: `~/.cline/jobs/<id>.json` alongside `provider.json`/`approvals.json`.
   Fields: `{ id, target, pid, logPath, cwd, command, startedAt, finishedAt?, exit?, kind }`.
5. **Liveness and cancellation are ours**: `kill -0 "$pid"` for alive/dead, `kill "$pid"` to cancel — which is strictly more
   than we have today (we can cancel nothing). Read output with `wc -c` + `tail -c +<offset>`, one round trip per poll
   (~380 ms measured on this emulator), so a 1-2 s poll reads as live.
6. **Reap**: delete logs/pidfiles older than N hours on boot, and treat a missing pidfile with a dead pid as "finished,
   exit code unknown" rather than an error.

### The channel era: launches must be routed around it (2026-12-17)

When the persistent command channel (`TermuxChannelClient`) became the command path, every `bridge.runCommand` — detached
launchers and MCP dial-ins included — started riding the daemon, where the per-request `timeout` is a real kill and one
`while read` loop answers one command at a time. Detached jobs died at 30 s, concurrent commands stalled behind the
launch for the same budget, and stdio MCP servers died at 30 s too.

The fix is routing, not protocol: a request marked `background: true` — the marker `dialInRequest` already carried — goes
to a dedicated one-shot `TermuxRunCommandClient` in `ClineHostEngine`, the shape this recipe was measured with, and
everything else rides the channel as before. The flag must survive both field-by-field request rebuilds in
`exec/channel.ts` and `exec/target-transport.ts`, and the transport's serializing queue skips background requests —
a launch's promise settles when the job ends, and chaining it would park the probe and everything after it for the job's
whole duration. The probe is unaffected: it polls the pid file for five seconds, and pid/log paths carry a random suffix,
so concurrent launches cannot collide.

### The waiter: exit codes without a registry (2026-12-17)

The original recipe `exec`'d into the job — which made the recorded pid *be* the job (a later `kill` reaches what the
user meant rather than a wrapper), but also meant the task could never report anything: a process cannot write down its
own exit status, so "the process exits and nothing records the code" was a permanent state.

The waiter shape fixes that without a registry. The launcher backgrounds the job (`sh -c '<body>' & jobpid=$!`), writes
**the job's** pid to the pid file — the child execs its way through `proot-distro login` to proot, so `$!` lands on the
same process the exec chain used to record, and one `kill` on the recorded pid still reaches what the user meant — then
`wait`s and appends `EXITED=<code> at <epoch>` to the log before exiting with the job's status. What it adds is a single
shell alive for the job's duration, which is what the old exec chain's task was too: something foreground for Termux
while the job runs.

Semantics that follow, all now stated in the tool's messages:

- Signal deaths record as `128+N` (the shell's own convention, inherited unchanged).
- A task killed by a signal the shell can trap (TERM/INT/HUP — what a forced stop usually delivers) writes
  `KILLED=<signal> at <epoch>` through a trap before it goes, because the waiter's death does not kill the backgrounded
  job and a bare absence cannot say whether the job is still running; only a kill that cannot be trapped (SIGKILL)
  leaves no line at all — a fact to report, not a gap to paper over.
- The probe's "exited" answer tails the log, so the code reaches the model through the path that already exists; nothing
  new crosses the bridge.
- `minishell.ts` runs the launcher end to end (`&` job table, `$!`, `$?`, `wait`, `date +%s`, `sh -c`, `exit <expr>`,
  `{ … }` groups with a trailing redirect, a recorded no-op for `trap`), so the script a device gets is the script the
  tests get. Verified on device with build 17-dec-26-88 (report v3): a job exiting 42 logged `EXITED=42 at <epoch>`
  after its own markers, and a job backgrounded inside a compound command outlived the call boundary. Still owed:
  `kill <pid>` reaching the job inside a distro, and the launch task staying foreground for jobs longer than a minute.

What the waiter still does **not** give is everything a registry would: listing jobs (the `~/.cline/jobs` directory and
its `<id>.pid`/`<id>.log` pairs *are* the listing — the launch message now points at it), stopping through an API, and
being told when one ends.

## One execution model, two targets

`ShellChannel` (`host/src/exec/channel.ts`) is one-shot by design: `{command, cwd, env, timeoutMs} → {stdout, stderr,
exitCode}`. Add the long-lived sibling beside it, not on top of it:

```ts
export interface JobBackend {
  start(req: { command: string; cwd?: string; env?: Record<string, string>; kind?: string }): Promise<JobHandle>;
  status(id: string): Promise<JobStatus>;                       // running | exited | unknown
  output(id: string, offsetBytes: number): Promise<{ text: string; nextOffset: number }>;
  cancel(id: string): Promise<void>;
}
```

New RPCs in `host/src/rpc/services/` so the webview and the agent can both use them; `test/rpc-surface-parity.test.ts` then
shrinks its `UNAVAILABLE` list, and any new `native.*` name must be pinned by `test/boot-host-options.test.ts` (that seam is
untyped — see the README's warnings).

- **Termux / distro backend** implements the recipe with plain shell. A distro guest needs the script wrapped by
  `createTargetTransport`, and `nohup` inside a proot container has not been tested — flag it as unverified, do not assume.
- **SSH backend is easier**, because SSH already gives us everything Termux withholds: `NativeSsh.exec` streams output by push
  (`app/src/main/kotlin/ai/cline/host/NativeSsh.kt:472`, and the JSch rule that a closed channel yields nothing), the session
  is kept alive between tool calls (`KEEPALIVE_MS = 15_000`), and there is no Binder bundle to fit into. Two implementations
  are possible and should be chosen deliberately: hold an exec channel parked in Kotlin per job and buffer its stream (true
  streaming, dies with the connection), or the same `nohup`+pidfile recipe remotely (survives reconnects, polled).
  Recommendation: pidfile + polling for parity of semantics, parked channel only for "attach to this job now".
- **Concurrency: Termux is fine, our own runtime is the constraint.** Checked against termux-app `master`:
  `TermuxService.createTermuxTask()` calls `AppShell.execute(...)` per command (`TermuxService.java:464-480`) and
  `RunCommandService` has no queue at all — concurrent `RUN_COMMAND`s each get their own AppShell. Our Kotlin client matches
  that (`pendingIds` is a keyed concurrent set, `TermuxRunCommandClient.kt:158`). The serialisation people remember is
  elsewhere: the **SSH** lane (`CommandClient.kt:85`, thread `cline-ssh-commands`) and the **Javet host thread**, which
  `runCommandSync` parks for up to `SYNC_COMMAND_WAIT_MS = 6_000` (`ClineHostEngine.kt:90`).

  **That is much smaller than it looks, and MCP is not the reason to widen it.** The sync lane has exactly four callers — boot.js's
  fs shim reading a file, its base64 variant, a directory listing, and a kind probe (`app/src/main/assets/host/boot.js:1397-1423`)
  — all reads, each one Termux round trip, which measures ~380 ms. Six seconds is the ceiling on a *wedged* command, not the
  typical park. And MCP is request/reply: we only ever await something we asked for, so there is no "out of the blue" case to
  miss. If a notification does arrive while the thread is parked, it sits in the socket's TCP buffer and is read as soon as the
  thread frees — buffered, not lost. The one rule that follows: **never route streaming (job output tails, MCP notifications)
  through the sync fs lane**; keep polls on `backend.exec`. Beyond that, leave it alone.

## MCP: stdio servers over a pipe

The wall today is real and correctly described in [README: MCP on a phone](../README.md#mcp-on-a-phone): an app at
targetSdk ≥ 29 cannot spawn into another UID, and `STDIO_UNSUPPORTED` (`host/src/mcp/core-runtime.ts:37`, filtered at `:300`)
is honest. But the README's rejected-FIFO argument assumed a stdio server needs **shared files or a spawned child**. It needs
neither — it needs two byte streams, and there are two ways to get them here.

### The seam is `McpServerClientFactory`

`InMemoryMcpManager` takes a client factory (`sdk/packages/core/src/extensions/mcp/types.ts:143-157`), and
`core-runtime.ts:140` currently hands it the default one, which branches on transport type (`client.ts:1021-1028`): stdio →
`StdioMcpClient`, which calls `node:child_process.spawn` locally; anything else → a URL client over injected fetch. **So
Android supplies its own factory**: delegate to the default for `sse`/`streamableHttp`, and return a client that speaks MCP
framing over a byte pipe we provide for `stdio`.

That one decision deletes most of what this document originally proposed: no HTTP server in the app, no port forwarding, no
shim installed on any host, and no `@modelcontextprotocol/sdk` tree pulled into the host bundle — the interface is five
methods (`connect`, `disconnect`, `listTools`, `callTool`, optional `readResource`). It also makes stdio behave identically on
Termux and SSH, because to both of them the transport is "a pipe".

**Why the Termux half works at all.** That pipe has to be opened from *inside* Termux, which is the part that was unproven.
Two probes on `emulator-5554`, with nothing installed in Termux beyond its bootstrap:

```
$ run-as com.termux .../bash -c 'exec 3<>/dev/tcp/127.0.0.1/4321 && echo DEV_TCP_OK && echo hello-from-termux-bash >&3'
DEV_TCP_OK
listener received: hello-from-termux-bash

$ run-as com.termux .../bash -c 'exec 3<>/dev/tcp/127.0.0.1/4324 && exec .../cat <&3 >&3'
listener sent "ping-1\nping-2"; both came back echoed through the child
```

So: `bash` net-redirections are compiled in, an app-domain process may connect out to loopback from Termux's UID, and a child
process attached across `exec` keeps that socket as its stdin/stdout. The Termux half of the bridge is two lines — and **our
app is the listener**, which is the direction `LoopbackTransferServer.kt:128` already ships (bind `127.0.0.1`, refuse
non-loopback peers):

```sh
exec 3<>/dev/tcp/127.0.0.1/<appPort> || exit 1
exec "$RUNTIME" $ARGS <&3 >&3 2>>"$LOG"        # the stdio MCP server, wired to us
```

### One interface, two pipes

```ts
interface McpPipe {
	/** Raw bytes out. Framing is the client's job, not the pipe's — see the note below. */
	write(bytes: Uint8Array): Promise<void>;
	onBytes(listener: (bytes: Uint8Array) => void): void;
	onClose(listener: (reason: string) => void): void;
	/** Termux only: stderr is a file there, not a stream. SSH gives a real second stream. */
	onStderr?(listener: (text: string) => void): void;
	close(): Promise<void>;
}
```

**The pipe carries bytes, not lines.** Tempting to line-split in Kotlin — MCP's newline mode makes it look free — but the framing
negotiation below has to retry with `Content-Length`, whose body may contain newlines and would be corrupted by a reader that only
speaks lines. So the transport is a dumb byte pump on both targets, the TS client owns both framers (mirroring `StdioMcpClient`),
and chunk boundaries are arbitrary and buffered there. One place knows the protocol; the alternative is the same state machine twice.

- **SSH: a dedicated exec channel.** `session.openChannel("exec")` with the server's command line, no pty, and its
  stdin/stdout *are* the transport — on a second channel or session so it never contends with tool commands. No port
  forwarding, no listening socket on the remote host, and nothing installed there beyond what the server itself needs. What
  has to be built is small but real: `NativeSsh.exec` gathers until the far side closes (`NativeSsh.kt:472-498` — a 25 ms poll
  loop into `BoundedSink`s), so an MCP session needs an **interactive channel mode**: chunks pushed to a callback instead of
  accumulated, and the channel's `OutputStream` exposed for writes. Keep the existing rule that both streams are attached
  *before* `connect()`.
- **Termux (and a proot guest): one dialer, native bash.** The app accepts one connection per server on a loopback port it
  binds itself, then treats that socket as the pipe — raw bytes, not HTTP (see *The socket on the phone*).

  ```sh
  exec 3<>/dev/tcp/127.0.0.1/<appPort> || exit 1
  # native server:
  exec "$RUNTIME" $ARGS <&3 >&3 2>>"$LOG"
  # guest server: same socket, exec *into* the distro — the dialer stays Termux's bash
  exec proot-distro login "$ALIAS" -- "$GUEST_RUNTIME" $ARGS <&3 >&3 2>>"$LOG"
  ```

  **A guest needs no `/dev/tcp` of its own.** Net redirections are a compile-time option of bash and Termux's has them; the
  guest only supplies the server runtime, because the socket arrives as inherited fds across `bash → proot-distro → proot →
  guest process`. Two things to confirm rather than assume: that proot really passes those fds through (one probe:
  `… -- sh -c 'cat'` wired to a listener), and that **stderr never reaches the socket** — proot prints `proot info: …` lines,
  so `2>>"$LOG"` is load-bearing for framing, not tidiness.

### The socket on the phone: raw TCP, and why nothing else will do

`java.net.ServerSocket` bound to loopback — the same five lines `LoopbackTransferServer` uses (`ServerSocket(0, 16,
InetAddress.getByName("127.0.0.1"))`, one accept thread, `:128-140`). Reuse that *pattern*, not that class: it speaks minimal HTTP
with 60 s one-shot slots, which is request/response by construction, whereas a pipe is a long-lived duplex stream with an ordered
write queue. Two listeners on two ports is fine and simpler than making one server serve both shapes.

**Why raw TCP beats every alternative is a constraint about the far end, not this one.** The only dialer guaranteed to exist on the
target is bash's `/dev/tcp` net redirection (compiled into Termux's bash), which speaks plain TCP — no Unix domain sockets, no
websocket client, and no HTTP client that can hold a duplex body open. `nc`, `netcat`, `socat` and node are all absent from a fresh
Termux (see the runtime note under *Three designs that are worse*), so any design that needs a smarter dialer is really one that
requires `pkg install` before a server can connect. Plain TCP also happens to be what an SSH exec channel *is*, which keeps one
`McpPipe` interface honest across targets.

The decisions that come with it:

- **Bind loopback, period.** `0.0.0.0` here means any app on the device — or anything on the Wi-Fi — can drive the agent's tools.
  There is no per-app isolation on Android loopback, so the port alone is not a boundary.
- **A token in the first line, then close.** Any installed app can dial our ephemeral port. The launch command carries a random
  per-connection secret and the listener accepts nothing until `cline-auth <token>\n` arrives; mismatch or timeout ⇒ close with no
  reply. `/proc/<pid>/cmdline` is readable only by the same UID, so Termux sees its own token and nobody else does — but keep it out
  of logcat and out of the launch *log* file, which is world-readable inside the workspace.
- **One live connection per registration.** A second accept while one is open gets closed immediately; the accept loop must survive
  rejecting it (an unhandled exception there silently kills the listener, which reads as "server won't connect").
- **Bytes cross the bridge base64, in ~64 KiB reads**, and inbound delivery goes through the existing settle path — post to
  `hostHandler` and call a global like `__clinePipeChunk(id, base64, error)` exactly as `settleOnHostThread` does for commands and
  sftp (`ClineHostEngine.kt:126`, `615-623`). Never call into Javet from the socket thread.
- **Writes serialize on a per-connection queue.** MCP multiplexes concurrent `tools/call`s onto one stream; two host threads
  writing to the same socket can interleave mid-message and corrupt both. Lock or single-thread the writer.
- **Close is the kill signal.** Closing the socket gives the guest EOF on stdin, which is how a well-behaved stdio server exits — no
  `kill` needed (and RUN_COMMAND gives us nothing to `kill` with anyway). Then drop the listener so the port stops being an offer.
  Stderr is already in `$LOG`, fetched tail-16 KiB through `readBytes` when we need to explain a failure.
- **`$LOG` lives outside the workspace**, at `<filesDir>/host/mcp/<server>.log`. A log beside the user's project shows up in
  `git status` and in the agent's own file listings, and a chatty server writes without ever stopping — so truncate on connect
  (`> "$LOG"`) instead of appending forever, read only the tail, and keep one file per server name. Detached *job* logs share the
  problem (open questions below), but a bridge log is the worse case: nobody is watching it while it grows.

**Ports: bind 0 and read it back — never choose one.** `ServerSocket(0, …)` asks the kernel, which allocates from the ephemeral
range; measured on this emulator, `/proc/sys/net/ipv4/ip_local_port_range` is `32768–60999`, so that band arrives for free. A
pick-a-number-and-retry loop is strictly worse: probe-then-bind is not atomic (anything can take the port in between), and only the
kernel knows a number is unavailable because an outbound socket holds it as a source port or a connection sits in `TIME_WAIT`. It also
removes the failure mode someone will otherwise reach for — deriving a port from the server's name, for debuggability — which is a
free denial of service: any app that binds that number first makes the server unconnectable forever. A failed bind *with port 0* means
something structural (no ports left, or SELinux), so surface it once into the server's `lastError` the way `ensureStarted()` does
(`LoopbackTransferServer.kt:136-139`) instead of trying more numbers.

Two follow-ons. **Bind before launching**: the listener must already be accepting when the guest dials, and port + token ride into the
command line, so there is no discovery step to get wrong. And **one listener per server**, because teardown then reduces to `close()`
— port freed, accept thread exits — which is what the per-server idle grace needs anyway; a shared multiplexing listener would need its
own "close when the last one goes" bookkeeping to save ports we do not need to save. The risk worth watching is not collision but
leakage: every forgotten listener is a held port plus a daemon thread, so disposal must close all of them.

For **SSH workspaces there is no socket at all**: we launch the server ourselves over a dedicated exec channel, so its stdin/stdout
*are* the pipe (`NativeSsh.exec` has to grow an interactive mode — it gathers until EOF today, `NativeSsh.kt:472-498`). Nothing on
the remote host listens, and nothing needs installing there beyond the server's own runtime.

### Three clocks — do not conflate them

There are three independent timeouts in this stack and **none of them limits how long a server may run**:

| Clock | Value | What it bounds | Where |
|---|---|---|---|
| Connect / `initialize` | 10 s per attempt, overridable by the server's `timeout` | The handshake on a connect — nothing afterwards | `mcp/client.ts:64` (`DEFAULT_MCP_CONNECT_TIMEOUT_MS`) |
| Per MCP request | **60 s default**; per-server `timeout` in seconds, clamped 1-3600 | Waiting for *one* response (a `tools/call`, a `tools/list`) | `shared/src/mcp.ts:10-12`, applied by `resolveMcpRequestTimeoutMs` (`mcp/client.ts:235`) |
| Process lifetime | **None** | Nothing kills a server on a clock. It ends when the user toggles/restarts/deletes it, on our idle teardown, or when Android does | — |

Three consequences for this design:

- **A long-running tool is a settings value, not a code change.** `McpService.updateMcpTimeout` is already implemented here
  (`android/host/src/mcp/service.ts`), so raising one server to 600 s is a panel edit; core's timeout message says exactly that. The
  3600 s clamp exists to catch milliseconds-as-seconds mistakes, and work that genuinely needs more than an hour should not be one
  tool call anyway — the server returns a job id and the agent polls, which is the same shape as our detached commands.
- **MCP must never ride a command budget.** The Termux watchdog (`TermuxRunCommandClient`: `timeoutMs + 15 s`, so 45 s at the
  30 s default) and core's `bashTimeoutMs` (30 s per command by default) exist for shell invocations. A bridge is a socket: if
  starting the server goes through a `RUN_COMMAND`, only
  that *launcher* may be subject to the ceiling — never the tool calls flowing down the pipe afterwards. This is exactly the kind of
  accidental coupling to introduce while wiring the dial-in bridge, and it would look like "MCP servers time out at 45 seconds".
- **The 30 s number in core's comments is not ours.** `HUB_DEFAULT_COMMAND_TIMEOUT_MS` (`shared/src/hub.ts:843`) bounds *hub* RPCs,
  and Android runs runtime kind `"local"` with no hub (`host/src/agent/core-factory.ts:115`). Those comments explain why hub
  deployments keep connect budgets tight; we do not inherit that cap.

One thing to measure rather than assume: `npx` startup is slower on a phone than on desktop, so raising the *default* for stdio
servers here (leaving the per-server field authoritative) may simply be correct.

**Why `npx` comes up at all.** It is not something Cline or this bridge requires — it is what most published MCP servers document
as their launch line (`command: "npx", args: ["-y", "@modelcontextprotocol/server-…"]`), marketplace entries included. A stdio
handshake cannot begin until the runtime has found and loaded the package, so all of that resolution lands inside the connect
budget above; core measured 3-6 s warm and ~20 s worst case for launchers on desktop (`mcp/client.ts:55-58`). Two things make it
worse here: node is not in base Termux at all (`pkg install nodejs` first, like python), and an uncached `npx` reaches for the
network — so a phone with no connection cannot start that server even once.

Which points at the cheap fix, worth stating in the add-server form: **install the server once and name its runtime directly**
(`node ~/.npm/…/server.js`, or a venv python), or prefer servers shipped as single native binaries — Go/Rust builds start in
milliseconds and need neither cache nor network. Our bridge runs whatever `command` the config holds; nothing prefers `npx`.

### What a pipe client still owes the protocol

`StdioMcpClient.connect()` is the reference (`client.ts:248-291`) and its behaviour must be matched, not guessed at:

- **Framing negotiation.** Send `initialize` newline-delimited; on failure tear the process down and retry with LSP-style
  `Content-Length` framing, then send `notifications/initialized`. "Tear down" means close the channel / kill the bridge and
  start it again — both targets can do that, and doing it *inside* connect is what lets a framed-only server work.
- **A connect budget of its own** (`DEFAULT_MCP_CONNECT_TIMEOUT_MS`), separate from the request timeout: a cold `npx` start is
  slow and must not read as a dead server.
- **Server-initiated requests.** Over stdio the server may call *us*: `roots/list`, `sampling/createMessage`, elicitation.
  Answer `roots/list` with the workspace root — it is free, and several servers refuse to work without it — and reply
  JSON-RPC method-not-found to the rest rather than leaving a request pending forever.
- **stderr into the error text.** Keep a capped buffer as `StdioMcpClient` does (16 KiB). "Server exited" with nothing else is
  not actionable, and this is exactly where a missing `node` will show up.

- **Disconnect has a hard budget.** Core gives a stdio server 250 ms to shut down gracefully and 2 s forced
  (`sdk/packages/core/src/extensions/mcp/client.ts:78-79`), so `disconnect()` cannot wait on a polite `SIGTERM` round trip into
  Termux or an SSH channel. Send it, don't wait; escalate to `SIGKILL` (and close our half of the socket immediately, which is
  usually enough — the server sees EOF). A disconnect that stalls shows up as slow session switching, not as an MCP error.
- **A closed pipe must fail every pending request.** When the socket dies mid-call — server crashed, Termux swiped away, SSH channel
  dropped — reject each in-flight `tools/call` with the stderr tail instead of leaving a promise pending. A hung `callTool` parks the
  whole turn and reads as "the agent froze" rather than "a server died". The same applies to turn cancellation: fail the request and
  let the server keep whatever it started, since we cannot un-run a tool from here.

### Three designs that are worse, for the record

- **An HTTP face in the app** — accept POSTs on loopback and frame them onto the socket. Only necessary if there were no
  factory seam; with one, it buys an HTTP server, SSE semantics, a `GET` channel for server-initiated messages, and pressure
  on `HTTP_MAX_STREAMS = 4` (`ClineHostEngine.kt:114`) in order to emulate a pipe that already exists.
- **SSH port forwarding** (`setPortForwardingL`) plus a stdio-to-HTTP shim running on the remote host. The instinct behind it
  was wrong: JSch hands us the process's stdin/stdout directly on an exec channel, so forwarding would open a listening port
  on someone else's machine and require installing something there — both costs the direct pipe does not have.
- **`supergateway` (or any stdio↔SSE shim) inside Termux**, so the phone could reuse core's existing URL client and skip writing
  an `McpServerClient` at all. Genuinely tempting, and still wrong: it makes *node plus npx plus a network route* a prerequisite for
  connecting any server (the cold-start cost discussed above, paid before a single tool exists), adds a second process per server,
  puts an **unauthenticated** SSE endpoint on loopback where our own token'd pipe need not be, and routes every message through the
  bridged `fetch` — including the streaming half, against `HTTP_MAX_STREAMS`. It buys back SDK reuse at the price of the one thing
  the raw socket is chosen for: working with only bash already installed.

**What no design avoids: the server's own runtime.** `npx @modelcontextprotocol/server-x` needs node; a Python server needs
python+pip. That is inherent to running somebody else's server on a phone, not a limitation of the bridge — and it is the only
thing in this whole design that still requires installing something. Measured on this device: `node`/`npm`/`npx`,
`nc`/`netcat`, `socat`, `jq`, `git`, `openssl` are all absent from a stock Termux, and the `python3.14` that is present came
from a later `pkg install` (its mtime is its `.deb` build date, 2026-11-05, while the bootstrap set — `bash`, `curl`, `tar`,
`unzip` — shares the extract stamp 2026-11-16 23:05). Treat "python exists" as an accident of this AVD until proven on a fresh
install. Detect the need from `command[0]` or the file's shebang and offer the matching `pkg install nodejs` /
`pkg install python` through the existing copy-and-open flow (`Fix.COPY_COMMAND`) rather than failing with "command not found"
three tool calls later.

**Config must stay out of the shared file.** Do **not** write the derived URL into `cline_mcp_settings.json` — VS Code and the
CLI read that file verbatim, and a desktop would try to reach the phone's loopback. Keep the user's original `command` entry as
written and hold `{ port, pid, logPath }` in host-local state next to `provider.json`. The two places that currently refuse
stdio change together: `STDIO_UNSUPPORTED` (`core-runtime.ts:37`, whose wording a test asserts) becomes an action — *"run this
server on the device"* — and `normalizeTransportType` (`host/src/mcp/payload.ts:157-174`) stops rejecting `stdio` for that path.

### Lifetime, cleanup, and the battery

The properties that decide whether this is a feature or a drain:

- **App dies ⇒ server dies.** The loopback listener goes with the process, the server sees EOF on stdin and exits. That is the
  default we want; do not add reconnect logic that fights it.
- **Termux's "Exit" kills bridges that carry a PendingIntent** (`TermuxService.java:236-239`) — an expected disconnect, which
  the panel should show as disconnected rather than retry forever.
- **Battery is a warning, and here it earns a policy.** Teardown on idle is decided (see
  [Connection lifetime](#connection-lifetime-live-during-work-gone-when-idle)): local bridges die after a grace window, remote
  sockets stay connected. What the warning governs is *how* — a burst of turns must stay warm so nobody pays a cold `npx` mid-task,
  and nothing may outlive its grace and hold the phone awake. The panel still says the cost plainly where a local server is enabled:
  keeping it running keeps Termux out of cached state. The lock rules are mandatory either way: `PARTIAL_WAKE_LOCK`, bounded timeout
  re-taken while work exists, an unknown phase meaning stop, and every teardown reporting idle.
- **One listener per server, closed with it.** Bound ports are cheap but each is a shared-loopback surface; nothing should
  outlive the job that opened it.

### SSH workspaces

MCP needs no new transport here — the exec channel *is* the pipe, and that is strictly easier than Termux: no SELinux spawn
rule, no detached-process recipe, no loopback token, and output already streams. What SSH still wants from this document is
**jobs**, where the same asymmetry applies: only durability across reconnects needs the pidfile recipe, not observability.
Keep one `JobBackend` interface and let each target answer `status` its own way, so "start it, keep working, ask later" reads
identically on Termux, a distro, and a remote host.

Two SSH-specific costs to measure before building:

- **sshd caps concurrent sessions** (`MaxSessions`, OpenSSH default 10), and MCP channels, tool commands and picker health
  checks all draw on it. Session-per-MCP-server is more robust than many channels on one session, but multiplies key exchange;
  decide with a real sshd rather than by taste.
- **A long-lived idle channel dies to NAT** unless keepalive runs on *its* session — `KEEPALIVE_MS` exists for the command
  session (`NativeSsh.kt:114`) and does not automatically cover a new one.

## The MCP screen has to be finished first

Two things a user hits today, before any pipe work matters. Both block the feature's credibility and neither needs the phone's
process model solved.

**1. The marketplace opens and errors.** `App.tsx:98` renders `MarketplaceView` with no platform gate, and that view calls
`getMarketplaceCatalog` / `listMarketplaceInstalledEntries` on mount
(`apps/vscode/webview-ui/src/components/marketplace/MarketplaceView.tsx:1017,1023`). All seven `MarketplaceService` methods are
declared unavailable here (`android/host/test/rpc-surface-parity.test.ts:173-179`), so the screen answers *"No handler for
MarketplaceService/getMarketplaceCatalog"*. Choose one rather than drifting:

- **Gate the entry on `PlatformType.STANDALONE`** — the idiom already used for device attachments in
  `webview-ui/src/components/chat/chat-view/utils/deviceFiles.ts` — so the marketplace is simply unreachable on a phone. One
  condition, no new surface, honest about what this host does.
- **Or implement it**: the catalog is one bridged `fetch`, and install is a settings write. But a marketplace entry is normally a
  *stdio* server (`npx …`), so installing one only makes sense once stdio works. That ordering argues for gating now and
  revisiting alongside the pipe client.

**2. There is no way to add a local server.** `McpConfigurationView` has exactly two tabs — "Remote Servers"
(`AddRemoteServerForm`) and "Configure" (`McpConfigurationView.tsx:69-83`). Desktop adds stdio servers by editing JSON, which is
what `openMcpSettings` points at; on Android that RPC deliberately throws with the file path and an `adb shell run-as … cat` hint
(`android/host/src/mcp/service.ts`). So even with a working pipe client, adding a server takes a terminal.

Note there is **no proto RPC for creating a local entry** at all — `apps/vscode/proto/cline/mcp.proto` has toggle, updateTimeout,
addRemote, restart, delete, toggleToolAutoApprove, openSettings, authenticate, getLatest, and the subscribe stream. Minimum viable:

- `McpService.addLocalMcpServer(AddLocalMcpServerRequest { name, command, repeated args, map<string,string> env })` →
  `McpServers`, handled by writing the entry into the settings file the runtime already reads, then `refresh()`;
- a **"Local Servers" tab** beside "Remote Servers", gated on standalone like the marketplace gate, shaped after
  `AddRemoteServerForm` (name, command, args, env rows) so validation and error styling are reused rather than re-invented;
- stdio rows get real status instead of the forced `disconnected` (`android/host/src/mcp/core-runtime.ts:233`), and their actions
  map to what exists: restart, delete, toggle.

Keep `authenticateMcpServer` refusing (its message already explains that OAuth needs a local listener we cannot serve) and keep
`openMcpSettings` throwing with the path. Both are honest; neither should get a fake success.

## Connection lifetime: live during work, gone when idle

Decided: MCP connections do not outlive the work. Tear a connection down once the phone goes idle and re-establish it when the next
message arrives — Cline should pay for MCP only while it is actually doing something. Two facts make this cheap rather than clever:

- **Nothing is lost by being disconnected between turns.** Tool definitions are assembled at turn start (`createMcpTools` output is
  cached and appended as `config.extraTools` — see README, "Tools reach the model through the per-turn config"), and core never
  *consumes* `notifications/tools/list_changed`; it only sends `notifications/initialized`
  (`sdk/packages/core/src/extensions/mcp/client.ts:289`). A server that is not connected mid-turn contributes nothing today either,
  so connecting at turn start matches how tools already reach the model.
- **The seam already exists.** `TurnTracker.onPhase` (`android/host/src/agent/turn-tracker.ts:38-56`) publishes exactly "a turn is
  live" and already drives the foreground service and wake lock. MCP teardown rides that signal rather than inventing a timer, and
  `manager.connectServer` / `disconnectServer` / `refreshTools` (`sdk/packages/core/src/extensions/mcp/manager.ts:102,109,156`)
  with `McpRuntime.refresh()` (`android/host/src/mcp/core-runtime.ts:57-58`) do the work.

Three refinements, because per-*message* teardown would be worse than what we have now:

1. **Tear down local bridges, leave remote connections alone.** The battery cost is a process kept alive on the phone — Termux out
   of cached state, plus a wake lock — not an idle HTTPS socket, which is nearly free to hold and costs a full TCP + TLS + MCP
   initialize to rebuild. So stdio bridges (Termux, distro) die when idle; http(s) servers stay connected and are only *re-checked*
   at turn start. Most of the saving, none of the per-message latency for the servers supported today.
2. **Idle grace, not instant teardown.** Turns arrive in bursts — 10-30 of them over a few minutes, with approvals and follow-ups
   seconds apart. Re-spawning `npx` at every boundary (3-6 s warm, up to ~20 s cold per the budgets in `client.ts:49-74`) would add
   minutes to one task for no real saving. Start the grace timer at 60-120 s after the phase goes idle: a burst stays warm, and
   everything is still released when the user actually stops. It also has to release on the same signal the wake lock does — a
   server kept alive past the last teardown would hold the phone awake (see the existing wake-lock rules).
3. **Stateful servers need an opt-out.** Some stdio servers carry state across calls: Playwright/Puppeteer keeps a browser open,
   others hold a DB session or a built index. Tearing those down between messages silently breaks "open the page" … next message
   "click the button". Default to teardown; give the row a `persistent` flag with one line of explanation ("keeps running while
   Cline is idle").

**As shipped (2026-11):** teardown rides a **timer**, not `TurnTracker.onPhase`. The phase signal turned out to be the wrong clock for
two reasons the design above did not anticipate: reading the MCP panel is activity that produces no turn and no traffic, so a bridge
closed while someone was looking at its row; and nothing may close bridges when the app leaves the foreground, because a turn keeps
running minimized (`ClineForegroundService`) and cutting its sockets to save battery would only fail the user's request. So
`wakeForUi` (panel opened) and `verifyBeforeTurn` (message sent) both mark `lastActivityAt`, and one sweep closes a bridge quiet for
`MCP_IDLE_TIMEOUT_MS` (5 min) provided MCP itself has been quiet for `ACTIVITY_GRACE_MS` (45 s). The other decisions above held: remote
connections are never swept, stdio-only teardown, fast close by EOF rather than a polite round trip, workspace switch drops pipes, and
`"persistent": true` sits out the sweep.

The mechanics that follow:

- **Reconnect at turn start, bounded by the connect budget only** (10 s per attempt, `DEFAULT_MCP_CONNECT_TIMEOUT_MS`,
  `sdk/packages/core/src/extensions/mcp/client.ts:64`). A server that cannot make it
  leaves its tools out of this turn — absent beats broken — and the panel says which.
- **Teardown must be fast or it delays idle.** Core gives stdio 250 ms graceful / 2 s forced (`client.ts:78-79`); a blocking kill
  pushes the idle phase, and therefore wake-lock release, later than the user expects. Send `SIGTERM`, close our half of the socket,
  never wait on a polite round trip into Termux.
- **Switching workspace is a teardown.** A stdio server runs on the current target; moving to another distro or SSH host drops and
  re-establishes against the new one. Nothing may assume an old pipe is still valid.
- **Optional, if latency hurts:** reuse the previous turn's cached tool list while reconnecting in the background, and await the
  connection at *tool execution* time rather than before the model call. More machinery; only worth it if measured first-token delay
  is unacceptable.
- **One manager per host, so the grace window is app-wide.** `InMemoryMcpManager` is built once in `createMcpRuntime`
  (`android/host/src/mcp/core-runtime.ts:140`) and shared by every session and both webview surfaces. "Task-scoped" above means scoped
  to *activity*, not one connection set per task — so the idle timer must consider all live sessions, or a second window's turn gets
  its servers torn down underneath it.
- **A reconnect implies a rebuild.** The agent tool array (`agentTools`) is rebuilt on connect/restart/edit (same file,
  `:151-153`, `:256`); the idle-reconnect path has to trigger that too, or the model spends its next turn without tools it actually has.

## Target support matrix

Where each capability actually stands per execution target. "Unproven" means the design says it should work and nothing has
measured it — treat those as the work, not as footnotes.

| Capability | Termux (native) | proot distro | SSH host |
|---|---|---|---|
| Foreground command today | Works, 45 s ceiling | Works, same ceiling + transport wrap | Works; `CONNECT_TIMEOUT_MS`/caller budget, output buffered to 1 MB |
| Detached job (start, return now) | Recipe designed; **unproven** end-to-end | Same recipe inside the guest; unproven (`nohup`, and whether a kill of the proot parent takes the guest child with it) | Easiest — either a parked channel or `nohup`+pidfile for reconnect survival |
| Output polling | `tail -c +N`, ~380 ms/round trip | Same, through the transport wrap | Better: push streaming already exists; polling only for durability |
| Cancellation | `kill $pid`; we can cancel nothing today | proot is ptrace-only (no PID namespace), so pids are host-visible — but issue the kill on a channel that can signal it | Close the channel, or `kill` remotely; both cheap |
| Stays alive when Cline is backgrounded | Needs `termux-wake-lock` + registry; **unproven** | Same UID/cgroup as Termux, so the same lock covers it — unproven | Not our problem: the process lives on the remote host |
| stdio MCP | Dial-in socket — runner concurrency OK in source, **unproven on device**; the detached recipe itself is unproven | Same dialer (native bash), guest supplies only the runtime; fd inheritance through proot unproven | Dedicated exec channel — no new transport at all, least risky of the three |

## Open items and decisions taken

**1. Long commands need a waiting strategy, not just a detached process.** With "proceed while running" out of scope, the
agent still calls `run_commands` and waits — so Android's executor becomes *patient*: start the job detached (so Termux answers
in under a second and our 45 s watchdog stops firing), then poll `tail -c +N` until it exits. That is entirely host-side — no
schema change, no new tools — but two things must be true:

- **`bashTimeoutMs` gets raised.** Android passes no tools config today, so core's default cuts the call at 60 s
  (`definitions.ts:511-533`). Detaching without raising it only moves where the wait dies.
- **Cancellation ships in the same change.** A command that can now run ten minutes and still cannot be killed is worse than a
  45-second one. The hook already exists and we ignore it: `ShellExecutor` is `(command, cwd, context: AgentToolContext)`
  (`extensions/tools/types.ts:80-84`) and `context.signal` is what desktop's executor uses to kill its child
  (`executors/bash.ts:727`, `820`); Android's `bash(command, cwd)` simply stops at two parameters. Accept the third, kill the
  job on abort. Poll with a bound on retained output too — keep head and tail, drop the middle: core truncates tool results
  anyway, and a chatty build at ~380 ms per round trip would otherwise spend the budget on `tail`.

If we ever *do* want the agent to work while something runs, the pieces are already there on the core side (see the note at the
top): a detachable command is registered per `executionId` and released by `proceedWhileRunning(sessionId, toolCallId)`. What is
missing is reachability — the controller is instantiated privately in `LocalRuntimeHost`, so a host that supplies its own bash
executor has nothing to register with. One injection point plus Android's job registry would close it; no schema change, and the
webview button would start appearing on its own via `emitUpdate({ detachable: true })`.

**2. Where a stdio server runs: decided — the workspace target.** The command always runs on the machine the workspace points at:
native Termux, inside the proot distro, or the SSH host. No `target` field; only the pipe differs by target — dial-in socket over
loopback for Termux and distros (because `RUN_COMMAND` cannot hold a stream), and the exec channel's own stdin/stdout for SSH,
which needs no `/dev/tcp` at all since we spawn the process and already own its pipes. Two residuals, both about honesty rather
than design:

- **Name a missing runtime.** Settings are shared across clients through `~/.cline/data`, so an entry authored on desktop
  (`command: npx`, or a macOS absolute path) will land on a phone whose current target lacks it. The row should read "node not found
  in the Alpine guest — install it there, or switch workspace", not a spawn error.
- **Show the target on the row** ("runs on: Alpine / dev-box.example"). The same command name exists in two places at two versions,
  and this is the only place a user can tell which one answered.

Dropped as non-issues by decision: MCP tool-schema weight (the models used here are remote with 256k+ context, so no meter needed)
and plaintext `env` in the settings file (workspaces are trusted environments the user chose). The one rule that survives from the
security discussion is narrower than either: do not hand **Cline's own** credentials into a third-party server's environment.

One SSH note while we are here: build the MCP channel on `NativeSsh.newSession` rather than a fresh connect — key resolution,
`BatchMode`, and `KEEPALIVE_MS` all live there, and every past "SSH works from one screen and fails from another" bug came
from a second copy of that setup (`SshTarget.command()` exists for the same reason on the shell side).

## Security

- **Loopback is not per-UID isolation.** Any app on the device can dial `127.0.0.1:<port>`. So: bind `127.0.0.1` only (never
  `0.0.0.0`), take the port from `bind(0)` instead of choosing one, require the per-connection token as the **first line** before any
  JSON-RPC is honored, and close the listener when the bridge dies — the same one-shot-token shape `LoopbackTransferServer` uses,
  adapted to a stream that stays open.
- **Never pass Cline's own credentials into a server environment.** Per-server keys go in a `0600` file inside Termux home —
  which is readable by anything running as Termux, including that server; say so in the UI rather than implying a secret store.
- **Agent-run code and job-run code are the same UID.** A background MCP server can read everything the agent can. That is the
  standing cost of Termux-as-runtime, unchanged by this design — but backgrounding makes it persistent instead of per-call, so
  the approval card for "start a server" should be worded accordingly.
- **Nothing binds a port on an SSH target.** The pipe rides the authenticated session, so a remote MCP server is reachable
  only by this app's connection — no listener to defend, no firewall question, nothing installed.

## Sequencing

| Phase | Deliverable | Cost |
|---|---|---|
| 0 | The MCP screen: gate or wire the marketplace, add `addLocalMcpServer` + a Local Servers form, and reconcile servers at turn start — none of this needs stdio, and the reconcile helps today's http servers immediately | 1-2 d |
| 1 | Detached jobs + `kill`-based cancellation + patient polling inside the host executor, and `bashTimeoutMs` raised | 2-3 d |
| 2 | `McpServerClient` over an `McpPipe`, with fake-pipe tests (framing negotiation, `roots/list`, stderr) — no device needed | 1 d |
| 3 | SSH interactive exec channel → stdio MCP on a remote host | 1 d |
| 4 | Termux dial-in bridge (native + guest) → stdio MCP on the phone, plus real status on stdio rows | 2-3 d |

Phase 0 is the only one users feel immediately — an error screen and a missing form are what the MCP feature *is* to them today.
Connection lifetime splits across these: the turn-start re-check belongs to Phase 0 and helps http servers right away, while idle
teardown only matters once a *local* bridge exists, so it lands with Phase 3/4 on the same `TurnTracker.onPhase` seam that already
drives the wake lock.
Phase 1 is worth doing even if MCP never lands: it removes both ceilings (our watchdog and core's 60 s cut) and makes long
commands cancellable. Phase 2 needs no device — a fake pipe proves the client — and then **SSH before Termux**: same client,
but the SSH half has no SELinux spawn rule, no detached-process recipe and no loopback token in the way, so it is the cheapest
place to meet a real server.

## Verification checklist

Device work (respecting the README's device caveats: install, *then* launch, in separate calls; verify artifacts by mtime).
**Do the first two before writing any code** — each one can invalidate a phase:

- **Confirm Termux really runs two `RUN_COMMAND`s at once.** Source says yes (`TermuxService.java:464-480`, no queue), but
  confirm on device with a 20 s command plus an immediate `pwd` — a long-lived MCP bridge depends on it, and if the emulator
  disagrees with the source we need to know before the Termux MCP phase.
- **Does proot pass inherited fds to the guest?** The bridge dials from native Termux bash and execs into the distro with the
  socket as stdin/stdout (`exec … proot-distro login <alias> -- node server.js <&3 >&3`), so the guest needs a *runtime*, not
  `/dev/tcp`. Prove it with `… -- sh -c 'cat'` wired to a listener, and confirm nothing (proot or the login script) writes to
  stdout — those bytes would land in the MCP stream.

Then:

- A job that prints for 60 s: launcher answers in under a second; `kill -0` stays true across 60 s **with Cline backgrounded**;
  `tail -c +N` advances each poll; `dumpsys power | sed -n '/Wake Locks/,+3p'` shows a lock only while jobs live and `size=0`
  after the last one ends.
- Cancellation: `cancel` kills the pid, the log stops growing, status flips to exited with the right code.
- Refusal path: kill the listener mid-session and confirm the server exits rather than hanging our MCP panel.
- SSH MCP, against a real sshd: two stdio servers plus tool commands on the same host (does it hit `MaxSessions`?), an idle
  channel held by keepalive for five minutes, and a dropped connection surfacing as a disconnected server in the panel rather
  than a hung `callTool`.
- Loopback under a work-profile VPN or firewall app — must **fail loudly**, exactly as bulk transfer decided it would.
- Unverified and to be proven, not assumed: fd inheritance through `proot-distro login` (the guest bridge), `nohup` survival
  there, whether python is present in a stock Termux (fresh install on the `Cline_Clean` AVD), and how much output a chatty
  build produces per poll round trip against the ~96 KiB transport budget.
- Logging to add: tag `ClineJobs`, one line per start/status/cancel with pid and exit code, never the payload.

Tests to touch: `boot-host-options.test.ts` (pin every new `native.*` / `HostStartOptions` name),
`rpc-surface-parity.test.ts` (new RPCs handled, `UNAVAILABLE` shrunk), the test asserting the `STDIO_UNSUPPORTED` wording, a
new `jobs.test.ts` driving `JobBackend` against the scripted fake channel, and a new pipe-client test that runs the MCP client
against a **fake pipe** — newline-then-framed negotiation, `roots/list` answered, an unexpected server request rejected rather
than left pending, and stderr surfacing in the failure text. Remember that a suite which skips itself on an import failure
still reads as green; check the skip count, not just "0 fail".

## Open questions

1. Beyond `roots/list`, which server-initiated requests do the servers people actually run? Each one is scope in a pipe
   client, and each one we decline is a server that half-works.
2. How many concurrent stdio servers per target? Each costs a process (a Termux task or an SSH session) plus a wake-lock
   obligation on the phone — enforce a small limit rather than discover it under load.
3. Should the model start/cancel jobs directly (a tool), or only through an approval card first?
4. Log retention and rotation: a `--watch` loop writes forever if nobody cancels it.
5. Do we relax copy-and-run for `npm install` / `pip install` of an MCP server specifically, once progress is visible? The
   rule's original reason dies with Phase 1; `proot-distro install` should stay manual regardless — Termux's own runner is
   still serialised, and a 20-minute install belongs in the user's terminal.
