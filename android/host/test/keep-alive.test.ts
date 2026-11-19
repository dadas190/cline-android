import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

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
		expect(trackerSource).toMatch(/plan\(phase: TurnPhase[\s\S]{0,400}this\.onPhase\?\.\(phase\)/)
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
