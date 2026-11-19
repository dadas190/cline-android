#!/bin/sh
# Build the `com.termux` too-old fixture. See README.md for what state it reproduces and why it must not go on a real phone.
#
# Windows-first because that is where the Android work happens here (Gradle runs on the host, the emulator too). The tools
# are plain SDK binaries, so dropping the .exe/.bat suffixes and the `cmd //c` wrapper is all a POSIX machine needs.
set -e
cd "$(dirname "$0")"

SDK="${ANDROID_HOME:-$HOME/AppData/Local/Android/Sdk}"
BT="$SDK/build-tools/34.0.0"
PLATFORM="$SDK/platforms/android-34/android.jar"
KEYSTORE="${KEYSTORE:-$HOME/.android/debug.keystore}"

[ -f "$PLATFORM" ] || { echo "no platform jar at $PLATFORM (set ANDROID_HOME)"; exit 1; }
[ -f "$KEYSTORE" ] || { echo "no debug keystore at $KEYSTORE — open Android Studio once, or: keytool -genkeypair -keystore \"$KEYSTORE\" -alias androiddebugkey -storepass android -keypass android -dname CN=Android -keyalg RSA -validity 10950"; exit 1; }

# targetSdk 28: old enough to read as a stale build, new enough that Android 14+ still installs it (it refuses < 23).
"$BT/aapt2.exe" link -I "$PLATFORM" \
	--manifest AndroidManifest.xml \
	--min-sdk-version 24 \
	--target-sdk-version 28 \
	--version-code 65 \
	--version-name 0.65-play \
	-o base.apk

"$BT/zipalign.exe" -f 4 base.apk aligned.apk

cmd //c "$BT/apksigner.bat" sign \
	--ks "$(cygpath -w "$KEYSTORE" 2>/dev/null || echo "$KEYSTORE")" \
	--ks-pass pass:android \
	--key-pass pass:android \
	--out stub-termux.apk \
	aligned.apk

rm -f base.apk aligned.apk
echo "wrote $(pwd)/stub-termux.apk"
echo "install on a scratch device: adb -s <serial> install -r -d stub-termux.apk"
