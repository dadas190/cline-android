/**
 * Compile-time proof that the composition layer matches what `@cline/core` actually accepts.
 *
 * Excluded from `tsconfig.json` (so the package still builds without the SDK) and typechecked by
 * `scripts/check-sdk-conformance.ts` against the built SDK. Each assertion is a no-op arrow whose
 * signature only compiles if the structural mirror on the left satisfies the real type on the
 * right — the same trick `cline-core-conformance.ts` uses for the session port, applied to the
 * options object that decides whether tools ask before running.
 */

import type { AskQuestionExecutor, ClineCoreOptions, RuntimeCapabilities, ToolExecutors } from "@cline/core";
import type { RemoteToolExecutors } from "../exec/tool-executors";
import type { AskCoordinator } from "./approvals";
import type { CoreCapabilities, CoreCreateOptions, CoreLogger } from "./core-factory";

/** `buildCoreCreateOptions()` output must be exactly what `ClineCore.create` accepts. */
export const optionsAreAcceptedByCreate = (options: CoreCreateOptions): ClineCoreOptions => options;

/** The capabilities object must satisfy the SDK's runtime-capabilities contract. */
export const capabilitiesAreRuntimeCapabilities = (capabilities: CoreCapabilities): RuntimeCapabilities => capabilities;

/** Executors built for Termux/SSH must satisfy the SDK's `ToolExecutors`. */
export const executorsSatisfySdkShape = (executors: RemoteToolExecutors): ToolExecutors => executors;

/** The bridge coordinator's handlers must drop straight into those capability slots. */
export const approvalHandlerIsCapabilityHandler = (coordinator: AskCoordinator): RuntimeCapabilities["requestToolApproval"] =>
	coordinator.requestToolApproval;

export const questionHandlerIsAskExecutor = (coordinator: AskCoordinator): AskQuestionExecutor => coordinator.askQuestion;

/** The log mapping must satisfy the `BasicLogger` embedded in `ClineCoreOptions`. */
export const loggerSatisfiesOptions = (logger: CoreLogger): ClineCoreOptions["logger"] => logger;
