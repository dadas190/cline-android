#!/usr/bin/env bash
#
# Cross-compiles proot and its only dependency (libtalloc) for Android and
# stages the binaries where the app picks them up:
#
#   app/src/main/assets/proot/arm64-v8a/proot
#   app/src/main/assets/proot/x86_64/proot
#
# At runtime the app stages the binary for the device ABI from assets to
# filesDir/bin/proot (see ProotRuntime.kt) and exec()s it as a separate
# process. It is never linked into the app itself, which keeps the
# GPL-2.0-or-later boundary clean (mere aggregation on the same device).
#
# Why a custom build instead of a prebuilt:
#   * proot upstream (v5.5.0) needs libtalloc, which the NDK does not ship.
#     libtalloc 2.5.0 is a single C file, but its waf `configure` probes the
#     build host; we cross-configure it with the same fixed cross-answers
#     file that the termux-packages libtalloc recipe uses for the exact same
#     tarball (sha256 pinned below).
#   * Everything links against the NDK bionic sysroot at API 26 (the app's
#     minSdk), dynamically (PIE) - the same way Termux ships its $PREFIX
#     binaries - so the only staged file is the single `proot` executable;
#     bionic itself is guaranteed present by the Android NDK compatibility
#     promise.
#   * NDK r28 defaults to 16 KB ELF page alignment (Android 15 requirement);
#     the script additionally forces -z max-page-size=16384 and asserts the
#     result with llvm-readelf before accepting the artifact.
#
# Usage:
#   tools/proot/build.sh                 # build both ABIs
#   ABI=x86_64 tools/proot/build.sh      # build one ABI
#   PROOT_ANDROID_API=24 ...             # override target API (default 26)
#
# Build inputs (also recorded in assets/proot/BUILD-INFO after a build):
#   proot   v5.5.0  https://github.com/proot-me/proot        GPL-2.0-or-later
#   talloc  2.5.0   https://download.samba.org/pub/talloc    LGPL-3.0-or-later
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ANDROID_ROOT="$(cd "$HERE/../.." && pwd)"
ASSETS="$ANDROID_ROOT/app/src/main/assets/proot"
CACHE="$HERE/.cache"

PROOT_REPO="https://github.com/proot-me/proot"
PROOT_TAG="v5.5.0"
TALLOC_VERSION="2.5.0"
TALLOC_URL="https://download.samba.org/pub/talloc/talloc-${TALLOC_VERSION}.tar.gz"
TALLOC_SHA256="912afa237510ae542a7733998eb18a12bcda35ab6729c8e2ddb43e8d0ebab007"

SDK_ROOT="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-/opt/android-sdk}}"
NDK_VERSION="${NDK_VERSION:-28.2.13676358}"
TC="$SDK_ROOT/ndk/$NDK_VERSION/toolchains/llvm/prebuilt/linux-x86_64"
CLANG="$TC/bin/clang"
READLF="$TC/bin/llvm-readelf"
API="${PROOT_ANDROID_API:-26}"   # == app minSdk

if [ ! -x "$CLANG" ]; then
  echo "error: NDK clang not found at $CLANG" >&2
  echo "install it with: yes | sdkmanager \"ndk;$NDK_VERSION\" \"cmake;3.22.1\"" >&2
  exit 1
fi

mkdir -p "$CACHE" "$ASSETS"

log() { printf '\n=== %s\n' "$*" >&2; }

# ---------------------------------------------------------------- talloc ---

fetch_talloc() {
  local tgz="$CACHE/talloc-${TALLOC_VERSION}.tar.gz"
  if [ ! -f "$tgz" ]; then
    log "fetching libtalloc ${TALLOC_VERSION}"
    curl -fL --retry 3 -o "$tgz" "$TALLOC_URL"
  fi
  echo "$TALLOC_SHA256  $tgz" | sha256sum -c - >/dev/null
}

# Builds libtalloc for one ABI in-source (waf's configure shim resolves
# buildtools/bin/waf relative to the CWD, so out-of-tree builds are broken -
# termux-packages builds in-source for the same reason). Returns the path of
# the resulting libtalloc.a on stdout.
build_talloc() {
  local abi="$1" triple="$2"
  local src="$CACHE/talloc-$abi"
  log "libtalloc ${TALLOC_VERSION} -> $abi"
  rm -rf "$src"; mkdir -p "$src"
  tar xzf "$CACHE/talloc-${TALLOC_VERSION}.tar.gz" --strip-components=1 -C "$src"

  # Single-token CC wrapper: waf treats $CC as a program path, so the
  # "--target=" flag cannot live inside the variable itself.
  local cc="$CACHE/wrap/cc-$abi"
  mkdir -p "$CACHE/wrap"
  printf '#!/bin/sh\nexec %s --target=%s "$@"\n' "$CLANG" "$triple" > "$cc"
  chmod +x "$cc"

  (
    cd "$src"
    CC="$cc" AR="$TC/bin/llvm-ar" RANLIB="$TC/bin/llvm-ranlib" \
      ./configure --prefix="$src/out" --disable-rpath --disable-python \
        --cross-compile --cross-answers="$CACHE/cross-answers.txt" \
        > "$CACHE/talloc-configure-$abi.log" 2>&1
    make > "$CACHE/talloc-make-$abi.log" 2>&1
    # waf compiles the lib/replace fallbacks but leaves them out of its own
    # libtalloc.a (even its .so leaves rep_memset_explicit dangling). bionic
    # only grew memset_explicit in API 34 (__INTRODUCED_IN(34)), so at our
    # API 26 target replace.h maps memset_explicit -> rep_memset_explicit,
    # whose definition lives in lib/replace/replace.c. Archive both the
    # talloc.c variants and the replace.c variants together; the linker
    # pulls exactly one member per symbol, so the duplicate variants are
    # harmless (same trick termux-packages relies on with `ar talloc*.o`,
    # extended with the replace objects their recipe misses).
    ( cd bin/default && "$TC/bin/llvm-ar" rcu libtalloc-proot.a \
        talloc.c.*.o lib/replace/replace.c.*.o )
  )
  if [ ! -f "$src/bin/default/libtalloc-proot.a" ]; then
    echo "error: libtalloc-proot.a missing (logs: $CACHE/talloc-*-$abi.log)" >&2
    exit 1
  fi
  printf '%s\n' "$src/bin/default/libtalloc-proot.a"
}

# ----------------------------------------------------------------- proot ---

fetch_proot() {
  if [ ! -d "$CACHE/proot-git/.git" ]; then
    log "cloning proot $PROOT_TAG"
    git clone -q --depth 1 --branch "$PROOT_TAG" "$PROOT_REPO" "$CACHE/proot-git"
  fi
}

# Builds the proot binary for one ABI. Returns its path on stdout.
#
# The upstream GNUmakefile takes the compiler from $(CROSS_COMPILE)gcc and
# hard-fails at parse time unless `pkg-config --exists talloc` succeeds, so:
#   * CC/LD/LD_CMD/STRIP/OBJCOPY/OBJDUMP are overridden on the make command
#     line (command-line assignments beat the makefile's += appends);
#   * CPPFLAGS/CFLAGS/LDFLAGS are likewise overridden wholesale - which is
#     also how talloc's include path and archive reach the build;
#   * a do-nothing `pkg-config` shim on PATH satisfies the --exists probe
#     (its --cflags/--libs output is irrelevant once CFLAGS/LDFLAGS are set);
#   * WITHOUT_PYTHON=1 skips the optional swig/python extension.
# Feature probes (process_vm_readv, seccomp_filter) are compile-and-link
# only - never executed - so cross-compiling is safe; absent features fall
# back gracefully inside proot.
build_proot() {
  local abi="$1" triple="$2" talloc_a="$3"
  local src="$CACHE/proot-$abi"
  log "proot ${PROOT_TAG} -> $abi"
  rm -rf "$src"
  # Copy the shallow clone (including .git) so `git describe` in the
  # makefile can stamp VERSION into the generated build.h.
  cp -a "$CACHE/proot-git" "$src"

  local shim="$CACHE/shim"
  mkdir -p "$shim"
  printf '#!/bin/sh\nexit 0\n' > "$shim/pkg-config"
  chmod +x "$shim/pkg-config"

  (
    cd "$src"
    # 1>&2: make's output must not pollute the path this function returns
    # on stdout (the caller captures it).
    PATH="$shim:$PATH" make -C src \
      CC="$CLANG --target=$triple" \
      LD="$CLANG --target=$triple" \
      LD_CMD="$CLANG --target=$triple" \
      STRIP="$TC/bin/llvm-strip" \
      OBJCOPY="$TC/bin/llvm-objcopy" \
      OBJDUMP="$TC/bin/llvm-objdump" \
      CPPFLAGS="-D_FILE_OFFSET_BITS=64 -D_GNU_SOURCE -I. -I$src/src" \
      CFLAGS="-O2 -g -Wall -Wextra -I$CACHE/talloc-$abi" \
      LDFLAGS="-Wl,-z,noexecstack -Wl,-z,max-page-size=16384 $talloc_a" \
      WITHOUT_PYTHON=1 \
      proot 1>&2
  )
  if [ ! -f "$src/src/proot" ]; then
    echo "error: proot binary missing for $abi" >&2
    exit 1
  fi
  printf '%s\n' "$src/src/proot"
}

# ------------------------------------------------------------- placement ---

# Strips, copies to assets and asserts the artifact is what we claim it is:
# right machine type, PIE, 16 KB page alignment.
place() {
  local abi="$1" bin="$2" want_machine="$3"
  local out="$ASSETS/$abi/proot"
  "$TC/bin/llvm-strip" --strip-all "$bin"
  mkdir -p "$ASSETS/$abi"
  cp "$bin" "$out"

  local machine type align sha
  machine="$("$READLF" -h "$out" | sed -n 's/.*Machine:[[:space:]]*//p')"
  type="$("$READLF" -h "$out" | sed -n 's/.*Type:[[:space:]]*\([A-Z_]*\).*/\1/p')"
  align="$("$READLF" -l "$out" | awk '/^  LOAD/{print $NF; exit}')"
  sha="$(sha256sum "$out" | cut -d' ' -f1)"

  case "$machine" in *"$want_machine"*) ;; *)
    echo "error: $abi proot machine is '$machine', want '$want_machine'" >&2; exit 1 ;;
  esac
  [ "$type" = "DYN" ] || {
    echo "error: $abi proot is $type, want PIE (DYN)" >&2; exit 1; }
  [ "$align" = "0x4000" ] || {
    echo "error: $abi proot alignment is $align, want 0x4000 (16 KB pages)" >&2
    exit 1; }

  printf '  %-9s machine=%s type=%s align=%s\n            sha256=%s\n' \
    "$abi" "$machine" "$type" "$align" "$sha" >&2
  printf '%s %s\n' "$sha" "$abi" >> "$CACHE/placed.txt"
}

build_one() {
  local abi="$1" triple="$2" want_machine="$3"
  local talloc_a bin
  talloc_a="$(build_talloc "$abi" "$triple")"
  bin="$(build_proot "$abi" "$triple" "$talloc_a")"
  place "$abi" "$bin" "$want_machine"
}

# ------------------------------------------------------------------ main ---

fetch_talloc
fetch_proot

# waf cross-compile answers, verbatim from the termux-packages libtalloc
# recipe (same 2.5.0 tarball, same bionic semantics).
cat > "$CACHE/cross-answers.txt" <<'ANSWERS'
Checking uname sysname type: "Linux"
Checking uname machine type: "dontcare"
Checking uname release type: "dontcare"
Checking uname version type: "dontcare"
Checking simple C program: OK
building library support: OK
Checking for large file support: OK
Checking for -D_FILE_OFFSET_BITS=64: OK
Checking for WORDS_BIGENDIAN: OK
Checking for C99 vsnprintf: OK
Checking for HAVE_SECURE_MKSTEMP: OK
rpath library support: OK
-Wl,--version-script support: FAIL
Checking correct behavior of strtoll: OK
Checking correct behavior of strptime: OK
Checking for HAVE_IFACE_GETIFADDRS: OK
Checking for HAVE_IFACE_IFCONF: OK
Checking for HAVE_IFACE_IFREQ: OK
Checking getconf LFS_CFLAGS: OK
Checking for large file support without additional flags: OK
Checking for working strptime: OK
Checking for HAVE_SHARED_MMAP: OK
Checking for HAVE_MREMAP: OK
Checking for HAVE_INCOHERENT_MMAP: OK
Checking getconf large file support flags work: OK
ANSWERS

: > "$CACHE/placed.txt"
case "${ABI:-all}" in
  arm64-v8a) build_one arm64-v8a "aarch64-linux-android$API" "AArch64" ;;
  x86_64)    build_one x86_64    "x86_64-linux-android$API" "X86-64" ;;
  all)
    build_one arm64-v8a "aarch64-linux-android$API" "AArch64"
    build_one x86_64    "x86_64-linux-android$API" "X86-64"
    ;;
  *) echo "error: unknown ABI '$ABI' (want arm64-v8a|x86_64|all)" >&2; exit 2 ;;
esac

# ------------------------------------------------------- build metadata ---

PROOT_SHA="$(git -C "$CACHE/proot-git" rev-parse HEAD)"
{
  echo "built:      $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "proot:      $PROOT_TAG ($PROOT_SHA) $PROOT_REPO"
  echo "talloc:     $TALLOC_VERSION $TALLOC_URL"
  echo "talloc-sha: $TALLOC_SHA256"
  echo "ndk:        $NDK_VERSION ($TC)"
  echo "api:        $API"
  echo "flags:      PIE, -z noexecstack, -z max-page-size=16384, libtalloc.a"
  echo
  echo "binaries (sha256 abi):"
  sed 's/^/  /' "$CACHE/placed.txt"
} > "$ASSETS/BUILD-INFO"

cp "$CACHE/proot-git/COPYING" "$ASSETS/proot-COPYING-GPL2"
cp "$CACHE/talloc-arm64-v8a/LICENSE" "$ASSETS/talloc-LICENSE" 2>/dev/null \
  || cp "$CACHE"/talloc-*/LICENSE "$ASSETS/talloc-LICENSE"

cat > "$ASSETS/NOTICE" <<NOTICE
This directory contains vendored third-party binaries.

proot $PROOT_TAG ($PROOT_SHA)
  Copyright the proot authors. Licensed GPL-2.0-or-later (see
  proot-COPYING-GPL2). Source: $PROOT_REPO (tag $PROOT_TAG).
  The app runs it as a separate exec'd process from filesDir; it is not
  linked into the app. Rebuild with tools/proot/build.sh.

libtalloc $TALLOC_VERSION (statically linked into the proot binary above)
  Copyright the Samba Team. Licensed LGPL-3.0-or-later (see talloc-LICENSE).
  Source: $TALLOC_URL (sha256 $TALLOC_SHA256).

Build environment: NDK $NDK_VERSION, target API $API. See BUILD-INFO.
NOTICE

log "done - artifacts in $ASSETS"


