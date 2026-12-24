package ai.cline.host

/**
 * Every shell script and answer format the file manager and file viewer speak to a workspace target.
 *
 * Same contract as [TargetCommands] — plain POSIX, no bashisms, every user-supplied value quoted with [shq], and
 * composed here so [FileCommandsTest] can pin it without a device — but one level richer: the picker only ever asked
 * "which folders exist", while browsing a project needs file names, sizes, and the bytes themselves, in both
 * directions. Three things make that harder than the picker's listing, and the shapes below exist because of them:
 *
 *  1. **The line protocol must survive a byte, not just a name.** Sizes and file contents travel as text through
 *     Termux's result bundle and an SSH exec channel, so content is carried base64 — one chunk per line, unwrapped —
 *     and never interpolated raw. A file with a NUL byte, a CRLF, or a quote in its name round-trips unchanged.
 *  2. **One command's worth of output is all any transport gives.** Termux clips stdout to fit a Binder transaction
 *     and [NativeSsh] caps a command's output at its own ceiling; the per-chunk sizes here stay under both, and
 *     `WorkspaceFileOps` loops the chunk command until the file is whole. Writes are chunked the same way in,
 *     because a script travels as a single argv element and Linux caps one argument at `MAX_ARG_STRLEN`
 *     (128 KB on a 4 KB-page kernel — the smallest page size any supported device may have), so a base64 payload is
 *     kept to [WRITE_CHUNK_RAW_BYTES] * 4/3 ≈ 96 KB per command.
 *  3. **The far side has nothing but a shell and coreutils.** No helper binary, no `find -printf`, no `stat -c`
 *     format strings that differ between busybox and GNU: the listing walks the glob with `[ -d ]`/`[ -f ]`/`wc -c`,
 *     reads slices with `tail`/`head`, and encodes with `base64` — all coreutils, all present in Termux, in a
 *     proot distro, and on any machine worth SSH-ing to.
 *
 * The answer markers below (`CLINE_ENTRY`, `CLINE_FILE`, …) are the seams between the two halves: the script prints
 * them, [parseListing]/[parseReadHeader] read them back, and a name that cannot survive the protocol is accepted as
 * a known limit — a file whose *name* contains a newline cannot be listed by any line-based protocol.
 */
object FileCommands {

	/** Prefix of one listing row: `CLINE_ENTRY\t<D|F|L>\t<name>\t<size>`. */
	const val ENTRY_PREFIX = "CLINE_ENTRY"

	/** Prefix of the header line a read answers with: `CLINE_FILE\t<total bytes>`. */
	const val FILE_PREFIX = "CLINE_FILE"

	/** Prefix of the line a read answers with when the file is over the caller's cap: `CLINE_TOO_BIG\t<size>`. */
	const val TOO_BIG_PREFIX = "CLINE_TOO_BIG"

	/** Prefix of the line a command answers with when the path is not a regular file: `CLINE_ERR\t<reason>`. */
	const val ERR_PREFIX = "CLINE_ERR"

	/** Prefix of the verify command's answer line: `CLINE_WROTE\t<size on disk>`. */
	const val WROTE_PREFIX = "CLINE_WROTE"

	/** What the listing prints when the path is not a directory — the marker the picker's script already uses. */
	const val NOT_A_DIRECTORY = TargetCommands.NOT_A_DIRECTORY

	/** Raw bytes per read command. 240 KB of file becomes 320 KB of base64 — under Termux's Binder clip and the SSH output cap. */
	const val READ_CHUNK_RAW_BYTES = 240L * 1024L

	/** Raw bytes per write command: 72 KB becomes 96 KB of base64, keeping the whole script under the 128 KB argv cap. */
	const val WRITE_CHUNK_RAW_BYTES = 72 * 1024

	/** A text file over this size opens read-only: enough to read and fix a typo, not enough to risk editing a fragment. */
	const val TEXT_READ_CAP_BYTES = 512L * 1024L

	/** An image over this size is not previewed at all — the decode would cost more memory than the preview is worth. */
	const val IMAGE_READ_CAP_BYTES = 8L * 1024L * 1024L

	/** One thumbnail's source image cap. Thumbnails are the one place a size ceiling is cosmetic: they are never saved. */
	const val THUMB_SOURCE_CAP_BYTES = 2L * 1024L * 1024L

	/** How many thumbnails one listing fetches, so opening a folder of photos cannot queue minutes of transfers. */
	const val MAX_THUMBS_PER_LISTING = 12

	/**
	 * One entry of a directory listing.
	 *
	 * [type] is the script's own letter — `D` directory, `F` regular file, `L` anything else (a symlink to neither,
	 * a socket, a device). [sizeBytes] is meaningful for `F` and zero for the rest; a size the far side could not
	 * report arrives as zero rather than a parse failure, because one unreadable `wc` must not drop the row.
	 */
	data class FileEntry(val name: String, val type: Char, val sizeBytes: Long) {
		val isDirectory: Boolean get() = type == 'D'
		val isFile: Boolean get() = type == 'F'

		/** What the row draws and the viewer offers: by name, since the protocol carries no MIME type. */
		val kind: FileKind get() = if (isDirectory) FileKind.DIRECTORY else kindOf(name)
	}

	/** What a name says the file is — icons and preview paths key off this, nothing more. */
	enum class FileKind { DIRECTORY, IMAGE, CODE, TEXT, BINARY }

	private val IMAGE_EXTENSIONS = setOf("png", "jpg", "jpeg", "gif", "webp", "bmp")
	private val CODE_EXTENSIONS =
		setOf(
			"kt", "kts", "java", "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rb", "go", "rs", "c", "h", "cc",
			"cpp", "hpp", "cs", "php", "swift", "m", "mm", "sh", "bash", "zsh", "pl", "lua", "sql", "r", "scala",
			"gradle", "tf", "proto", "vue", "svelte", "ex", "exs", "erl", "hs", "clj", "dart",
		)
	private val TEXT_EXTENSIONS =
		setOf("txt", "md", "markdown", "log", "csv", "tsv", "ini", "cfg", "conf", "properties", "env", "gitignore")
	private val TEXT_FILE_NAMES = setOf("dockerfile", "makefile", "readme", "license", "changelog", "authors", "notice")

	/** The kind a file name announces. Case-insensitive, and extensionless known names count as text. */
	fun kindOf(name: String): FileKind {
		val extension = name.substringAfterLast('.', "").lowercase()
		if (extension.isNotEmpty() && IMAGE_EXTENSIONS.contains(extension)) {
			return FileKind.IMAGE
		}
		if (extension.isNotEmpty() && CODE_EXTENSIONS.contains(extension)) {
			return FileKind.CODE
		}
		if (extension.isNotEmpty() && TEXT_EXTENSIONS.contains(extension)) {
			return FileKind.TEXT
		}
		if (name.lowercase() in TEXT_FILE_NAMES) {
			return FileKind.TEXT
		}
		return FileKind.BINARY
	}

	/**
	 * List one directory, one `CLINE_ENTRY` row per child.
	 *
	 * A path that is not a directory answers the picker's [NOT_A_DIRECTORY] marker rather than failing, so a deleted
	 * workspace root reads as "nowhere to stand" instead of a transport error. The glob stays literal in an empty
	 * directory (a `"$p"` glob with no matches passes through as text), which the existence guard below turns into a
	 * skip; with hidden entries on, `"$p"/.*` always matches at least `.` and `..`, which the case drops. A broken
	 * symlink has no `-e` and is kept by `-L`, so it lists like the odd entry it is instead of vanishing.
	 *
	 * Sizes come from `wc -c` per file — a fork per entry, which is the honest POSIX cost of a size on a target that
	 * may have neither GNU `find -printf` nor a busybox `stat` that agrees on format strings. A directory of a few
	 * hundred entries still lists in about a second on a phone, and the alternative (no sizes at all) is worse.
	 *
	 * [directoriesOnly] drops the file branches from the script outright, so no `wc -c` is ever spent: the folder
	 * picker lists folders and nothing else, and a size nobody shows is a cost paid per entry per listing while the
	 * user walks from folder to folder. `[ -d ]` still follows symlinks, so a linked project directory is offered
	 * like any other — the same rule the picker's own listing followed before the two screens shared this script.
	 */
	fun listScript(target: WorkspaceTarget, path: String, showHidden: Boolean, directoriesOnly: Boolean = false): String {
		val globs = if (showHidden) "\"\$p\"/.* \"\$p\"/*" else "\"\$p\"/*"
		val lines = mutableListOf(
			"p=${shq(path)}",
			"if [ ! -d \"\$p\" ]; then printf '%s\\n' $NOT_A_DIRECTORY; exit 0; fi",
			"set -- $globs",
			"for f in \"\$@\"; do",
			"  if [ ! -e \"\$f\" ] && [ ! -L \"\$f\" ]; then continue; fi",
			"  n=\${f##*/}",
			"  case \"\$n\" in .|..) continue ;; esac",
			"  if [ -d \"\$f\" ]; then printf '$ENTRY_PREFIX\\tD\\t%s\\t\\n' \"\$n\"",
		)
		if (!directoriesOnly) {
			lines += listOf(
				"  elif [ -f \"\$f\" ]; then",
				"    s=\$(wc -c < \"\$f\" 2>/dev/null)",
				"    printf '$ENTRY_PREFIX\\tF\\t%s\\t%s\\n' \"\$n\" \"\${s:-0}\"",
				"  else printf '$ENTRY_PREFIX\\tL\\t%s\\t\\n' \"\$n\"",
			)
		}
		lines += listOf("  fi", "done")
		return TargetCommands.wrap(target, lines.joinToString("\n"))
	}

	/**
	 * What a listing answer means: rows, "not a directory", or a failure worth showing verbatim.
	 *
	 * Malformed rows are dropped rather than fatal — one name the protocol could not carry must not blank the folder
	 * around it. The failure message is whatever the transport said, because that is the only diagnosis available.
	 */
	sealed class Listing {
		data class Entries(val entries: List<FileEntry>) : Listing()
		object NotADirectory : Listing()
		data class Failed(val message: String) : Listing()
	}

	/** Parse a listing's stdout. Rows are `CLINE_ENTRY\t<type>\t<name>\t<size>`; anything else is skipped. */
	fun parseListing(stdout: String): Listing {
		val lines = stdout.lineSequence().map { it.trimEnd('\r') }.toList()
		if (lines.any { it.trim() == NOT_A_DIRECTORY }) {
			return Listing.NotADirectory
		}
		val entries =
			lines.mapNotNull { line ->
				if (!line.startsWith("$ENTRY_PREFIX\t")) {
					return@mapNotNull null
				}
				val parts = line.split('\t')
				if (parts.size < 3) {
					return@mapNotNull null
				}
				val type = parts[1].firstOrNull()
				if (type == null || (type != 'D' && type != 'F' && type != 'L')) {
					return@mapNotNull null
				}
				FileEntry(
					name = parts[2],
					type = type,
					sizeBytes = parts.getOrNull(3)?.trim()?.toLongOrNull() ?: 0L,
				)
			}
		return Listing.Entries(entries)
	}

	/**
	 * Read [length] raw bytes of [path] starting at [offset], base64 on one line under a `CLINE_FILE` header.
	 *
	 * The header carries the file's *total* size even for a slice, so the caller can plan the chunk loop from the
	 * first answer instead of spending a round trip on `wc`. A file over [maxBytes] answers [TOO_BIG_PREFIX] before
	 * a single byte is sent — the cap is the caller's (text, image, thumbnail), and checking it far side keeps a
	 * megabyte file from being turned into base64 only to be refused. `tail -c +N` is 1-based, hence the `+1`; a
	 * slice past the end simply answers an empty chunk, which is also how a file that shrank mid-read ends the loop.
	 *
	 * [offset] and [length] are numbers this object computes, never user text, so they are interpolated bare — the
	 * arithmetic needs them unquoted, and nothing an external party controls reaches that position.
	 */
	fun readScript(target: WorkspaceTarget, path: String, offset: Long, length: Long, maxBytes: Long): String {
		val script =
			listOf(
				"f=${shq(path)}",
				"if [ ! -f \"\$f\" ]; then printf '$ERR_PREFIX\\tnot-a-file\\n'; exit 0; fi",
				"sz=\$(wc -c < \"\$f\" 2>/dev/null)",
				"sz=\${sz:-0}",
				"if [ \"\$sz\" -gt $maxBytes ]; then printf '$TOO_BIG_PREFIX\\t%s\\n' \"\$sz\"; exit 0; fi",
				"printf '$FILE_PREFIX\\t%s\\n' \"\$sz\"",
				"tail -c +${offset + 1} \"\$f\" 2>/dev/null | head -c $length | base64 | tr -d '\\n'",
				"printf '\\n'",
			).joinToString("\n")
		return TargetCommands.wrap(target, script)
	}

	/** What a read answer means. [ReadHeader.Ok]'s chunk is the base64 line, possibly empty at the end of a file. */
	sealed class ReadHeader {
		data class Ok(val totalBytes: Long, val chunkBase64: String) : ReadHeader()
		data class TooBig(val sizeBytes: Long) : ReadHeader()
		object NotAFile : ReadHeader()
	}

	/** Parse a read answer's first two lines: the header, then the chunk. */
	fun parseReadHeader(stdout: String): ReadHeader {
		val lines = stdout.lineSequence().map { it.trimEnd('\r') }.toList()
		val first = lines.firstOrNull().orEmpty()
		return when {
			first.startsWith("$ERR_PREFIX\t") -> ReadHeader.NotAFile
			first.startsWith("$TOO_BIG_PREFIX\t") ->
				ReadHeader.TooBig(first.removePrefix("$TOO_BIG_PREFIX\t").trim().toLongOrNull() ?: 0L)
			first.startsWith("$FILE_PREFIX\t") -> {
				val total = first.removePrefix("$FILE_PREFIX\t").trim().toLongOrNull() ?: 0L
				// The chunk is the line after the header; `tr -d '\n'` made it one unwrapped line, and a zero-byte
				// slice is an empty line rather than a missing one.
				ReadHeader.Ok(total, lines.getOrNull(1)?.trim().orEmpty())
			}
			else -> ReadHeader.NotAFile
		}
	}

	/**
	 * The commands that write [bytes] to [path], in order: one `>`-redirected chunk then `>>` appends, then a verify.
	 *
	 * The first command truncates, so a save replaces the file even when the new content is shorter than what was
	 * there; the appends follow in order, and the last command reports the size the far side ended with, so a write
	 * that died halfway — full disk, vanished directory, a `base64` that is not there — is answered as a failure
	 * instead of leaving a silent half-file. Each script stays under the argv cap because [WRITE_CHUNK_RAW_BYTES] is
	 * sized for it, and the base64 is sliced on 4-character group boundaries so every chunk decodes on its own.
	 */
	fun writeScripts(target: WorkspaceTarget, path: String, bytes: ByteArray): List<String> {
		val encoded = java.util.Base64.getEncoder().encodeToString(bytes)
		// A whole number of base64 groups per command: 72 KB of file is 96 KB of payload, and the script around it
		// stays near 96.1 KB — under the 128 KB single-argument ceiling even on a 4 KB-page kernel.
		val chunkChars = WRITE_CHUNK_RAW_BYTES * 4 / 3
		val commands = mutableListOf<String>()
		var offset = 0
		var first = true
		while (offset < encoded.length) {
			val payload = encoded.substring(offset, (offset + chunkChars).coerceAtMost(encoded.length))
			val redirect = if (first) ">" else ">>"
			// The base64 alphabet has no apostrophe, so `shq` only wraps here — the payload cannot escape its quotes.
			commands +=
				TargetCommands.wrap(
					target,
					"printf '%s' ${shq(payload)} | base64 -d $redirect ${shq(path)}",
				)
			first = false
			offset += payload.length
		}
		// A zero-byte save still needs its truncate: `: >` empties the file, and the verify says it worked.
		if (commands.isEmpty()) {
			commands += TargetCommands.wrap(target, ": > ${shq(path)}")
		}
		commands +=
			TargetCommands.wrap(
				target,
				"s=\$(wc -c < ${shq(path)} 2>/dev/null); printf '$WROTE_PREFIX\\t%s\\n' \"\${s:-0}\"",
			)
		return commands
	}

	/** The size the verify line reports, or -1 when it reported nothing usable. */
	fun parseWrittenSize(stdout: String): Long {
		val line = stdout.lineSequence().firstOrNull { it.startsWith("$WROTE_PREFIX\t") } ?: return -1L
		return line.removePrefix("$WROTE_PREFIX\t").trim().toLongOrNull() ?: -1L
	}

	/** How many write commands [writeScripts] will need for [byteLength] raw bytes — what the save progress divides by. */
	fun chunkCount(byteLength: Int): Int =
		if (byteLength <= 0) 0 else (byteLength + WRITE_CHUNK_RAW_BYTES - 1) / WRITE_CHUNK_RAW_BYTES

	/** `1.2 KB` / `3.4 MB` — the row's size column. `Locale.US` so a comma-decimal locale does not print `1,2 KB`. */
	fun formatSize(bytes: Long): String =
		when {
			bytes < 1024 -> "$bytes B"
			bytes < 1024 * 1024 -> String.format(java.util.Locale.US, "%.1f KB", bytes / 1024.0)
			bytes < 1024L * 1024 * 1024 -> String.format(java.util.Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
			else -> String.format(java.util.Locale.US, "%.2f GB", bytes / (1024.0 * 1024.0 * 1024.0))
		}
}