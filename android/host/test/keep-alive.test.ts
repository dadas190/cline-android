import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { TurnTracker } from "../src/agent/turn-tracker"
import { HostStateStore } from "../src/rpc/host-state"

/**
 * Pins the background keep-alive: a turn that outlives the screen must keep running, and must stop being kept alive when
 * it ends.
 *
 * The feature is one chain across four languages. `TurnTracker` (`agent/turn-tracker.ts`) decides every phase;
 * `boot-services.ts` hands each transition to the host; `javet-entry.ts` passes it up as a `startHost` option; `boot.js`
 * forwards it over `ClineNative`; `ClineNativeBridge` receives it; `ClineHostEngine` gives it to
 * `ClineForegroundService`, which chooses between "keep the process", "keep the CPU awake" and "stop".
 *
 * Every link is a stringly-typed boundary no compiler walks, and each one fails the same way: silently, in the direction
 * that is hardest to notice on a desk — the turn works while you watch it and stops the moment you put the phone down.
 * Hence pins, not manual testing.
 */

const repoRoot = resolve(import.meta.dir, "..", "..")
const read = (...parts: string[]) => readFileSync(resolve(repoRoot, ...parts), "utf8")
const bootSource = read("app/src/main/assets/host/boot.js")
const trackerSource = read("host/src/agent/turn-tracker.ts")
const entrySource = read("host/src/javet-entry.ts")
const bridgeSource = read("app/src/main/kotlin/ai/cline/host/ClineNativeBridge.kt")
const engineSource = read("app/src/main/kotlin/ai/cline/host/ClineHostEngine.kt")
const serviceSource = read("app/src/main/kotlin/ai/cline/host/ClineForegroundService.kt")

describe("background keep-alive", () => {
	it("carries every turn phase from the tracker to the host", () => {
		// The transition hook has to sit where phases are decided: `plan` is the only place a phase is ever set, and it
		// covers the transitions published inside a message snapshot, which never go through `setPhase`.
		expect(trackerSource).toMatch(
			/plan\(phase: TurnPhase[\s\S]{0,500}this\.onPhase\?\.\(this\.osPhase\(phase\)\)/,
		)
		expect(read("host/src/rpc/boot-services.ts")).toMatch(/tracker\.onPhase = \(phase\) =>/)
		expect(entrySource).toMatch(/\.\.\.\(options\.onTurnState \? \{ onTurnState: options\.onTurnState \} : \{\}\)/)
	})

	it("names the startHost option and the native method exactly as both sides declare them", () => {
		// A key `HostStartOptions` does not declare is dropped without a word, and a native method the app never registers
		// is a no-op. Either way the fix looks like it shipped.
		expect(bootSource).toMatch(/onTurnState:\s*function\s*\(\s*phase,\s*notify\s*\)/)
		expect(entrySource).toMatch(/\n\tonTurnState\?: \(phase: TurnPhase, notify: boolean\) => void;/)
		expect(bridgeSource).toMatch(/JavetCallbackContext\(\s*"onTurnState"/)
		// Both arguments cross the Javet boundary — phase as text, preference as a boolean.
		expect(bootSource).toMatch(/native\.onTurnState\(String\(phase \|\| ""\), notify !== false\)/)
		expect(bridgeSource).toMatch(/onTurnState\(args\.stringAt\(0\), args\.booleanAt\(1\)\)/)
		// And the engine must actually wire its constructor parameter; an unwired one loses every phase in silence.
		expect(engineSource).toContain("onTurnState = { phase, notify -> onTurnPhase(phase, notify) }")
	})

	it("keeps a quiet heads-up for someone who turned Cline's notifications off", () => {
		// Keeping a turn alive is not consent to interrupt: `AutoApprovalSettings.enableNotifications` (the same toggle the
		// desktop's notification setting writes) has to reach Kotlin with the phase, or a phone buzzes over an approval
		// the user asked not to be told about. Read from the live snapshot so a flip applies to the next transition.
		const bootServices = read("host/src/rpc/boot-services.ts")
		expect(bootServices).toMatch(/onTurnState\(phase, store\.get\(\)\.autoApprovalSettings\?\.enableNotifications !== false\)/)
		// … and the service declines only the heads-up: the ongoing notification is what Android requires of a foreground
		// service, so gating it would mean giving up the keep-alive the user did ask for.
		expect(serviceSource).toMatch(/if \(!notifyEnabled\) \{[\s\S]{0,400}attentionCopy\(phase\)/)
		expect(serviceSource).toContain("EXTRA_NOTIFY")
		// A host that predates the flag passed nothing; defaulting that to quiet would have silenced every existing install.
		expect(bridgeSource).toMatch(/null -> true/)
	})

	it("says so once when installed over an app build with no bridge", () => {
		// Assets and APK can ship apart (a host-bundle-only install), and "the agent stopped answering after I switched
		// apps" is otherwise impossible to trace back to a missing callback.
		expect(bootSource).toContain('typeof native.onTurnState !== "function"')
		expect(bootSource).toMatch(/keepAliveBridgeWarned/)
	})

	it("ends the keep-alive when a runtime is torn down mid-turn", () => {
		// Nothing will ever report a phase again once the isolate is gone, so `dispose` says "idle" itself — before it
		// starts releasing things, in case releasing them throws.
		expect(entrySource).toMatch(/dispose: async \(\) => \{[\s\S]{0,600}options\.onTurnState\?\.\("idle", false\)/)
		expect(engineSource).toContain("ClineForegroundService.onHostDisposed(context)")
	})

	it("holds the wake lock only while work runs, and only once the app is off screen", () => {
		// The whole battery argument: a visible app needs no lock, and a turn waiting on a human must not hold one. Drop
		// either guard and every open chat pins the CPU until it is closed.
		expect(serviceSource).toContain("PARTIAL_WAKE_LOCK")
		expect(serviceSource).toMatch(/"streaming" -> KeepAlive\.WORKING/)
		expect(serviceSource).toContain("ClineApplication.isForeground()")
		// The foreground/background counter has to be the Application, or nothing ever takes — or releases — the lock.
		expect(read("app/src/main/AndroidManifest.xml")).toContain('android:name=".ClineApplication"')
	})

	it("names only turn phases the host can actually report", () => {
		// Kotlin's policy tables spell phase names out. One the tracker never emits is dead code that reads like coverage,
		// and a misspelled name means a live phase falls through to "stop keeping this alive".
		const turnPhaseUnion = trackerSource.match(/export type TurnPhase =[^;]+;/)![0]
		const declared = new Set([...turnPhaseUnion.matchAll(/"([a-z_]+)"/g)].map((match) => match[1]))
		expect(declared.size).toBeGreaterThan(4)
		const handled = new Set([...serviceSource.matchAll(/"([a-z_]+)" ->/g)].map((match) => match[1]))
		expect(handled.size).toBeGreaterThan(4)
		for (const phase of handled) {
			expect(declared.has(phase), `ClineForegroundService handles "${phase}", which is not a TurnPhase`).toBe(true)
		}
	})

	it("is declared in the manifest with the type Android 14 demands", () => {
		const manifest = read("app/src/main/AndroidManifest.xml")
		expect(manifest).toContain('android:name=".ClineForegroundService"')
		expect(manifest).toContain('android:foregroundServiceType="specialUse"')
		expect(manifest).toContain("android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE")
		// Missing either permission is a SecurityException at startForeground — in the field, not in review.
		expect(manifest).toContain("android.permission.FOREGROUND_SERVICE_SPECIAL_USE")
		expect(manifest).toContain("android.permission.WAKE_LOCK")
	})
})
/**
 * A compaction is work with no turn behind it — the one thing that used to run unshielded.
 *
 * `TurnTracker.onPhase` speaks for the footer, and the footer's phase describes a conversation, not the summarizer
 * request the host makes on its side of that conversation. Manual `/compact` reports no phase at all (measured on a
 * device: 40 s of streaming with no foreground service, no notification and `Wake Locks: size=0`), and an auto one can
 * outlive the boundary of the turn that triggered it. Minimize the app across either and the process is cacheable — the
 * low-memory killer takes the runtime, and the CPU can sleep under the socket. `holdWork` is what covers both; these are
 * its guarantees, plus pins that both roads through the adapter actually take it.
 */
describe("keep-alive across a compaction", () => {
	const harness = () => {
		const store = new HostStateStore({ platform: "android" })
		const tracker = new TurnTracker(store)
		const reported: string[] = []
		tracker.onPhase = (phase) => {
			reported.push(phase)
		}
		return { store, tracker, reported }
	}

	it("tells the OS work is running when no turn phase does", () => {
		const { tracker, reported } = harness()
		tracker.idle()
		reported.length = 0
		const release = tracker.holdWork()
		expect(reported).toEqual(["streaming"])
		// …and the truth again the moment the holder is done, so nothing stays shielded past its work.
		release()
		expect(reported).toEqual(["streaming", "idle"])
	})

	it("leaves the footer's phase to the transcript", () => {
		const { store, tracker } = harness()
		tracker.turnCompleted()
		const before = store.get().turnState
		tracker.holdWork()()
		// The hold is OS-facing only: the composer still shows what the conversation actually did.
		expect(store.get().turnState).toEqual(before)
	})

	it("masks a settled phase but never a wait on the user", () => {
		const { tracker, reported } = harness()
		const release = tracker.holdWork()
		reported.length = 0
		// An approval that arrives mid-compaction is still worth interrupting for, and a waiting human holds no CPU.
		tracker.awaitingApproval(17)
		expect(reported).toEqual(["awaiting_approval"])
		// A turn ending under the summarizer does not tear the shield down — and its heads-up is late, not lost.
		tracker.turnCompleted()
		expect(reported).toEqual(["awaiting_approval", "streaming"])
		release()
		expect(reported).toEqual(["awaiting_approval", "streaming", "completed"])
	})

	it("counts overlapping holds and releases each one once", () => {
		const { tracker, reported } = harness()
		tracker.idle()
		reported.length = 0
		const manual = tracker.holdWork()
		const divider = tracker.holdWork()
		expect(reported).toEqual(["streaming"])
		manual()
		// Still held by the divider: releasing one of two must not drop the shield the other is guarding.
		expect(reported).toEqual(["streaming"])
		divider()
		expect(reported).toEqual(["streaming", "idle"])
		// A release called twice — a `finally` and a notice handler both claiming it — says nothing more, and cannot
		// drive the count negative into a hold that a later compaction then silently inherits.
		divider()
		manual()
		expect(reported).toEqual(["streaming", "idle"])
	})

	it("reports a hold taken before the conversation has any phase", () => {
		const { tracker, reported } = harness()
		tracker.holdWork()()
		expect(reported).toEqual(["streaming", "idle"])
	})

	it("is held across both roads a compaction takes through the adapter", () => {
		const adapter = read("host/src/agent/cline-core-adapter.ts")
		// Manual `/compact`: claimed before its conversation is hydrated, handed back by the finally that ends the call.
		expect(adapter).toMatch(/compactInFlight = true;[\s\S]{0,700}const releaseKeepAlive = tracker\.holdWork\(\);/)
		expect(adapter).toMatch(
			/finally \{\s*compactInFlight = false;\s*releaseKeepAlive\(\);\s*\}/,
		)
		// Auto: claimed by the divider opening, released by the terminal notice and by a turn ending under an open one.
		expect(adapter).toMatch(/if \(info\.status === "started"\) \{[\s\S]{0,600}holdCompactionKeepAlive\(\);/)
		expect(adapter).toMatch(/\} else \{\s*releaseCompactionKeepAlive\(\);\s*const ts = takeOpenCompactionTs\(\)/)
		expect(adapter).toMatch(/const finalizeOpenCompaction[\s\S]{0,200}releaseCompactionKeepAlive\(\);/)
		// Reopening a conversation Android reclaimed claims the turn it is about to run, which otherwise reports nothing
		// until the resumed session streams: hydration of a long transcript is exactly when it would compact.
		expect(read("host/src/rpc/services/task-service.ts")).toMatch(
			/private async reopenAndSend\([\s\S]{0,1600}this\.deps\.tracker\.turnStarted\(\);/,
		)
	})

	it("lets a settling keep-alive be reclaimed by the turn that arrives mid-teardown", () => {
		// `stopSelf()` is unconditional while `instance` still answers, so a turn starting inside Android's teardown
		// window posts its notification on a dying service and never starts another: the whole run goes unshielded, and
		// silence is the only symptom. The stop now waits, and a live phase talks it out of.
		expect(serviceSource).toMatch(
			/private fun stopKeepingAlive\(\) \{[\s\S]{0,700}postDelayed\(stopIfStillSettled, SETTLE_BEFORE_STOP_MS\)/,
		)
		// Refused when work reclaimed the phase, and by `stopSelfResult` for a start this service has not seen.
		expect(serviceSource).toMatch(
			/if \(keepAliveFor\(phase\) == KeepAlive\.DONE\) \{[\s\S]{0,300}stopSelfResult\(lastStartId\)/,
		)
		expect(serviceSource).toMatch(
			/if \(keepAliveFor\(nextPhase\) != KeepAlive\.DONE\) \{[\s\S]{0,400}handler\.removeCallbacks\(stopIfStillSettled\)/,
		)
		// A service that has handed the shield back keeps nothing, so it is not reported as running.
		expect(serviceSource).toMatch(/fun isRunning\(\): Boolean = instance\?\.settling == false/)
	})
})

