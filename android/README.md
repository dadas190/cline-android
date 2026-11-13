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
  index.ts                public surface
test/
  support/minishell.ts    POSIX-shell interpreter over an in-memory filesystem
  support/harness.ts      backend + fake wiring used by the tests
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
bun test            # 69 tests, no device or emulator needed
```

Under WSL the `.bin` shims are Windows executables, so run the compiler through bun
directly: `bun ./node_modules/typescript/bin/tsc -p tsconfig.json --noEmit`.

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

## Status

- **Done:** execution abstraction, Termux backend (stat/read/write/search/exec), payload
  chunking, frame protocol, ToolExecutors adapter, webview RPC router, boot-path RPC
  services (state snapshot stream + UI event streams), and the executable fake-target test
  suite.
- **Next:** `src/agent/cline-core-adapter.ts` (the only file that imports `@cline/core`;
  excluded from `tsconfig.json` until the SDK dependency is wired in) to replace the parked
  message stream with real turn state, the Kotlin shell with Javet + the broadcast receiver,
  then streaming tool output and approval prompts.

## Constraints worth knowing

- The Termux broadcast caps a reply around 96 KB, so reads are paginated and large writes
  go through chunked base64 temp files rather than one command line.
- Budgets belong to the caller: `exec` does not clip, because a read frame reserves room
  for its header and clipping at one global size makes truncation undetectable.
- Javet's Node runtime is the only credible way to run the SDK on-device; V8 alone cannot
  provide the Node built-ins ClineCore expects.
