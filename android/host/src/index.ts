/**
 * Android execution host for Cline.
 *
 * Stage 1 surface: the execution abstraction (backends, payload framing, shell
 * helpers), the ToolExecutors adapter that ClineCore calls, and the webview RPC
 * bridge. Nothing here imports the SDK; see src/agent/ for that boundary.
 */

export * from "./protocol";
export * from "./exec/types";
export * from "./exec/shell";
export * from "./exec/payload";
export * from "./exec/channel";
export * from "./exec/target-transport";

export * from "./exec/shell-backend";
export * from "./exec/tool-executors";
export * from "./rpc/router";
export * from "./rpc/host-state";
export * from "./rpc/ui-events";
export * from "./rpc/services/state-service";
export * from "./rpc/services/ui-service";
export * from "./rpc/boot-services";
export * from "./agent/agent-client";
export * from "./agent/turn-tracker";
export * from "./agent/display-mapping";
export * from "./agent/tool-row";
export * from "./agent/approvals";
export * from "./agent/partial-stream";
export * from "./agent/cline-core-adapter";
export * from "./agent/core-factory";
export * from "./host";
export * from "./javet-entry";
