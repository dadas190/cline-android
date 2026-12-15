package ai.cline.host

/**
 * The "recently modified files" page's half of the wire protocol: the script that asks a workspace target what
 * changed, the answers it reads back, and the line mapping the viewer highlights with.
 *
 * Same contract as [FileCommands] and [TargetCommands] — plain POSIX, no bashisms, every user-supplied value quoted
 * with [shq], composed here so [ChangesCommandsTest] can pin it without a device. The question this one asks is
 * different in kind, though: the file manager asks what *is*, this asks what *changed*, and a change has a size in
 * lines. That size only exists against a baseline, and the baseline this page uses is the last commit:
 *
 *  - **A git repository** answers with two views of the same change set — `git diff --numstat HEAD` for the per-file
 *    line counts (including staged changes and deletions, and `-\t-` for binaries) and `git status --porcelain` for
 *    the per-file state (untracked, deleted, …) — merged here by path. A repository with no commits yet has no
 *    baseline to diff against, and says so with [NOHEAD] rather than inventing counts.
 *  - **Nothing else** — no git binary, or a folder that is not a repository — gets the honest fallback: files whose
 *    mtime falls inside [RECENT_WINDOW_DAYS], newest first. No counts and no highlights are possible there, and the
 *    screen says exactly that instead of guessing.
 *
 * One command's worth of output is all any transport gives (see [FileCommands]), so the whole answer — repo root,
 * counts, states, and the no-git fallback — rides a single script, and the fallback's `find` output is capped far
 * side. Paths travel repo-relative and are joined back onto the reported root ([TOP_PREFIX] line) for the viewer,
 * because the workspace root is not always the repository root.
 */
object ChangesCommands {

	/** The marker the script prints when the workspace folder is not there at all. */
	const val NOROOT = "CLINE_NOROOT"

	/** The marker the script prints when git is missing or the folder is not a repository. */
	const val NOGIT = "CLINE_NOGIT"

	/** The marker the script prints when the repository has no commits — no baseline to diff against. */
	const val NOHEAD = "CLINE_NOHEAD"

	/** Prefix of the line naming the repository root the paths are relative to: `CLINE_TOP\t<path>`. */
	const val TOP_PREFIX = "CLINE_TOP"

	/** Prefix of one count row: `CLINE_NUM\t<added|->\t<removed|->\t<path>`. */
	const val NUM_PREFIX = "CLINE_NUM"

	/** Prefix of one state row: `CLINE_STATUS\t<XY>\t<path>`, the two status letters then a space then the path. */
	const val STATUS_PREFIX = "CLINE_STATUS"

	/** Prefix of one fallback row in the no-git answer: `CLINE_RECENT\t<absolute path>`. */
	const val RECENT_PREFIX = "CLINE_RECENT"

	/** How far back the no-git fallback looks. A week covers what "recently" means without listing every file. */
	const val RECENT_WINDOW_DAYS = 7

	private const val RECENT_MINUTES = RECENT_WINDOW_DAYS * 24 * 60

	/** How many fallback rows one answer carries — the whole point is a glance, not a find dump. */
	const val RECENT_LIMIT = 80

	/**
	 * How many files a repository answer lists before it says it was cut. A pathological repository (an unignored
	 * `node_modules`, say) can produce tens of thousands of changed paths; the transport would clip such an output
	 * mid-line, and a clipped parse is worse than an honest cap.
	 */
	const val MAX_LISTED = 400

	/** What git's two letters say about one file. */
	enum class State { MODIFIED, DELETED, NEW, UNTRACKED, CHANGED }

	/**
	 * One changed file. [path] is repo-relative — the viewer gets the absolute one via [TargetCommands.joinPath] over
	 * the answer's root. The counts are null when git refused to give them (a binary) or when there is no baseline
	 * to count against (no commits yet), and [binary] is only about the former.
	 */
	data class ChangedFile(
		val path: String,
		val added: Long?,
		val removed: Long?,
		val state: State,
		val binary: Boolean = false,
	) {
		/** Lines touched in total — what the list sorts by once new files are out of the way. */
		val churn: Long get() = (added ?: 0L) + (removed ?: 0L)
	}

	/** What one script run answered. */
	sealed class Outcome {
		/**
		 * A repository. [total] is how many files changed before the cap; [noCommits] means the counts are all
		 * null because there is no baseline yet; [truncated] means [files] is the first [MAX_LISTED] of them.
		 */
		data class Repo(
			val root: String,
			val files: List<ChangedFile>,
			val total: Int,
			val noCommits: Boolean,
			val truncated: Boolean,
		) : Outcome()

		/** No repository: [recent] holds absolute paths touched inside the window, newest first (roughly — see the script). */
		data class NoRepo(val recent: List<String>) : Outcome()

		/** The workspace folder itself is gone. */
		object RootMissing : Outcome()

		/** The transport failed, or the answer was malformed beyond parsing. */
		data class Failed(val message: String) : Outcome()
	}

	/**
	 * The whole question in one script: where is the root, is it a repository, and if not what was touched recently.
	 *
	 * Every branch exits 0 with a marker line — a failure here is an *answer*, and the only real failures are the
	 * transport's own. The repository branch prints the top it resolved itself to (the workspace root can sit inside a
	 * larger repository, and git's paths are relative to the top, not to where the script stood), then the two views
	 * of the change set. Renames are switched off on purpose: with them on, `status`'s rename format and `numstat`'s
	 * rename pairing are two more shapes to parse for a case that reads fine as a delete and an add.
	 *
	 * The fallback branch is the compromise a phone-side `find` forces: busybox has no `-printf`, so there is no
	 * portable way to emit mtimes and sort on them, and `ls -t` over `-exec … +` batches is the closest POSIX gets —
	 * each batch sorted, batches in directory order. Good enough for "what did I touch lately", which is all the
	 * fallback claims to be.
	 */
	fun changesScript(target: WorkspaceTarget, root: String): String {
		val script =
			listOf(
				"p=${shq(root)}",
				"if [ ! -d \"\$p\" ]; then printf '%s\\n' $NOROOT; exit 0; fi",
				"cd \"\$p\" 2>/dev/null || { printf '%s\\n' $NOROOT; exit 0; }",
				"if ! command -v git >/dev/null 2>&1 || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then",
				"  printf '%s\\n' $NOGIT",
				"  find \"\$p\" -type f -mmin -$RECENT_MINUTES ! -path \"\$p/.git/*\" -exec ls -t {} + 2>/dev/null | head -n $RECENT_LIMIT | while IFS= read -r f; do printf '$RECENT_PREFIX\\t%s\\n' \"\$f\"; done",
				"  exit 0",
				"fi",
				"top=\$(git rev-parse --show-toplevel 2>/dev/null)",
				"[ -n \"\$top\" ] || top=\$p",
				"cd \"\$top\" 2>/dev/null || top=\$p",
				"printf '$TOP_PREFIX\\t%s\\n' \"\$top\"",
				"if git rev-parse --verify -q HEAD >/dev/null 2>&1; then",
				"  git -c core.quotePath=false -c status.renames=false diff --numstat HEAD 2>/dev/null | while IFS= read -r l; do printf '$NUM_PREFIX\\t%s\\n' \"\$l\"; done",
				"else",
				"  printf '%s\\n' $NOHEAD",
				"fi",
				"git -c core.quotePath=false -c status.renames=false status --porcelain=v1 -uall 2>/dev/null | while IFS= read -r l; do printf '$STATUS_PREFIX\\t%s\\n' \"\$l\"; done",
			).joinToString("\n")
		return TargetCommands.wrap(target, script)
	}

	/**
	 * The changed lines of one file, as `git diff -U0` reports them: zero context keeps every hunk exactly the size
	 * of the change, so the hunk headers *are* the answer and the diff body is noise this parser never reads.
	 */
	fun hunkScript(target: WorkspaceTarget, repoRoot: String, repoRelativePath: String): String {
		val script =
			listOf(
				"cd ${shq(repoRoot)} 2>/dev/null || exit 0",
				"git -c core.quotePath=false diff -U0 HEAD -- ${shq(repoRelativePath)} 2>/dev/null",
			).joinToString("\n")
		return TargetCommands.wrap(target, script)
	}

	/**
	 * Read one script run's answer.
	 *
	 * Malformed rows are dropped rather than fatal — the same rule [FileCommands.parseListing] plays by: one line the
	 * protocol could not carry must not blank the whole changeset around it. A repository answer with no root line is
	 * the exception: without the root there is no absolute path any row can mean, and guessing one would send the
	 * viewer to a folder the far side never named.
	 *
	 * Paths are unquoted on the way in (see [unquoteGitPath]): git's two views quote differently, and the merge only
	 * finds one file per path once both sides carry the real name.
	 */
	fun parse(stdout: String): Outcome {
		val lines = stdout.lineSequence().map { it.trimEnd('\r') }.toList()
		if (lines.any { it.trim() == NOROOT }) {
			return Outcome.RootMissing
		}
		var root: String? = null
		var noCommits = false
		var noRepo = false
		val counts = mutableListOf<RawCounts>()
		val states = LinkedHashMap<String, String>()
		val recent = mutableListOf<String>()
		for (line in lines) {
			when {
				line.startsWith("$TOP_PREFIX\t") -> root = line.removePrefix("$TOP_PREFIX\t")
				line.trim() == NOGIT -> noRepo = true
				line.trim() == NOHEAD -> noCommits = true
				line.startsWith("$NUM_PREFIX\t") -> {
					val parts = line.removePrefix("$NUM_PREFIX\t").split('\t')
					if (parts.size >= 3) {
						// The path is numstat's last field, and a tab inside a file name belongs to it — rejoin
						// whatever follows the two count columns rather than truncating at the first tab. A tab in
						// a name arrives C-quoted (as the two characters `\` and `t`), so the rejoin only ever meets
						// fields git could not have produced from one path; unquoting then restores the real name.
						val path = unquoteGitPath(parts.drop(2).joinToString("\t"))
						if (path.isNotEmpty()) {
							counts += RawCounts(path, parts[0], parts[1])
						}
					}
				}
				line.startsWith("$STATUS_PREFIX\t") -> {
					// One row is `<XY> <path>`: two status letters, one space, then the path exactly as git wrote it.
					val rest = line.removePrefix("$STATUS_PREFIX\t")
					if (rest.length >= 3) {
						states[unquoteGitPath(rest.substring(3))] = rest.substring(0, 2)
					}
				}
				line.startsWith("$RECENT_PREFIX\t") -> recent += line.removePrefix("$RECENT_PREFIX\t")
			}
		}
		if (noRepo) {
			return Outcome.NoRepo(recent)
		}
		val repoRoot = root ?: return Outcome.Failed("the target never said which repository it looked at")
		val byPath = LinkedHashMap<String, ChangedFile>()
		for (count in counts) {
			byPath[count.path] =
				ChangedFile(
					path = count.path,
					added = count.addedRaw.toLongOrNull(),
					removed = count.removedRaw.toLongOrNull(),
					state = State.CHANGED,
					binary = count.addedRaw == "-" || count.removedRaw == "-",
				)
		}
		for ((path, letters) in states) {
			val existing = byPath[path]
			byPath[path] = (existing ?: ChangedFile(path, null, null, State.CHANGED)).copy(state = stateOf(letters))
		}
		// Tracked changes first, biggest churn first — the counts and the highlights, the reason this page exists,
		// belong to them — and new files last, alphabetical. The other way around reads as tidy until a build
		// directory nobody ignored floods the list and buries every real change past the cap.
		val sorted =
			byPath.values.sortedWith(
				compareBy(
					{ it.state == State.UNTRACKED || it.state == State.NEW },
					{ -it.churn },
					{ it.path },
				),
			)
		return Outcome.Repo(repoRoot, sorted.take(MAX_LISTED), sorted.size, noCommits, sorted.size > MAX_LISTED)
	}

	/** One `CLINE_NUM` row before the counts become numbers: `git` writes `-` where a count is not a number. */
	private data class RawCounts(val path: String, val addedRaw: String, val removedRaw: String)

	/**
	 * The two status letters as a state. Untracked and deleted are checked first because they outrank the letters
	 * that can sit beside them (`AD` — staged as added, then deleted from the work tree — is a file that is gone),
	 * and a staged *add* outranks the modification that usually follows it.
	 */
	private fun stateOf(letters: String): State =
		when {
			letters == "??" -> State.UNTRACKED
			letters.contains('D') -> State.DELETED
			letters.startsWith("A") -> State.NEW
			letters.contains('M') -> State.MODIFIED
			else -> State.CHANGED
		}

	/**
	 * Undo git's C-style quoting of a path.
	 *
	 * Porcelain status quotes any path holding a space, a quote, a backslash, or a control character; numstat quotes
	 * the latter group but leaves spaces alone. That asymmetry is why both views get unquoted here: a name with a
	 * space arrives from numstat bare and from status quoted, and the merge only finds one file when both sides are
	 * the real name. Unquoting a path that does not start with a quote is the identity, and git only ever writes a
	 * leading quote for a path it quoted — so a name that genuinely begins and ends with `"` was quoted by git as
	 * `"\"…\""` and comes back intact.
	 *
	 * The escapes git writes are the C ones: `\t` `\n` `\r` `\"` `\\`, and `\NNN` octal for every other control
	 * character. Anything else passes through with its backslash: an unexpected escape means the far side wrote
	 * something this parser never anticipated, and guessing would be worse than keeping it visible.
	 */
	private fun unquoteGitPath(raw: String): String {
		if (raw.length < 2 || !raw.startsWith("\"") || !raw.endsWith("\"")) {
			return raw
		}
		val out = StringBuilder(raw.length)
		val end = raw.length - 1
		var i = 1
		while (i < end) {
			val c = raw[i]
			if (c != '\\' || i + 1 >= end) {
				out.append(c)
				i++
				continue
			}
			when (val next = raw[i + 1]) {
				't' -> { out.append('\t'); i += 2 }
				'n' -> { out.append('\n'); i += 2 }
				'r' -> { out.append('\r'); i += 2 }
				'f' -> { out.append('\u000C'); i += 2 }
				'b' -> { out.append('\b'); i += 2 }
				'"' -> { out.append('"'); i += 2 }
				'\\' -> { out.append('\\'); i += 2 }
				in '0'..'7' -> {
					// Up to three octal digits, clipped at the closing quote.
					var digits = 0
					var value = 0
					while (digits < 3 && i + 1 + digits < end && raw[i + 1 + digits] in '0'..'7') {
						value = value * 8 + (raw[i + 1 + digits] - '0')
						digits++
					}
					if (digits > 0) {
						out.append(value.toChar())
						i += 1 + digits
					} else {
						out.append(c)
						i++
					}
				}
				else -> {
					out.append(c)
					i++
				}
			}
		}
		return out.toString()
	}

	/** A `@@ -old,count +new,count @@` header; the function context git may append after it is deliberately ignored. */
	private val HUNK_HEADER = Regex("^@@ -\\d+(?:,\\d+)? \\+(\\d+)(?:,(\\d+))? @@")

	/**
	 * The new-side line ranges of a `-U0` diff: one [IntRange] per hunk, 1-based and inclusive, pure deletions
	 * dropped (they remove lines the file no longer has, so there is nothing here to highlight).
	 *
	 * The regex is anchored at the line start, which is what keeps it honest: a diff body line can begin with `@@`
	 * only as `+@@ …` or `-@@ …`, and neither starts with a bare `@@`.
	 */
	fun parseHunks(stdout: String): List<IntRange> {
		val ranges = mutableListOf<IntRange>()
		for (line in stdout.lineSequence()) {
			val match = HUNK_HEADER.find(line) ?: continue
			val start = match.groupValues[1].toIntOrNull() ?: continue
			// No `,count` at all means one line; `,0` is a pure deletion. The count is added as a Long so a corrupt
			// header cannot overflow an Int into a negative range.
			val count = match.groupValues[2].toIntOrNull()?.toLong() ?: 1L
			if (count <= 0L) {
				continue
			}
			val last = (start.toLong() + count - 1L).coerceAtMost(Int.MAX_VALUE.toLong())
			ranges += start..last.toInt()
		}
		return ranges
	}

	/** The character offset at which each 1-based line of [text] begins; one past the last line when it ends in a newline. */
	fun lineStarts(text: String): IntArray {
		val starts = ArrayList<Int>(text.count { it == '\n' } + 2)
		starts.add(0)
		for (index in text.indices) {
			if (text[index] == '\n') {
				starts.add(index + 1)
			}
		}
		return starts.toIntArray()
	}

	/**
	 * [ranges] — 1-based inclusive line numbers — as character offset pairs over [text], each clamped to what the
	 * text actually holds. The viewer's spans come from this, so a diff computed against an older version of the
	 * file highlights what is still there instead of throwing on a range past the end.
	 *
	 * A range ending at or past the last line stops at the text's end; the pair is half-open, so a whole line's
	 * highlight includes its newline and tints the full width of the row.
	 */
	fun highlightOffsets(text: String, ranges: List<IntRange>): List<Pair<Int, Int>> {
		if (ranges.isEmpty()) {
			return emptyList()
		}
		val starts = lineStarts(text)
		val lineCount = starts.size
		val total = text.length
		val out = ArrayList<Pair<Int, Int>>(ranges.size)
		for (range in ranges) {
			val first = range.first.coerceAtLeast(1)
			if (first > lineCount) {
				continue
			}
			// Coerced before any arithmetic: a "whole file" caller passes an unbounded last line, and
			// `last + 1` on `Int.MAX_VALUE` would wrap negative instead of clamping.
			val last = range.last.coerceAtMost(lineCount)
			if (last < first) {
				continue
			}
			val from = starts[first - 1]
			val to = if (last < lineCount) starts[last] else total
			if (to > from) {
				out += from to to
			}
		}
		return out
	}
}