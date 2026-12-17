import java.io.File

plugins {
	id("com.android.application")
	id("org.jetbrains.kotlin.android")
}

/**
 * The two artifacts the APK carries are built by bun above, not by gradle:
 *
 * - `../host/dist/cline-host.cjs`  — `bun esbuild.mjs` in android/host
 * - `../apps/vscode/webview-ui/build` — the reused webview, built with `PLATFORM=standalone`
 *
 * They are staged into `build/generated/assets`, an assets source root next to `src/main/assets`
 * (which holds the committed `host/boot.js`). Staging must never target `src/main/assets`: `Sync`
 * deletes anything in its destination that is not part of its input, and pointing it there erased
 * boot.js while the bundle sat beside it.
 */
val hostBundle = rootProject.file("host/dist/cline-host.cjs")
val hostSrcDir = rootProject.file("host/src")
val hostBuildScript = rootProject.file("host/esbuild.mjs")
/** Slack for the staleness check below: a bundle written in the same second as its sources is not stale. */
val hostBundleSlackMs = 2_000L
val webviewBuild = rootProject.file("../apps/vscode/webview-ui/build")
val generatedAssets = layout.buildDirectory.dir("generated/assets")

val stageHostBundle by tasks.registering(Sync::class) {
	// `cline-core.cjs` is optional: it exists only when @cline/core was linked and bundled
	// (android/host/esbuild.mjs). Without it the app boots with no agent, so it must not be required here.
	from(rootProject.file("host/dist")) {
		include("cline-host.cjs")
		include("cline-core.cjs")
	}
	into(generatedAssets.map { it.dir("host") })
	// The sources are inputs so this task is never UP-TO-DATE while they are newer than the bundle: without
	// them the freshness check below would be skipped exactly when it has news, and a stale bundle would be
	// staged anyway.
	inputs.dir(hostSrcDir)
	inputs.file(hostBuildScript)
	doFirst {
		if (!hostBundle.isFile) {
			throw GradleException(
				"Missing $hostBundle. Build it first: cd android/host && bun install && bun esbuild.mjs",
			)
		}
		// Staleness, not just existence. Nothing in this build produces the bundle — `bun esbuild.mjs` does,
		// and CI runs `build-assets.sh` before gradle — so `assembleDebug` packages whatever is on disk and an
		// old file ships without a word. That is how a pre-migration bundle, still carrying the removed Termux
		// channel, once ended up inside a debug APK and passed every check that looked at the Kotlin side.
		val newestSource = buildList {
			if (hostSrcDir.isDirectory) {
				addAll(hostSrcDir.walkTopDown().filter { it.isFile && !it.absolutePath.contains("/node_modules/") })
			}
			if (hostBuildScript.isFile) add(hostBuildScript)
		}.maxOfOrNull { it.lastModified() }
		if (newestSource != null && newestSource > hostBundle.lastModified() + hostBundleSlackMs) {
			throw GradleException(
				"$hostBundle is older than the newest file under host/src, and this build does not rebuild it: " +
					"the stale bundle would be packaged into the APK exactly as it stands. Rebuild it with " +
					"`cd android/host && bun esbuild.mjs` (or ./build-assets.sh), then run this again.",
			)
		}
	}
}

val stageWebview by tasks.registering(Sync::class) {
	from(webviewBuild)
	include("**")
	into(generatedAssets.map { it.dir("webview") })
	doFirst {
		if (!File(webviewBuild, "index.html").isFile) {
			throw GradleException(
				"Missing $webviewBuild/index.html. Build the webview first: " +
					"cd apps/vscode && bun run build:webview",
			)
		}
		// Platform, not just presence. `vite.config.ts` defaults PLATFORM to vscode, and the reused
		// webview picks its host bridge from the compile-time `__PLATFORM__`: a vscode-flavoured
		// bundle posts through acquireVsCodeApi(), which this host never injects, so the page comes
		// up, never speaks to the Kotlin half, and the app sits stuck after the workspace chooser.
		// The constant survives minification next to its log line, so check it here instead of
		// trusting whichever command last built the bundle.
		val bundle = File(webviewBuild, "assets/index.js")
		if (bundle.isFile) {
			val text = bundle.readText()
			val marker = text.indexOf("Build platform:")
			val standaloneAt = if (marker >= 0) text.indexOf("\"standalone\"", marker) else -1
			if (marker < 0 || standaloneAt < 0 || standaloneAt > marker + 64) {
				throw GradleException(
					"$bundle was not built with PLATFORM=standalone, and this APK would hang after the " +
						"workspace chooser: the page would post through the vscode bridge this host never " +
						"injects. Rebuild it with `cd apps/vscode/webview-ui && PLATFORM=standalone bun run " +
						"build` (or ./build-assets.sh), then run this again.",
				)
			}
		}
	}
}

/**
 * The version metadata the About page shows, baked at build time: the extension version — the same
 * number VS Code's About page shows, because both read `apps/vscode/package.json` (the extension
 * imports it in `src/registry.ts`) — and the Android release tag (`git describe --tags --always
 * --dirty`: the exact tag when HEAD is tagged, `tag-N-g<sha>[-dirty]` otherwise. `--abbrev=0`
 * alone silently returns the *previous* tag once HEAD has moved past it — how 17-dec-26-89 shipped
 * an APK whose About page read 17-dec-26-88). Written as an asset beside the staged bundles
 * rather than a BuildConfig field: the
 * app has deliberately avoided generated classes for build metadata so far (see
 * `MainActivity.versionName`), and `generatedAssets` is already the assets root for build output.
 */
val buildInfoFile = generatedAssets.map { it.file("build-info.json") }
val extensionPackageJson = rootProject.file("../apps/vscode/package.json")
val repoRootDir = rootProject.projectDir.parentFile

val writeBuildInfo by tasks.registering {
	description = "Writes build-info.json (extension version + Android release tag) into the staged assets."
	// The tag comes from git, which no declared input can represent, so this always runs: the file
	// is tiny, and an up-to-date shortcut would freeze the tag of whichever build first wrote it.
	outputs.upToDateWhen { false }
	outputs.file(buildInfoFile)
	doLast {
		val packageText = if (extensionPackageJson.isFile) extensionPackageJson.readText() else ""
		// Exactly one `"version"` key exists in a package.json's own fields; a dependency entry's
		// key is the dependency's name, never `version`.
		val extensionVersion = Regex("\"version\"\\s*:\\s*\"([^\"]+)\"").find(packageText)?.groupValues?.get(1) ?: ""
		val releaseTag = runCatching {
			val git = ProcessBuilder("git", "describe", "--tags", "--always", "--dirty")
				.directory(repoRootDir)
				.redirectErrorStream(true)
				.start()
			val output = git.inputStream.bufferedReader().readText().trim()
			if (git.waitFor() == 0) output else ""
		}.getOrDefault("")
		fun jsonEscape(value: String): String = value.replace("\\", "\\\\").replace("\"", "\\\"")
		val target = buildInfoFile.get().asFile
		target.parentFile?.mkdirs()
		target.writeText("""{"extensionVersion":"${jsonEscape(extensionVersion)}","androidReleaseTag":"${jsonEscape(releaseTag)}"}""")
	}
}

tasks.named("preBuild") {
	dependsOn(stageHostBundle, stageWebview, writeBuildInfo)
}

android {
	namespace = "ai.cline.host"
	// 34, not 35: the SDK installed here ships platforms/android-34 and has no cmdline-tools to
	// fetch another, so asking for 35 makes AGP fail before it compiles anything. Raise this once
	// android-35 is actually installed.
	compileSdk = 34

	defaultConfig {
		applicationId = "ai.cline.host"
		minSdk = 26
		targetSdk = 34
		versionCode = 1
		versionName = "0.1.0"
		// Javet only ships libjavet-node-android*.so for arm64-v8a and x86_64 (its armeabi-v7a/x86
		// dirs are empty), and each copy is ~120 MB, so packaging any other ABI is pure weight.
		// `-PclineAbi=x86_64` narrows it to one ABI; an emulator's /data often cannot hold two.
		val abi = providers.gradleProperty("clineAbi").orNull
		ndk {
			if (abi != null) {
				abiFilters += abi
			} else {
				abiFilters += listOf("arm64-v8a", "x86_64")
			}
		}
	}

	buildTypes {
		getByName("release") {
			isMinifyEnabled = false
		}
	}

	compileOptions {
		sourceCompatibility = JavaVersion.VERSION_17
		targetCompatibility = JavaVersion.VERSION_17
	}

	kotlinOptions {
		jvmTarget = "17"
	}

	buildFeatures {
		viewBinding = false
	}

	/**
	 * Plain JVM unit tests (`src/test/java`), which is where the loopback pipe server is covered.
	 *
	 * `returnDefaultValues` because the classes under test still call `android.util.Log`, and the stub android.jar would
	 * otherwise throw "not mocked" on every log line. That is safe for logging and *not* safe for codecs — which is why
	 * `McpPipeServer` uses `java.util.Base64` rather than `android.util.Base64`, whose stub answers null.
	 */
	testOptions {
		unitTests.isReturnDefaultValues = true
	}

	sourceSets {
		getByName("main") {
			// Where the bun-built bundle and webview are staged (see stageHostBundle / stageWebview).
			// `src/main/assets` stays reserved for files that are committed, because a Sync task must
			// never have committed sources inside its destination.
			assets.srcDir(generatedAssets)
		}
	}

	packaging {
		resources {
			/**
			 * jsch and BouncyCastle both ship `META-INF/versions/9/OSGI-INF/MANIFEST.MF`, and AGP fails the merge
			 * rather than pick one. Dropping the whole `META-INF` tree is also what BouncyCastle wants on Android: its
			 * jar signatures (`*.SF`, `*.RSA`) do not survive being repackaged into an APK, and nothing here resolves
			 * a provider through `META-INF/services` — [NativeSsh] installs it with `Security.addProvider`.
			 */
			excludes += setOf("META-INF/**", "META-INF/*", "LICENSE*", "license*")
		}
		jniLibs {
			// Javet's single ~120 MB libjavet-node-android.v.<ver>.so stays compressed in the APK and
			// is loaded from it; Android 15+ 16 KB page sizes require uncompressed libs, so legacy
			// (deflated, extract-on-install) packaging must stay off.
			useLegacyPackaging = false
		}
	}
}

dependencies {
	// The Node-enabled Javet runtime. `javet-node-android` is the artifact that actually embeds
	// Node (plain `javet-android` is V8 only and cannot run ClineCore). 6.0.3 is the version whose
	// AAR this project was compiled and run against; its classes.jar is what the callback/executor
	// signatures in ClineHostEngine were checked against with javap.
	implementation("com.caoccao.javet:javet-node-android:6.0.3")

	implementation("androidx.core:core-ktx:1.13.1")
	implementation("androidx.appcompat:appcompat:1.7.0")
	// WebViewAssetLoader (serve the webview over https:// so ES modules load) and
	// addDocumentStartJavaScript / addWebMessageHandler for the injected bridge.
	implementation("androidx.webkit:webkit:1.12.1")
	/**
	 * The swipeable pages around the chat: the file manager and the file viewer live beside the WebView in one
	 * [androidx.viewpager2.widget.ViewPager2], so a horizontal swipe moves between them. ViewPager2 rather than a
	 * hand-rolled gesture layer because the first page is a WebView — a RecyclerView-based pager is the one that
	 * settles the tug-of-war over a horizontal drag against a view that scrolls vertically, and keeps the offscreen
	 * pages attached (`offscreenPageLimit = 1` in MainActivity) so the chat keeps receiving frames while files are
	 * being browsed.
	 */
	implementation("androidx.viewpager2:viewpager2:1.1.0")

	/**
	 * The built-in SSH client, so a remote workspace needs nothing installed on this phone.
	 *
	 * `com.github.mwiede:jsch` is the maintained JSch fork: it speaks rsa-sha2-256/512, which OpenSSH 8.8+
	 * requires now that plain `ssh-rsa` is off by default — the original `com.jcraft:jsch` cannot connect to a
	 * current sshd at all. It carries no dependencies of its own.
	 *
	 * BouncyCastle is not optional here. JSch is a multi-release jar, and Android runs the Java 8 base classes,
	 * so without BC there is no `curve25519-sha256` key exchange and no `ssh-ed25519` host key — which fails on
	 * any server that ships only an ed25519 host key (common on minimal images). BC is what makes the first
	 * connection to a modern box work instead of a confusing "rejecting unknown key type".
	 */
	implementation("com.github.mwiede:jsch:2.28.8")
	implementation("org.bouncycastle:bcprov-jdk18on:1.87")

	/**
	 * Tarball extraction for the in-app distro store ([DistroStore]): curated rootfs archives are
	 * `.tar.gz`, and the Docker-OCI puller behind [DistroSearchModel] will need the same tar
	 * reader for image layers. The gzip/tar paths used here are pure Java with no transitive
	 * dependencies; XZ support (if a curated source ever needs it) would add `org.tukaani:xz`.
	 */
	implementation("org.apache.commons:commons-compress:1.26.1")

	/**
	 * Unit tests for the loopback pipe server (`McpPipeServerTest`).
	 *
	 * `org.json` is here because `McpPipeServer` builds its `{port, token}` answer with `JSONObject`, and the copy in the
	 * test android.jar is a stub whose `put` returns null. The real artifact is 30 KB and never ships: this is
	 * `testImplementation`, and Android provides `org.json` at runtime.
	 */
	testImplementation("junit:junit:4.13.2")
	testImplementation("org.json:json:20240303")
}
