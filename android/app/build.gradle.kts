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
	doFirst {
		if (!hostBundle.isFile) {
			throw GradleException(
				"Missing $hostBundle. Build it first: cd android/host && bun install && bun esbuild.mjs",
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
	}
}

tasks.named("preBuild") {
	dependsOn(stageHostBundle, stageWebview)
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

	sourceSets {
		getByName("main") {
			// Where the bun-built bundle and webview are staged (see stageHostBundle / stageWebview).
			// `src/main/assets` stays reserved for files that are committed, because a Sync task must
			// never have committed sources inside its destination.
			assets.srcDir(generatedAssets)
		}
	}

	packaging {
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
}
