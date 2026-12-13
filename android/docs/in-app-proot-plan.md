# In-app proot: dropping Termux, owning the guest, and a terminal

Status: **HALTED — refuted by measurement. Do not start Phase 2.** Phase 0/1 did build the runtime
(proot v5.5.0 cross-compiles for both ABIs and ran a real Alpine rootfs on the API 34 x86_64 emulator;
`ProotRuntime`, `DistroStore` and `LocalProotCommandClient` exist with 27 unit tests, suite 146 green),
but the device session that followed proved the app's own domain (`untrusted_app`, `targetSdk = 34`)
may not `execve()` anything in app data — the guest can never start. The full evidence, every escape
hatch checked and closed, and what still stands: **the Phase 0.5 record at the end of this document.**
The Phase 0 record below is kept as built, including its `run-as` caveat — Phase 0.5 explains why that
caveat was the whole ballgame.

## Why

Termux is an *optional* dependency today and the integration is the worst kind of optional: everything that
matters rides through it.

- Every tool call goes out as `com.termux.RUN_COMMAND` and comes back as a Binder-sized PendingIntent bundle
  (`TermuxRunCommandClient`). Output is clipped at Binder transaction size, there is no stdin, and a started
  command cannot be cancelled — the watchdog can only give up on it.
- Background jobs have two reapers (`exec/detach.ts`): `proot-distro login` starts proot with `--kill-on-exit`,
  which kills the whole traced tree when the launching command returns; and a cached Termux gets frozen on
  Android 12+, taking any job that outlived its command with it. The current workaround (launch as a separate
  RUN_COMMAND task at native level, probe a pid file) works, but it is a workaround *inside another app's*
  process-lifetime rules — we do not control them.
- "Detach" is impossible in the real sense: no kill, no status, no output polling, because the pid we record
  belongs to a process tree Termux owns and we only ever see it through one-shot service calls.
- Setup is four gates deep (installed → RUN_COMMAND permission → opened once → `allow-external-apps=true`),
  three of which are outside this app, and `Requirements.kt` (~500 lines) exists mostly to explain them.
- Installs (`pkg install`, `proot-distro install`) can only be *handed to the user* as copy-paste commands,
  because RUN_COMMAND reports nothing until the process exits — a ten-minute silent screen.
- The SSH workspace already proved the alternative: `NativeSshCommandClient` runs in-process over JSch with no
  Termux anywhere, and it is the best-behaved target we have.

The plan: run **proot directly, from this app**, for both shipped ABIs, manage the distro rootfs ourselves, and
add a simple in-app terminal so the user can drop into a distro and type.

## Feasibility — what was checked, not assumed

| Question | Answer | Evidence |
| --- | --- | --- |
| Can proot run without Termux? | Yes. proot is plain userspace ptrace (`chroot, mount --bind, binfmt_misc without privilege`); Termux is just one host for it. UserLAnd/Andronix have shipped un-Termux'd proot for years. Termux's own proot works unprivileged on stock Android, so ptrace of our own children by an untrusted app is proven on the platform. | proot-me/proot README; Termux behaviour observed in `detach.ts` notes |
| License? | proot is **GPL-2.0-or-later**; deps are libtalloc (LGPL) and libarchive (BSD-2-Clause). We ship proot as a *separate executable invoked as a process*, not linked into the app — bundle `COPYING` + a source-availability notice in `assets/NOTICE`. The app itself stays under its current license. | github.com/proot-me/proot (GPL-2.0 badge), releases tagged up to **v5.5.0** |
| Which ABIs? | **arm64-v8a and x86_64 only** — not because of proot (it cross-compiles for everything) but because `build.gradle.kts` already pins those two: Javet ships `libjavet-node-android*.so` for nothing else, and the host engine cannot boot without it. 32-bit arm/x86 stays out of scope unless the JS engine changes; that is a much larger conversation. | `app/build.gradle.kts` `ndk { abiFilters … }` comment |
| Exec a binary from `filesDir`? | **Refuted — see the Phase 0.5 record at the end.** A `targetSdk`-34 app (`untrusted_app`) may not `execve()` anything labelled `app_data_file` (`denied { execute_no_trans }`, measured on the API 34 AVD). Termux's `$PREFIX` runs in the legacy `untrusted_app_27` domain, which keeps the pre-Android-10 grant — that is Termux's whole trick. Staging a binary into `filesDir` works; executing it does not. | Phase 0.5 AVC captures; `untrusted_app_all.te:27` vs the neverallow |
| Rootfs sources? | Verified live 2026-12-11: **Alpine** `dl-cdn.alpinelinux.org/alpine/v3.20/releases/x86_64/alpine-minirootfs-3.20.3-x86_64.tar.gz` → HTTP 200; **Ubuntu** `cloud-images.ubuntu.com/wsl/releases/24.04/current/ubuntu-noble-wsl-amd64-wsl.rootfs.tar.gz` (+ `SHA256SUMS`) listed; **debuerreotype publishes no binary rootfs assets** (release 0.17 has none), so Debian comes through the OCI route below. | curl checks recorded in the audit that produced this doc |
| NDK available here? | Not installed, but `/opt/android-sdk/cmdline-tools/latest/bin/sdkmanager` exists and the network is up — `sdkmanager "ndk;<ver>" "cmake;<ver>"` is a one-line prerequisite. The project has no `externalNativeBuild` yet; the terminal's PTY helper adds the first one. | SDK layout inspection |
| Docker Hub pull without credentials? | Yes (anonymous token → manifest list → per-arch manifest → layer blobs). This is what proot-distro 5.x itself does, and what `DistroSearchModel`'s search already assumes ("proot-distro installs any OCI image"). Rate limits are the known constraint (~100 pulls/6h anonymous per IP); curated tarballs stay the primary path. | proot-distro 5.x behaviour documented in `DistroManagerActivity.kt` |

Verdict: **yes, this is buildable**, and most of the hard parts already exist in the codebase — the
`CommandClient` seam, the in-process execution precedent (`NativeSshCommandClient`), the transport layer that
already speaks three kinds, the foreground service that already keeps turns alive, and a distro-management UI
that only needs its backend swapped from "copy a command into Termux" to "do it here".

## Current Termux touchpoints (the removal inventory)

Kotlin (`app/src/main/kotlin/ai/cline/host`):

| File | Role today | Fate |
| --- | --- | --- |
| `TermuxRunCommandClient.kt` | RUN_COMMAND service client, watchdog, clipping | **Delete** (its `shq` moves to a shared util) |
| `TermuxResultReceiver.kt` | PendingIntent result receiver | **Delete** |
| `TermuxUiRunner.kt`, `RunCommandPermission.kt` | screen-level Termux runs, permission dialog | **Delete** |
| `Requirements.kt` | Termux blocker/permission/fix machinery (~500 lines) | **Replace** with a tiny proot readiness check (binary staged? distro present?) |
| `CommandClient.kt` | the seam | **Keep**; add `LocalProotCommandClient` beside `NativeSshCommandClient` |
| `ClineHostEngine.kt` | picks the client; `DEFAULT_WORKSPACE_ROOT` is a Termux path; `routeTermuxResult` | **Modify**: third client kind, new default root, drop receiver routing |
| `TargetCommands.kt` | `WorkspaceTarget.Termux`, `proot-distro login` wrapping | **Modify**: drop Termux target, distro wrapping moves into the proot client |
| `WorkspaceProfile.kt` | kinds `termux` / `termux-proot` / `ssh` | **Modify**: kind `proot` (+ migration), drop `termux` |
| `WorkspaceLaunch.kt` | readiness gated on `termuxInstalled` | **Modify**: gate on distro presence in `DistroStore` |
| `WorkspaceSelectorActivity.kt` (1594 ln) | Termux card, permission flow, `proot-distro list -q` probe | **Modify**: phone group becomes "distros installed in this app"; no permission cards |
| `DistroManagerActivity.kt` (870 ln), `DistroInstallModel.kt`, `DistroSearchModel.kt` | install = copy command → Termux; list/remove via `proot-distro` | **Rework**: in-app install with real progress; list/remove via `DistroStore`; search stays (Docker Hub) |
| `FolderPickerActivity.kt` | browses via CommandClient | **Keep as-is** — it already rides the seam; only the Termux target disappears |
| `MainActivity.kt` | `targetJson(workspace)` | **Modify**: emit the new `proot` descriptor shape |
| `NativeSsh.kt`, `SshConnection*.kt` | in-app SSH (JSch), keys in app-private storage | **Unchanged** — already Termux-free; force `delivery: "native"`, drop the Termux-home `identityFile` path |
| `AndroidManifest.xml` | RUN_COMMAND permission, `<queries>` for com.termux, receiver | **Modify**: all three removed |
| `tools/termux-fixture/` | stub-Termux test fixture | **Delete** |

JS host (`android/host/src`):

| File | Role today | Fate |
| --- | --- | --- |
| `exec/target-transport.ts` | transports: termux / termux-proot / ssh | **Modify**: `proot` transport wraps `sh -c '<script>'` exactly like `nativeSshTransport`; `termux`/`termux-proot` removed |
| `exec/channel.ts`, `boot.js` | channel over the Kotlin bridge; `termux-proot` special cases (MCP stdio) | **Modify**: rename kind checks; channel itself is unchanged (it never knew about Termux beyond naming) |
| `exec/detach.ts` | pid-file dance; `DETACHED_JOB_DIR` under Termux home | **Modify**: guest-local job dir (`/root/.cline/jobs`); the native-level launch trick becomes unnecessary (see below) |
| `exec/pipe.ts`, `mcp/core-runtime.ts` | stdio MCP dial-in via Termux bash `/dev/tcp` | **Modify**: dial-in from *inside the guest* — bash `/dev/tcp` on Debian/Ubuntu, BusyBox `nc` on Alpine (or install `netcat` in bootstrap) |
| `exec/open-file.ts`, `PROOT_CONTAINERS_DIR` | guest path → Termux path → `termux-open` | **Modify**: FileProvider over the rootfs path directly; no Termux-side translation |

## Target architecture

```
┌────────────────────────── app process (ai.cline.host) ──────────────────────────┐
│                                                                                  │
│  WorkspaceSelector ──► WorkspaceProfile { kind: proot, distro, workspaceRoot }   │
│  DistroManager ──► DistroStore (install/remove/list; tarball + OCI)              │
│  TerminalActivity ──► PtySession ──► proot(pty)                                   │
│                                                                                  │
│  ClineHostEngine ──► CommandClient                                               │
│                      ├─ LocalProotCommandClient ──► proot -r <rootfs> … sh -c    │
│                      └─ NativeSshCommandClient ──► JSch (unchanged)              │
│                                                                                  │
│  JobRegistry (detached jobs: Process handles, kill, log tails)                   │
│  ClineForegroundService ── alive while a turn runs OR a job lives                │
│  McpPipeServer / LoopbackTransferServer / McpOAuthListener (unchanged)           │
└──────────────────────────────────────────────────────────────────────────────────┘
            │ assets: proot/<abi>/proot (staged → filesDir/bin, chmod 700)
            │ filesDir/proot/containers/<name>/rootfs/…   (+ meta.json)
            │ filesDir/bin/proot, filesDir/jobs/<id>.log
```

### 1. The proot binary — vendored NDK build

- `tools/proot/build.sh` (same spirit as `tools/termux-fixture/build.sh`): clone proot at a pinned tag
  (start at **v5.5.0**; Phase 0 decides whether master/v5.5.0's libarchive+libtalloc deps are worth carrying or
  whether a slightly older revision builds dependency-free), cross-compile with the NDK for
  `aarch64-linux-android30` and `x86_64-linux-android30`, **statically linked** (no `.so` deps to stage, no
  `LD_LIBRARY_PATH`, no loader surprises), `-Wl,-z,max-page-size=16384` so it loads on Android 15's 16 KB-page
  devices, `strip`, output to `app/src/main/assets/proot/<abi>/proot` with a `NOTICE` carrying the GPL text and
  source pointer. Build inputs (version, sha256) recorded next to the script, like the fixture's.
- Staging reuses the `stageAsset` pattern from `ClineHostEngine` (hash sidecar, re-copy on change) but targets
  `filesDir/bin/proot` with mode 700 — assets have no executable bit, and `filesDir` is the only place this app
  may exec from.
- ABI selection is `Build.SUPPORTED_ABIS[0]`; the two ABIs in the APK are exactly the two the rootfs catalog
  offers (Phase 3 gates installs by it).

### 2. `DistroStore` — rootfs the app owns

- Layout: `filesDir/proot/containers/<name>/rootfs/` + `meta.json` (`{ source, version, installedAt, arch,
  sizeBytes }`). `<name>` keeps proot-distro's grammar (the `DISTRO_NAME` regex already exists in three places —
  it becomes one).
- **Curated tarball sources** (primary — fast, no registry rate limits, SHA256SUMS verified):
  - Alpine minirootfs (`dl-cdn.alpinelinux.org`, both arches, v3.20 verified live);
  - Ubuntu WSL rootfs (`cloud-images.ubuntu.com/wsl/releases/<ver>/current/`, amd64+arm64, `SHA256SUMS` checked);
  - more as the catalog grows (Debian via OCI below until a tarball source is found).
- **Generic OCI puller** (secondary — any Docker Hub image, keeps `DistroSearchModel`'s search meaningful):
  anonymous token → manifest list → pick the layer set matching the device ABI → stream-extract `tar.gz`/`tar.xz`
  layers in order. This is proot-distro 5.x's own model, minus skopeo.
- Extraction: **`org.apache.commons:commons-compress`** (Apache-2.0, pure Java, no ABI concerns) — `java.util.zip`
  covers gzip only, and Debian layers are xz. One new dependency, testable on the JVM like everything else in
  `src/test/java`.
- Downloads run on the app's own threads with progress callbacks (the `HttpURLConnection` pattern from
  `ClineHostEngine.beginHttpRequest`), **sha256-verified**, resumable-by-retry. This is where "copy the command
  and hope" dies: installs happen in-app with a progress bar, cancellable.
- First-run guest setup (once per container, idempotent): the launcher binds `/dev`, `/proc`, `/sys`,
  `/etc/resolv.conf`, `/etc/hosts` into the guest and runs with `-0` (fake root, matching proot-distro's default)
  and `HOME=/root`. Optional "install essentials" bootstrap (ca-certificates, curl, git) runs `apk`/`apt` inside
  the fresh rootfs *through the same command client*, with progress — the thing that was impossible via Termux.

### 3. `LocalProotCommandClient` — the third `CommandClient`

Mirrors `NativeSshCommandClient` almost line for line (same JSON contract `{command, cwd?, env?, timeoutMs}` →
`{stdout, stderr, exitCode, truncated?}`, same single-thread executor, settle-on-worker-thread, never throws):

- argv: `filesDir/bin/proot -0 -r <rootfs> -b <android /dev> -b /proc -b /sys -b /etc/resolv.conf -b /etc/hosts
  -w <guest cwd> /bin/sh -c '<script>'` — the script arrives already wrapped as `sh -c '<farSideScript>'` from
  the JS transport, exactly like the native-SSH path, so quoting happens once, in `shq`.
- Timeout: `Process.waitFor(timeout)` → `destroy()` → `destroyForcibly()` — **cancellation we never had with
  Termux**. Output capped in-process (no Binder clipping); `truncated` set by our own ceiling.
- Workspace: `workspaceRoot` stays a *guest* path (e.g. `/root/cline-workspace`); physically it is
  `<rootfs>/root/cline-workspace`, which means **file tools can stop shelling out entirely for this kind** —
  `beginSftp` becomes direct `java.io.File` IO (read/write/search walk), and the base64-paging loopback path
  (the ~380 ms/72 KiB round trip) is only needed for SSH and MCP pipes.
- `runSync` works the same way it does for SSH: the caller is the V8 host thread parked in a sync `node:fs`
  call; the child process runs on the client's executor thread, so the host thread only waits on a latch.

### 4. Why background jobs get *actually* fixed

Today's `detach.ts` fights two reapers it cannot reach. With in-app proot both disappear structurally:

- Each command (and each detached job) is a **direct child of the app process** — there is no intermediate
  Termux task, and no `proot-distro` wrapper above the job. The launcher script's `exec` chain means the job
  *is* the process whose lifetime the app holds.
- A new **`JobRegistry`** (Kotlin) holds `Process` handles for detached jobs: `kill(id)`, `status(id)`,
  `tail(id)`, log files at `filesDir/jobs/<id>.log` (host-side) mirrored to the guest job dir for in-guest
  `tail`/`kill`. The existing `launchDetached` protocol (pid file + probe) keeps working unchanged for phase-in;
  the registry replaces the probe dance once it lands.
- **`ClineForegroundService` extends its keep-alive from "a turn is live" to "a turn is live OR a job is
  registered"** — the manifest already carries `FOREGROUND_SERVICE_SPECIAL_USE` + `WAKE_LOCK`; the service
  already exists; this is a condition change plus a job-count notification line. A job that outlives the app
  being backgrounded is now a job the app is *paid to keep*, instead of a job Termux's freezer takes.
- Exit codes: the registry sees `Process.waitFor()` for jobs it holds, closing the "honest gap" `detach.ts`
  documents (a detached process cannot write down its own status).

### 5. Terminal emulator — simple, real, in-app

Recommendation: a **native `TerminalActivity`** (consistent with the app's other native screens; the chat
WebView stays the chat WebView) hosting a WebView with **vendored xterm.js** (MIT; built from `@xterm/xterm` via
the repo's existing bun toolchain, into `assets/terminal/`), bridged with `androidx.webkit` (already a
dependency): JS→Kotlin via `WebMessageHandler` (keystrokes, resize), Kotlin→JS via `evaluateJavascript`
(output bytes, exit). xterm.js gives the VT parsing, scrollback, resize and selection for free — writing a
native VT parser is the one option that should be rejected outright.

The PTY comes from a **~150-line C helper** built with the first `externalNativeBuild`/CMake module in the
project (`openpty` + `fork` + `execvp(proot…)` + a read/write pump + `TIOCSWINSZ` for resize; bionic has
`openpty`, not `forkpty`, so fork manually — standard pattern). The session is one `proot` process per terminal
tab, child of the app, with the same `JobRegistry` keep-alive available if the user backgrounds it (option:
promote the terminal session to the foreground service while open — default off, terminal dies with the app
like a shell in any mobile terminal).

Entry points: a "Terminal" action on each installed distro row in `DistroManagerActivity` and in the picker's
distro group, starting at that workspace's `workspaceRoot`.

Honest fallback if the NDK step stalls: a pipes-only terminal (`ProcessBuilder`, no PTY) — commands and output
work, but no line editing, no `vim`/`top`. It is a strictly worse product; the PTY helper is the plan, the
fallback is only a schedule valve.

### 6. What happens to the three workspace kinds

| Today | After |
| --- | --- |
| **Termux** (`termux`) | **Removed.** Its job — "run commands on the phone" — is what a distro workspace now does, with `apk`/`apt`, node, git, and a real shell. (Option considered and rejected: a bare "Android shell" kind on toybox `/system/bin/sh` — no package manager, no bash, and a second way to say "where commands run". If a quick-commands-on-phone mode is ever wanted, it belongs in the distro story, not next to it.) |
| **proot distro** (`termux-proot`) | Becomes **`proot`**: same guest semantics, same `workspaceRoot`-is-a-guest-path rule, but the distro is installed, listed and removed by this app, and commands run through `LocalProotCommandClient`. Migration in `WorkspaceProfile.fromJson` (that file's own rule: a hand-edited or older file must not brick the app): `termux-proot` → `proot` when the same distro name exists in `DistroStore`, else the picker re-asks; `termux` → picker re-ask with an explanation. |
| **SSH** (`ssh`) | **Unchanged** except `delivery` is forced to `"native"` — the `"termux"` delivery (a `ssh …` command line run by Termux, with `identityFile` under Termux's home) is deleted along with its transport branch. Keys already live in app-private storage; `NativeSsh` never touched Termux. |

## Phases

Each phase ends runnable and testable; nothing here is a big-bang rewrite.

**Phase 0 — spike: prove proot on this platform (0.5–1 day).**
Install NDK + cmake via the existing `sdkmanager`; write `tools/proot/build.sh`; cross-compile proot v5.5.0
(x86_64 first) with the dependency question settled empirically (build with libtalloc/libarchive per the
termux-packages recipe, or pin a revision that needs neither — record the answer in the script header). Boot
the existing `cline.avd` (API 34 x86_64). Manual verification *in an app-uid context* (`run-as` a debug build):
exec the staged binary from `filesDir`, launch Alpine minirootfs under it, `apk add`, DNS through the bound
`resolv.conf`, `/proc` visibility, a `ptrace`-heavy program, and a 16 KB-page-alignment check (`readelf -l`).
**Go/no-go gate** for everything below; the argv/flags decisions get recorded here too.

**Phase 1 — proot runtime in Kotlin (2–3 days).**
`ProotRuntime` (staging + argv builder + guest-setup idempotence), `DistroStore` (layout, meta, tarball install
with sha256 + progress, remove), `LocalProotCommandClient` (mirror `NativeSshCommandClient`; timeout → destroy
tree; in-process output cap). Unit tests in the established style: argv composition (like `TargetCommandsTest`),
JSON contract (like `CommandClientTest`), `DistroStore` layout against a temp dir, extraction against a small
fixture tarball. `commons-compress` added.

**Phase 2 — wire the kind through, delete Termux (2–3 days).**
`WorkspaceKind.PROTO("proot")` + migration in `WorkspaceProfile.fromJson`; `TargetCommands` loses the Termux
target and the `proot-distro` wrapping (the client owns proot now); `target-transport.ts` gains the `proot`
transport (`sh -c '<script>'`, like native SSH) and loses `termux`/`termux-proot` — with host tests
(`target-transport.test.ts` exists); `ClineHostEngine.start` picks the client by kind; `MainActivity.targetJson`
emits `{kind:"proot", workspaceRoot, proot:{distro}}`; `WorkspaceReadiness` gates on `DistroStore`; picker +
requirements UI lose every Termux card/permission flow; delete `TermuxRunCommandClient`, `TermuxResultReceiver`,
`TermuxUiRunner`, `RunCommandPermission`, `TermuxPackage`, `tools/termux-fixture`; manifest loses the permission,
the `<queries>`, the receiver. `FolderPickerActivity` keeps working through the seam (its tests ride along).

**Phase 3 — distro manager v2 (3–4 days).**
In-app install replaces copy-to-Termux: curated tiles (Alpine/Ubuntu, arch-gated by `Build.SUPPORTED_ABIS`) +
Docker Hub search (`DistroSearchModel` survives; its backend becomes the OCI puller) + custom image/rootfs-URL
field; progress UI (bytes, cancel, sha256 verify, extract); remove/rename; `proot-distro list -q` replaced by
`DistroStore` listing everywhere (picker rows, readiness, boot.js kind checks). Optional "essentials" bootstrap
(ca-certificates/curl/git) through the command client with progress.

**Phase 4 — terminal (3–4 days, parallelisable with Phase 3).**
PTY C helper + CMake `externalNativeBuild` (both ABIs, 16 KB page alignment); vendored xterm.js; `TerminalActivity`
(keystrokes → pty, output → screen, resize, scrollback, exit handling, soft-keyboard/IME interplay — the one
genuinely fiddly part); entry points from distro rows and the picker. Test: the PTY helper gets a JVM-side
contract test for the bridge JSON; the activity is verified on the AVD (interactive `vim`, `top`, Ctrl-C,
resize, rotate).

**Phase 5 — jobs, files, MCP (3–4 days).**
`JobRegistry` + foreground-service keep-alive extension + kill/status/tail surface; `detach.ts` job dir moves to
a guest path and the native-level launch trick is retired for the proot kind; native `beginSftp` for proot
(direct File IO — deletes the base64 paging path for phone workspaces); open-file via FileProvider over rootfs
paths (`PROOT_CONTAINERS_DIR`/`termux-open` gone); stdio MCP dial-in from inside the guest (bash `/dev/tcp` on
Debian/Ubuntu, BusyBox `nc` on Alpine; `boot.js` kind check `termux-proot` → `proot`); `DEFAULT_WORKSPACE_ROOT`
and every remaining Termux path string in Kotlin/TS/docs replaced.

**Phase 6 — harden and document (2 days).**
Emulator matrix (x86_64 API 34 now; API 35 if the SDK grows; arm64 handset smoke — the README already says
real phones are unproven, this raises the bar for the new code path); APK size check (expect +4–8 MB for two
proot binaries + xterm.js against the current ~260 MB); rewrite the Termux sections of `README.md`,
`android/README.md`, `docs/background-execution.md` (its two-reaper analysis becomes history — keep it as the
"why" and point here); `.clinerules` notes that reference Termux gates; release notes.

**Total: roughly 15–20 focused days**, Phases 3/4 parallelisable.

## Risks, and what Phase 0 does about each

1. **proot's build deps (libarchive, libtalloc) under NDK.** Both cross-compile (termux-packages proves the
   recipe), but it is the one place the spike can still hurt. Fallbacks in order: pin an older proot revision
   without them; carry the deps as static libs; last resort, the pipes-only terminal + a "no guest" degraded
   mode (unacceptable as a shipping answer, fine as a schedule valve).
2. **ptrace/SELinux on real devices.** **[Refuted — see the Phase 0.5 record at the end: the assumption below does not hold; `untrusted_app` may not `execve()` app data at all.]** The pattern is proven (Termux's proot runs unprivileged on stock
   Android), but this app has only ever run on emulators. Phase 0 verifies on the AVD; Phase 6 adds the
   arm64-handset smoke test; the failure mode (proot refuses to trace) is loud and early, not silent.
3. **Docker Hub anonymous rate limits.** Mitigated by curated tarballs as the primary path (verified live),
   sha256 pinning, and "already installed, reinstall offline" via the stored rootfs.
4. **16 KB pages (Android 15+).** The staged proot binary is built with `max-page-size=16384`; the APK's
   `useLegacyPackaging=false` rule for Javet's libs is untouched. Verified with `readelf` in Phase 0.
5. **Migration of stored workspaces.** `termux-proot` profiles whose distro was installed *inside Termux* do
   not transfer (different rootfs store) — the picker re-asks with an explanation instead of booting into a
   missing distro. `WorkspaceLaunch`/`WorkspaceReadiness` already exist to make "stored profile is not runnable
   → go back to the picker" the normal path rather than an error path.
6. **GPL.** proot ships as a separate exec'd binary with COPYING + source notice in `assets/NOTICE`; nothing
   links it into the app. libtalloc/libarchive notices ride along.

## Open questions (answers change scope, not feasibility)

1. **Termux kind**: remove it outright (recommended above) — or keep a minimal "Android shell" workspace kind?
2. **Terminal home**: standalone `TerminalActivity` (recommended) — or a terminal tab inside the chat WebView UI?
3. **NDK**: acceptable as a build prerequisite (~1 GB sdkmanager download, first `externalNativeBuild` module)?
   It is required for the PTY; a pipes-only fallback terminal is the no-NDK path.
4. **Distro catalog**: curated tarballs + Docker Hub OCI search (recommended) — or curated-only for v1?
5. **32-bit**: confirm arm64-v8a + x86_64 is what "x86 and arm" means here — 32-bit is blocked by Javet, not
   by proot, and unblocking it is a separate project.

## Phase 0 record — what was built and measured (2026-12-11)

**Build.** `tools/proot/build.sh` cross-compiles proot **v5.5.0** (commit 25dc6a31) with NDK
28.2.13676358 for `aarch64`/`x86_64` Linux API 26, statically linking a pinned **libtalloc 2.5.0**
(sha256 `912afa23…` in `assets/proot/NOTICE`), `-Wl,-z,max-page-size=16384`, stripped. The dependency
question from the risk list is settled empirically: **upstream v5.5.0 needs libtalloc, and libtalloc
cross-compiles cleanly under the NDK** (waf + a hand-written `config.h`; no libarchive needed — v5.5.0's
loader path uses it only optionally). Build inputs and sha256s are recorded in `assets/proot/BUILD-INFO`.
Outputs: `assets/proot/{arm64-v8a,x86_64}/proot` (~208/230 KB), `NOTICE`, `proot-COPYING-GPL2`,
`talloc-LICENSE`.

**Run.** On the API 34 x86_64 emulator (`cline.avd`), with the Alpine 3.20.3 minirootfs extracted to
`/data/local/tmp/alpine`: the exact argv `ProotRuntime.buildArgv` produces — `proot -0 -r <rootfs> -b
/dev -b /proc -b /sys -w / /bin/sh -c …` with a clean environment plus `PROOT_TMP_DIR` — boots the
guest (`uname -m` → x86_64, `/etc/os-release` → Alpine, `id` → uid 0), sees `/proc` and `/sys`, and
runs `apk update && apk add curl bash` followed by a real HTTPS download through the installed
`curl`. The whole pipeline works unprivileged, outside Termux, on stock Android.

**Decisions the spike fixed** (all now encoded in code + tests):

1. **`PROOT_TMP_DIR` is mandatory.** Android has no `/tmp` for the app; without the variable proot
   dies at startup ("can't create temporary file"). It is set by `ProotRuntime.guestEnv` to
   `filesDir/tmp`.
2. **The guest environment must be replaced, not inherited.** With the app's environment, every
   external command inside the guest is "not found" while builtins still work — measured, and the
   reason `guestEnv` is a closed set (`PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `TERM`,
   `PROOT_TMP_DIR`).
3. **Only upstream flags.** `--kill-on-exit`, `--sysvipc` and `--change-id` are Termux-fork
   extensions; upstream v5.5.0's option set is `-0 -b -h -i -k -l -m -n -p -P -q -r -R -S -v -V -w`
   (verified against the source at the pinned tag). The argv uses `-0 -r -b -w` only. Job lifetime
   belongs to the app's own process handles instead (Phase 5's `JobRegistry`).
4. **DNS is written into the rootfs at install time, not bound at runtime.** proot-distro does the
   same (`helpers/rootfs.py`: static `nameserver` lines + a localhost `hosts` block, because Android
   has no DNS file an app can bind). `DistroStore.install` calls `ensureGuestFiles`, which fills
   `etc/resolv.conf` (`8.8.8.8`/`8.8.4.4`, proot-distro's defaults) and `etc/hosts` **only when
   missing or empty** — a rootfs that ships its own config keeps it.
5. **`/dev`, `/proc`, `/sys` are the baseline binds**, matching proot-distro's
   `--bind=/dev --bind=/proc --bind=/sys`. Device nodes inside the rootfs archives are skipped by the
   extractor (an app cannot mknod, and the host binds supply what the guest needs).
6. **Symlinks are recreated verbatim.** Relative link targets stay relative (rootfs layouts are
   `/bin -> usr/bin` families), absolute ones stay absolute; host-side confinement is enforced where
   files are *created* (`safeResolve`) and where they are *read back* (`resolveInRootfs`, which
   canonicalizes and therefore catches symlink escapes).
7. **`-0` (fake uid 0) is the upstream spelling** of what proot-distro expresses as
   `--change-id=0:0`; both map to the same fake-id0 extension in the shipped binary.

**App-uid gate (done 2026-12-11, ahead of Phase 2).** On the API 34 emulator with the debug APK
installed: the x86_64 proot binary was placed in `filesDir/bin/` (mode 700, owned by `u0_a192`), the
Alpine minirootfs tarball was piped through `run-as` and extracted **by the app's own uid** into
`filesDir` (toybox `tar`, symlinks preserved — the same shape `DistroStore.install` produces), and
`proot -0 -r <filesDir rootfs> -b /dev -b /proc -b /sys -w /` ran to completion under `run-as`:
guest `id` → uid 0 (fake root), `uname -m` → x86_64, `/etc/os-release` → Alpine, exit 0. So an
unprivileged app **can** exec a binary from `filesDir` and ptrace its own children there. Two honest
caveats: the run executed in the `runas_app` SELinux domain rather than `untrusted_app` (the residual
device-specific risk closes only when Phase 2 makes the real app boot a `proot` workspace), and `-b
/sys` mounted but the app uid could not *read* sysfs on this image — the bind is kept because
proot-distro binds it and a failed bind is a warning, not a startup error, but guests should not
count on `/sys` being usable.

**[Superseded: this paragraph's conclusion — that an unprivileged app *can* exec from `filesDir` —
was refuted in the device session that followed. The run passed because `run-as` is exempt; the real
app domain denies it. See the Phase 0.5 record below.]**

## Phase 0.5 record — the execve refutation (device session after the Phase 0 record; written up 2026-12-13)

Numbered 0.5 because it re-judges Phase 0's go/no-go gate: the gate passed, but in the wrong SELinux
domain. **Verdict: in-app proot is dead for a `targetSdk = 34` app — not "hard", categorically
blocked, measured on the API 34 x86_64 AVD with SELinux Enforcing.** Phase 2 must not be attempted;
the Termux channel remains the app's only local-compute path. The Phase 1 code stays in the tree,
dormant and unwired (see "Repo state" below).

### The blocker, precisely

The app cannot `execve()` anything in its own data directory. Same file, same instant,
`filesDir/bin/proot`, from the app's own process (`untrusted_app`):

```
denied  { execute_no_trans }  comm="cline-proot-com" path=".../files/bin/proot"  tcontext=u:object_r:app_data_file
granted { execute }           comm="cline-proot-com" name="proot"                tcontext=u:object_r:app_data_file
```

Two different kernel permissions. `execute` is the mmap/`dlopen` permission — **granted**, which is
why the Javet runtime loads from app data and works. `execute_no_trans` is the `execve()` permission
— **denied**. Android 10+ grants the first and withholds the second from apps targeting API ≥ 29:
the "app-writable storage is not executable" W^X rule. The failure chain in code:
`ProcessBuilder.start()` → `execve` → `EACCES` → `LocalProotCommandClient.run()` throws → the app
logs **`exit=null out=0`** (`null`, not `1` — the process never started). The guest never boots, so
nothing inside it can run.

Isolated three ways — same inode, same owner, same `0711` mode, same path, only the label changed:

| Test | Result |
| --- | --- |
| `setenforce 0` | the guest lists and runs |
| `setenforce 1`, file labelled `app_data_file` | `denied { execute_no_trans }`, guest never starts |
| `setenforce 1`, the same file relabelled `apk_data_file` only | exec succeeds, guest runs |

So the discriminator is the **SELinux label**, not the path, the mode bits, or proot itself.
Everything the app can write is `app_data_file`. That is the whole problem. (The relabel needed root
and was a diagnostic only; an app cannot `chcon` its own files.)

### Why Termux works — and why that proof did not transfer

Termux 0.118.3 was installed on the same emulator to check its binaries. They are ordinary
`app_data_file`, and when Termux runs one, the AVC says:

```
avc: granted { execute_no_trans } for path="/data/data/com.termux/files/usr/bin/coreutils"
     scontext=u:r:untrusted_app_27:s0:c193,…
```

**Granted** — and the domain is `untrusted_app_27`, not `untrusted_app`. Termux declares
`targetSdk = 28`; this app declares `34`. Android assigns legacy domains to older-targeting apps,
and those domains retain the pre-Android-10 permission set. Termux is not working around SELinux; it
is inheriting an exemption. (Its `libtermux-bootstrap.so` — a tarball packed as a native library —
is for *getting files into the extracted-lib directory*, not for execution; it relies on the legacy
domain to actually run them.)

This plan's load-bearing assumption — "Termux's proot runs unprivileged on stock Android, so the
pattern is proven" — conflated the platform with one app's legacy exemption. It does not transfer.
Copying it means dropping `targetSdk` to ≤ 28: Play forbids it, and it forfeits years of security
fixes. Rejected before measurement; the measurement confirmed there is no alternative.

### Why the Phase 0 gate could never have failed

The "App-uid gate" in the record above ran under `run-as`, i.e. in the `runas_app` domain, and
`private/runas_app.te:11` says:

```
allow runas_app app_data_file:file execute_no_trans;
```

`run-as` testing is **structurally incapable** of reproducing the denial — it is a third exemption,
alongside the legacy-target domains. The caveat recorded at the time ("the residual device-specific
risk closes only when Phase 2 makes the real app boot") was not a caveat; it was the whole ballgame.
Any future spike must run as the app's own uid in `untrusted_app` — never `run-as`, never a root
shell. (As root, proot + the same rootfs + a clean env runs perfectly: `id` → uid 0, `ls /` lists
all 19 root dirs, `uname -m` → x86_64. The rootfs and proot are sound; the app domain is the wall.)

### Every escape hatch, checked and closed

| Idea | Verdict | Why |
| --- | --- | --- |
| Loop-mount a rootfs image | Dead | No `cap_sys_admin` anywhere in `untrusted_app`; `loop_control`/`loop_device` are granted only to `vold`, `init`, `gsid`, `otapreopt_chroot`; there is no mount policy for `untrusted_app` at all. And labels attach to inodes — mounting would not change the exec verdict even with root. |
| `memfd_create` + `fexecve` | Dead | The only tmpfs exec grants in the whole policy are `app_zygote_tmpfs` (for `app_zygote`) and `appdomain_tmpfs` (the `shell` domain only). There is no memfd type and no rule letting `untrusted_app` execve any tmpfs-backed object — and it is conceptually the same violation the neverallow targets: writable memory becoming executable. |
| `app_exec_data_file`, the one "supported" exec type | Dead | `untrusted_app_all` *can* execute it, but a `neverallow` forbids apps from writing it, and the only producer is RenderScript, whose own policy notes it is deprecated. |
| Ship proot as `jniLibs/<abi>/libproot.so`, extracted to `nativeLibraryDir` (`apk_data_file`, where exec **is** allowed) | Does not save the distro | Fixes only proot's own launch. proot's entire job is to `ptrace` + `execve()` the **guest** binaries — `/bin/sh`, the busybox applets, `apk`, `gcc` — which live in the rootfs under `filesDir` → `app_data_file` → denied identically. The failure moves one step later; same wall. |
| Lower `targetSdk` to ≤ 28 (the Termux exemption) | Rejected | Play Store requires far higher; forfeits years of security fixes; re-enables deprecated behaviors. |

The structural version of the `.so`-route failure, worth memorising: **for `apk add`/`gcc` to work
the guest must *write* its rootfs, and anything the app writes is app-writable storage, which is
never executable.** "The guest can write its rootfs" and "the guest can exec what is in its rootfs"
are mutually exclusive for a normal app. A distro is a writable rootfs by definition.

Noted for the record: `nativeLibraryDir` (`/data/app/~~…/ai.cline.host-…/lib/<abi>/`) is
`apk_data_file`, system-owned, mode `drwxr-xr-x`, and exec **is** allowed there — the relabel test
above proved it. It is empty today because `useLegacyPackaging = false` keeps Javet's 123 MB `.so`
*Stored* inside the APK and `dlopen`ed from there, never extracted. Turning extraction on would drag
those 123 MB out on every install (it is a per-APK setting), and `chmod` on an extracted lib is
denied (`avc: denied { setattr }` — `markExecutable()` would have to be skipped there). Packaging
taxes that buy nothing the table above has not already ruled out.

### The one crack in the wall — and why a userspace "execve-replacement loader" is not it

`private/untrusted_app_all.te:27` grants:

```
allow untrusted_app_all app_data_file:file { r_file_perms execute };
```

Apps **can** mmap-execute app data; they just cannot `execve()` it. The W^X line is drawn at *process
creation*, not at *code mapping*. The neverallow's own comment explains why `execute` survived:
"execute cannot be blocked on all of app_data_file without causing backwards compatibility issues
(b/237289679)" — so the asymmetry is deliberate, stable policy, not an oversight. It rules out
proot's model (which needs a real `execve` for separate address spaces), but it invites the question
this record was originally asked with: could a userspace loader *replace* `execve` — fork a child,
map the guest ELF, jump to its entry, never exec? ("I heard proot already does something like that
in some versions.")

No:

1. **proot does not do this, in any version.** proot is a ptrace interceptor that rewrites syscall
   *arguments* (paths, for the fake root) and passes `execve` through to the kernel. The kernel —
   not userspace — renders the permission verdict from the target file's label. A userspace loader
   sits *underneath* that check; nothing it does changes the label or the policy. The denial above
   happened on a file with correct owner, correct mode and correct path — the label alone killed it.
2. **A loader that never calls `execve` means abandoning proot entirely** and writing a user-mode
   kernel: intercepting *every* `execve` in *every* forked descendant (real workloads fork+exec
   constantly — `sh -c 'a && b'`, gcc → `cc1`, install scripts), acting as the guest's dynamic
   linker (`DT_NEEDED`, TLS, auxv, vDSO, PIE vs non-PIE), and living with the child's process
   identity: the app's domain and uid (the point, but it means no honest `ps`, no separate
   `/proc/self`), the zygote seccomp filter (mostly transparent — Termux lives under the same one —
   but a new surface to debug), the shared mount namespace, and the app's fd lineage. That is
   QEMU-user/CheerpX-class effort — team-years — for a fraction of Linux compatibility.
3. The empirical anchor: the only in-process execution this app does is `dlopen` (Javet), and it
   works precisely because `dlopen` needs `execute`, not `execute_no_trans`. Extending that model to
   *libraries* is a real, bounded idea (below); extending it to a *distro* is the user-mode-kernel
   project.

### What still stands after the refutation

| Path | Status |
| --- | --- |
| SSH target (`NativeSshCommandClient`) | Works, untouched — the only *in-app* execution path that needs no second app and no exemption. |
| Termux channel (status quo on `main`) | Works, with the pain the "Why" section above describes: two reapers above every background job, no real detach, no cancel. The `JobRegistry` + foreground-service design in "Why background jobs get actually fixed" is still the right cure — it just needs processes that can exist. |
| Embedded in-process runtimes (extend the Javet `dlopen` model: node, git, python as libraries) | Possible — no exec involved, `execute` is granted. Not a distro: no fork/exec semantics, no package manager, and every tool must exist as a library someone maintains. |
| VM route — bundled `qemu-system` via `jniLibs` (extracted to `nativeLibraryDir`, exec allowed), or AVF/pKVM | The only structurally sound way to get real guest processes: inside a VM the *guest kernel* does the `execve`, and host SELinux never sees guest binaries. Unverified: apps cannot use `/dev/kvm`, so QEMU would be TCG-only (~10–50× slower); AVF's third-party API availability is unconfirmed (developer.android.com virtualization URLs 404 as of 2026-12-13; historically gated — Google's own Linux Terminal ships as a system feature). Any spike must run as the app's own uid — never `run-as`. |

### Repo state after the reset (2026-12-13)

- `main` carries Phase 1 (`71c91cafb`: `ProotRuntime`, `DistroStore`, `LocalProotCommandClient`,
  tests green) but **nothing wires it**: `ClineHostEngine` never references the proot client, and
  `exec/types.ts` still ships `"termux" | "termux-proot" | "ssh"`. The code is dormant, and under
  `targetSdk = 34` it could not execute a command even if wired.
- The full Termux removal (`992aeb7b3` … `8aa44c841`) lives on `backup/pre-termux-reset`.
  **Do not merge it** — its premise is refuted above.
- `docs/background-execution.md`'s two-reaper analysis remains the accurate description of today's
  Termux-channel pain and needs no correction.
- This document's Phase 0/1 records and the "Phases" section are kept as history: what was built,
  and what would have been built had the gate held. The Phase 0.5 record supersedes their conclusions.


