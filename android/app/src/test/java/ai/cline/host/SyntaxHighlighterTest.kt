package ai.cline.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The syntax colouring's token boundaries — the pure half of the file viewer's editor.
 *
 * [SyntaxHighlighter] answers spans over text it must never crash on: an unterminated string, a fence that never
 * closes, a file that is nothing but braces. These tests are what keeps that promise honest, in two directions:
 * every exact-token test pins a span to the precise characters it should colour (an off-by-one here is how a
 * highlighter starts eating the rest of the file), and the invariant tests run the whole corpus — every language,
 * plus the pathological inputs — through the rule that spans stay inside the text, never reverse, and never
 * overlap. The scanner that hangs or throws takes the editor down with it, so [aLargeFileStillHighlightsQuickly]
 * doubles as the hang guard.
 */
class SyntaxHighlighterTest {

	private fun tokens(text: String, language: SyntaxLanguage): List<Pair<String, SyntaxKind>> =
		SyntaxHighlighter.highlight(text, language).map { text.substring(it.start, it.end) to it.kind }

	private fun assertTokens(text: String, language: SyntaxLanguage, expected: List<Pair<String, SyntaxKind>>) {
		assertEquals("spans for $language", expected, tokens(text, language))
	}

	private fun assertInvariant(text: String, language: SyntaxLanguage) {
		var previousEnd = -1
		for (span in SyntaxHighlighter.highlight(text, language)) {
			assertTrue("empty span in $language", span.start < span.end)
			assertTrue("reversed or overlapping span in $language", span.start >= previousEnd)
			assertTrue("span outside the text in $language", span.end <= text.length)
			previousEnd = span.end
		}
	}

	// ---------------------------------------------------------------- detection

	@Test
	fun extensionsNameTheLanguageAndPathsAreStripped() {
		assertEquals(SyntaxLanguage.KOTLIN, SyntaxHighlighter.languageFor("Main.kt"))
		assertEquals(SyntaxLanguage.KOTLIN, SyntaxHighlighter.languageFor("a/b/c.gradle.kts"))
		assertEquals(SyntaxLanguage.JS, SyntaxHighlighter.languageFor("app.jsx"))
		assertEquals(SyntaxLanguage.TS, SyntaxHighlighter.languageFor("app.tsx"))
		assertEquals(SyntaxLanguage.PYTHON, SyntaxHighlighter.languageFor("tool.py"))
		assertEquals(SyntaxLanguage.SHELL, SyntaxHighlighter.languageFor(".bashrc"))
		assertEquals(SyntaxLanguage.RUBY, SyntaxHighlighter.languageFor("Gemfile.rb"))
		assertEquals(SyntaxLanguage.SQL, SyntaxHighlighter.languageFor("query.SQL"))
		assertEquals(SyntaxLanguage.MARKDOWN, SyntaxHighlighter.languageFor("README.md"))
		assertEquals(SyntaxLanguage.JSON, SyntaxHighlighter.languageFor("package.json"))
		assertEquals(SyntaxLanguage.YAML, SyntaxHighlighter.languageFor("ci.yml"))
		assertEquals(SyntaxLanguage.YAML, SyntaxHighlighter.languageFor("ci.yaml"))
		assertEquals(SyntaxLanguage.TOML, SyntaxHighlighter.languageFor("Cargo.toml"))
		assertEquals(SyntaxLanguage.INI, SyntaxHighlighter.languageFor("app.cfg"))
		assertEquals(SyntaxLanguage.INI, SyntaxHighlighter.languageFor(".env"))
		assertEquals(SyntaxLanguage.XML, SyntaxHighlighter.languageFor("drawable.svg"))
		assertEquals(SyntaxLanguage.HTML, SyntaxHighlighter.languageFor("index.html"))
		assertEquals(SyntaxLanguage.CSS, SyntaxHighlighter.languageFor("theme.scss"))
		assertEquals(SyntaxLanguage.CSS, SyntaxHighlighter.languageFor("theme.less"))
		assertEquals(SyntaxLanguage.NONE, SyntaxHighlighter.languageFor("notes.txt"))
		assertEquals(SyntaxLanguage.NONE, SyntaxHighlighter.languageFor("file.log"))
	}

	@Test
	fun extensionlessFilesAreNamedByHandAndTheShebangIsTheFallback() {
		assertEquals(SyntaxLanguage.DOCKERFILE, SyntaxHighlighter.languageFor("Dockerfile"))
		assertEquals(SyntaxLanguage.DOCKERFILE, SyntaxHighlighter.languageFor("dockerfile.prod"))
		assertEquals(SyntaxLanguage.MAKEFILE, SyntaxHighlighter.languageFor("Makefile"))
		assertEquals(SyntaxLanguage.MAKEFILE, SyntaxHighlighter.languageFor("build.mk"))
		assertEquals(SyntaxLanguage.RUBY, SyntaxHighlighter.languageFor("Rakefile"))
		assertEquals(SyntaxLanguage.SHELL, SyntaxHighlighter.languageFor("deploy", "#!/bin/bash"))
		assertEquals(SyntaxLanguage.PYTHON, SyntaxHighlighter.languageFor("script", "#!/usr/bin/env python3"))
		assertEquals(SyntaxLanguage.JS, SyntaxHighlighter.languageFor("task", "#!/usr/bin/env node"))
		assertEquals(SyntaxLanguage.NONE, SyntaxHighlighter.languageFor("script", "#!/usr/bin/fish"))
		assertEquals(SyntaxLanguage.NONE, SyntaxHighlighter.languageFor("script", "no shebang here"))
	}

	@Test
	fun plainTextAsksForNoSpansAndTheFileNameFormAgreesWithTheLanguageForm() {
		assertEquals(emptyList<HighlightSpan>(), SyntaxHighlighter.highlight("anything at all", SyntaxLanguage.NONE))
		val kotlin = "fun main() = println(1)"
		assertEquals(
			SyntaxHighlighter.highlight(kotlin, SyntaxLanguage.KOTLIN),
			SyntaxHighlighter.highlight(kotlin, "Main.kt"),
		)
	}

	// ---------------------------------------------------------------- code languages

	@Test
	fun kotlinKeywordsStringsAndCommentsLandOnTheirExactOffsets() {
		// The raw-offset form, because the offset semantics are the contract: start inclusive, end exclusive.
		val text = "fun main() { println(\"hi\") } // done"
		assertEquals(
			listOf(
				HighlightSpan(0, 3, SyntaxKind.KEYWORD),
				HighlightSpan(21, 25, SyntaxKind.STRING),
				HighlightSpan(29, 36, SyntaxKind.COMMENT),
			),
			SyntaxHighlighter.highlight(text, SyntaxLanguage.KOTLIN),
		)
	}

	@Test
	fun anUnterminatedStringEndsAtTheLineEnd() {
		// One missing quote must not tint the rest of the file: the string ends where its line ends.
		assertTokens(
			"val s = \"oops",
			SyntaxLanguage.KOTLIN,
			listOf("val" to SyntaxKind.KEYWORD, "\"oops" to SyntaxKind.STRING),
		)
	}

	@Test
	fun blockCommentsNestInKotlin() {
		assertTokens("/* a /* b */ c */ x", SyntaxLanguage.KOTLIN, listOf("/* a /* b */ c */" to SyntaxKind.COMMENT))
	}

	@Test
	fun keywordMatchingRespectsWordBoundaries() {
		// `in` is a keyword; `information` and `printf` are not made of it.
		assertTokens("in formation printf", SyntaxLanguage.KOTLIN, listOf("in" to SyntaxKind.KEYWORD))
	}

	@Test
	fun hexAndFloatNumbersAreOneSpanEach() {
		assertTokens(
			"val x = 0xFF + 1.5e3",
			SyntaxLanguage.KOTLIN,
			listOf("val" to SyntaxKind.KEYWORD, "0xFF" to SyntaxKind.NUMBER, "1.5e3" to SyntaxKind.NUMBER),
		)
	}

	@Test
	fun annotationsRideTheirDottedPaths() {
		assertTokens("@org.junit.Test", SyntaxLanguage.KOTLIN, listOf("@org.junit.Test" to SyntaxKind.ANNOTATION))
	}

	@Test
	fun aLineCommentBeatsAnythingThatLooksLikeAStringInsideIt() {
		assertTokens("// \"not a string", SyntaxLanguage.KOTLIN, listOf("// \"not a string" to SyntaxKind.COMMENT))
	}

	@Test
	fun pythonStringPrefixesBelongToTheLiteral() {
		assertTokens(
			"def f():\n    return f\"hi {x}\"\n# c\ns = r'raw'",
			SyntaxLanguage.PYTHON,
			listOf(
				"def" to SyntaxKind.KEYWORD,
				"return" to SyntaxKind.KEYWORD,
				"f\"hi {x}\"" to SyntaxKind.STRING,
				"# c" to SyntaxKind.COMMENT,
				"r'raw'" to SyntaxKind.STRING,
			),
		)
	}

	@Test
	fun shellBackticksAndDollarVariablesAreColoured() {
		assertTokens(
			"#!/bin/sh\n# c\necho \"x\" \$HOME `date`",
			SyntaxLanguage.SHELL,
			listOf(
				"#!/bin/sh" to SyntaxKind.ANNOTATION,
				"# c" to SyntaxKind.COMMENT,
				"\"x\"" to SyntaxKind.STRING,
				"\$HOME" to SyntaxKind.ANNOTATION,
				"`date`" to SyntaxKind.STRING,
			),
		)
	}

	// ---------------------------------------------------------------- structured formats

	@Test
	fun jsonKeysAreKeywordsAndValuesAreStrings() {
		assertTokens(
			"{\"a\": 1, \"b\": true, \"c\": null, \"d\": [1, 2]}",
			SyntaxLanguage.JSON,
			listOf(
				"\"a\"" to SyntaxKind.KEYWORD,
				"1" to SyntaxKind.NUMBER,
				"\"b\"" to SyntaxKind.KEYWORD,
				"true" to SyntaxKind.KEYWORD,
				"\"c\"" to SyntaxKind.KEYWORD,
				"null" to SyntaxKind.KEYWORD,
				"\"d\"" to SyntaxKind.KEYWORD,
				"1" to SyntaxKind.NUMBER,
				"2" to SyntaxKind.NUMBER,
			),
		)
	}

	@Test
	fun jsonStringValuesStayStrings() {
		assertTokens(
			"{\"a\": \"v\"}",
			SyntaxLanguage.JSON,
			listOf("\"a\"" to SyntaxKind.KEYWORD, "\"v\"" to SyntaxKind.STRING),
		)
	}

	@Test
	fun yamlKeysCommentsNumbersAndBooleans() {
		assertTokens(
			"# top\nname: value\nport: 8080\nflag: true\n",
			SyntaxLanguage.YAML,
			listOf(
				"# top" to SyntaxKind.COMMENT,
				"name" to SyntaxKind.KEYWORD,
				"port" to SyntaxKind.KEYWORD,
				"8080" to SyntaxKind.NUMBER,
				"flag" to SyntaxKind.KEYWORD,
				"true" to SyntaxKind.KEYWORD,
			),
		)
	}

	@Test
	fun aTrailingYamlCommentIsFoundPastItsValue() {
		assertTokens(
			"name: value   # comment",
			SyntaxLanguage.YAML,
			listOf("name" to SyntaxKind.KEYWORD, "# comment" to SyntaxKind.COMMENT),
		)
	}

	@Test
	fun yamlBlockScalarsSwallowTheirIndentedLines() {
		assertTokens(
			"script: |\n  line one\n  line two\nafter: x",
			SyntaxLanguage.YAML,
			listOf(
				"script" to SyntaxKind.KEYWORD,
				"|" to SyntaxKind.ANNOTATION,
				"  line one" to SyntaxKind.STRING,
				"  line two" to SyntaxKind.STRING,
				"after" to SyntaxKind.KEYWORD,
			),
		)
	}

	@Test
	fun yamlQuotesOnlyOpenAtTokenStarts() {
		// `don't` keeps its apostrophe as prose; a real quoted string still colours.
		assertTokens(
			"msg: don't panic\nq: \"hello\"",
			SyntaxLanguage.YAML,
			listOf("msg" to SyntaxKind.KEYWORD, "q" to SyntaxKind.KEYWORD, "\"hello\"" to SyntaxKind.STRING),
		)
	}

	@Test
	fun yamlAnchorsAliasesTagsAndListDashes() {
		assertTokens(
			"- &anchor val\nkey: *anchor  # use",
			SyntaxLanguage.YAML,
			listOf(
				"-" to SyntaxKind.KEYWORD,
				"&anchor" to SyntaxKind.ANNOTATION,
				"key" to SyntaxKind.KEYWORD,
				"*anchor" to SyntaxKind.ANNOTATION,
				"# use" to SyntaxKind.COMMENT,
			),
		)
	}

	@Test
	fun tomlSectionsKeysDatesAndStrings() {
		assertTokens(
			"[server]\nport = 8080\nwhen = 1979-05-27\ntitle = \"x # y\"\nflag = true\n# tail",
			SyntaxLanguage.TOML,
			listOf(
				"[server]" to SyntaxKind.ANNOTATION,
				"port" to SyntaxKind.KEYWORD,
				"8080" to SyntaxKind.NUMBER,
				"when" to SyntaxKind.KEYWORD,
				"1979-05-27" to SyntaxKind.NUMBER,
				"title" to SyntaxKind.KEYWORD,
				"\"x # y\"" to SyntaxKind.STRING,
				"flag" to SyntaxKind.KEYWORD,
				"true" to SyntaxKind.KEYWORD,
				"# tail" to SyntaxKind.COMMENT,
			),
		)
	}

	@Test
	fun tomlDateTimeWithZoneIsOneSpan() {
		assertTokens(
			"when = 1979-05-27T07:32:00Z",
			SyntaxLanguage.TOML,
			listOf("when" to SyntaxKind.KEYWORD, "1979-05-27T07:32:00Z" to SyntaxKind.NUMBER),
		)
	}

	@Test
	fun iniCommentsSectionsKeysAndQuotedValues() {
		assertTokens(
			"; top\n[sec]\nkey = val # note\nq = \"s\"; c\nport=8080",
			SyntaxLanguage.INI,
			listOf(
				"; top" to SyntaxKind.COMMENT,
				"[sec]" to SyntaxKind.ANNOTATION,
				"key" to SyntaxKind.KEYWORD,
				"# note" to SyntaxKind.COMMENT,
				"q" to SyntaxKind.KEYWORD,
				"\"s\"" to SyntaxKind.STRING,
				"; c" to SyntaxKind.COMMENT,
				"port" to SyntaxKind.KEYWORD,
				"8080" to SyntaxKind.NUMBER,
			),
		)
	}

	// ---------------------------------------------------------------- markup and CSS

	@Test
	fun markupTagsAttributesAndValues() {
		assertTokens(
			"<a href=\"x\" class=big>text</a>",
			SyntaxLanguage.XML,
			listOf(
				"a" to SyntaxKind.KEYWORD,
				"href" to SyntaxKind.ANNOTATION,
				"\"x\"" to SyntaxKind.STRING,
				"class" to SyntaxKind.ANNOTATION,
				"big" to SyntaxKind.STRING,
				"a" to SyntaxKind.KEYWORD,
			),
		)
	}

	@Test
	fun markupCommentsDoctypeAndCdata() {
		assertTokens(
			"<!DOCTYPE html>\n<?xml version=\"1.0\"?>\n<![CDATA[x]]>",
			SyntaxLanguage.XML,
			listOf(
				"<!DOCTYPE html>" to SyntaxKind.ANNOTATION,
				"<?xml version=\"1.0\"?>" to SyntaxKind.ANNOTATION,
				"<![CDATA[x]]>" to SyntaxKind.STRING,
			),
		)
	}

	@Test
	fun aLoneAngleBracketIsNotATag() {
		// `a < b` in a script block is prose: a `<` not followed by a name must colour nothing.
		assertTokens("if a < b then x >= y", SyntaxLanguage.HTML, emptyList())
	}

	@Test
	fun markupAttributeSpacingAndUnquotedValuesTerminate() {
		// The regression this pins: `data-x = "1"` (spaces around the equals) once spun forever in the
		// attribute scanner. Whatever the spacing, the scan must finish.
		assertTokens(
			"<div class=big data-x = \"1\">",
			SyntaxLanguage.HTML,
			listOf(
				"div" to SyntaxKind.KEYWORD,
				"class" to SyntaxKind.ANNOTATION,
				"big" to SyntaxKind.STRING,
				"data-x" to SyntaxKind.ANNOTATION,
				"\"1\"" to SyntaxKind.STRING,
			),
		)
	}

	@Test
	fun cssSelectorsPropertiesAndColors() {
		assertTokens(
			".a:hover { color: #ff0000; width: calc(100% - 2px) !important }",
			SyntaxLanguage.CSS,
			listOf(
				".a" to SyntaxKind.ANNOTATION,
				":hover" to SyntaxKind.KEYWORD,
				"color" to SyntaxKind.KEYWORD,
				"#ff0000" to SyntaxKind.NUMBER,
				"width" to SyntaxKind.KEYWORD,
				"calc" to SyntaxKind.KEYWORD,
				"100" to SyntaxKind.NUMBER,
				"2" to SyntaxKind.NUMBER,
				"!important" to SyntaxKind.ANNOTATION,
			),
		)
	}

	@Test
	fun cssInsideAtMediaBlocksKeepsSelectorsOutOfPropertyColour() {
		// The regression this pins: a selector inside `@media` must not read as a property, and its pseudo
		// must still colour. The block-kind stack is what tells the two contexts apart.
		assertTokens(
			"@media screen { a:hover { top: 1px } }",
			SyntaxLanguage.CSS,
			listOf(
				"@media" to SyntaxKind.ANNOTATION,
				":hover" to SyntaxKind.KEYWORD,
				"top" to SyntaxKind.KEYWORD,
				"1" to SyntaxKind.NUMBER,
			),
		)
	}

	@Test
	fun cssCustomPropertiesAndVendorPrefixesAreOneToken() {
		assertTokens(
			":root { --brand: #abc; -webkit-transform: scaleX(-1) }",
			SyntaxLanguage.CSS,
			listOf(
				":root" to SyntaxKind.KEYWORD,
				"--brand" to SyntaxKind.ANNOTATION,
				"#abc" to SyntaxKind.NUMBER,
				"-webkit-transform" to SyntaxKind.KEYWORD,
				"scaleX" to SyntaxKind.KEYWORD,
				"-1" to SyntaxKind.NUMBER,
			),
		)
	}

	@Test
	fun cssUrlParenthesesProtectTheirContents() {
		// `https:` inside url(...) must not read as a property, and the `.png` inside it is not a class.
		val spans = tokens("a { background: url(https://x/y.png) }", SyntaxLanguage.CSS)
		assertEquals(listOf("background" to SyntaxKind.KEYWORD, "url" to SyntaxKind.KEYWORD), spans)
	}

	@Test
	fun cssFontFaceBlocksHoldDeclarations() {
		assertTokens(
			"@font-face { font-family: \"X\" }",
			SyntaxLanguage.CSS,
			listOf(
				"@font-face" to SyntaxKind.ANNOTATION,
				"font-family" to SyntaxKind.KEYWORD,
				"\"X\"" to SyntaxKind.STRING,
			),
		)
	}

	// ---------------------------------------------------------------- Dockerfile and Makefile

	@Test
	fun dockerfileInstructionsVariablesAndComments() {
		assertTokens(
			"# c\nFROM alpine AS base\nRUN echo \$HOME \${X}\nCOPY --from=builder /app /app",
			SyntaxLanguage.DOCKERFILE,
			listOf(
				"# c" to SyntaxKind.COMMENT,
				"FROM" to SyntaxKind.KEYWORD,
				"AS" to SyntaxKind.KEYWORD,
				"RUN" to SyntaxKind.KEYWORD,
				"\$HOME" to SyntaxKind.ANNOTATION,
				"\${X}" to SyntaxKind.ANNOTATION,
				"COPY" to SyntaxKind.KEYWORD,
			),
		)
	}

	@Test
	fun makefileTargetsRecipesAssignmentsAndDirectives() {
		assertTokens(
			"# c\nall: build\n\nbuild:\n\techo \"hi\"\n\nCC = gcc\n.PHONY: all\nifeq (\$(X),1)\nendif\ndefine M\nendef",
			SyntaxLanguage.MAKEFILE,
			listOf(
				"# c" to SyntaxKind.COMMENT,
				"all" to SyntaxKind.KEYWORD,
				"build" to SyntaxKind.KEYWORD,
				"\"hi\"" to SyntaxKind.STRING,
				"CC" to SyntaxKind.ANNOTATION,
				".PHONY" to SyntaxKind.ANNOTATION,
				"ifeq" to SyntaxKind.KEYWORD,
				"\$(X)" to SyntaxKind.ANNOTATION,
				"endif" to SyntaxKind.KEYWORD,
				"define" to SyntaxKind.KEYWORD,
				"endef" to SyntaxKind.KEYWORD,
			),
		)
	}

	@Test
	fun makefileDefineBlocksAreVerbatim() {
		// Inside define…endef nothing is a target or an assignment; only strings, variables, and comments are.
		assertTokens(
			"define M\nx: y = z\nendef\nreal: target",
			SyntaxLanguage.MAKEFILE,
			listOf(
				"define" to SyntaxKind.KEYWORD,
				"endef" to SyntaxKind.KEYWORD,
				"real" to SyntaxKind.KEYWORD,
			),
		)
	}

	// ---------------------------------------------------------------- markdown

	@Test
	fun markdownHeadingsFencesBulletsAndLinks() {
		assertTokens(
			"# Title\n\ntext `code` [link](https://x)\n- bullet\n\n```kotlin\nval x = 1\n```\n---\n> quote",
			SyntaxLanguage.MARKDOWN,
			listOf(
				"# Title" to SyntaxKind.HEADING,
				"code" to SyntaxKind.STRING,
				"https://x" to SyntaxKind.ANNOTATION,
				"-" to SyntaxKind.KEYWORD,
				"```kotlin" to SyntaxKind.STRING,
				"val x = 1" to SyntaxKind.STRING,
				"```" to SyntaxKind.STRING,
				"---" to SyntaxKind.COMMENT,
				">" to SyntaxKind.COMMENT,
			),
		)
	}

	// ---------------------------------------------------------------- invariants and scale

	@Test
	fun everyLanguageSurvivesTheSameGarbage() {
		val garbage = "<&\"\\/*{}[]()#;:=|>@\$!%`'\"~^ \t\n\u0000\u0001"
		for (language in SyntaxLanguage.values()) {
			assertInvariant(garbage, language)
		}
	}

	@Test
	fun theWholeCorpusKeepsTheSpanInvariant() {
		val samples =
			listOf(
				"fun main() { println(\"hi\") } // done\n/* doc */\n@Anno\nval x = 0xFF" to SyntaxLanguage.KOTLIN,
				"{\"a\": [1, 2.5, true, null], \"b\": {}}" to SyntaxLanguage.JSON,
				"# c\n- a\nkey: |\n  text\nq: 'x' &anch !tag" to SyntaxLanguage.YAML,
				"[t]\nk = 1979-05-27\ns = \"\"\"tri\"\"\"" to SyntaxLanguage.TOML,
				"; c\n[s]\nk = v ; note\nq = 's'" to SyntaxLanguage.INI,
				"<a href='x'><![CDATA[c]]></a><!-- d -->" to SyntaxLanguage.XML,
				"@media { a { color: red } } .c#d { x: y !important }" to SyntaxLanguage.CSS,
				"FROM x AS y\nRUN echo \$V" to SyntaxLanguage.DOCKERFILE,
				"all:\n\techo \$(HOME)\nX = 1" to SyntaxLanguage.MAKEFILE,
				"# h\n- b\n`code`\n```fence```" to SyntaxLanguage.MARKDOWN,
				"" to SyntaxLanguage.KOTLIN,
				"\n\n\n" to SyntaxLanguage.CSS,
				"\"\"\"\"\"" to SyntaxLanguage.KOTLIN,
				"/*" to SyntaxLanguage.KOTLIN,
				"//" to SyntaxLanguage.SHELL,
				"\"unterminated" to SyntaxLanguage.JSON,
				"key: |" to SyntaxLanguage.YAML,
				"[unclosed" to SyntaxLanguage.TOML,
				"[section" to SyntaxLanguage.INI,
				"<tag attr=\"unclosed" to SyntaxLanguage.XML,
				"<" to SyntaxLanguage.HTML,
				"<<<>>>" to SyntaxLanguage.HTML,
				"{{{" to SyntaxLanguage.CSS,
				"}}}" to SyntaxLanguage.CSS,
				"a {" to SyntaxLanguage.CSS,
				"@" to SyntaxLanguage.CSS,
				"$" to SyntaxLanguage.CSS,
				"--" to SyntaxLanguage.CSS,
				"." to SyntaxLanguage.CSS,
				"-" to SyntaxLanguage.CSS,
				"FROM" to SyntaxLanguage.DOCKERFILE,
				"\t" to SyntaxLanguage.MAKEFILE,
				"define x" to SyntaxLanguage.MAKEFILE,
				"\$(unclosed" to SyntaxLanguage.MAKEFILE,
				"#" to SyntaxLanguage.MARKDOWN,
				"```" to SyntaxLanguage.MARKDOWN,
				"`unclosed" to SyntaxLanguage.MARKDOWN,
				"[" to SyntaxLanguage.MARKDOWN,
				"[link](unclosed" to SyntaxLanguage.MARKDOWN,
			)
		for ((text, language) in samples) {
			assertInvariant(text, language)
		}
	}

	@Test(timeout = 30_000)
	fun aLargeFileStillHighlightsQuickly() {
		// The hang guard: hundreds of kilobytes through the character scanners and the regex-driven ones.
		// Nothing here may take more than a moment, and every span must stay legal at that size.
		val kotlin = "fun computeThing(alpha: Int, beta: String = \"x\"): Int { // comment\n".repeat(6000)
		val yaml = "key-with-some-length: value number 42 # comment\n".repeat(6000)
		val css = ".selector-name { property-name: calc(1px + 2px); color: #aabbcc; }".repeat(5000)
		val markdown = "# Heading line\n\nSome prose with `code` and [link](https://example.com/x).\n\n".repeat(4000)
		val samples =
			listOf(
				kotlin to SyntaxLanguage.KOTLIN,
				yaml to SyntaxLanguage.YAML,
				css to SyntaxLanguage.CSS,
				markdown to SyntaxLanguage.MARKDOWN,
			)
		for ((text, language) in samples) {
			assertInvariant(text, language)
			assertTrue("no spans in a $language sample that has plenty", SyntaxHighlighter.highlight(text, language).isNotEmpty())
		}
	}

}
