// Top-level file: the app module declares its own plugin version. Nothing is shared with the
// TypeScript workspace above (android/host is built with bun, not gradle).
plugins {
	id("com.android.application") version "8.7.2" apply false
	id("org.jetbrains.kotlin.android") version "2.0.21" apply false
}
