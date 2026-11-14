import java.io.File

plugins {
	id("com.android.application")
	id("org.jetbrains.kotlin.android")
}

/**
 * The two artifacts the APK carries are built by bun above, not by gradle:
 *
 * - `../host/dist/cline-host.cjs`  — `bun esbuild.mjs` in android/host
 * - `../../apps/vscode/webview-ui/build` — the reused webview, built with `--platform standalone`
 *
 * They are staged into assets rather than referenced in place so that a stale build is impossible:
 * `sync` deletes what disappeared, and `preBuild` depends on both. Run `android/build-assets.sh`
 * first (it builds both with bun); assembleDebug fails loudly if an input is missing instead of
 * shipping an empty shell.
 */
val hostBundle = rootProject.file("host/dist/cline-host.cjs")
val webviewBuild = rootProject.file("../../apps/vscode/webview-ui/build")

val stageHostBundle by tasks.registering(Sync::class) {
	from(hostBundle)
	into(layout.projectDirectory.dir("src/main/assets/host"))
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
	into(layout.projectDirectory.dir("src/main/assets/webview"))
	include("**")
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
	compileSdk = 35

	defaultConfig {
		applicationId = "ai.cline.host"
		minSdk = 26
		targetSdk = 35
		versionCode = 1
		versionName = "0.1.0"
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

	packaging {
		jniLibs {
			// Javet ships libjavet_node*.so; loading it from the APK without extraction keeps the
			// install small, and 16 KB page sizes (Android 15+) require uncompressed libs.
			useLegacyPackaging = false
			excludes += setOf("**/lib/arm64-v8a/libjavet_v8*.so")
		}
	}
}

dependencies {
	// The Node-enabled Javet runtime. `javet-node-android` is the artifact that actually embeds
	// Node (plain `javet-android` is V8 only and cannot run ClineCore); 4.1.1 is the newest upload
	// of that artifact on Maven Central as of this writing.
	implementation("com.caoccao.javet:javet-node-android:4.1.1")

	implementation("androidx.core:core-ktx:1.13.1")
	implementation("androidx.appcompat:appcompat:1.7.0")
	// WebViewAssetLoader (serve the webview over https:// so ES modules load) and
	// addDocumentStartJavaScript / addWebMessageHandler for the injected bridge.
	implementation("androidx.webkit:webkit:1.12.1")
}
