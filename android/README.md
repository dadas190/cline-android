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

## Status

- **Done:** execution abstraction, Termux backend (stat/read/write/search/exec), payload
  chunking, frame protocol, ToolExecutors adapter, webview RPC router, boot-path RPC
  services (state snapshot stream + UI event streams), task lifecycle over the `AgentClient`
  port, the `ClineCore` adapter and transcript mapping including tool/command/error rows,
  SDK envelope normalization, approval/question prompts with `awaiting_approval` anchoring, the
  `createAndroidHost` composition root, and the executable fake-target test suite. The conformance
  gate has run green against a built `@cline/core`, so the port matches the real SDK today rather
  than in principle.
- **Next:** stream partial messages instead of the parked stream; MCP host integration; then the
  Kotlin shell with Javet + the broadcast receiver.

## Constraints worth knowing

- The Termux broadcast caps a reply around 96 KB, so reads are paginated and large writes
  go through chunked base64 temp files rather than one command line.
- Budgets belong to the caller: `exec` does not clip, because a read frame reserves room
  for its header and clipping at one global size makes truncation undetectable.
- Javet's Node runtime is the only credible way to run the SDK on-device; V8 alone cannot
  provide the Node built-ins ClineCore expects.
