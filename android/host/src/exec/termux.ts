/**
 * Termux execution backend — the primary Android target.
 *
 * Everything here is built on one primitive: a command request `{ command, cwd?, env?, timeoutMs }` handed to the
 * Kotlin bridge and settled with stdout / stderr / exit code. For a phone workspace that bridge is the persistent
 * command channel (`TermuxChannelClient.kt`): one `com.termux.RUN_COMMAND` task launches a daemon that dials back to
 * the app, and each command is a line on that socket instead of a fresh Termux task. For a remote workspace it is the
 * app's own SSH client. Nothing of ours is installed in Termux, so file reads, writes and searches are composed from
 * POSIX shell plus GNU coreutils that ship with Termux by default.
 *
 * Three constraints shape this file:
 *  1. Per-command composition: cwd and env are folded into the script every time, so the exact same composed script
 *     runs on every transport — the persistent channel, the one-shot probe path the screens use, and SSH alike.
 *  2. Output ceilings: the channel cuts each stream at 1 MB (`MAX_OUTPUT_BYTES` in Kotlin) and this file pages reads
 *     well below that (`capabilities.maxOutputBytes`), so reads page and outputs truncate rather than fail.
 *  3. `MAX_ARG_STRLEN`: the script we send is one argv string to `bash -c`, which
 *     Linux caps at 128 KiB, so writes are chunked well below that.
 */

import { randomBytes } from "node:crypto";
import type { ShellChannel } from "./channel";
import { unsupportedBackgroundingNote, wantsDetachedRun } from "./detach";
import { DIRECT_TRANSFER_LIMIT_BYTES, preconditionLines, preserveModeLines } from "./transfer";
import {
	chunkCount,
	decodeBase64,
	encodeBase64,
	rawChunkSize,
	toBytes,
	truncateToBudget,
} from "./payload";
import {
	frameBodyBegin,
	frameError,
	frameEmit,
	isInsidePath,
	normalizeTargetPath,
	parseFrame,
	type ParsedFrame,
	shq,
	withTimeout,
} from "./shell";
import {
	DEFAULT_EXEC_TIMEOUT_MS,
	DEFAULT_FILE_READ_MAX_BYTES,
	DEFAULT_SEARCH_MAX_MATCHES,
	ExecutionTargetError,
	type BulkMover,
	type DirectoryEntry,
	type ExecRequest,
	type ExecResult,
	type ExecutionBackend,
	type ExecutionTargetCapabilities,
	type ExecutionTargetProfile,
	type FileStat,
	type ReadTextOptions,
	type ReadTextResult,
	type SearchOptions,
	type WriteExpectations,
} from "./types";

/** Bytes sniffed for NULs when deciding whether a file is binary. */
const BINARY_SNIFF_BYTES = 8192;

export interface TermuxBackendOptions {
	profile: ExecutionTargetProfile;
	channel: ShellChannel;
	maxOutputBytes?: number;
	maxInputBytes?: number;
	defaultTimeoutMs?: number;
	/**
	 * Skip the workspace confinement check. The session-store backend in `javet-entry.ts` rides it: the
	 * execution target's Cline install lives at its `$HOME`, inside no workspace root, and the confined
	 * backend refuses every one of those paths with `outside_workspace`.
	 */
	enforceWorkspace?: boolean;
	/**
	 * The bulk route for this target, when it has one: loopback slots for Termux and a distro, SFTP for a remote host.
	 *
	 * Injected rather than composed here because only the caller knows what the phone can reach — this file builds POSIX
	 * scripts and knows nothing about where they are delivered. Without it the backend stays exactly what it was: every
	 * payload chunked through the command channel.
	 */
	bulk?: BulkMover;
}

export class TermuxRunCommandBackend implements ExecutionBackend {
	readonly profile: ExecutionTargetProfile;
	readonly capabilities: ExecutionTargetCapabilities;

	private readonly channel: ShellChannel;
	private readonly defaultTimeoutMs: number;
	private readonly enforceWorkspace: boolean;
	private readonly bulk?: BulkMover;
	private rgAvailable?: boolean;
	private disposed = false;

	constructor(options: TermuxBackendOptions) {
		this.profile = options.profile;
		this.channel = options.channel;
		this.bulk = options.bulk;
		const maxOutputBytes = options.maxOutputBytes ?? 96 * 1024;
		const maxInputBytes = options.maxInputBytes ?? 96 * 1024;
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
		this.enforceWorkspace = options.enforceWorkspace ?? true;
		this.capabilities = {
			kind: options.profile.kind,
			// RUN_COMMAND returns one result at the end of execution.
			streaming: false,
			persistentSession: false,
			/**
			 * A command that asks to be backgrounded (`make &`, `nohup npm run dev`) really does outlive its tool call —
			 * but only where the channel can hold a task open past that call. An SSH channel cannot (see
			 * `createTargetChannel`), and advertising it there would promise a job that dies with the connection.
			 */
			backgroundCommands: typeof options.channel.launchDetached === "function",
			maxOutputBytes,
			maxInputBytes,
			coreutils: true,
		};
	}

	async exec(request: ExecRequest): Promise<ExecResult> {
		const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;
		const startedAt = Date.now();
		// "Start it and give me control back" is a different transport contract from "run this and wait", so it branches
		// before the `timeout` wrapper: a detached job must not inherit a budget that kills it, and the launch task is
		// never waited on anyway. See `exec/detach.ts` for what makes a backgrounded command survive on this device.
		if (this.channel.launchDetached && wantsDetachedRun(request.command)) {
			return this.execDetached(request, startedAt);
		}
		const response = await this.channel.run({
			command: withTimeout(request.command, timeoutMs, this.capabilities.coreutils),
			...(request.cwd ? { cwd: request.cwd } : {}),
			...(request.env ? { env: request.env } : {}),
			timeoutMs,
		});
		if (response.unavailable) {
			throw new ExecutionTargetError(
				"channel_unavailable",
				response.stderr.trim() ||
					"Termux refused the command. Is Termux installed, and did you allow this app in its prompt?",
				this.profile.id,
			);
		}
		// No clipping here: callers budget their own payloads (a read frame reserves
		// room for its header), and cutting everything at one size hid real truncation.
		//
		// A distro workspace reaps everything below the command's own shell when it returns, so a process backgrounded
		// from inside a larger script dies at the call boundary in silence — the command itself exits 0 and the job is
		// simply gone by the next tool call. Say so, rather than let the model misattribute the death. Scoped to the
		// distro kind, where the reaper is measured: bare Termux reparents the child under a task that keeps running,
		// and an SSH host has no reaper at all — a warning there would be wrong, not just noisy.
		const note = this.profile.kind === "termux-proot" ? unsupportedBackgroundingNote(request.command) : null;
		return {
			stdout: response.stdout,
			stderr: note ? (response.stderr ? `${response.stderr}\n${note}` : note) : response.stderr,
			exitCode: response.exitCode,
			truncated: Boolean(response.truncated),
			durationMs: Date.now() - startedAt,
		};
	}

	/**
	 * Run a command meant to outlive this call, and say what came of the launch.
	 *
	 * The answer is deliberately operational rather than cheerful: the pid, the log path, and the two commands that read
	 * them. Nothing else on this device tells the model where its dev server went, and a bare "started" leaves it
	 * guessing — which is how one backgrounded command turns into five more tool calls.
	 */
	private async execDetached(request: ExecRequest, startedAt: number): Promise<ExecResult> {
		const outcome = await this.channel.launchDetached!({
			command: request.command,
			...(request.cwd ? { cwd: request.cwd } : {}),
			...(request.env ? { env: request.env } : {}),
		});
		if (outcome.unavailable) {
			throw new ExecutionTargetError(
				"channel_unavailable",
				outcome.output?.trim() ||
					"Termux refused the background launch. Is Termux installed, and did you allow this app in its prompt?",
				this.profile.id,
			);
		}
		const base = { stderr: "", truncated: false, durationMs: Date.now() - startedAt };
		const pid = outcome.pid ?? 0;
		if (outcome.state === "running") {
			return {
				...base,
				exitCode: 0,
				stdout: [
					`Started in the background as pid ${pid}; it keeps running after this call returns.`,
					`Output is being appended to ${outcome.logPath}.`,
					// The waiter writes the code when the job ends; say where it will be, because with no registry or
					// RPCs this text is the whole interface for finding out how a job finished.
					`When the job ends, the log's last line reads EXITED=<code> at <epoch> — that is its exit code. If the task itself is killed the log reads KILLED=<signal> instead, and only a kill the shell cannot trap leaves neither.`,
					`To check on it later: kill -0 ${pid} && echo running || echo exited; tail -n 100 ${shq(outcome.logPath)}`,
					// Measured on device: killing the recorded pid on a distro workspace kills the proot and leaves the
					// job inside it running, reparented to init — so say that rather than let a "stopped" server keep
					// holding the port. (`pkill -f` reaches it, but matches the killer's own command line too.)
					`To stop it, kill ${pid} **and its children**: on a distro workspace the job runs inside proot under that pid, so killing the pid alone can leave the job running.`,
					// Orphan discovery: every job leaves its pair here, and `$HOME/.cline/jobs` is the same directory
					// from inside a distro guest (the launcher runs at native level; the guest's $HOME is a bind mount
					// of Termux's home), so this one spelling finds a job whose pid was lost.
					`All detached jobs keep an <id>.pid and <id>.log pair in ~/.cline/jobs — ls it and kill -0 $(cat <id>.pid) to find one whose pid was lost.`,
				].join("\n"),
			};
		}
		if (outcome.state === "exited") {
			// The waiter appends the code to the log, so an ended job's tail usually carries it. A task killed
			// by a signal the shell can trap writes KILLED=<signal> first; a kill that cannot be trapped (or a
			// waiter that never ran) leaves no line — report that as such rather than paper over it.
			const log = outcome.output ?? "";
			const recorded = /^EXITED=(\d+) at \d+$/mu.exec(log)?.[1];
			// `exited` means the probe found the job's pid dead, so a KILLED line here says both died — the job
			// did not outlive the task that carried it; it just has no recorded code.
			const killed = /^KILLED=(\w+) at \d+$/mu.exec(log)?.[1];
			return {
				...base,
				exitCode: 0,
				stdout: [
					`Started in the background as pid ${pid}, then exited before this call finished checking (~5 s).`,
					recorded !== undefined
						? `It ended with exit code ${recorded}.`
						: killed !== undefined
							? `The task itself was killed (${killed}) before it could record an exit code — the job did not outlive it.`
							: "Its exit code was not recorded — the task itself was killed in a way the shell could not trap; read the output below.",
					`Output: ${outcome.logPath}`,
					"",
					outcome.output?.trim() ? outcome.output.trim() : "(it wrote nothing to that log)",
				].join("\n"),
			};
		}
		return {
			stderr: [
				`The background command never confirmed that it started: no pid file appeared within the launch window`,
				outcome.output?.trim() ? `Termux said: ${outcome.output.trim()}` : "",
			]
				.filter((line) => line.length > 0)
				.join("\n"),
			stdout: "",
			exitCode: 1,
			truncated: false,
			durationMs: Date.now() - startedAt,
		};
	}

	async stat(path: string): Promise<FileStat> {
		const target = this.assertPath(path);
		const script = [
			`p=${shq(target)}`,
			`if [ ! -e "$p" ] && [ ! -L "$p" ]; then ${frameEmit(["exists=0"])}; exit 0; fi`,
			`d=0; if [ -d "$p" ]; then d=1; fi`,
			`s=$(wc -c < "$p" 2>/dev/null | tr -d '[:space:]')`,
			`m=$(stat -c %Y "$p" 2>/dev/null | tr -d '[:space:]')`,
			frameEmit(["exists=1", "d=$d", "s=$s", "m=$m"]),
		].join("\n");
		const frame = await this.runFrame(script);
		if (frame.kind === "error") {
			throw new ExecutionTargetError("failed", `Unable to stat ${target}`, this.profile.id);
		}
		const fields = toRecord(frame.fields);
		if (fields.exists !== "1") {
			return { path: target, exists: false, isDirectory: false };
		}
		const size = parseNumber(fields.s);
		const mtime = parseNumber(fields.m);
		return {
			path: target,
			exists: true,
			isDirectory: fields.d === "1",
			...(size !== undefined ? { sizeBytes: size } : {}),
			...(mtime !== undefined ? { modifiedAtMs: mtime * 1000 } : {}),
		};
	}

	async listDirectory(path: string): Promise<DirectoryEntry[]> {
		const target = this.assertPath(path);
		const script = [
			`p=${shq(target)}`,
			`if [ ! -d "$p" ]; then ${frameError("not_a_directory")}; exit 0; fi`,
			frameEmit(["ok=1"]),
			frameBodyBegin(),
			// GNU find -printf keeps names with spaces intact; type 'd' marks directories.
			`find "$p" -maxdepth 1 -mindepth 1 -printf '%y\\t%s\\t%f\\n' 2>/dev/null | sort`,
		].join("\n");
		const frame = await this.runFrame(script);
		if (frame.kind === "error") {
			throw new ExecutionTargetError("not_a_file", `${target} is not a directory`, this.profile.id);
		}
		const body = (frame.body ?? "").replace(/\n$/, "");
		if (!body) {
			return [];
		}
		return body.split("\n").flatMap((line) => {
			const [type, size, ...nameParts] = line.split("\t");
			const name = nameParts.join("\t");
			if (!name) {
				return [];
			}
			const parsedSize = parseNumber(size ?? "");
			return [
				{
					name,
					isDirectory: type === "d",
					...(parsedSize !== undefined ? { sizeBytes: parsedSize } : {}),
				} satisfies DirectoryEntry,
			];
		});
	}

	async readText(path: string, options: ReadTextOptions = {}): Promise<ReadTextResult> {
		const target = this.assertPath(path);
		const maxBytes = options.maxBytes ?? DEFAULT_FILE_READ_MAX_BYTES;
		const startLine = Math.max(1, options.startLine ?? 1);
		// When no end line is given the shell's own line count bounds the range,
		// so we never need a second round trip to learn how long the file is.
		const endExpr = options.endLine !== undefined ? String(Math.max(startLine, options.endLine)) : '"$t"';
		const budget = this.capabilities.maxOutputBytes;
		const script = [
			`p=${shq(target)}`,
			`if [ ! -e "$p" ]; then ${frameError("not_found")}; exit 0; fi`,
			`if [ -d "$p" ]; then ${frameError("is_directory")}; exit 0; fi`,
			`s=$(wc -c < "$p" | tr -d '[:space:]')`,
			`if [ "$s" -gt ${maxBytes} ]; then ${frameError("too_large")}; exit 0; fi`,
			`t=$(wc -l < "$p" | tr -d '[:space:]')`,
			// `wc -l` counts newlines, so a final line without one is invisible to it.
			// Command substitution strips trailing newlines, making this the portable test.
			`lastchar=$(tail -c 1 "$p")`,
			`if [ -n "$lastchar" ]; then t=$((t + 1)); fi`,
			`h=$(head -c ${BINARY_SNIFF_BYTES} "$p" | wc -c | tr -d '[:space:]')`,
			`c=$(head -c ${BINARY_SNIFF_BYTES} "$p" | tr -d '\\000' | wc -c | tr -d '[:space:]')`,
			`b=0; if [ "$c" != "$h" ]; then b=1; fi`,
			frameEmit(["size=$s", "total=$t", "binary=$b"]),
			`if [ "$b" = "1" ]; then exit 0; fi`,
			frameBodyBegin(),
			`sed -n "${startLine},${endExpr}p" "$p" | head -c ${budget + 1}`,
		].join("\n");

		const frame = await this.runFrame(script);
		if (frame.kind === "error") {
			throw errorFromCode(frame.fields[0] ?? "failed", target, this.profile.id);
		}
		const fields = toRecord(frame.fields);
		const sizeBytes = parseNumber(fields.size) ?? 0;
		const totalLines = parseNumber(fields.total) ?? 0;
		const binary = fields.binary === "1";
		if (binary) {
			return { content: "", totalLines, sizeBytes, binary: true, truncated: false };
		}
		const rawBody = frame.body ?? "";
		// The script asks for one byte more than the budget, so reaching the cap is a
		// definitive "there is more content" signal instead of a guess.
		const truncated = toBytes(rawBody).byteLength > budget;
		// A file too big for one command's stdout used to come back cut in half with only a log line to say so — and the
		// model had no way to tell that from the whole file. Now the same range is fetched over the bulk route, which has
		// no such ceiling. Small files never get here, so they pay nothing for the guarantee.
		if (truncated && this.bulk) {
			const whole = await this.bulk.readText(target, maxBytes);
			if (whole !== null) {
				return {
					content: sliceLines(whole, startLine, options.endLine),
					totalLines,
					sizeBytes,
					binary: false,
					truncated: false,
				};
			}
		}
		const body = truncated ? truncateToBudget(rawBody, budget).text : rawBody;
		return {
			content: body.replace(/\n$/, ""),
			totalLines,
			sizeBytes,
			binary: false,
			truncated,
		};
	}

	async readBytes(path: string, maxBytes = DEFAULT_FILE_READ_MAX_BYTES): Promise<Uint8Array> {
		return (await this.readBytesWithState(path, maxBytes)).bytes;
	}

	/**
	 * Read a file and report the state it was in, in the same number of commands as a plain read.
	 *
	 * A caller that means to write the file back needs what it saw — size and mtime — to refuse clobbering someone else's
	 * edit. Asking separately would cost a round trip per patched file, and `readBytes` already stats the target anyway.
	 */
	async readBytesWithState(
		path: string,
		maxBytes = DEFAULT_FILE_READ_MAX_BYTES,
	): Promise<{ bytes: Uint8Array; state: WriteExpectations }> {
		const target = this.assertPath(path);
		const info = await this.stat(target);
		if (!info.exists) {
			throw new ExecutionTargetError("not_found", `No such file: ${target}`, this.profile.id);
		}
		if (info.isDirectory) {
			throw new ExecutionTargetError("is_directory", `Is a directory: ${target}`, this.profile.id);
		}
		const bytes = await this.readContents(target, info, maxBytes);
		return {
			bytes,
			state: {
				...(info.sizeBytes !== undefined ? { sizeBytes: info.sizeBytes } : {}),
				// Second resolution is what `stat -c %Y` reports; an edit inside the same second as this read is the one
				// race the guard cannot see, which is why it is a guard and not a lock.
				...(info.modifiedAtMs !== undefined ? { modifiedAtSec: Math.floor(info.modifiedAtMs / 1000) } : {}),
			},
		};
	}

	private async readContents(target: string, info: FileStat, maxBytes: number): Promise<Uint8Array> {
		const size = Math.min(info.sizeBytes ?? maxBytes, maxBytes);
		const chunk = rawChunkSize(this.capabilities.maxOutputBytes);
		// Anything past one command's payload comes over the bulk route: at 72 KiB per page, a 3 MB file is 42 serialized
		// round trips (~16 s at the measured floor) where one transfer takes a fraction of a second. `null` here means
		// "this target has no bulk route" — never "the transfer failed", which throws instead of degrading.
		if (this.bulk && size > chunk) {
			const moved = await this.bulk.readBytes(target, maxBytes);
			if (moved) {
				return moved.subarray(0, maxBytes);
			}
		}
		if (size <= chunk) {
			const script = [
				`p=${shq(target)}`,
				`base64 "$p" 2>/dev/null | tr -d '\\n'`,
			].join("\n");
			const result = await this.exec({ command: script, timeoutMs: this.defaultTimeoutMs });
			if (result.exitCode !== 0) {
				throw new ExecutionTargetError("failed", `Failed to read ${target}: ${result.stderr}`, this.profile.id);
			}
			return decodeBase64(result.stdout).subarray(0, size);
		}
		// Large files are paged: each call returns one base64 slice of the file.
		const pieces: Uint8Array[] = [];
		let collected = 0;
		const chunks = chunkCount(size, chunk);
		for (let index = 0; index < chunks && collected < size; index += 1) {
			const script = [
				`p=${shq(target)}`,
				// `dd` seeks without transferring the skipped prefix, so paging stays cheap.
				`dd if="$p" bs=${chunk} skip=${index} count=1 2>/dev/null | base64 | tr -d '\\n'`,
			].join("\n");
			const result = await this.exec({ command: script, timeoutMs: this.defaultTimeoutMs });
			if (result.exitCode !== 0) {
				throw new ExecutionTargetError("failed", `Failed to read ${target}: ${result.stderr}`, this.profile.id);
			}
			const piece = decodeBase64(result.stdout);
			if (piece.byteLength === 0) {
				break;
			}
			pieces.push(piece);
			collected += piece.byteLength;
		}
		if (collected < size) {
			await this.assertReadComplete(target, collected, size);
		}
		return concatBytes(pieces, Math.min(collected, size));
	}

	/**
	 * Refuse a short read instead of returning it.
	 *
	 * A page that came back empty used to end the paging loop and hand back a short buffer with nothing said about it.
	 * That is data loss rather than an incomplete read: `apply_patch` reads through here, decodes what it got, patches it,
	 * and writes the whole file back — so one lost page silently rewrites the user's file as its first N bytes, and the
	 * patch even reports success. Accept a short read only when the target proves the file genuinely shrank under us (a
	 * log being rotated); anything else throws, because the caller can retry but cannot un-truncate what it wrote.
	 */
	private async assertReadComplete(target: string, collected: number, expected: number): Promise<void> {
		const now = await this.stat(target).catch(() => undefined);
		if (now?.exists && !now.isDirectory && (now.sizeBytes ?? Number.POSITIVE_INFINITY) <= collected) {
			return;
		}
		throw new ExecutionTargetError(
			"failed",
			`Short read of ${target}: got ${collected} of ${expected} bytes and the file is still that size, so a page was lost. Retry the read; do not write back what arrived.`,
			this.profile.id,
		);
	}

	async writeBytes(
		path: string,
		data: Uint8Array | string,
		expectations?: WriteExpectations,
	): Promise<{ bytesWritten: number }> {
		const target = this.assertPath(path);
		const bytes = toBytes(data);
		// Above a few dozen KiB the chunked writer costs one round trip per 72 KiB — minutes for an attachment — so it
		// goes over the bulk route. Below it, one command is already one command and the slot dance only adds ceremony.
		if (this.bulk && bytes.byteLength > DIRECT_TRANSFER_LIMIT_BYTES) {
			const moved = await this.bulk.write(target, bytes, expectations);
			if (moved) {
				return moved;
			}
		}
		const dir = parentDir(target);
		const transferId = randomBytes(6).toString("hex");
		const b64Path = `${dir}/.cline-write-${transferId}.b64`;
		const tmpPath = `${dir}/.cline-write-${transferId}`;
		// The whole script is one argv string to `bash -c`, and Linux caps a single
		// argv entry at 128 KiB (MAX_ARG_STRLEN). Base64 adds a third, so raw chunks
		// stay comfortably below that after quoting and the command wrapper.
		const chunkRaw = Math.min(rawChunkSize(this.capabilities.maxInputBytes, 4096), 72 * 1024);
		const chunks = Math.max(1, Math.ceil(bytes.byteLength / chunkRaw));

		for (let index = 0; index < chunks; index += 1) {
			const slice = bytes.subarray(index * chunkRaw, Math.min(bytes.byteLength, (index + 1) * chunkRaw));
			const redirect = index === 0 ? ">" : ">>";
			// A brace group, closed with `}` — not `fi`. This line once ended `; fi }`, which dash (the backend runs
			// scripts through `sh -c`, not bash) rejects at parse time: `Syntax error: "fi" unexpected (expecting "}")`.
			// Because it is the guard on the first write chunk, every file write failed while the fake target in the
			// tests, which parses loosely, ran it happily.
			const prefix =
				index === 0 ? [`mkdir -p ${shq(dir)} || { ${frameError("permission_denied")}; exit 0; }`] : [];
			const script = [
				...prefix,
				// Base64's alphabet contains no quote characters, so this is safe verbatim.
				`printf %s '${encodeBase64(slice)}' ${redirect} ${shq(b64Path)}`,
			].join("\n");
			const result = await this.exec({ command: script, timeoutMs: this.defaultTimeoutMs });
			if (result.exitCode !== 0) {
				await this.cleanup(b64Path, tmpPath);
				throw new ExecutionTargetError(
					"failed",
					`Failed to write ${target}: ${result.stderr || `exit ${result.exitCode}`}`,
					this.profile.id,
				);
			}
		}

		// Decode then rename: a partially written file never appears at the target path. The guards run before the rename,
		// so a refused write leaves the user's file exactly as it was.
		const finalize = [
			...preconditionLines(target, expectations),
			`base64 -d ${shq(b64Path)} > ${shq(tmpPath)} || { ${frameError("failed")}; exit 0; }`,
			`rm -f ${shq(b64Path)}`,
			...preserveModeLines(target, tmpPath),
			`mv -f ${shq(tmpPath)} ${shq(target)}`,
			// Read the size back from the target so the caller can trust the write.
			`w=$(wc -c < ${shq(target)} 2>/dev/null | tr -d '[:space:]')`,
			frameEmit(["written=$w"]),
		].join("\n");
		const finalResult = await this.exec({ command: finalize, timeoutMs: this.defaultTimeoutMs });
		if (finalResult.exitCode !== 0) {
			await this.cleanup(b64Path, tmpPath);
			throw new ExecutionTargetError("failed", `Failed to write ${target}: ${finalResult.stderr}`, this.profile.id);
		}
		const frame = parseFrame(finalResult.stdout);
		// A guard inside the script refused the write. Without this branch the missing `written=` field would fall
		// through and report success — a silent no-op on a file the user still believes they own.
		if (frame?.kind === "error") {
			await this.cleanup(b64Path, tmpPath);
			throw errorFromCode(frame.fields[0] ?? "failed", target, this.profile.id);
		}
		const written = frame?.kind === "meta" ? parseNumber(toRecord(frame.fields).written) : undefined;
		if (written !== undefined && written !== bytes.byteLength) {
			throw new ExecutionTargetError(
				"failed",
				`Write verification failed for ${target}: expected ${bytes.byteLength} bytes, target reports ${written}`,
				this.profile.id,
			);
		}
		return { bytesWritten: written ?? bytes.byteLength };
	}

	async search(query: string, cwd: string, options: SearchOptions = {}): Promise<string> {
		const root = this.assertPath(cwd);
		const maxMatches = Math.max(1, options.maxMatches ?? DEFAULT_SEARCH_MAX_MATCHES);
		const budget = this.capabilities.maxOutputBytes;
		const useRg = await this.hasRipgrep();
		const searcher = useRg
			? `rg --no-heading --line-number --color never --binary-files=without-match --max-count ${maxMatches} --regexp ${shq(query)} . 2>/dev/null`
			: `grep -rIn --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=build --exclude-dir=dist -e ${shq(query)} . 2>/dev/null`;
		const script = [
			`cd ${shq(root)} || { ${frameError("not_found")}; exit 0; }`,
			frameEmit(["ok=1"]),
			frameBodyBegin(),
			`${searcher} | head -n ${maxMatches}`,
		].join("\n");
		const frame = await this.runFrame(script, options.timeoutMs);
		if (frame.kind === "error") {
			throw new ExecutionTargetError("not_found", `Cannot search ${root}: no such directory`, this.profile.id);
		}
		const body = truncateToBudget((frame.body ?? "").replace(/\n$/, ""), budget);
		return body.text;
	}

	async dispose(): Promise<void> {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		await this.channel.dispose?.();
	}




	private assertPath(path: string): string {
		if (this.disposed) {
			throw new ExecutionTargetError("channel_unavailable", "Execution backend is disposed", this.profile.id);
		}
		const normalized = normalizeTargetPath(path);
		if (this.enforceWorkspace && !isInsidePath(this.profile.workspaceRoot, normalized)) {
			throw new ExecutionTargetError(
				"outside_workspace",
				`${normalized} is outside the workspace root ${this.profile.workspaceRoot}`,
				this.profile.id,
			);
		}
		return normalized;
	}

	private async runFrame(script: string, timeoutMs?: number): Promise<ParsedFrame> {
		const result = await this.exec({ command: script, timeoutMs: timeoutMs ?? this.defaultTimeoutMs });
		const frame = parseFrame(result.stdout);
		if (!frame) {
			throw new ExecutionTargetError(
				"failed",
				`Unexpected response from ${this.profile.name}: ${(result.stderr || result.stdout).slice(0, 200)}`,
				this.profile.id,
			);
		}
		return frame;
	}

	/** Probed once per backend: `rg` is much better at search but not always installed. */
	private async hasRipgrep(): Promise<boolean> {
		if (this.rgAvailable === undefined) {
			const result = await this.exec({
				command: "command -v rg >/dev/null 2>&1 && echo yes || echo no",
				timeoutMs: 10_000,
			});
			this.rgAvailable = result.stdout.trim() === "yes";
		}
		return this.rgAvailable;
	}

	private async cleanup(...paths: string[]): Promise<void> {
		try {
			await this.exec({ command: `rm -f ${paths.map(shq).join(" ")}`, timeoutMs: 10_000 });
		} catch {
			// Best effort: a leaked temp file is preferable to masking the real error.
		}
	}
}

/** Turn `["a=1","b=2"]` into `{ a: "1", b: "2" }`, ignoring bare markers. */
function toRecord(fields: readonly string[]): Record<string, string> {
	const record: Record<string, string> = {};
	for (const field of fields) {
		const separator = field.indexOf("=");
		if (separator > 0) {
			record[field.slice(0, separator)] = field.slice(separator + 1);
		}
	}
	return record;
}

function parseNumber(value: string | undefined): number | undefined {
	if (value === undefined || value === "") {
		return undefined;
	}
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function errorFromCode(
	code: string,
	path: string,
	targetId: string,
): ExecutionTargetError {
	switch (code) {
		case "not_found":
			return new ExecutionTargetError("not_found", `No such file: ${path}`, targetId);
		case "is_directory":
			return new ExecutionTargetError("is_directory", `Is a directory: ${path}`, targetId);
		case "too_large":
			return new ExecutionTargetError("too_large", `File is larger than the read limit: ${path}`, targetId);
		case "permission_denied":
			return new ExecutionTargetError(
				"permission_denied",
				`The workspace would not accept changes to ${path}`,
				targetId,
			);
		case "changed_on_target":
			return new ExecutionTargetError(
				"changed_on_target",
				`${path} changed on the target after it was read, so this write was refused rather than overwrite that change. Read it again and reapply.`,
				targetId,
			);
		default:
			return new ExecutionTargetError("failed", `Failed to read ${path} (${code})`, targetId);
	}
}

function concatBytes(pieces: readonly Uint8Array[], total: number): Uint8Array {
	const out = new Uint8Array(total);
	let offset = 0;
	for (const piece of pieces) {
		const remaining = total - offset;
		if (remaining <= 0) {
			break;
		}
		out.set(piece.subarray(0, remaining), offset);
		offset += Math.min(piece.byteLength, remaining);
	}
	return out;
}

/**
 * Lines `[startLine, endLine]` of a file already read whole.
 *
 * Mirrors what the paged `sed -n 'a,bp'` returns, including the rule that a trailing newline is not an extra line — the
 * two paths have to agree or a bulk read and a chunked one would hand back different content for the same request.
 */
function sliceLines(content: string, startLine: number, endLine: number | undefined): string {
	const lines = content.endsWith("\n") ? content.slice(0, -1).split("\n") : content.split("\n");
	return lines.slice(startLine - 1, endLine === undefined ? undefined : endLine).join("\n");
}

/** POSIX dirname without pulling platform-specific path semantics onto Windows. */
function parentDir(path: string): string {
	const trimmed = path.replace(/\/+$/, "");
	const index = trimmed.lastIndexOf("/");
	if (index <= 0) {
		return "/";
	}
	return trimmed.slice(0, index);
}
