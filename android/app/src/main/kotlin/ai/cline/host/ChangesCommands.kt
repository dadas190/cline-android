package ai.cline.host

/**
 * The "changes" page's half of the wire protocol: the scripts that ask a workspace target what changed and what it
 * has committed, the answers they read back, and the line mapping the viewer highlights with.
 *
 * Same contract as [FileCommands] and [TargetCommands] — plain POSIX, no bashisms, every user-supplied value quoted
 * with [shq], composed here so [ChangesCommandsTest] can pin it without a device. The question this one asks is
 * different in kind, though: the file manager asks what *is*, this asks what *changed* — and since the day this page
 * went git-only, the answer starts with *is there even a repository here*:
 *
 *  - **A git repository** answers in one run with everything the page shows: the top it resolved itself to, the
 *    checked-out branch and HEAD's short sha, every local and remote branch, the latest [MAX_COMMITS] commits, and
 *    the two views of the uncommitted change set — `git diff --numstat HEAD` for the per-file line counts and
 *    `git status --porcelain` for the per-file state, merged by path. A repository with no commits yet has no
 *    baseline to diff against, and says so with [NOHEAD] rather than inventing counts.
 *  - **Nothing else** — no git binary, or a folder that is not a repository — gets [NOGIT] and nothing else. The
 *    page used to fall back to a walk of recently touched files; a page called *Changes* that lists files with no
 *    baseline to call changes is worse than one that admits it cannot, so the fallback is gone and the warning is
 *    all a non-repository gets.
 *
 * One commit's story rides its own script ([commitScript]): the meta line, the per-file counts, and the patch after
 * a marker no diff line itself can collide with. Paths travel repo-relative and are joined back onto the reported
 * root ([TOP_PREFIX] line) for the viewer, because the workspace root is not always the repository root.
 */
object ChangesCommands {

	/** The marker the script prints when the workspace folder is not there at all. */
	const val NOROOT = "CLINE_NOROOT"

	/** The marker the script prints when git is missing or the folder is not a repository. */
	const val NOGIT = "CLINE_NOGIT"

	/** The marker the script prints when the repository has no commits — no baseline to diff against. */
	const val NOHEAD = "CLINE_NOHEAD"

	/** The marker the commit script prints when the sha it was asked about is not a commit. */
	const val BADSHA = "CLINE_BADSHA"

	/** Prefix of the line naming the repository root the paths are relative to: `CLINE_TOP\t<path>`. */
	const val TOP_PREFIX = "CLINE_TOP"

	/** Prefix of the checked-out branch line: `CLINE_BRANCH\t<name|->\t<shortHeadSha|->`. */
	const val BRANCH_PREFIX = "CLINE_BRANCH"

	/** Prefix of one branch row: `CLINE_BRANCHES\t<name>\t<shortSha>` — local and remote alike. */
	const val BRANCHES_PREFIX = "CLINE_BRANCHES"

	/**
	 * Prefix of one commit row: `CLINE_LOG\t<sha>\t<short>\t<epochSeconds>\t<subject>[\t<author>]`. The author is
	 * last on purpose: a subject can never hold a tab, but a name from a misconfigured `user.name` can, and the
	 * parser gives whatever follows the subject back to the author rather than dropping the row.
	 */
	const val LOG_PREFIX = "CLINE_LOG"

	/** Prefix of one meta row in a commit answer: `CLINE_META\t<sha>\t<short>\t<epoch>\t<subject>\t<author>\t<email>`. */
	const val META_PREFIX = "CLINE_META"

	/** The line that ends a commit answer's protocol rows; every line after it is patch text, raw and unprefixed. */
	const val PATCH_PREFIX = "CLINE_PATCH"

	/** Prefix of one count row: `CLINE_NUM\t<added|->\t<removed|->\t<path>`. */
	const val NUM_PREFIX = "CLINE_NUM"

	/** Prefix of one state row: `CLINE_STATUS\t<XY>\t<path>`, the two status letters then a space then the path. */
	const val STATUS_PREFIX = "CLINE_STATUS"

	/** How many commits one answer carries — a page of history, not `git log` to the end of time. */
	const val MAX_COMMITS = 100

	/**
	 * How many bytes of one commit's patch one answer carries. The transport itself would clip at a megabyte and
	 * leave a torn last line; this cap sits far below that, so the answer always ends on a line boundary and the
	 * parser can say so honestly.
	 */
	const val MAX_PATCH_BYTES = 196_608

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

	/** One entry of a repository's history: what the commit list shows, in git's own order. */
	data class Commit(
		val sha: String,
		val shortSha: String,
		val author: String,
		val atSeconds: Long,
		val subject: String,
	)

	/**
	 * One ref of the branch list. [name] is short-form (`main`, `origin/feature`); which one is checked out is
	 * found by comparing names with the branch the answer carries alongside the list.
	 */
	data class Branch(val name: String, val shortSha: String)

	/**
	 * One commit's whole story: the meta line, the files it touched with the same counts the working-tree view
	 * uses, and the patch itself. [patch] is empty for a merge (git shows no combined diff by default), an empty
	 * commit, or a cap that clipped it — [patchTruncated] says when the text ends mid-diff because of that cap.
	 */
	data class CommitDetail(
		val sha: String,
		val shortSha: String,
		val author: String,
		val email: String,
		val atSeconds: Long,
		val subject: String,
		val files: List<ChangedFile>,
		val patch: String,
		val patchTruncated: Boolean,
	)

	/** One file's slice of a patch, with the path its `+++` line named — the tap target the diff header offers,
	 * the same path the file list's rows open. */
	data class PatchSection(val path: String, val text: String)

	/** What one script run answered. */
	sealed class Outcome {
		/**
		 * A repository. [total] is how many files changed before the cap; [noCommits] means the counts are all
		 * null because there is no baseline yet; [truncated] means [files] is the first [MAX_LISTED] of them.
		 * [branch] is the checked-out name — `HEAD` itself when detached, null when git would not say — with
		 * [headShortSha] beside it; [branches] and [commits] are the history half of the page.
		 */
		data class Repo(
			val root: String,
			val files: List<ChangedFile>,
			val total: Int,
			val noCommits: Boolean,
			val truncated: Boolean,
			val branch: String?,
			val headShortSha: String?,
			val branches: List<Branch>,
			val commits: List<Commit>,
		) : Outcome()

		/** No git binary, or a folder that is not a repository. The page's warning is the whole answer. */
		object NoRepo : Outcome()

		/** The workspace folder itself is gone. */
		object RootMissing : Outcome()

		/** The transport failed, or the answer was malformed beyond parsing. */
		data class Failed(val message: String) : Outcome()
	}

	/** What one [commitScript] run answered. */
	sealed class DetailOutcome {
		/** The commit, with its files and patch. */
		data class Found(val detail: CommitDetail) : DetailOutcome()

		/** The sha the caller asked for is not a commit in this repository any more. */
		object BadSha : DetailOutcome()

		/** The transport failed, or the answer was malformed beyond parsing. */
		data class Failed(val message: String) : DetailOutcome()
	}

	/**
	 * The whole question in one script: where is the root, is it a repository, what is checked out, what branches
	 * exist, what was committed lately, and what differs from the last commit right now.
	 *
	 * Every branch exits 0 with a marker line — a failure here is an *answer*, and the only real failures are the
	 * transport's own. The repository branch prints the top it resolved itself to (the workspace root can sit inside a
	 * larger repository, and git's paths are relative to the top, not to where the script stood), then the branch and history rows, then the two views
	 * of the change set. Renames are switched off on purpose: with them on, `status`'s rename format and `numstat`'s
	 * rename pairing are two more shapes to parse for a case that reads fine as a delete and an add.
	 *
	 * The log uses `tformat`, not `format`: the latter omits the final newline, and the far side's read loop would
	 * silently drop the newest commit of the answer.
	 *
	 * The tab escapes differ between the two format dialects below on purpose: for-each-ref — the format `git
	 * branch --format` speaks — reads `%09` as a tab but not `%x09`, while `--pretty=tformat` reads `%x09` but
	 * prints `%09` literally. A literal `%09` in a log row is exactly how a repository full of commits once
	 * rendered "No commits yet": every CLINE_LOG row then failed the parser's tab split. The branch line therefore
	 * carries a literal tab, which neither dialect can misread, and the log lines use `%x09`, the escape
	 * git-log(1) documents.
	 */
	fun changesScript(target: WorkspaceTarget, root: String, ref: String? = null): String {
		val logRef = if (ref.isNullOrBlank()) "" else " ${shq(ref)}"
		val script =
			listOf(
				"p=${shq(root)}",
				"if [ ! -d \"\$p\" ]; then printf '%s\\n' $NOROOT; exit 0; fi",
				"cd \"\$p\" 2>/dev/null || { printf '%s\\n' $NOROOT; exit 0; }",
				"if ! command -v git >/dev/null 2>&1 || ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then",
				"  printf '%s\\n' $NOGIT",
				"  exit 0",
				"fi",
				"top=\$(git rev-parse --show-toplevel 2>/dev/null)",
				"[ -n \"\$top\" ] || top=\$p",
				"cd \"\$top\" 2>/dev/null || top=\$p",
				"printf '$TOP_PREFIX\\t%s\\n' \"\$top\"",
				"br=\$(git rev-parse --abbrev-ref HEAD 2>/dev/null)",
				"[ -n \"\$br\" ] || br='-'",
				"sh=\$(git rev-parse --short HEAD 2>/dev/null)",
				"[ -n \"\$sh\" ] || sh='-'",
				"printf '$BRANCH_PREFIX\\t%s\\t%s\\n' \"\$br\" \"\$sh\"",
				"git branch -a --format='%(refname)\t%(objectname:short)' 2>/dev/null | while IFS= read -r l; do printf '$BRANCHES_PREFIX\\t%s\\n' \"\$l\"; done",
				"if git rev-parse --verify -q HEAD >/dev/null 2>&1; then",
				"  git log -n $MAX_COMMITS$logRef --pretty=tformat:'%H%x09%h%x09%at%x09%s%x09%an' 2>/dev/null | while IFS= read -r l; do printf '$LOG_PREFIX\\t%s\\n' \"\$l\"; done",
				"else",
				"  printf '%s\\n' $NOHEAD",
				"fi",
				"git -c core.quotePath=false -c status.renames=false diff --numstat HEAD 2>/dev/null | while IFS= read -r l; do printf '$NUM_PREFIX\\t%s\\n' \"\$l\"; done",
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
	 * One commit's whole story: its meta line, the files it touched with the same `CLINE_NUM` rows the working-tree
	 * answer uses, and then the patch itself after a bare [PATCH_PREFIX] marker — every line past that marker is
	 * diff text, so a diff line that happens to begin with a marker name (`+CLINE_TOP …`) can never be mistaken for
	 * protocol.
	 *
	 * Renames and path quoting are off for the same reasons as in [changesScript]: a rename reads fine as a delete
	 * and an add, and raw paths merge with the file list without an unquoting step. The patch is capped far side at
	 * [MAX_PATCH_BYTES] — the transport would clip at a megabyte and leave a torn line, and a commit whose diff is
	 * that large is a commit worth saying "and there is more" about, not one to stream whole. The meta line's tab
	 * escapes are `%x09` for the reason [changesScript] documents — `tformat` prints `%09` literally.
	 */
	fun commitScript(target: WorkspaceTarget, repoRoot: String, sha: String): String {
		val script =
			listOf(
				"cd ${shq(repoRoot)} 2>/dev/null || exit 0",
				"git rev-parse --verify -q ${shq("$sha^{commit}")} >/dev/null 2>&1 || { printf '%s\\n' $BADSHA; exit 0; }",
				"git log -1 --pretty=tformat:'%H%x09%h%x09%at%x09%s%x09%an%x09%ae' ${shq(sha)} 2>/dev/null | while IFS= read -r l; do printf '$META_PREFIX\\t%s\\n' \"\$l\"; done",
				"git -c core.quotePath=false -c diff.renames=false show --numstat --format= ${shq(sha)} 2>/dev/null | while IFS= read -r l; do printf '$NUM_PREFIX\\t%s\\n' \"\$l\"; done",
				"printf '%s\\n' $PATCH_PREFIX",
				"git -c core.quotePath=false -c diff.renames=false show --patch --no-color --format= ${shq(sha)} 2>/dev/null | head -c $MAX_PATCH_BYTES",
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
		var branch: String? = null
		var headShortSha: String? = null
		val branches = mutableListOf<Branch>()
		val commits = mutableListOf<Commit>()
		val counts = parseNumRows(lines)
		val states = LinkedHashMap<String, String>()
		for (line in lines) {
			when {
				line.startsWith("$TOP_PREFIX\t") -> root = line.removePrefix("$TOP_PREFIX\t")
				line.trim() == NOGIT -> noRepo = true
				line.trim() == NOHEAD -> noCommits = true
				line.startsWith("$BRANCH_PREFIX\t") -> {
					// `<name>\t<shortHead>`, either half `-` when git had nothing to say — a repository with no
					// commits has no branch and no HEAD to shorten.
					val parts = line.removePrefix("$BRANCH_PREFIX\t").split('\t')
					branch = parts.getOrNull(0)?.takeIf { it.isNotEmpty() && it != "-" }
					headShortSha = parts.getOrNull(1)?.takeIf { it.isNotEmpty() && it != "-" }
				}
				line.startsWith("$BRANCHES_PREFIX\t") -> {
					// `<full refname>\t<short tip>`. The page shows branch names, not refnames: `refs/heads/main`
					// is `main`, `refs/remotes/origin/main` is `origin/main`. The remote's own HEAD pointer
					// (`refs/remotes/origin/HEAD`) is not a branch — it once surfaced as a row called "origin" —
					// and neither is a bare remote or a tag, so anything outside the two ref families is dropped.
					val parts = line.removePrefix("$BRANCHES_PREFIX\t").split('\t')
					if (parts.size >= 2 && parts[1].isNotEmpty()) {
						val ref = parts[0]
						val name =
							when {
								ref.startsWith("refs/heads/") -> ref.removePrefix("refs/heads/")
								ref.startsWith("refs/remotes/") -> {
									val rest = ref.removePrefix("refs/remotes/")
									if (rest.endsWith("/HEAD") || "/" !in rest) null else rest
								}
								else -> null
							}
						if (!name.isNullOrBlank()) {
							branches += Branch(name, parts[1])
						}
					}
				}
				line.startsWith("$LOG_PREFIX\t") -> {
					// `<sha>\t<short>\t<epoch>\t<subject>[\t<author>]` — the four that are always there must be,
					// and the author is whatever follows: a subject can never hold a tab, so a name that does is
					// given back whole rather than dropped with the row.
					val parts = line.removePrefix("$LOG_PREFIX\t").split('\t')
					if (parts.size >= 4) {
						val at = parts[2].toLongOrNull()
						if (at != null && parts[0].isNotEmpty() && parts[1].isNotEmpty()) {
							commits += Commit(
								sha = parts[0],
								shortSha = parts[1],
								author = parts.drop(4).joinToString("\t"),
								atSeconds = at,
								subject = parts[3],
							)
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
			}
		}
		if (noRepo) {
			return Outcome.NoRepo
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
		return Outcome.Repo(
			repoRoot,
			sorted.take(MAX_LISTED),
			sorted.size,
			noCommits,
			sorted.size > MAX_LISTED,
			branch,
			headShortSha,
			branches,
			commits,
		)
	}

	/** One `CLINE_NUM` row before the counts become numbers: `git` writes `-` where a count is not a number. */
	private data class RawCounts(val path: String, val addedRaw: String, val removedRaw: String)

	/**
	 * Every `CLINE_NUM` row of [lines], in order. The working-tree answer and a commit's answer carry the same row
	 * shape, so both read it here: the path is numstat's last field, and a tab inside a file name belongs to it —
	 * rejoin whatever follows the two count columns rather than truncating at the first tab. A tab in a name arrives
	 * C-quoted (as the two characters `\` and `t`), so the rejoin only ever meets fields git could not have produced
	 * from one path; unquoting then restores the real name.
	 */
	private fun parseNumRows(lines: List<String>): List<RawCounts> {
		val out = mutableListOf<RawCounts>()
		for (line in lines) {
			if (!line.startsWith("$NUM_PREFIX\t")) {
				continue
			}
			val parts = line.removePrefix("$NUM_PREFIX\t").split('\t')
			if (parts.size >= 3) {
				val path = unquoteGitPath(parts.drop(2).joinToString("\t"))
				if (path.isNotEmpty()) {
					out += RawCounts(path, parts[0], parts[1])
				}
			}
		}
		return out
	}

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

	/**
	 * Read one [commitScript] run's answer: meta row, count rows, then everything past the [PATCH_PREFIX] marker as
	 * raw diff text. The same rules [parse] plays by — a malformed row is dropped, not fatal — with one addition: a
	 * commit answer with no meta line is a failure, because without it there is no subject, no author, and no sha to
	 * show in a header that exists for exactly those.
	 */
	fun parseCommitDetail(stdout: String): DetailOutcome {
		val lines = stdout.lineSequence().map { it.trimEnd('\r') }.toList()
		if (lines.any { it.trim() == BADSHA }) {
			return DetailOutcome.BadSha
		}
		var sha: String? = null
		var shortSha = ""
		var author = ""
		var email = ""
		var atSeconds = -1L
		var subject = ""
		var metaFound = false
		var patchStart = -1
		for ((index, line) in lines.withIndex()) {
			when {
				line.startsWith("$META_PREFIX\t") -> {
					// `<sha>\t<short>\t<epoch>\t<subject>\t<author>\t<email>` — subject cannot hold a tab, so the
					// author between subject and email is the rejoinable one, and email is simply the last field.
					val parts = line.removePrefix("$META_PREFIX\t").split('\t')
					if (parts.size >= 6) {
						val at = parts[2].toLongOrNull()
						if (at != null && parts[0].isNotEmpty()) {
							sha = parts[0]
							shortSha = parts[1]
							atSeconds = at
							subject = parts[3]
							author = parts.subList(4, parts.size - 1).joinToString("\t")
							email = parts[parts.size - 1]
							metaFound = true
						}
					}
				}
				line.trim() == PATCH_PREFIX -> {
					patchStart = index
				}
			}
		}
		if (!metaFound || sha == null) {
			return DetailOutcome.Failed("the commit answer never carried its meta line")
		}
		val files =
			parseNumRows(lines.take(if (patchStart >= 0) patchStart else lines.size)).map {
				ChangedFile(
					path = it.path,
					added = it.addedRaw.toLongOrNull(),
					removed = it.removedRaw.toLongOrNull(),
					state = State.CHANGED,
					binary = it.addedRaw == "-" || it.removedRaw == "-",
				)
			}
		val patch = if (patchStart >= 0) lines.drop(patchStart + 1).joinToString("\n") else ""
		return DetailOutcome.Found(
			CommitDetail(
				sha = sha,
				shortSha = shortSha,
				author = author,
				email = email,
				atSeconds = atSeconds,
				subject = subject,
				files = files,
				patch = patch,
				patchTruncated = patch.length >= MAX_PATCH_BYTES,
			),
		)
	}

	/**
	 * Split one patch into per-file sections, each named by the path its `+++` line carries — the same path the
	 * commit's file list opens, so a tap on a diff header and a tap on its file row arrive at the same place.
	 *
	 * A section starts at its `diff --git` line; everything between two of them belongs to the first. The `+++`
	 * line is the authority on the path because it survives the awkward names the `diff --git` header cannot carry
	 * unambiguously (a file whose own name contains ` b/`); a deleted file's `+++ /dev/null` keeps the path the
	 * header line named, and a binary's `Binary files … and … differ` line is read the same way. Text before the
	 * first `diff --git` line — git emits none, but a clipped answer might — is dropped rather than given a home.
	 */
	fun splitPatch(patch: String): List<PatchSection> {
		if (patch.isBlank()) {
			return emptyList()
		}
		val out = mutableListOf<PatchSection>()
		var path: String? = null
		val current = mutableListOf<String>()
		fun flush() {
			val named = path
			if (named != null) {
				out += PatchSection(named, current.joinToString("\n"))
			}
			current.clear()
		}
		for (line in patch.lineSequence()) {
			if (line.startsWith("diff --git ")) {
				flush()
				path = pathFromDiffGitLine(line)
				current += line
				continue
			}
			if (path == null) {
				continue
			}
			current += line
			if (line.startsWith("+++ b/") && line.length > 6) {
				// The real path wins over the header's best guess.
				path = line.removePrefix("+++ b/")
			} else if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
				val after = line.substringAfterLast(" b/", "")
				if (after.isNotEmpty()) {
					path = after.removeSuffix(" differ")
				}
			}
		}
		flush()
		return out
	}

	/**
	 * The new-side path of a `diff --git a/<old> b/<new>` line, by its last ` b/` — the separator is the last one
	 * in the line, because a path may itself contain ` b/`. Returns null when the line carries no such separator,
	 * which the `+++` line usually rescues.
	 */
	private fun pathFromDiffGitLine(line: String): String? {
		val at = line.lastIndexOf(" b/")
		return if (at >= 0 && at + 3 < line.length) line.substring(at + 3) else null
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