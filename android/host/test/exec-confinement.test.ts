/**
 * The workspace confinement check, and the door the remote session store rides through.
 *
 * `assertPath` refuses every path outside the workspace root — which is why the remote-session bridge
 * runs on a confinement-free twin (see `storeBackend` in `javet-entry.ts`): the target's Cline install
 * lives at its `$HOME`, inside no workspace. Both halves are pinned here: the default backend still
 * refuses (nothing else quietly gained a way out), and the twin reads the same path through.
 */

import { describe, expect, test } from "bun:test";

import { createTermuxChannel, type TermuxRunCommandBridge } from "../src/exec/channel";
import { FRAME_META_PREFIX } from "../src/exec/shell";
import { TermuxRunCommandBackend } from "../src/exec/termux";
import { ExecutionTargetError, type ExecutionTargetProfile } from "../src/exec/types";

/** A path the confined backend must refuse: the target's session store, outside every workspace root. */
const OUTSIDE = "/root/.cline/data/sessions/1797431577984_krfbl/1797431577984_krfbl.json";
const CONTENT = '{"started_at":"2026-12-15T00:00:00.000Z","status":"completed"}\n';

function profile(): ExecutionTargetProfile {
	return {
		id: "ssh-test",
		name: "ssh test",
		kind: "ssh",
		workspaceRoot: "/root/cline-workspace",
		createdAtMs: 0,
		updatedAtMs: 0,
	};
}

/** Answers the two scripts a `readBytes` sends: the stat frame, then the base64 payload. */
function fileChannel(content: string) {
	const sent: string[] = [];
	const bridge: TermuxRunCommandBridge = {
		async runCommand(request) {
			sent.push(request.command);
			if (request.command.includes("wc -c <")) {
				// The stat script's `frameEmit` fragment, answered the way the shell would run it.
				const fields = ["exists=1", "d=0", `s=${content.length}`, "m=1765756800"].join("\t");
				return { stdout: `${FRAME_META_PREFIX}${fields}\n`, stderr: "", exitCode: 0 };
			}
			return { stdout: `${Buffer.from(content).toString("base64")}\n`, stderr: "", exitCode: 0 };
		},
	};
	return { channel: createTermuxChannel(bridge), sent };
}

describe("workspace confinement", () => {
	test("the default backend refuses a path outside the workspace root", async () => {
		const { channel, sent } = fileChannel(CONTENT);
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel });

		const error = await backend.readBytes(OUTSIDE).catch((caught: unknown) => caught);

		expect(error).toBeInstanceOf(ExecutionTargetError);
		expect((error as ExecutionTargetError).code).toBe("outside_workspace");
		// Refused before a script ran: the confinement check is the first thing a read does.
		expect(sent).toEqual([]);
	});

	test("the session-store twin reads the same path through", async () => {
		const { channel, sent } = fileChannel(CONTENT);
		const backend = new TermuxRunCommandBackend({ profile: profile(), channel, enforceWorkspace: false });

		const bytes = await backend.readBytes(OUTSIDE);

		expect(Buffer.from(bytes).toString("utf8")).toBe(CONTENT);
		// The stat and the read both reached the target, on the outside path it was asked for.
		expect(sent.length).toBe(2);
		expect(sent[0]).toContain(OUTSIDE);
	});
});