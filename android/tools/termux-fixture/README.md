# `com.termux` fixture: a Termux too old to declare the Run Command permission

Cline's workspace picker distinguishes two states that Android reports identically:

| State | What the app reads | What the picker shows |
| --- | --- | --- |
| Termux not installed | `getPackageInfo("com.termux")` throws | one quiet tip under the phone group, no card |
| Termux installed on a build that predates `RUN_COMMAND` | package resolves, `getPermissionInfo("com.termux.permission.RUN_COMMAND")` throws | red **"This Termux is too old for Cline"** card with *Install Termux from its releases* + *Check again* |

The second one is what the Google Play copy of Termux is: `RUN_COMMAND` was added in termux-app **v0.95**, and the Play
listing is an older snapshot that will never update.

**No downloadable Termux reproduces it.** termux-app only began attaching APKs to GitHub releases at **v0.118**, and every
one of those declares the permission; the builds that lack it are Play-only, and third-party APK mirrors are not a source
worth putting in a test loop. So this fixture reproduces the *state* Android reports, which is all `RunCommandPermission`
and `TermuxRequirements` look at: package present, permission undeclared.

## Build and use

```sh
./build.sh                                  # writes stub-termux.apk (needs build-tools 34 + platforms/android-34)
adb -s <scratch device> install -r -d stub-termux.apk
# reopen the workspace picker: the red card appears (it re-probes on resume, so no restart needed)
adb -s <scratch device> uninstall com.termux  # back to the "not installed" tip
```

**Scratch device only.** The package id is the real `com.termux`, so installing this over a working Termux replaces it and
takes its data with it — the proot distro, the SSH key that pairs with a test server, everything. That is why the fixture
lives outside `app/`: nothing can accidentally ship it, and nothing but an explicit `adb install` puts it on a phone.

Two constraints the recipe depends on, both learned the hard way:

- An XML comment may not contain two consecutive hyphens; aapt2 answers `not well-formed (invalid token)`, which reads like
  a broken tag rather than a comment.
- `targetSdkVersion` must stay at 23 or above (this uses 28, close to what Termux itself targeted in that era) — Android 14+
  refuses to install anything targeting less, with `INSTALL_FAILED_DEPRECATED_SDK_VERSION`.

The `versionName` is cosmetic: it shows up in `dumpsys package com.termux` while checking what the device actually has.
