package ai.cline.host

/**
 * The text viewer's syntax colouring: the pure half of [FileViewerView]'s editor.
 *
 * Same contract as the diff page's [DiffSpan]s — offsets into the text, no Android types, no view — which is what
 * lets [SyntaxHighlighterTest] pin every token boundary without a device, and what keeps the colouring from ever
 * being the reason a file fails to open. The entry points are [SyntaxHighlighter.languageFor] (which language a
 * file's name is) and [SyntaxHighlighter.highlight] (the spans to paint), and everything between them is a scanner
 * that walks the text once and never throws: an unterminated string, a comment that never closes, a file that is
 * nothing but braces — the worst it can do is colour less than a perfect lexer would, because a highlighter that
 * crashes takes the whole editor down and one that mis-colours a line costs nothing.
 *
 * Two shapes of answer come out of this:
 *
 *  - **Code languages** — Kotlin through Perl, about thirty of them — share one scanner driven by a [Rules] record:
 *    comment openings, string quote characters (with the per-language exceptions: shell's literal single quotes,
 *    Rust's lifetimes that are not char literals, Python's `r`/`f` prefixes, Java's text blocks, Go's raw
 *    backticks), annotation and variable sigils, and a keyword set. Per-language keyword lists rather than one
 *    merged family list: `in` is a keyword in Kotlin and a perfectly ordinary identifier in Go, and a highlighter
 *    that colours the wrong one is louder than one that colours nothing.
 *  - **Structured formats** — JSON, YAML, TOML, INI, Markdown, XML/HTML, CSS, Dockerfile, Makefile — get their own
 *    line-or-token scanners, because their "keywords" are keys, headings, tags, properties and instructions rather
 *    than words inside a grammar, and forcing them through the code scanner would colour the punctuation and miss
 *    the point of the file.
 *
 * The spans are [HighlightSpan] — `start` inclusive, `end` exclusive — sorted, non-overlapping, and always inside
 * the text, so the view can apply them in one pass and the tests can assert the invariant over every sample file
 * instead of spot-checking colours.
 */

/** What a span paints. Six kinds over five colours in [ScreenUi] — headings take [KEYWORD]'s and add bold, which is
 * why there are five getters and not six — chosen to read apart from each other and from plain text on both the dark
 * and the Sparkle palettes; `GlitterTest` pins the contrast and the separation of every one. */
enum class SyntaxKind {
	/** Language vocabulary: `fun`, `def`, `if`, `true`, SQL clauses, Dockerfile instructions, Make directives. */
	KEYWORD,

	/** Anything between string delimiters, including template literals, raw strings and Python prefixes. */
	STRING,

	/** Line and block comments, shebangs, and Markdown horizontal rules and blockquote markers. */
	COMMENT,

	/** Integer, float, hex, and the unit-suffixed numbers of CSS and TOML dates. */
	NUMBER,

	/** Sigil-led names: `@Override`, `:symbol`, `$var`, `${x}`, `$(x)`, `#include`, `!tag`, XML attributes. */
	ANNOTATION,

	/** Markdown headings — coloured like [KEYWORD] and additionally bolded by the view, which is the one kind
	 * whose emphasis is not a colour. */
	HEADING,
}

/** One coloured range: `start` inclusive, `end` exclusive, both offsets into the text that was highlighted. */
data class HighlightSpan(val start: Int, val end: Int, val kind: SyntaxKind)

/** Every language this highlighter knows, by the family of rules it is scanned with. [NONE] is the honest answer
 * for a file whose extension says nothing (.txt, .log, .csv) — plain text stays plain. */
enum class SyntaxLanguage {
	NONE,
	KOTLIN,
	JAVA,
	C_CPP,
	CSHARP,
	GO,
	RUST,
	SWIFT,
	JS,
	TS,
	PYTHON,
	SHELL,
	RUBY,
	LUA,
	SQL,
	PHP,
	DART,
	SCALA,
	PROTO,
	HCL,
	ER_LANG,
	HASKELL,
	ELIXIR,
	CLOJURE,
	R_LANG,
	PERL,
	DOCKERFILE,
	MAKEFILE,
	MARKDOWN,
	JSON,
	YAML,
	TOML,
	INI,
	XML,
	HTML,
	CSS,
}

/** The public seam: what language a name is, and which spans a text gets. */
object SyntaxHighlighter {

	/**
	 * The language [fileName] is, from its extension, with a handful of extension-less names (Dockerfile, Makefile,
	 * Rakefile, the shell rc files) checked by name. [firstLine] — the file's first line when the caller has it —
	 * enables the one fallback that matters: an extension-less script that opens with a `#!` shebang is scanned as
	 * whatever the shebang names, which is how a bare `script` or `deploy` file still gets its colour.
	 */
	fun languageFor(fileName: String, firstLine: String? = null): SyntaxLanguage {
		val name = fileName.substringAfterLast('/').lowercase()
		val ext = if ('.' in name) name.substringAfterLast('.') else ""
		val byExtension =
			when (ext) {
				"kt", "kts", "gradle" -> SyntaxLanguage.KOTLIN
				"java" -> SyntaxLanguage.JAVA
				"c", "h", "cc", "cpp", "cxx", "c++", "hpp", "hh", "hxx", "h++", "m", "mm", "cu", "cuh" -> SyntaxLanguage.C_CPP
				"cs" -> SyntaxLanguage.CSHARP
				"go" -> SyntaxLanguage.GO
				"rs" -> SyntaxLanguage.RUST
				"swift" -> SyntaxLanguage.SWIFT
				"js", "jsx", "mjs", "cjs", "vue", "svelte" -> SyntaxLanguage.JS
				"ts", "tsx" -> SyntaxLanguage.TS
				"py", "pyi", "pyw" -> SyntaxLanguage.PYTHON
				"sh", "bash", "zsh", "bashrc", "zshrc", "zshenv", "zprofile", "zlogin", "bash_profile",
				"bash_login", "bash_logout", "profile", "kshrc" -> SyntaxLanguage.SHELL
				"rb", "gemspec" -> SyntaxLanguage.RUBY
				"lua" -> SyntaxLanguage.LUA
				"sql" -> SyntaxLanguage.SQL
				"php", "phtml" -> SyntaxLanguage.PHP
				"dart" -> SyntaxLanguage.DART
				"scala", "sc" -> SyntaxLanguage.SCALA
				"proto" -> SyntaxLanguage.PROTO
				"tf", "tfvars", "hcl" -> SyntaxLanguage.HCL
				"erl", "hrl", "escript" -> SyntaxLanguage.ER_LANG
				"hs", "lhs" -> SyntaxLanguage.HASKELL
				"ex", "exs" -> SyntaxLanguage.ELIXIR
				"clj", "cljs", "cljc", "edn" -> SyntaxLanguage.CLOJURE
				"r" -> SyntaxLanguage.R_LANG
				"pl", "pm" -> SyntaxLanguage.PERL
				"md", "markdown", "mdown", "mdwn", "mdx" -> SyntaxLanguage.MARKDOWN
				"json", "jsonc", "geojson" -> SyntaxLanguage.JSON
				"yaml", "yml" -> SyntaxLanguage.YAML
				"toml" -> SyntaxLanguage.TOML
				"ini", "cfg", "conf", "properties", "env", "editorconfig", "gitignore", "gitattributes",
				"gitconfig", "gitmodules", "npmrc", "yarnrc", "htaccess", "service" -> SyntaxLanguage.INI
				"xml", "svg", "plist", "xsd", "xsl", "xslt" -> SyntaxLanguage.XML
				"html", "htm", "xhtml" -> SyntaxLanguage.HTML
				"css", "scss", "less" -> SyntaxLanguage.CSS
				"dockerfile" -> SyntaxLanguage.DOCKERFILE
				"mk" -> SyntaxLanguage.MAKEFILE
				else -> null
			}
		if (byExtension != null) {
			return byExtension
		}
		return when {
			name == "dockerfile" || name == "containerfile" || name.startsWith("dockerfile.") ->
				SyntaxLanguage.DOCKERFILE

			name == "makefile" || name == "gnomakefile" || name == "gnumakefile" || name.startsWith("makefile.") ->
				SyntaxLanguage.MAKEFILE

			name == "gemfile" || name == "rakefile" -> SyntaxLanguage.RUBY
			else -> shebangLanguage(firstLine) ?: SyntaxLanguage.NONE
		}
	}

	/** The spans for [text] as [language] — the whole feature in one call. [NONE] answers no spans. */
	fun highlight(text: String, language: SyntaxLanguage): List<HighlightSpan> =
		when (language) {
			SyntaxLanguage.NONE -> emptyList()
			SyntaxLanguage.MARKDOWN -> highlightMarkdown(text)
			SyntaxLanguage.JSON -> highlightJson(text)
			SyntaxLanguage.YAML -> highlightYaml(text)
			SyntaxLanguage.TOML -> highlightToml(text)
			SyntaxLanguage.INI -> highlightIni(text)
			SyntaxLanguage.XML, SyntaxLanguage.HTML -> highlightMarkup(text)
			SyntaxLanguage.CSS -> highlightCss(text)
			SyntaxLanguage.MAKEFILE -> highlightMakefile(text)
			SyntaxLanguage.DOCKERFILE -> highlightDockerfile(text)
			else -> highlightCode(text, rulesFor(language))
		}

	/** [highlight] with detection folded in: the form the viewer uses, shebang fallback included. */
	fun highlight(text: String, fileName: String): List<HighlightSpan> {
		val language = languageFor(fileName, text.lineSequence().firstOrNull())
		return highlight(text, language)
	}

	/** What a `#!` line names, when it names something this highlighter knows. */
	private fun shebangLanguage(firstLine: String?): SyntaxLanguage? {
		val line = firstLine ?: return null
		if (!line.startsWith("#!")) {
			return null
		}
		val words = line.substring(2).split(' ', '\t').filter { it.isNotEmpty() }
		val interpreter = (words.lastOrNull() ?: return null).substringAfterLast('/').substringBefore('-').lowercase()
		return when {
			interpreter.startsWith("python") -> SyntaxLanguage.PYTHON
			interpreter.startsWith("node") || interpreter.startsWith("deno") || interpreter.startsWith("bun") ->
				SyntaxLanguage.JS

			interpreter == "sh" || interpreter == "bash" || interpreter == "zsh" || interpreter == "ksh" ||
				interpreter == "dash" || interpreter == "ash" -> SyntaxLanguage.SHELL

			interpreter.startsWith("ruby") -> SyntaxLanguage.RUBY
			interpreter.startsWith("perl") -> SyntaxLanguage.PERL
			interpreter.startsWith("php") -> SyntaxLanguage.PHP
			interpreter.startsWith("lua") -> SyntaxLanguage.LUA
			else -> null
		}
	}
}
/**
 * One language's lexing configuration for the shared code scanner. Every field defaults to the safe nothing, so a
 * rules record only carries what a language actually does — and a language missing a field degrades to plain text
 * in exactly that corner, never to a crash.
 *
 * The flag names answer the questions the scanner has to ask in order: which openings start a comment, which
 * characters open a string (and whether `'` is a string, a char literal, a lifetime to skip, or nothing at all),
 * whether backslash escapes apply inside each kind of string, and which sigil-led names exist (`@annotation`,
 * `$variable`, `:symbol`, `#directive`).
 */
private class Rules(
	val keywords: Set<String> = emptySet(),
	val keywordsCaseInsensitive: Boolean = false,
	val lineComments: List<String> = emptyList(),
	val blockCommentOpen: String? = null,
	val blockCommentClose: String? = null,
	val blockCommentNests: Boolean = false,
	val doubleQuotes: Boolean = true,
	val singleQuoteString: Boolean = false,
	val singleQuoteLiteral: Boolean = true,
	val charLiteral: Boolean = false,
	val doubledSingleQuotes: Boolean = false,
	val backtick: Boolean = false,
	val backtickEscapes: Boolean = true,
	val tripleQuotes: Boolean = false,
	val escapeBackslash: Boolean = true,
	val stringPrefixes: Boolean = false,
	val annotation: Boolean = false,
	val dollarVariable: Boolean = false,
	val percentVariable: Boolean = false,
	val colonSymbol: Boolean = false,
	val hashDirective: Boolean = false,
	val shebang: Boolean = false,
	val numbers: Boolean = true,
)

/** The keyword vocabularies. Deliberately per-language rather than one merged family list — see the file doc.
 * Words match case-sensitively unless a language's rules say otherwise (SQL and Dockerfile are not). */
private val KW_KOTLIN =
	setOf(
		"as", "break", "class", "companion", "const", "constructor", "continue", "crossinline", "data", "do", "else",
		"enum", "external", "false", "final", "for", "fun", "if", "import", "in", "infix", "init", "inline", "inner",
		"interface", "internal", "is", "lateinit", "noinline", "null", "object", "open", "operator", "out", "override",
		"package", "private", "protected", "public", "reified", "return", "sealed", "super", "suspend", "tailrec",
		"this", "throw", "true", "try", "typealias", "val", "var", "vararg", "when", "while",
	)

private val KW_JAVA =
	setOf(
		"abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const", "continue",
		"default", "do", "double", "else", "enum", "extends", "final", "finally", "float", "for", "goto", "if",
		"implements", "import", "instanceof", "int", "interface", "long", "native", "new", "package", "permits",
		"private", "protected", "public", "record", "return", "sealed", "short", "static", "strictfp", "super",
		"switch", "synchronized", "this", "throw", "throws", "transient", "try", "var", "void", "volatile", "while",
		"yield", "true", "false", "null",
	)

private val KW_C_CPP =
	setOf(
		"auto", "bool", "break", "case", "catch", "char", "class", "const", "constexpr", "const_cast", "continue",
		"default", "delete", "do", "double", "dynamic_cast", "else", "enum", "explicit", "export", "extern", "false",
		"float", "for", "friend", "goto", "if", "inline", "int", "long", "mutable", "namespace", "new", "nullptr",
		"operator", "private", "protected", "public", "register", "reinterpret_cast", "restrict", "return", "short",
		"signed", "sizeof", "static", "static_assert", "static_cast", "struct", "switch", "template", "this", "throw",
		"true", "try", "typedef", "typeid", "typename", "union", "unsigned", "using", "virtual", "void", "volatile",
		"while", "NULL",
	)
private val KW_CSHARP =
	setOf(
		"abstract", "as", "async", "await", "base", "bool", "break", "byte", "case", "catch", "char", "checked",
		"class", "const", "continue", "decimal", "default", "delegate", "do", "double", "dynamic", "else", "enum",
		"event", "explicit", "extern", "false", "finally", "fixed", "float", "for", "foreach", "get", "goto", "if",
		"implicit", "in", "init", "int", "interface", "internal", "is", "lock", "long", "namespace", "new", "null",
		"object", "operator", "out", "override", "params", "partial", "private", "protected", "public", "readonly",
		"record", "ref", "required", "return", "sbyte", "sealed", "set", "short", "sizeof", "stackalloc", "static",
		"string", "struct", "switch", "this", "throw", "true", "try", "typeof", "uint", "ulong", "unchecked", "unsafe",
		"ushort", "using", "var", "virtual", "void", "volatile", "when", "where", "while", "yield",
	)

private val KW_GO =
	setOf(
		"break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "false", "for",
		"func", "go", "goto", "if", "import", "interface", "iota", "map", "nil", "package", "range", "return",
		"select", "struct", "switch", "true", "type", "var",
	)

private val KW_RUST =
	setOf(
		"as", "async", "await", "base", "become", "box", "break", "const", "continue", "crate", "do", "dyn", "else",
		"enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "macro_rules", "match", "mod",
		"move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type",
		"typeof", "unsafe", "use", "where", "while", "yield",
	)

private val KW_SWIFT =
	setOf(
		"any", "as", "associatedtype", "async", "await", "break", "case", "catch", "class", "continue", "convenience",
		"default", "defer", "deinit", "didSet", "do", "dynamic", "else", "enum", "extension", "fallthrough", "false",
		"fileprivate", "final", "for", "func", "get", "guard", "if", "import", "in", "indirect", "infix", "init",
		"inout", "internal", "is", "lazy", "left", "let", "mutating", "nil", "none", "open", "operator", "optional",
		"private", "protocol", "public", "repeat", "required", "rethrows", "return", "right", "self", "Self", "set",
		"some", "static", "struct", "subscript", "super", "switch", "throw", "throws", "true", "try", "typealias",
		"unowned", "var", "weak", "where", "while", "willSet",
	)
/** JavaScript's vocabulary; TypeScript's adds the structural words on top (KW_TS), because every TS file is a JS
 * file first and colouring a JS keyword differently in a .ts would be stranger than the overlap. The type-annotation
 * words that read like ordinary identifiers (`type`, `any`, `string`, `record`…) are deliberately left out. */
private val KW_JS =
	setOf(
		"async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete",
		"do", "else", "enum", "export", "extends", "false", "finally", "for", "from", "function", "get", "if",
		"implements", "import", "in", "instanceof", "interface", "let", "new", "null", "of", "package", "private",
		"protected", "public", "return", "set", "static", "super", "switch", "this", "throw", "true", "try", "typeof",
		"undefined", "var", "void", "while", "with", "yield",
	)

private val KW_TS = KW_JS + setOf("abstract", "as", "asserts", "declare", "infer", "is", "keyof", "module", "namespace", "override", "readonly", "require", "satisfies")

private val KW_PYTHON =
	setOf(
		"False", "None", "True", "and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def",
		"del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda",
		"match", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield",
	)

private val KW_SHELL =
	setOf(
		"alias", "break", "case", "continue", "declare", "do", "done", "elif", "else", "esac", "eval", "exec", "exit",
		"export", "for", "function", "if", "in", "local", "readonly", "return", "select", "set", "shift", "source",
		"then", "trap", "typeset", "unalias", "unset", "until", "wait", "while",
	)

private val KW_RUBY =
	setOf(
		"alias", "and", "begin", "break", "case", "class", "def", "defined?", "do", "else", "elsif", "end", "ensure",
		"false", "for", "if", "in", "module", "next", "nil", "not", "or", "redo", "require", "require_relative",
		"rescue", "retry", "return", "self", "super", "then", "true", "undef", "unless", "until", "when", "while",
		"yield", "include", "extend", "prepend", "attr_accessor", "attr_reader", "attr_writer", "private", "protected",
		"public", "catch", "throw", "lambda",
	)

private val KW_LUA =
	setOf(
		"and", "break", "do", "else", "elseif", "end", "false", "for", "function", "goto", "if", "in", "local", "nil",
		"not", "or", "repeat", "return", "then", "true", "until", "while",
	)
/** SQL's vocabulary is matched case-insensitively — `SELECT` and `select` are the same word to every reader of
 * the file. Data types are in the set because a query's most colourful words are usually its column types. */
private val KW_SQL =
	setOf(
		"add", "all", "alter", "and", "any", "as", "asc", "begin", "between", "bigint", "boolean", "by", "case",
		"char", "check", "column", "commit", "constraint", "create", "database", "date", "datetime", "decimal",
		"default", "delete", "desc", "distinct", "double", "drop", "else", "end", "exists", "float", "for",
		"foreign", "from", "full", "grant", "group", "having", "if", "ilike", "in", "index", "inner", "insert", "int",
		"integer", "intersect", "into", "is", "join", "key", "left", "like", "limit", "numeric", "of", "on", "or",
		"order", "outer", "primary", "procedure", "references", "real", "recursive", "right", "rollback", "row",
		"rownum", "schema", "select", "serial", "set", "table", "text", "then", "time", "timestamp", "to", "transaction",
		"trigger", "union", "unique", "update", "using", "uuid", "values", "varchar", "view", "when", "where", "with",
		"null", "not",
	)

private val KW_PHP =
	setOf(
		"abstract", "and", "array", "as", "break", "callable", "case", "catch", "class", "clone", "const", "continue",
		"declare", "default", "do", "echo", "else", "elseif", "empty", "enddeclare", "endfor", "endforeach", "endif",
		"endswitch", "endwhile", "enum", "extends", "final", "finally", "fn", "for", "foreach", "function", "global",
		"goto", "if", "implements", "include", "include_once", "instanceof", "insteadof", "interface", "list", "match",
		"namespace", "new", "or", "print", "private", "protected", "public", "readonly", "require", "require_once",
		"return", "static", "switch", "throw", "trait", "try", "unset", "use", "var", "while", "xor", "yield", "true",
		"false", "null",
	)

private val KW_DART =
	setOf(
		"async", "await", "break", "case", "catch", "class", "const", "continue", "default", "deferred", "do",
		"dynamic", "else", "enum", "export", "extends", "extension", "external", "factory", "false", "final",
		"finally", "for", "get", "hide", "if", "implements", "import", "in", "interface", "is", "late", "library",
		"mixin", "new", "null", "on", "operator", "part", "required", "rethrow", "return", "set", "show", "static",
		"super", "switch", "sync", "this", "throw", "true", "try", "typedef", "var", "void", "while", "with", "yield",
	)

private val KW_SCALA =
	setOf(
		"abstract", "case", "catch", "class", "def", "do", "else", "enum", "export", "extends", "false", "final",
		"finally", "for", "forSome", "given", "if", "implicit", "import", "lazy", "match", "new", "null", "object",
		"override", "package", "private", "protected", "return", "sealed", "super", "this", "throw", "trait", "true",
		"try", "type", "using", "val", "var", "while", "with", "yield", "end",
	)

private val KW_PROTO =
	setOf(
		"enum", "extend", "extensions", "false", "import", "map", "message", "oneof", "option", "optional", "package",
		"public", "required", "reserved", "returns", "rpc", "service", "stream", "syntax", "true",
	)

private val KW_HCL =
	setOf(
		"check", "data", "for", "false", "import", "in", "locals", "moved", "module", "null", "output", "provider",
		"removed", "resource", "terraform", "true", "variable",
	)
private val KW_ER_LANG =
	setOf(
		"after", "and", "andalso", "band", "begin", "bnot", "bor", "bsl", "bsr", "bxor", "case", "catch", "cond",
		"div", "end", "fun", "if", "in", "let", "not", "of", "orelse", "receive", "rem", "try", "when", "xor",
	)

private val KW_HASKELL =
	setOf(
		"case", "class", "data", "default", "deriving", "do", "else", "foreign", "if", "import", "in", "infix",
		"infixl", "infixr", "instance", "let", "module", "newtype", "of", "then", "type", "where",
	)

private val KW_ELIXIR =
	setOf(
		"after", "and", "case", "catch", "cond", "def", "defmacro", "defmodule", "defp", "defprotocol", "defstruct",
		"do", "else", "end", "fn", "if", "import", "in", "not", "or", "quote", "raise",
		"receive", "require", "rescue", "super", "throw", "try", "unless", "unquote", "use", "when", "with", "yield",
		"true", "false", "nil",
	)

private val KW_CLOJURE =
	setOf(
		"and", "catch", "cond", "def", "defmacro", "defmethod", "defmulti", "defn", "defonce", "defprotocol",
		"defstruct", "do", "doseq", "dotimes", "finally", "for", "if", "import", "in", "loop", "not", "or", "quote",
		"recur", "reduce", "require", "throw", "try", "when", "true", "false", "nil",
	)

private val KW_R_LANG =
	setOf(
		"and", "break", "else", "FALSE", "for", "function", "if", "in", "Inf", "NA", "NaN", "next", "NULL", "not",
		"or", "repeat", "return", "while", "TRUE",
	)

private val KW_PERL =
	setOf(
		"and", "BEGIN", "bless", "cmp", "continue", "default", "defined", "do", "else", "elsif", "END", "eq", "eval",
		"exit", "for", "foreach", "ge", "given", "gt", "if", "last", "le", "lt", "my", "ne", "next", "no", "not",
		"or", "our", "package", "redo", "ref", "require", "return", "sub", "unless", "until", "use", "when",
		"while", "with", "xor", "yield",
	)

/** Dockerfile instructions, matched case-insensitively — `FROM` and `from` are both valid, and both are the word
 * that starts a line. `as` rides along because multi-stage builds spell it `AS`, mid-line. */
private val KW_DOCKERFILE =
	setOf(
		"add", "arg", "as", "cmd", "copy", "entrypoint", "env", "expose", "from", "healthcheck", "label",
		"maintainer", "onbuild", "run", "shell", "stopsignal", "user", "volume", "workdir",
	)

/** The Make directives that are not targets or variables: the conditionals, the includes, the define blocks. */
private val KW_MAKE =
	setOf(
		"define", "else", "endif", "endef", "export", "ifeq", "ifneq", "include", "override", "sinclude", "unexport",
		"undefine", "vpath",
	)
/**
 * The scanner configuration for one code language. Everything a language does *not* carry is the default nothing,
 * so each record reads as the language's own list of exceptions to the C-family baseline of double-quoted strings
 * and backslash escapes.
 */
private fun rulesFor(language: SyntaxLanguage): Rules =
	when (language) {
		SyntaxLanguage.KOTLIN ->
			Rules(
				keywords = KW_KOTLIN,
				lineComments = listOf("//"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				blockCommentNests = true,
				annotation = true,
				shebang = true,
			)

		SyntaxLanguage.JAVA ->
			Rules(
				keywords = KW_JAVA,
				lineComments = listOf("//"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				annotation = true,
				charLiteral = true,
				tripleQuotes = true,
				shebang = false,
			)

		SyntaxLanguage.C_CPP ->
			Rules(
				keywords = KW_C_CPP,
				lineComments = listOf("//"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				charLiteral = true,
				hashDirective = true,
				shebang = true,
			)

		SyntaxLanguage.CSHARP ->
			Rules(
				keywords = KW_CSHARP,
				lineComments = listOf("//"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				charLiteral = true,
				hashDirective = true,
				shebang = true,
			)

		SyntaxLanguage.GO ->
			Rules(
				keywords = KW_GO,
				lineComments = listOf("//"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				charLiteral = true,
				backtick = true,
				backtickEscapes = false,
				shebang = true,
			)

		SyntaxLanguage.RUST ->
			Rules(
				keywords = KW_RUST,
				lineComments = listOf("//"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				blockCommentNests = true,
				charLiteral = true,
				shebang = true,
			)

		SyntaxLanguage.SWIFT ->
			Rules(
				keywords = KW_SWIFT,
				lineComments = listOf("//"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				blockCommentNests = true,
				annotation = true,
			)

		SyntaxLanguage.JS, SyntaxLanguage.TS ->
			Rules(
				keywords = if (language == SyntaxLanguage.TS) KW_TS else KW_JS,
				lineComments = listOf("//"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				singleQuoteString = true,
				backtick = true,
				shebang = true,
			)

		SyntaxLanguage.PYTHON ->
			// Single quotes are a *string* here, never a char literal: a `[charLiteral]` rule would let
			// `r'raw'` open at the prefix letter's quote, consume `r'` as a one-character literal, and leave
			// the real quote unbalanced for the rest of the file.
			Rules(
				keywords = KW_PYTHON,
				lineComments = listOf("#"),
				singleQuoteString = true,
				tripleQuotes = true,
				stringPrefixes = true,
				annotation = true,
				shebang = true,
			)

		SyntaxLanguage.SHELL ->
			Rules(
				keywords = KW_SHELL,
				lineComments = listOf("#"),
				singleQuoteString = true,
				singleQuoteLiteral = true,
				backtick = true,
				dollarVariable = true,
				shebang = true,
			)

		SyntaxLanguage.RUBY ->
			Rules(
				keywords = KW_RUBY,
				lineComments = listOf("#"),
				singleQuoteString = true,
				annotation = true,
				colonSymbol = true,
				shebang = true,
			)

		SyntaxLanguage.LUA ->
			Rules(
				keywords = KW_LUA,
				lineComments = listOf("--"),
				singleQuoteString = true,
				shebang = true,
			)

		SyntaxLanguage.SQL ->
			Rules(
				keywords = KW_SQL,
				keywordsCaseInsensitive = true,
				lineComments = listOf("--"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				singleQuoteString = true,
				doubledSingleQuotes = true,
			)

		SyntaxLanguage.PHP ->
			Rules(
				keywords = KW_PHP,
				lineComments = listOf("//", "#"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				singleQuoteString = true,
				singleQuoteLiteral = false,
				dollarVariable = true,
				shebang = true,
			)

		SyntaxLanguage.DART ->
			Rules(
				keywords = KW_DART,
				lineComments = listOf("//"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				singleQuoteString = true,
				annotation = true,
				shebang = true,
			)

		SyntaxLanguage.SCALA ->
			Rules(
				keywords = KW_SCALA,
				lineComments = listOf("//"),
				blockCommentOpen = "/*",
				blockCommentClose = "*/",
				blockCommentNests = true,
				charLiteral = true,
			)

		SyntaxLanguage.PROTO ->
			Rules(
				keywords = KW_PROTO,
				lineComments = listOf("//"),
				shebang = false,
			)

		SyntaxLanguage.HCL ->
			Rules(
				keywords = KW_HCL,
				lineComments = listOf("#", "//"),
				dollarVariable = true,
				shebang = false,
			)

		SyntaxLanguage.ER_LANG ->
			Rules(
				keywords = KW_ER_LANG,
				lineComments = listOf("%"),
				singleQuoteString = false,
				shebang = false,
			)

		SyntaxLanguage.HASKELL ->
			Rules(
				keywords = KW_HASKELL,
				lineComments = listOf("--"),
				blockCommentOpen = "{-",
				blockCommentClose = "-}",
				blockCommentNests = true,
				charLiteral = true,
				shebang = false,
			)

		SyntaxLanguage.ELIXIR ->
			Rules(
				keywords = KW_ELIXIR,
				lineComments = listOf("#"),
				annotation = true,
				colonSymbol = true,
				shebang = false,
			)

		SyntaxLanguage.CLOJURE ->
			Rules(
				keywords = KW_CLOJURE,
				lineComments = listOf(";"),
				colonSymbol = true,
				shebang = false,
			)

		SyntaxLanguage.R_LANG ->
			Rules(
				keywords = KW_R_LANG,
				lineComments = listOf("#"),
				singleQuoteString = true,
				shebang = false,
			)

		SyntaxLanguage.PERL ->
			Rules(
				keywords = KW_PERL,
				lineComments = listOf("#"),
				singleQuoteString = true,
				singleQuoteLiteral = false,
				annotation = true,
				dollarVariable = true,
				percentVariable = true,
				shebang = true,
			)

		else -> Rules()
	}
/** ASCII identifier primitives. Unicode identifiers pass through uncoloured rather than being split at their
 * first non-ASCII character: keywords are ASCII in every language here, and a half-coloured identifier is worse
 * than a plain one. */
private fun isIdentStart(c: Char): Boolean = c in 'a'..'z' || c in 'A'..'Z' || c == '_'

private fun isIdentChar(c: Char): Boolean = isIdentStart(c) || c.isDigit()

private fun isHexDigit(c: Char): Boolean = c in '0'..'9' || c in 'a'..'f' || c in 'A'..'F'

/** The offset just past the last character of the line at [from] — the newline itself is never inside a span. */
private fun lineEndFrom(text: String, from: Int): Int {
	val at = text.indexOf('\n', from)
	return if (at < 0) text.length else at
}

/**
 * The shared scanner for every code language: one walk from zero to the end, emitting a span per token it
 * recognises and advancing past it. The order of the checks *is* the priority, and it is deliberate:
 *
 *  1. a block comment already open swallows everything until it closes (nesting counted when the language nests);
 *  2. comment openings, then `#directive`s, then strings — a comment wins over a quote inside it, and a quote wins
 *     over every sigil inside it, which is what keeps `https://` and `$HOME` in strings from being re-lexed;
 *  3. sigil-led names (`@annotation`, `$variable`, `:symbol`, `%hash`);
 *  4. numbers, then identifiers (keywords among them).
 *
 * Every branch either emits a span or advances by at least one character, so the walk cannot loop, spans never
 * overlap, and an unterminated anything — a string cut off by end of file, a comment that never closes — simply
 * colours to the end and stops.
 */
private fun highlightCode(text: String, rules: Rules): List<HighlightSpan> {
	val n = text.length
	val out = mutableListOf<HighlightSpan>()
	val lineComments = rules.lineComments.sortedByDescending { it.length }
	val blockOpen = rules.blockCommentOpen
	val blockClose = rules.blockCommentClose
	var i = 0
	// The shebang is an annotation, not a comment: it is the one line of a script that is instructions, not prose.
	if (rules.shebang && text.startsWith("#!")) {
		val end = lineEndFrom(text, 0)
		out += HighlightSpan(0, end, SyntaxKind.ANNOTATION)
		i = end
	}
	var blockDepth = 0
	var blockStart = 0
	var lastSpanEnd = 0
	while (i < n) {
		val c = text[i]
		if (blockDepth > 0 && blockClose != null) {
			if (text.startsWith(blockClose, i)) {
				blockDepth--
				if (blockDepth == 0) {
					out += HighlightSpan(blockStart, i + blockClose.length, SyntaxKind.COMMENT)
					lastSpanEnd = i + blockClose.length
				}
				i += blockClose.length
				continue
			}
			if (rules.blockCommentNests && blockOpen != null && text.startsWith(blockOpen, i)) {
				blockDepth++
			}
			i++
			continue
		}
		if (blockOpen != null && text.startsWith(blockOpen, i)) {
			blockStart = i
			blockDepth = 1
			i += blockOpen.length
			continue
		}
		if (lineComments.any { text.startsWith(it, i) }) {
			val end = lineEndFrom(text, i)
			out += HighlightSpan(i, end, SyntaxKind.COMMENT)
			lastSpanEnd = end
			i = end
			continue
		}
		if (rules.hashDirective && c == '#' && i + 1 < n && text[i + 1].isLetter()) {
			var j = i + 1
			while (j < n && isIdentChar(text[j])) {
				j++
			}
			out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
			lastSpanEnd = j
			i = j
			continue
		}
		if ((c == '"' && rules.doubleQuotes) || (c == '\'' && (rules.singleQuoteString || rules.charLiteral))) {
			if (c == '\'') {
				// A `'` is a char literal in the C family and a lifetime in Rust's company: try the literal shape
				// first, and when it is not one, skip the character rather than opening a string that would swallow
				// the rest of the file.
				val charEnd = scanCharLiteral(text, i)
				if (charEnd > i) {
					out += HighlightSpan(i, charEnd, SyntaxKind.STRING)
					lastSpanEnd = charEnd
					i = charEnd
					continue
				}
				if (!rules.singleQuoteString) {
					i++
					continue
				}
			}
			val start = stringPrefixStart(text, i, rules, lastSpanEnd)
			// The scan runs from the quote, not from the prefix: the prefix letter is part of the span, but
			// treating it as the delimiter character would have the scanner hunt for the next copy of that
			// letter instead of the closing quote.
			val end = scanStringToken(text, i, rules)
			if (end > start) {
				out += HighlightSpan(start, end, SyntaxKind.STRING)
				lastSpanEnd = end
			}
			i = maxOf(end, i + 1)
			continue
		}
		if (c == '`' && rules.backtick) {
			val end = scanBacktickToken(text, i, rules)
			if (end > i) {
				out += HighlightSpan(i, end, SyntaxKind.STRING)
				lastSpanEnd = end
			}
			i = maxOf(end, i + 1)
			continue
		}
		if (rules.annotation && c == '@' && i + 1 < n && isIdentStart(text[i + 1])) {
			var j = i + 1
			while (j < n && isIdentChar(text[j])) {
				j++
			}
			// Dotted paths ride along: `@pytest.fixture`, `@com.example.Name`.
			while (j + 1 < n && text[j] == '.' && isIdentStart(text[j + 1])) {
				j++
				while (j < n && isIdentChar(text[j])) {
					j++
				}
			}
			out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
			lastSpanEnd = j
			i = j
			continue
		}
		if (rules.dollarVariable && c == '$') {
			val end = scanDollarVariable(text, i)
			if (end > i + 1) {
				out += HighlightSpan(i, end, SyntaxKind.ANNOTATION)
				lastSpanEnd = end
				i = end
				continue
			}
			i++
			continue
		}
		if (rules.percentVariable && c == '%' && i + 1 < n && isIdentStart(text[i + 1])) {
			var j = i + 1
			while (j < n && isIdentChar(text[j])) {
				j++
			}
			out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
			lastSpanEnd = j
			i = j
			continue
		}
		if (rules.colonSymbol && c == ':' && i + 1 < n && isIdentStart(text[i + 1])) {
			var j = i + 1
			while (j < n && isIdentChar(text[j])) {
				j++
			}
			// Ruby's predicate and bang methods are symbols too: `:save!`.
			if (j < n && (text[j] == '?' || text[j] == '!')) {
				j++
			}
			out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
			lastSpanEnd = j
			i = j
			continue
		}
		if (rules.numbers && (c.isDigit() || (c == '.' && i + 1 < n && text[i + 1].isDigit()))) {
			val j = scanNumberToken(text, i)
			if (j > i) {
				out += HighlightSpan(i, j, SyntaxKind.NUMBER)
				lastSpanEnd = j
			}
			i = maxOf(j, i + 1)
			continue
		}
		if (isIdentStart(c)) {
			var j = i
			while (j < n && isIdentChar(text[j])) {
				j++
			}
			val word = text.substring(i, j)
			if (word in rules.keywords || (rules.keywordsCaseInsensitive && word.lowercase() in rules.keywords)) {
				out += HighlightSpan(i, j, SyntaxKind.KEYWORD)
				lastSpanEnd = j
			}
			i = j
			continue
		}
		i++
	}
	return out
}
/**
 * Where a string span may begin: at the quote itself, or — for Python — at a string prefix (`f`, `r`, `b`, `u`
 * and their pairs) glued to the quote, which is part of the literal. The look-back refuses prefixes that are the
 * tail of a longer identifier (`foobar"…"` is not `r"…"` wearing a disguise), and never reaches back past the end
 * of the previous span, so the invariant "spans never overlap" survives even malformed input.
 */
private fun stringPrefixStart(text: String, quoteAt: Int, rules: Rules, lastSpanEnd: Int): Int {
	if (!rules.stringPrefixes || quoteAt < 1) {
		return quoteAt
	}
	// Two-letter prefixes first: `rb`, `br`, `rf`, `fr`.
	if (quoteAt >= 2 && text[quoteAt - 2].isLetter() && text[quoteAt - 1].isLetter()) {
		val pair = "${text[quoteAt - 2].lowercaseChar()}${text[quoteAt - 1].lowercaseChar()}"
		if (pair in setOf("rb", "br", "rf", "fr") && (quoteAt - 3 < 0 || !isIdentChar(text[quoteAt - 3])) &&
			quoteAt - 2 >= lastSpanEnd
		) {
			return quoteAt - 2
		}
	}
	val single = text[quoteAt - 1].lowercaseChar()
	if (single in setOf('f', 'r', 'b', 'u') && (quoteAt - 2 < 0 || !isIdentChar(text[quoteAt - 2])) &&
		quoteAt - 1 >= lastSpanEnd
	) {
		return quoteAt - 1
	}
	return quoteAt
}

/**
 * One string token from its opening delimiter to its close. Double quotes escape with a backslash (unless the
 * language says otherwise); single quotes are literal in shell's company and escape-aware in everyone else's,
 * and SQL doubles them (`it''s`) instead; triple-delimited strings (Python's, Java's text blocks) run to the
 * matching triple; backticks run across lines, because JavaScript templates and shell substitutions do.
 *
 * An unterminated string ends at its line's end for the single-line kinds — colouring to end of file instead
 * would tint the rest of the document because of one missing quote — and at end of file for the multi-line ones,
 * which have no line to end at.
 */
private fun scanStringToken(text: String, start: Int, rules: Rules): Int {
	val n = text.length
	if (start >= n) {
		return start
	}
	val q = text[start]
	if (rules.tripleQuotes && start + 2 < n && text[start + 1] == q && text[start + 2] == q) {
		var j = start + 3
		while (j < n) {
			if (rules.escapeBackslash && text[j] == '\\') {
				j += 2
				continue
			}
			if (text[j] == q && j + 2 < n && text[j + 1] == q && text[j + 2] == q) {
				return j + 3
			}
			j++
		}
		return n
	}
	val escapes = rules.escapeBackslash && (q != '\'' || !rules.singleQuoteLiteral)
	var j = start + 1
	while (j < n) {
		val c = text[j]
		if (escapes && c == '\\') {
			j += 2
			continue
		}
		if (rules.doubledSingleQuotes && c == q && q == '\'' && j + 1 < n && text[j + 1] == '\'') {
			j += 2
			continue
		}
		if (c == q) {
			return j + 1
		}
		if (c == '\n') {
			if (q == '`') {
				j++
				continue
			}
			return j
		}
		j++
	}
	return n
}

/** Backtick strings: JavaScript templates and shell substitutions honour `` \` ``, Go's raw strings do not. */
private fun scanBacktickToken(text: String, i: Int, rules: Rules): Int {
	val n = text.length
	var j = i + 1
	while (j < n) {
		val c = text[j]
		if (rules.backtickEscapes && c == '\\') {
			j += 2
			continue
		}
		if (c == '`') {
			return j + 1
		}
		j++
	}
	return n
}
/**
 * A character literal: `'a'`, `'\n'`, `'\u1234'`, `'\''`. Anything else — Rust's `'a` lifetime, a stray apostrophe
 * in a language without char literals — answers `-1` so the caller can skip the character instead of opening a
 * string that would run to the next quote somewhere much further away.
 */
private fun scanCharLiteral(text: String, i: Int): Int {
	val n = text.length
	if (i + 1 >= n) {
		return -1
	}
	if (text[i + 1] == '\\') {
		// The escape's own character is skipped whole, then any hex digits a `\u`/`\x` escape carries, then the
		// closing quote. `'\n'` and `'\u1234'` are the same shape to this scanner.
		var k = i + 3
		while (k < n && isHexDigit(text[k])) {
			k++
		}
		return if (k < n && text[k] == '\'') k + 1 else -1
	}
	if (text[i + 1] != '\n' && i + 2 < n && text[i + 2] == '\'') {
		return i + 3
	}
	return -1
}

/**
 * `$variable` shapes: `$name`, `${name}`, `$1`, `$(command)`, and the single-character specials shell spells
 * `$@`, `$#`, `$?`, `$*`, `$$`, `$!`, `$-`, `$<`. A bare `$` — end of text, or followed by nothing this recognises
 * — answers its own position and no span is emitted.
 */
private fun scanDollarVariable(text: String, i: Int): Int {
	val n = text.length
	if (i + 1 >= n) {
		return i
	}
	val d = text[i + 1]
	return when {
		d == '{' -> {
			val close = text.indexOf('}', i + 2)
			if (close < 0) n else close + 1
		}

		d == '(' -> {
			var depth = 1
			var k = i + 2
			while (k < n && depth > 0) {
				if (text[k] == '(') depth++ else if (text[k] == ')') depth--
				k++
			}
			k
		}

		d.isDigit() -> i + 2
		d == '@' || d == '#' || d == '?' || d == '*' || d == '$' || d == '!' || d == '-' || d == '<' -> i + 2
		isIdentStart(d) -> {
			var k = i + 1
			while (k < n && isIdentChar(text[k])) {
				k++
			}
			k
		}

		else -> i
	}
}

/**
 * One number: decimal, hex, binary, octal, underscores as digit separators, an optional fraction and exponent,
 * and a type suffix (`1.5f`, `42L`) that only sticks when the character after it is not an identifier character —
 * `123foo` is a number and an identifier, not a number wearing `foo` as a suffix.
 */
private fun scanNumberToken(text: String, start: Int): Int {
	val n = text.length
	var j = start
	if (text[j] == '0' && j + 1 < n) {
		val lead = text[j + 1]
		if (lead == 'x' || lead == 'X') {
			j += 2
			while (j < n && (isHexDigit(text[j]) || text[j] == '_')) j++
			return j
		}
		if (lead == 'b' || lead == 'B') {
			j += 2
			while (j < n && (text[j] == '0' || text[j] == '1' || text[j] == '_')) j++
			return j
		}
		if (lead == 'o' || lead == 'O') {
			j += 2
			while (j < n && (text[j] in '0'..'7' || text[j] == '_')) j++
			return j
		}
	}
	while (j < n && (text[j].isDigit() || text[j] == '_')) j++
	if (j < n && text[j] == '.' && j + 1 < n && text[j + 1].isDigit()) {
		j++
		while (j < n && (text[j].isDigit() || text[j] == '_')) j++
	}
	if (j < n && (text[j] == 'e' || text[j] == 'E')) {
		var k = j + 1
		if (k < n && (text[k] == '+' || text[k] == '-')) k++
		if (k < n && text[k].isDigit()) {
			j = k
			while (j < n && (text[j].isDigit() || text[j] == '_')) j++
		}
	}
	// The suffix run only counts when it ends at a non-identifier character; `123f` in `123foo` is not a float.
	var k = j
	while (k < n && text[k] in "fFlLuUdDn") k++
	if (k > j && (k >= n || !isIdentChar(text[k]))) {
		j = k
	}
	return j
}
/** A heading: one to six `#` then a space or the line's end. Setext (`===`) underlines are deliberately not
 * matched — a line of `=` is a horizontal rule to half of Markdown's dialects, and guessing wrong colours a
 * rule as a heading. */
private val MD_HEADING = Regex("^#{1,6}([ \t]|$)")

/** A horizontal rule: three or more of the same `-`, `*`, or `_`, nothing else on the line. The backreference is
 * what keeps `- - -` a rule and `* - *` plain text. */
private val MD_HRULE = Regex("^([-*_])[ \t]*(\\1[ \t]*){2,}$")

/** A list bullet: `-`, `*`, `+`, or an ordered marker. Only the marker is coloured — the item's text is prose. */
private val MD_BULLET = Regex("^([*+-]|[0-9]{1,9}[.)])([ \t]|$)")

/**
 * Markdown, line by line: fenced code blocks swallow their content whole, headings and rules take their line,
 * blockquote and bullet markers take their one character, and everything else gets a token pass for inline code
 * and link targets. Fences are tracked by character — a ``` block's content can hold `~~~` and the other way
 * round — and an unclosed fence colours the rest of the file as code, which is what the file looks like to every
 * reader that matters.
 */
private fun highlightMarkdown(text: String): List<HighlightSpan> {
	val n = text.length
	val out = mutableListOf<HighlightSpan>()
	var pos = 0
	var fenceChar = ' '
	while (pos < n) {
		val lineEnd = lineEndFrom(text, pos)
		val line = text.substring(pos, lineEnd)
		val indent = line.takeWhile { it == ' ' }.length
		val contentStart = pos + indent
		val trimmed = text.substring(contentStart, lineEnd)
		if (fenceChar != ' ') {
			// Inside a fence: content is code, and a line of nothing but the fence character closes it.
			out += HighlightSpan(pos, lineEnd, SyntaxKind.STRING)
			val run = trimmed.takeWhile { it == fenceChar }.length
			if (run >= 3 && run == trimmed.length) {
				fenceChar = ' '
			}
		} else if (indent <= 3 && trimmed.length >= 3 && trimmed[0] == trimmed[1] && trimmed[1] == trimmed[2] &&
			(trimmed[0] == '`' || trimmed[0] == '~')
		) {
			fenceChar = trimmed[0]
			// The fence is marked over the whole trimmed run, not pos..lineEnd: a line of trailing spaces
			// after the fence must not produce a span that ends before it starts.
			out += HighlightSpan(contentStart, contentStart + trimmed.length, SyntaxKind.STRING)
		} else when {
			indent <= 3 && MD_HEADING.containsMatchIn(trimmed) -> out += HighlightSpan(pos, lineEnd, SyntaxKind.HEADING)

			indent <= 3 && MD_HRULE.matches(trimmed) -> out += HighlightSpan(pos, lineEnd, SyntaxKind.COMMENT)

			trimmed.startsWith(">") -> {
				val markers = trimmed.takeWhile { it == '>' }.length
				out += HighlightSpan(contentStart, contentStart + markers, SyntaxKind.COMMENT)
				markdownInline(text, lineEnd - (trimmed.length - markers), lineEnd, out)
			}

			indent <= 3 && MD_BULLET.containsMatchIn(trimmed) -> {
				val marker = MD_BULLET.find(trimmed)!!.value.trimEnd()
				out += HighlightSpan(contentStart, contentStart + marker.length, SyntaxKind.KEYWORD)
				markdownInline(text, contentStart + marker.length + 1, lineEnd, out)
			}

			else -> markdownInline(text, pos, lineEnd, out)
		}
		pos = lineEnd + 1
	}
	return out
}

/** Inline code spans and link targets on one line: `` `like this` `` and `[text](https://…)`. An unclosed
 * backtick ends the pass — the rest of the line is literal, and searching on would colour across the line break. */
private fun markdownInline(text: String, from: Int, to: Int, out: MutableList<HighlightSpan>) {
	var i = from
	while (i < to) {
		val c = text[i]
		if (c == '\\') {
			i += 2
			continue
		}
		if (c == '`') {
			val close = text.indexOf('`', i + 1)
			// An empty span is not a code span: `` alone is two stray backticks, not ``, and the invariant
			// "start < end" is what lets the view apply these in one pass.
			if (close < 0 || close >= to || close == i + 1) {
				return
			}
			out += HighlightSpan(i + 1, close, SyntaxKind.STRING)
			i = close + 1
			continue
		}
		if (c == '[') {
			val close = text.indexOf(']', i + 1)
			if (close in (i + 1) until to && close + 1 < to && text[close + 1] == '(') {
				val parenClose = text.indexOf(')', close + 2)
				// `[]()` has an empty target and colours nothing; only a real target is a span.
				if (parenClose > close + 2 && parenClose < to) {
					out += HighlightSpan(close + 2, parenClose, SyntaxKind.ANNOTATION)
					i = parenClose + 1
					continue
				}
			}
			i++
			continue
		}
		i++
	}
}

/**
 * JSON: strings whose next non-blank character is a colon are keys and colour like keywords, every other string
 * is a value; `true`/`false`/`null` are keywords; numbers are numbers. There are no comments in JSON, and this
 * scanner agrees — a `//` in a .json file is inside a string or it is a syntax error, and neither is ours to fix.
 */
private fun highlightJson(text: String): List<HighlightSpan> {
	val n = text.length
	val out = mutableListOf<HighlightSpan>()
	var i = 0
	while (i < n) {
		val c = text[i]
		if (c == '"') {
			val end = scanStringToken(text, i, Rules())
			if (end > i) {
				var k = end
				while (k < n && (text[k] == ' ' || text[k] == '\t' || text[k] == '\n' || text[k] == '\r')) {
					k++
				}
				val kind = if (k < n && text[k] == ':') SyntaxKind.KEYWORD else SyntaxKind.STRING
				out += HighlightSpan(i, end, kind)
				i = end
				continue
			}
			i++
			continue
		}
		if (isIdentStart(c)) {
			var j = i
			while (j < n && isIdentChar(text[j])) {
				j++
			}
			val word = text.substring(i, j)
			if (word == "true" || word == "false" || word == "null") {
				out += HighlightSpan(i, j, SyntaxKind.KEYWORD)
			}
			i = j
			continue
		}
		if (c.isDigit() || (c == '.' && i + 1 < n && text[i + 1].isDigit())) {
			val j = scanNumberToken(text, i)
			if (j > i) {
				out += HighlightSpan(i, j, SyntaxKind.NUMBER)
			}
			i = maxOf(j, i + 1)
			continue
		}
		i++
	}
	return out
}
/** A YAML key at the start of a line's content: plain, single-quoted, or double-quoted, then a colon, then a
 * space or the line's end. The space requirement is the point — `key:value` without one is a scalar, not a key,
 * and a highlighter that colours it as a key has not read the file. */
private val YAML_KEY = Regex("^[ \t]*(\"[^\"]*\"|'[^']*'|[^:\\s#][^:#]*?)[ \t]*:(?:[ \t]|$)")

/** A block scalar indicator as a whole value: `|`, `>`, with the optional chomping and explicit-indent digits,
 * and nothing after but an optional comment. */
private val YAML_BLOCK_VALUE = Regex("^[ \t]*[|>][+-]?[0-9]*[ \t]*(?:#[^\\n]*)?$")

/** The words YAML treats as booleans and nulls in a value position — yes/no and on/off included, because a
 * workflow file full of them is exactly where a reader's eye needs the colour. */
private val YAML_SCALARS = setOf("true", "false", "yes", "no", "on", "off", "null")

/**
 * YAML, line by line. A line is one of: blank, a comment, a document marker, a list item (`-`), a `key:` with a
 * value after it, or a bare scalar continuation — and a block scalar (`key: |`) puts every following more-indented
 * line into one string span until the indentation drops.
 *
 * The value tail gets its own token pass: quoted strings, `&anchor`/`*alias`/`!tag` sigils, numbers, and the
 * boolean words. Quotes only open at a token's start, so an apostrophe inside a plain scalar (`msg: don't`) stays
 * prose instead of swallowing the rest of the line.
 */
private fun highlightYaml(text: String): List<HighlightSpan> {
	val n = text.length
	val out = mutableListOf<HighlightSpan>()
	var pos = 0
	var blockIndent = -1
	while (pos < n) {
		val lineEnd = lineEndFrom(text, pos)
		val line = text.substring(pos, lineEnd)
		val indent = line.takeWhile { it == ' ' }.length
		if (blockIndent >= 0) {
			if (line.isBlank() || indent >= blockIndent) {
				out += HighlightSpan(pos, lineEnd, SyntaxKind.STRING)
				pos = lineEnd + 1
				continue
			}
			blockIndent = -1
		}
		val contentStart = pos + indent
		val trimmed = text.substring(contentStart, lineEnd)
		when {
			trimmed.isEmpty() -> Unit

			trimmed.startsWith("#") -> out += HighlightSpan(contentStart, lineEnd, SyntaxKind.COMMENT)

			trimmed == "---" || trimmed == "..." || trimmed.startsWith("--- ") || trimmed.startsWith("... ") -> Unit

			else -> {
				var valueFrom = contentStart
				if (trimmed == "-" || trimmed.startsWith("- ")) {
					out += HighlightSpan(contentStart, contentStart + 1, SyntaxKind.KEYWORD)
					valueFrom = contentStart + 1
				}
				val rest = text.substring(valueFrom, lineEnd)
				val keyMatch = YAML_KEY.find(rest)
				if (keyMatch != null) {
					val keyRange = keyMatch.groups[1]!!.range
					val keyText = rest.substring(keyRange)
					val keyKind =
						if (keyText.startsWith("\"") || keyText.startsWith("'")) {
							SyntaxKind.STRING
						} else {
							SyntaxKind.KEYWORD
						}
					out += HighlightSpan(valueFrom + keyRange.first, valueFrom + keyRange.last + 1, keyKind)
					val valueStart = valueFrom + keyMatch.range.last + 1
					val value = text.substring(valueStart, lineEnd)
					val markerAt = value.indexOfFirst { it == '|' || it == '>' }
					if (markerAt >= 0 && YAML_BLOCK_VALUE.matches(value)) {
						out += HighlightSpan(valueStart + markerAt, valueStart + markerAt + blockMarkerLength(value, markerAt), SyntaxKind.ANNOTATION)
						blockIndent = indent + 1
					} else {
						scanYamlTail(text, valueStart, lineEnd, out)
					}
				} else {
					val value = text.substring(valueFrom, lineEnd)
					val markerAt = value.indexOfFirst { it == '|' || it == '>' }
					if (markerAt >= 0 && YAML_BLOCK_VALUE.matches(value)) {
						out += HighlightSpan(valueFrom + markerAt, valueFrom + markerAt + blockMarkerLength(value, markerAt), SyntaxKind.ANNOTATION)
						blockIndent = indent + 1
					} else {
						scanYamlTail(text, valueFrom, lineEnd, out)
					}
				}
			}
		}
		pos = lineEnd + 1
	}
	return out
}
/** The length of a block indicator plus its chomping and indent digits, from its first character. */
private fun blockMarkerLength(value: String, markerAt: Int): Int {
	var j = markerAt + 1
	if (j < value.length && (value[j] == '+' || value[j] == '-')) {
		j++
	}
	while (j < value.length && value[j].isDigit()) {
		j++
	}
	return j - markerAt
}

/** The token pass over a YAML value tail. Quotes only open at a token's start — a character after a word
 * character is prose, and `msg: don't` must not become a string that eats the line. */
private fun scanYamlTail(text: String, from: Int, to: Int, out: MutableList<HighlightSpan>) {
	var i = from
	while (i < to) {
		val c = text[i]
		val atTokenStart = i == from || text[i - 1] == ' ' || text[i - 1] == '\t' || text[i - 1] == '[' ||
			text[i - 1] == '{' || text[i - 1] == ','
		when {
			c == ' ' || c == '\t' -> i++

			c == '#' && atTokenStart -> {
				out += HighlightSpan(i, to, SyntaxKind.COMMENT)
				return
			}

			(c == '"' || c == '\'') && atTokenStart -> {
				val end = scanYamlQuoted(text, i, to)
				if (end > i) {
					out += HighlightSpan(i, end, SyntaxKind.STRING)
					i = end
					continue
				}
				i++
			}

			(c == '&' || c == '*') && i + 1 < to && isIdentStart(text[i + 1]) -> {
				var j = i + 1
				while (j < to && isIdentChar(text[j])) {
					j++
				}
				out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
				i = j
			}

			c == '!' && i + 1 < to -> {
				var j = i + 1
				if (text[j] == '!') {
					j++
				}
				while (j < to && isIdentChar(text[j])) {
					j++
				}
				if (j > i + 1) {
					out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
					i = j
				} else {
					i++
				}
			}

			c.isDigit() ||
				(c == '-' && i + 1 < to && text[i + 1].isDigit()) ||
				(c == '.' && i + 1 < to && text[i + 1].isDigit()) -> {
				val start = if (c == '-') i + 1 else i
				val j = scanNumberToken(text, start)
				if (j > start) {
					out += HighlightSpan(start, j, SyntaxKind.NUMBER)
				}
				i = maxOf(j, i + 1)
			}

			isIdentStart(c) -> {
				var j = i
				while (j < to && isIdentChar(text[j])) {
					j++
				}
				if (text.substring(i, j).lowercase() in YAML_SCALARS) {
					out += HighlightSpan(i, j, SyntaxKind.KEYWORD)
				}
				i = j
			}

			else -> i++
		}
	}
}

/** A quoted YAML string within one line: double quotes take backslash escapes, single quotes double them
 * (`it''s`). Unterminated, it answers its own start and the caller emits nothing. */
private fun scanYamlQuoted(text: String, start: Int, limit: Int): Int {
	val q = text[start]
	var j = start + 1
	while (j < limit) {
		val c = text[j]
		if (q == '"' && c == '\\') {
			j += 2
			continue
		}
		if (c == q) {
			if (q == '\'' && j + 1 < limit && text[j + 1] == '\'') {
				j += 2
				continue
			}
			return j + 1
		}
		j++
	}
	return start
}
/** The length of a TOML date or time at `from` — `yyyy-MM-dd`, optionally with `T`/space `HH:MM`, optional
 * `:SS`, optional `.fff`, optional `Z` or `±HH:?MM` — or 0 when the text is not one. Hand-rolled rather than a
 * regex because the scanner needs it anchored at an arbitrary index, and neither `^` nor `\A` re-anchors there. */
private fun tomlDateLength(text: String, from: Int, to: Int): Int {
	var j = from
	fun readDigits(count: Int): Boolean {
		repeat(count) {
			if (j >= to || !text[j].isDigit()) {
				return false
			}
			j++
		}
		return true
	}
	fun at(c: Char): Boolean {
		if (j >= to || text[j] != c) {
			return false
		}
		j++
		return true
	}
	if (!readDigits(4) || !at('-') || !readDigits(2) || !at('-') || !readDigits(2)) {
		return 0
	}
	val dateEnd = j
	if (j >= to) {
		return dateEnd - from
	}
	val sep = text[j]
	if (sep != 'T' && sep != 't' && sep != ' ') {
		return dateEnd - from
	}
	j++
	// A malformed time part falls back to the date alone rather than half-colouring the difference.
	if (!readDigits(2) || !at(':') || !readDigits(2)) {
		return dateEnd - from
	}
	if (j < to && text[j] == ':') {
		j++
		if (!readDigits(2)) {
			return dateEnd - from
		}
		if (j < to && text[j] == '.') {
			j++
			var fraction = 0
			while (j < to && text[j].isDigit()) {
				j++
				fraction++
			}
			if (fraction == 0) {
				return dateEnd - from
			}
		}
	}
	if (j < to) {
		val zone = text[j]
		if (zone == 'Z' || zone == 'z') {
			j++
		} else if (zone == '+' || zone == '-') {
			j++
			if (!readDigits(2)) {
				return dateEnd - from
			}
			if (j < to && text[j] == ':') {
				j++
			}
			if (!readDigits(2)) {
				return dateEnd - from
			}
		}
	}
	return j - from
}

/** A TOML key up to its `=`: bare, dotted, or quoted. */
private val TOML_KEY = Regex("^[A-Za-z0-9_.\"'-]+[ \t]*=")

/** A table header: `[name]` or the array-of-tables `[[name]]`. */
private val TOML_SECTION = Regex("^\\[\\[[^\\]]*\\]\\]|^\\[[^\\]]*\\]")

/** TOML's strings include the triple-delimited multiline kinds; nothing else about its values differs from the
 * token pass below. */
private val TOML_RULES = Rules(tripleQuotes = true)

/**
 * TOML, line by line: `#` comments (quote-aware, so a `#` inside a string is a string), table headers, and
 * `key = value` lines whose value gets the token pass — strings of every TOML shape, dates as one span, numbers,
 * and the two booleans.
 */
private fun highlightToml(text: String): List<HighlightSpan> {
	val n = text.length
	val out = mutableListOf<HighlightSpan>()
	var pos = 0
	while (pos < n) {
		val lineEnd = lineEndFrom(text, pos)
		val line = text.substring(pos, lineEnd)
		val contentStart = pos + line.takeWhile { it == ' ' || it == '\t' }.length
		val trimmed = text.substring(contentStart, lineEnd)
		when {
			trimmed.isEmpty() -> Unit

			trimmed.startsWith("#") -> out += HighlightSpan(contentStart, lineEnd, SyntaxKind.COMMENT)

			else -> {
				val section = TOML_SECTION.find(trimmed)
				if (section != null && section.range.first == 0) {
					out += HighlightSpan(contentStart, contentStart + section.range.last + 1, SyntaxKind.ANNOTATION)
					scanTrailingComment(text, contentStart + section.range.last + 1, lineEnd, out)
				} else {
					val key = TOML_KEY.find(trimmed)
					if (key != null && key.range.first == 0) {
						val keyText = trimmed.substring(0, key.range.last).trimEnd()
						if (keyText.isNotEmpty()) {
							val kind =
								if (keyText.startsWith("\"") || keyText.startsWith("'")) {
									SyntaxKind.STRING
								} else {
									SyntaxKind.KEYWORD
								}
							out += HighlightSpan(contentStart, contentStart + keyText.length, kind)
						}
						scanTomlTail(text, contentStart + key.range.last + 1, lineEnd, out)
					} else {
						scanTomlTail(text, contentStart, lineEnd, out)
					}
				}
			}
		}
		pos = lineEnd + 1
	}
	return out
}

/** The token pass over a TOML value: every string shape, dates, numbers, and `true`/`false`. */
private fun scanTomlTail(text: String, from: Int, to: Int, out: MutableList<HighlightSpan>) {
	var i = from
	while (i < to) {
		val c = text[i]
		val atTokenStart = i == from || text[i - 1] == ' ' || text[i - 1] == '\t' || text[i - 1] == ',' ||
			text[i - 1] == '['
		when {
			c == ' ' || c == '\t' -> i++

			c == '#' && atTokenStart -> {
				out += HighlightSpan(i, to, SyntaxKind.COMMENT)
				return
			}

			(c == '"' || c == '\'') && atTokenStart -> {
				val end = scanStringToken(text, i, TOML_RULES)
				if (end > i) {
					out += HighlightSpan(i, end, SyntaxKind.STRING)
					i = end
					continue
				}
				i++
			}

			c.isDigit() -> {
				// A date first: `1979-05-27` is one token, not a number, a minus, and two more numbers.
				val dateLen = tomlDateLength(text, i, to)
				if (dateLen > 0) {
					out += HighlightSpan(i, i + dateLen, SyntaxKind.NUMBER)
					i += dateLen
					continue
				}
				val j = scanNumberToken(text, i)
				if (j > i) {
					out += HighlightSpan(i, j, SyntaxKind.NUMBER)
				}
				i = maxOf(j, i + 1)
			}

			isIdentStart(c) -> {
				var j = i
				while (j < to && isIdentChar(text[j])) {
					j++
				}
				val word = text.substring(i, j)
				if (word == "true" || word == "false") {
					out += HighlightSpan(i, j, SyntaxKind.KEYWORD)
				}
				i = j
			}

			else -> i++
		}
	}
}

/** A `#` (or, for ini files, `;`) comment after a header or value — the only comment shape these formats allow
 * mid-line, found by skipping over the strings a comment character could be hiding inside. */
private fun scanTrailingComment(
	text: String,
	from: Int,
	to: Int,
	out: MutableList<HighlightSpan>,
	commentChars: String = "#",
) {
	var i = from
	while (i < to) {
		val c = text[i]
		if (commentChars.indexOf(c) >= 0 && (i == from || text[i - 1] == ' ' || text[i - 1] == '\t')) {
			out += HighlightSpan(i, to, SyntaxKind.COMMENT)
			return
		}
		if (c == '"' || c == '\'') {
			val end = scanStringToken(text, i, Rules())
			if (end > i) {
				i = end
				continue
			}
		}
		i++
	}
}

/** A properties/ini key up to its `=` or `:`. */
private val INI_KEY = Regex("^([^=:\\s#;][^=:]*)[ \t]*([=:])")

/**
 * INI and Java properties: `#`, `;`, and (properties' old habit) `!` start comments; `[section]` headers are
 * annotations; `key = value` lines colour the key and run the value through the token pass. Values keep double
 * and single quoted strings, and an apostrophe inside a plain value stays prose — `description=don't` is a value,
 * not the start of a string.
 */
private fun highlightIni(text: String): List<HighlightSpan> {
	val n = text.length
	val out = mutableListOf<HighlightSpan>()
	var pos = 0
	while (pos < n) {
		val lineEnd = lineEndFrom(text, pos)
		val line = text.substring(pos, lineEnd)
		val contentStart = pos + line.takeWhile { it == ' ' || it == '\t' }.length
		val trimmed = text.substring(contentStart, lineEnd)
		when {
			trimmed.isEmpty() -> Unit

			trimmed.startsWith("#") || trimmed.startsWith(";") || trimmed.startsWith("!") ->
				out += HighlightSpan(contentStart, lineEnd, SyntaxKind.COMMENT)

			trimmed.startsWith("[") -> {
				val close = trimmed.indexOf(']')
				if (close > 0) {
					out += HighlightSpan(contentStart, contentStart + close + 1, SyntaxKind.ANNOTATION)
					scanTrailingComment(text, contentStart + close + 1, lineEnd, out, ";#")
				} else {
					out += HighlightSpan(contentStart, lineEnd, SyntaxKind.ANNOTATION)
				}
			}

			else -> {
				val key = INI_KEY.find(trimmed)
				if (key != null && key.range.first == 0) {
					val keyText = key.groups[1]!!.value.trimEnd()
					if (keyText.isNotEmpty()) {
						out += HighlightSpan(contentStart, contentStart + keyText.length, SyntaxKind.KEYWORD)
					}
					scanIniTail(text, contentStart + key.range.last + 1, lineEnd, out)
				} else {
					scanIniTail(text, contentStart, lineEnd, out)
				}
			}
		}
		pos = lineEnd + 1
	}
	return out
}

/** The token pass over an ini value: quoted strings, trailing comments, numbers. No booleans — `on`, `yes`, and
 * `true` are values in ini files far more often than they are vocabulary. */
private fun scanIniTail(text: String, from: Int, to: Int, out: MutableList<HighlightSpan>) {
	var i = from
	while (i < to) {
		val c = text[i]
		val atTokenStart = i == from || text[i - 1] == ' ' || text[i - 1] == '\t' ||
			text[i - 1] == '"' || text[i - 1] == '\''
		when {
			c == ' ' || c == '\t' -> i++

			(c == '#' || c == ';') && atTokenStart -> {
				out += HighlightSpan(i, to, SyntaxKind.COMMENT)
				return
			}

			(c == '"' || c == '\'') && atTokenStart -> {
				val end = scanStringToken(text, i, Rules(singleQuoteString = true))
				if (end > i) {
					out += HighlightSpan(i, end, SyntaxKind.STRING)
					i = end
					continue
				}
				i++
			}

			c.isDigit() || (c == '-' && i + 1 < to && text[i + 1].isDigit()) -> {
				val start = if (c == '-') i + 1 else i
				val j = scanNumberToken(text, start)
				if (j > start) {
					out += HighlightSpan(start, j, SyntaxKind.NUMBER)
				}
				i = maxOf(j, i + 1)
			}

			else -> i++
		}
	}
}
/**
 * XML and HTML: comments and CDATA run whole, `<?…?>` and `<!DOCTYPE …>` are annotations, and inside a tag the
 * name is a keyword, attribute names annotations, and quoted (or unquoted HTML) values strings. A `<` that is not
 * a tag — `a < b` in a script block, a math expression in prose — is skipped without colouring anything.
 */
private fun highlightMarkup(text: String): List<HighlightSpan> {
	val n = text.length
	val out = mutableListOf<HighlightSpan>()
	var i = 0
	while (i < n) {
		if (text[i] != '<') {
			i++
			continue
		}
		if (text.startsWith("<!--", i)) {
			val close = text.indexOf("-->", i + 4)
			val end = if (close < 0) n else close + 3
			out += HighlightSpan(i, end, SyntaxKind.COMMENT)
			i = end
			continue
		}
		if (text.startsWith("<![CDATA[", i)) {
			val close = text.indexOf("]]>", i + 9)
			val end = if (close < 0) n else close + 3
			out += HighlightSpan(i, end, SyntaxKind.STRING)
			i = end
			continue
		}
		if (text.startsWith("<!", i) || text.startsWith("<?", i)) {
			val close = text.indexOf('>', i)
			val end = if (close < 0) n else close + 1
			out += HighlightSpan(i, end, SyntaxKind.ANNOTATION)
			i = end
			continue
		}
		if (i + 1 < n && (text[i + 1].isLetter() || text[i + 1] == '/')) {
			i = scanMarkupTag(text, i, out)
			continue
		}
		i++
	}
	return out
}

/** One tag from its `<` to (and including) its `>`: the name, then attribute names and their values, then the
 * closer. An unterminated tag runs to EOF — same rule as an unterminated string. */
private fun scanMarkupTag(text: String, start: Int, out: MutableList<HighlightSpan>): Int {
	val n = text.length
	var i = start + 1
	if (i < n && text[i] == '/') {
		i++
	}
	var nameEnd = i
	while (nameEnd < n && (isIdentChar(text[nameEnd]) || text[nameEnd] == ':' || text[nameEnd] == '-' || text[nameEnd] == '.')) {
		nameEnd++
	}
	if (nameEnd > i) {
		out += HighlightSpan(i, nameEnd, SyntaxKind.KEYWORD)
	}
	i = nameEnd
	while (i < n && text[i] != '>') {
		val c = text[i]
		if (c == '"' || c == '\'') {
			val end = scanStringToken(text, i, Rules(singleQuoteString = true))
			if (end > i) {
				out += HighlightSpan(i, end, SyntaxKind.STRING)
				i = end
				continue
			}
			i++
			continue
		}
		if (c == '=' && i > nameEnd) {
			i++
			if (i < n && text[i] != '>' && text[i] != '"' && text[i] != '\'') {
				var v = i
				while (v < n && !text[v].isWhitespace() && text[v] != '>') {
					v++
				}
				if (v > i) {
					out += HighlightSpan(i, v, SyntaxKind.STRING)
				}
				i = v
			}
			continue
		}
		if (!c.isWhitespace() && c != '/' && c != '<') {
			var j = i
			while (j < n && !text[j].isWhitespace() && text[j] != '=' && text[j] != '>' && text[j] != '/' && text[j] != '<') {
				j++
			}
			if (j > i) {
				out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
				i = j
				continue
			}
		}
		i++
	}
	return if (i < n) i + 1 else n
}

/**
 * CSS (and the CSS-ish syntaxes that ride along: SCSS variables, Less, style blocks): slash-star block comments,
 * strings, at-rules and `.class`/`#id`/`$var` as annotations, element names and pseudo-classes as keywords, and
 * inside a declaration block a `name:` pair's property as a keyword (`--custom` properties as annotations),
 * numbers and hex colors as numbers.
 *
 * A stack of block kinds is what keeps the two contexts apart — an at-rule block (@media) holds nested rules, a
 * declaration block holds `name: value` pairs — and the paren counter keeps `https:` inside `url(...)` from
 * reading as a property.
 */
/** At-rules whose body is declarations rather than nested rules. */
private val AT_DECL_RULES =
	setOf("font-face", "page", "viewport", "counter-style", "font-palette-values", "property", "position-try")

private fun highlightCss(text: String): List<HighlightSpan> {
	val n = text.length
	val out = mutableListOf<HighlightSpan>()
	var i = 0
	var parens = 0
	// One entry per open brace: true = at-rule block (rules nest inside, e.g. @media), false = declaration
	// block (name: value pairs, e.g. a selector's body or @font-face's).
	val blockKinds = mutableListOf<Boolean>()
	// Set when an at-rule name is scanned; the next `{` consumes it to decide which kind of block opens.
	// Prelude tokens in between (`@media screen and (…)`) deliberately do not clear it.
	var pendingAtBlock = false
	var pendingAtDecl = false
	while (i < n) {
		val c = text[i]
		if (c == '/' && i + 1 < n && text[i + 1] == '*') {
			val close = text.indexOf("*/", i + 2)
			val end = if (close < 0) n else close + 2
			out += HighlightSpan(i, end, SyntaxKind.COMMENT)
			i = end
			continue
		}
		if (c == '"' || c == '\'') {
			val end = scanStringToken(text, i, Rules(singleQuoteString = true))
			if (end > i) {
				out += HighlightSpan(i, end, SyntaxKind.STRING)
				i = end
				continue
			}
			i++
			continue
		}
		if (c == '{') {
			blockKinds += pendingAtBlock
			pendingAtBlock = false
			pendingAtDecl = false
			i++
			continue
		}
		if (c == ';') {
			// A statement at-rule (`@import …;`) ends here; its flag must not leak into the next `{`.
			pendingAtBlock = false
			pendingAtDecl = false
			i++
			continue
		}
		if (c == '}') {
			if (blockKinds.isNotEmpty()) {
				blockKinds.removeAt(blockKinds.lastIndex)
			}
			i++
			continue
		}
		if (c == '(') {
			parens++
			i++
			continue
		}
		if (c == ')') {
			if (parens > 0) parens--
			i++
			continue
		}
		if (c == '@' && i + 1 < n && isIdentStart(text[i + 1])) {
			val j = scanIdentFrom(text, i + 1)
			out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
			if (text.substring(i + 1, j).lowercase() in AT_DECL_RULES) {
				pendingAtDecl = true
			} else {
				pendingAtBlock = true
			}
			i = j
			continue
		}
		if (c == '$' && i + 1 < n && isIdentStart(text[i + 1])) {
			val j = scanIdentFrom(text, i + 1)
			out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
			i = j
			continue
		}
		if (c == ':' && (blockKinds.isEmpty() || blockKinds[blockKinds.lastIndex]) && parens == 0 &&
			i + 1 < n && (text[i + 1] == ':' || isIdentStart(text[i + 1]) || text[i + 1] == '-')
		) {
			var j = i + 1
			if (j < n && text[j] == ':') {
				j++
			}
			if (j < n && (isIdentStart(text[j]) || text[j] == '-')) {
				while (j < n && (isIdentChar(text[j]) || text[j] == '-')) {
					j++
				}
				out += HighlightSpan(i, j, SyntaxKind.KEYWORD)
				i = j
				continue
			}
			i++
			continue
		}
		if (c == '!' && blockKinds.isNotEmpty() && !blockKinds[blockKinds.lastIndex]) {
			val j = scanIdentFrom(text, i + 1)
			if (j > i + 1 && text.substring(i + 1, j) == "important") {
				out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
				i = j
				continue
			}
			i++
			continue
		}
		if (c == '#' && i + 1 < n && isHexDigit(text[i + 1]) && blockKinds.isNotEmpty() &&
			!blockKinds[blockKinds.lastIndex] && parens == 0
		) {
			val j = scanIdentFrom(text, i + 1, hexOnly = true)
			val digits = j - i - 1
			if (digits == 3 || digits == 4 || digits == 6 || digits == 8) {
				out += HighlightSpan(i, j, SyntaxKind.NUMBER)
				i = j
				continue
			}
			i++
			continue
		}
		if (c == '#' && i + 1 < n && (isIdentStart(text[i + 1]) || text[i + 1] == '-')) {
			val j = scanIdentFrom(text, i + 1)
			out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
			i = j
			continue
		}
		if (c == '.' && i + 1 < n && isIdentStart(text[i + 1]) && parens == 0) {
			// A `.class` selector: the dot and the name are one token. `.5em` never matches — a digit is not
			// an identifier start — so it falls through to the number branch below.
			val j = scanIdentFrom(text, i + 1)
			out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
			i = j
			continue
		}
		if (c == '-' && i + 1 < n && text[i + 1] == '-' && i + 2 < n && isIdentStart(text[i + 2])) {
			// A custom property: `--name` is one token, and an annotation when it is being declared.
			var j = i + 2
			while (j < n && (isIdentChar(text[j]) || text[j] == '-')) {
				j++
			}
			if (blockKinds.isNotEmpty() && !blockKinds[blockKinds.lastIndex] && parens == 0) {
				var k = j
				while (k < n && (text[k] == ' ' || text[k] == '\t')) {
					k++
				}
				if (k < n && text[k] == ':' && (k + 1 >= n || text[k + 1] != ':')) {
					out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
					i = j
					continue
				}
			}
			i = j
			continue
		}
		if ((c == '-' || c == '+' || c == '.') && i + 1 < n &&
			(text[i + 1].isDigit() || (text[i + 1] == '.' && i + 2 < n && text[i + 2].isDigit()))
		) {
			// A signed or bare-fraction number: `-1.5`, `+.5`, `.5`. A `-` followed by a letter is an
			// identifier's business (vendor prefixes), not a sign's.
			val digitAt = if (text[i + 1] == '.') i + 2 else i + 1
			val j = scanNumberToken(text, digitAt)
			if (j > digitAt) {
				out += HighlightSpan(i, j, SyntaxKind.NUMBER)
			}
			i = maxOf(j, i + 1)
			continue
		}
		if (c.isDigit()) {
			val j = scanNumberToken(text, i)
			if (j > i) {
				out += HighlightSpan(i, j, SyntaxKind.NUMBER)
			}
			i = maxOf(j, i + 1)
			continue
		}
		if (isIdentStart(c) || (c == '-' && i + 1 < n && (isIdentStart(text[i + 1]) || text[i + 1] == '-'))) {
			// Identifier runs include interior dashes: `-webkit-transform` and `sans-serif` are one token.
			var j = i
			while (j < n && (isIdentChar(text[j]) || text[j] == '-')) {
				j++
			}
			if (blockKinds.isNotEmpty() && !blockKinds[blockKinds.lastIndex] && parens == 0) {
				var k = j
				while (k < n && (text[k] == ' ' || text[k] == '\t')) {
					k++
				}
				if (k < n && text[k] == ':' && (k + 1 >= n || text[k + 1] != ':')) {
					out += HighlightSpan(i, j, SyntaxKind.KEYWORD)
					i = j
					continue
				}
			}
			if (j < n && text[j] == '(') {
				out += HighlightSpan(i, j, SyntaxKind.KEYWORD)
				i = j
				continue
			}
			i = j
			continue
		}
		i++
	}
	return out
}

/** A Dockerfile instruction word at the start of a line's content. */
private val DOCKER_INSTRUCTION = Regex("^([A-Za-z]+)")

/**
 * Dockerfile: `#` comments only at a line's start (a `#` mid-line belongs to the shell command being run), the
 * instruction word as a keyword, and a value tail of quoted strings, `$VAR`/`${VAR}` expansions, and the `AS`
 * stage name. Continuation lines (backslash-escaped) are ordinary tails — the instruction test simply fails on
 * them, which is the right answer.
 */
private fun highlightDockerfile(text: String): List<HighlightSpan> {
	val n = text.length
	val out = mutableListOf<HighlightSpan>()
	var pos = 0
	while (pos < n) {
		val lineEnd = lineEndFrom(text, pos)
		val line = text.substring(pos, lineEnd)
		val contentStart = pos + line.takeWhile { it == ' ' || it == '\t' }.length
		val trimmed = text.substring(contentStart, lineEnd)
		if (trimmed.startsWith("#")) {
			out += HighlightSpan(contentStart, lineEnd, SyntaxKind.COMMENT)
		} else {
			val m = DOCKER_INSTRUCTION.find(trimmed)
			if (m != null && m.groupValues[1].lowercase() in KW_DOCKERFILE) {
				out += HighlightSpan(contentStart, contentStart + m.range.last + 1, SyntaxKind.KEYWORD)
				scanDockerTail(text, contentStart + m.range.last + 1, lineEnd, out)
			} else {
				scanDockerTail(text, contentStart, lineEnd, out)
			}
		}
		pos = lineEnd + 1
	}
	return out
}

/** A Dockerfile value tail: quoted strings, variable expansions, and the whole-word `AS` that names a build
 * stage. `as` inside a longer word is prose, and a lone `as` reached through a shell command is a colour the eye
 * forgives. */
private fun scanDockerTail(text: String, from: Int, to: Int, out: MutableList<HighlightSpan>) {
	var i = from
	while (i < to) {
		val c = text[i]
		if (c == '"' || c == '\'') {
			val end = scanStringToken(text, i, Rules(singleQuoteString = true))
			if (end > i) {
				out += HighlightSpan(i, end, SyntaxKind.STRING)
				i = end
				continue
			}
			i++
			continue
		}
		if (c == '$') {
			var j = i + 1
			if (j < to && text[j] == '{') {
				while (j < to && text[j] != '}') {
					j++
				}
				if (j < to) {
					j++
				}
				if (j > i + 2) {
					out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
				}
				i = j
				continue
			}
			if (j < to && isIdentStart(text[j])) {
				while (j < to && isIdentChar(text[j])) {
					j++
				}
				out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
				i = j
				continue
			}
			i++
			continue
		}
		if (isIdentStart(c)) {
			var j = i
			while (j < to && isIdentChar(text[j])) {
				j++
			}
			if (text.substring(i, j).equals("as", ignoreCase = true)) {
				out += HighlightSpan(i, j, SyntaxKind.KEYWORD)
			}
			i = j
			continue
		}
		i++
	}
}

/** A Make assignment: a variable name, optional spaces, then one of the assignment operators. Checked before the
 * target rule so `FOO:=bar` is an assignment and `all: FOO` stays a rule. */
private val MAKE_ASSIGN = Regex("^([A-Za-z_%][A-Za-z0-9_.%\\-]*)[ \t]*(::=|\\+=|\\?=|!=|:=|=)")

/** A Make rule target: the name, then a single or double colon at a word boundary. */
private val MAKE_TARGET = Regex("^([%.A-Za-z_][A-Za-z0-9_.%\\-/]*)([ \t]*::?)([ \t]|$)")

/**
 * Makefile: TAB-led recipe lines, `NAME = value` assignments, `target: prerequisites` rules, and the directive
 * vocabulary (ifeq/endif/define/include/…). A `define … endef` block is verbatim content, so its lines get the
 * value tail and nothing else.
 *
 * `#` starts a comment at a token's start — GNU make does not know about strings, and neither do we beyond the
 * tail's own quote scanning, which keeps `echo "# hi"` a string.
 */
private fun highlightMakefile(text: String): List<HighlightSpan> {
	val n = text.length
	val out = mutableListOf<HighlightSpan>()
	var pos = 0
	var inDefine = false
	while (pos < n) {
		val lineEnd = lineEndFrom(text, pos)
		val line = text.substring(pos, lineEnd)
		if (line.startsWith("\t")) {
			scanMakeTail(text, 1, lineEnd, out)
			pos = lineEnd + 1
			continue
		}
		val contentStart = pos + line.takeWhile { it == ' ' || it == '\t' }.length
		val trimmed = text.substring(contentStart, lineEnd)
		if (inDefine) {
			if (trimmed == "endef") {
				out += HighlightSpan(contentStart, lineEnd, SyntaxKind.KEYWORD)
				inDefine = false
			} else {
				scanMakeTail(text, contentStart, lineEnd, out)
			}
			pos = lineEnd + 1
			continue
		}
		when {
			trimmed.isEmpty() -> Unit

			trimmed.startsWith("#") -> out += HighlightSpan(contentStart, lineEnd, SyntaxKind.COMMENT)

			else -> {
				val word = trimmed.takeWhile { !it.isWhitespace() }
				if (word in KW_MAKE) {
					out += HighlightSpan(contentStart, contentStart + word.length, SyntaxKind.KEYWORD)
					if (word == "define") {
						inDefine = true
					}
					scanMakeTail(text, contentStart + word.length, lineEnd, out)
				} else {
					val assign = MAKE_ASSIGN.find(trimmed)
					if (assign != null && assign.range.first == 0) {
						val name = assign.groups[1]!!.value
						out += HighlightSpan(contentStart, contentStart + name.length, SyntaxKind.ANNOTATION)
						scanMakeTail(text, contentStart + assign.range.last + 1, lineEnd, out)
					} else {
						val target = MAKE_TARGET.find(trimmed)
						if (target != null && target.range.first == 0) {
							val name = target.groups[1]!!.value
							val kind = if (name.startsWith(".")) SyntaxKind.ANNOTATION else SyntaxKind.KEYWORD
							out += HighlightSpan(contentStart, contentStart + name.length, kind)
						}
						scanMakeTail(text, contentStart, lineEnd, out)
					}
				}
			}
		}
		pos = lineEnd + 1
	}
	return out
}

/** An identifier run from `from` (its first character must already satisfy the caller's start test), optionally
 * restricted to hex digits — that restriction is what tells `#ff0000` from `#header`. The general form is
 * dash-aware, because CSS classes, ids, and SCSS variables carry interior dashes. */
private fun scanIdentFrom(text: String, from: Int, hexOnly: Boolean = false): Int {
	var j = from
	while (j < text.length && (if (hexOnly) isHexDigit(text[j]) else isIdentChar(text[j]) || text[j] == '-')) {
		j++
	}
	return j
}

/** The value and recipe tail of a make line: quoted strings, `$(…)`/`${…}` references with nesting counted (so
 * `$(foo $(bar))` is one span), and `#` comments at a token's start. `\#` is an escaped hash and stays prose —
 * the one escape GNU make gives inside otherwise raw text. */
private fun scanMakeTail(text: String, from: Int, to: Int, out: MutableList<HighlightSpan>) {
	var i = from
	while (i < to) {
		val c = text[i]
		val atTokenStart = i == from || text[i - 1] == ' ' || text[i - 1] == '\t' || text[i - 1] == '=' ||
			text[i - 1] == ':' || text[i - 1] == '(' || text[i - 1] == ','
		when {
			c == '\\' && i + 1 < to && text[i + 1] == '#' -> i += 2

			c == ' ' || c == '\t' -> i++

			c == '#' && atTokenStart -> {
				out += HighlightSpan(i, to, SyntaxKind.COMMENT)
				return
			}

			c == '"' || c == '\'' -> {
				val end = scanStringToken(text, i, Rules(singleQuoteString = true))
				if (end > i) {
					out += HighlightSpan(i, end, SyntaxKind.STRING)
					i = end
					continue
				}
				i++
			}

			c == '$' && i + 1 < to && (text[i + 1] == '(' || text[i + 1] == '{') -> {
				val open = text[i + 1]
				val close = if (open == '(') ')' else '}'
				var depth = 1
				var j = i + 2
				while (j < to && depth > 0) {
					if (text[j] == open) {
						depth++
					}
					if (text[j] == close) {
						depth--
					}
					j++
				}
				if (depth == 0) {
					if (j > i + 2) {
						out += HighlightSpan(i, j, SyntaxKind.ANNOTATION)
					}
					i = j
				} else {
					i += 2
				}
			}

			else -> i++
		}
	}
}
