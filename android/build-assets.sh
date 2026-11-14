#!/usr/bin/env bash
# Stage the two bun-built artifacts the APK carries.
#
#   ./build-assets.sh                 # dev build of host + webview
#   ./build-assets.sh --production    # minified host, production webview
#
# Gradle only copies these into assets (and fails if they are missing); it never builds them, so the
# bun toolchain stays the single source of truth for both bundles.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
production=""
if [[ "${1:-}" == "--production" ]]; then
	production="--production"
fi

echo "==> android/host -> dist/cline-host.cjs"
(cd "$here/host" && bun install --frozen-lockfile && bun esbuild.mjs $production)

# PLATFORM=standalone is what switches the reused webview to window.standalonePostMessage and the
# mobile navbar; without it the page looks for acquireVsCodeApi() and posts nothing.
echo "==> apps/vscode/webview-ui -> build (PLATFORM=standalone)"
(cd "$repo/apps/vscode" && bun run protos)
(cd "$repo/apps/vscode/webview-ui" && PLATFORM=standalone bun run build)

echo "done. Next: ./gradlew :app:assembleDebug"
