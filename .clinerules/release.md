# Android APK releases

Releases are manual — no CI workflow builds or publishes the APK. The naming
rule is the part that has changed, so read it first.

## The tag IS the release name

- Tag format: `<day>-<month>-<yy>-<buildnumber>`, all lowercase — `17-dec-26-79`.
  Day as written (`3-dec-26` is a valid tag), month the three-letter lowercase
  abbreviation, year two digits.
- The build number is **one global sequence across all releases**, not per day:
  take the highest number over every tag and add one —
  `git tag -l | grep -oE '[0-9]+$' | sort -n | tail -1`.
- The GitHub release **title is exactly the tag — no descriptive text, no
  prefix**. Earlier releases used prose titles ("Fix the chat staying stale
  after a turn finished with the screen off"); that is retired. The body is
  a changelog — the format below.

## The description is a changelog

The body is **not prose paragraphs**. Short bullet points under headings,
one change per bullet, prefixed with the area it touches when a build spans
more than one (`**Terminal:**`, `**MCP:**`, …) — end users read this on the
releases page, and a changelog shape scans where a paragraph does not.

````markdown
## What changed

### Added
- **Terminal:** one line per change — what the user gets, present tense.

### Fixed
- **Terminal:** …

### Verified
- N unit tests green; <the suite that covers the change>.

---

**Install:** download `app-debug.apk` and install over the previous build.
````

- Drop the sections a build does not need. `Verified` states the suite count
  that covered the change — the same gate the recipe requires.
- The install line is fixed copy: the APK's name and the upgrade story do
  not change between releases.
- A bullet that wants a paragraph is usually two changes — split it or drop
  the second.

## Recipe

```bash
# 0. Gates: the suites covering the changed code are green, and everything is
#    committed and pushed. Kotlin: cd android && ./gradlew :app:testDebugUnitTest
#    (needs JDK 21). Host TS: cd android/host && bun test <their suite>.

# 1. Host bundle — gradle only STAGES android/host/dist, it never runs esbuild.
#    A host/src change without this step ships yesterday's bundle in the APK:
cd android/host && bun esbuild.mjs

# 2. Tag the release commit BEFORE building the APK. build-info.json bakes
#    `git describe` at build time — the About page's release label. Tagging
#    after the build ships an APK that names the previous release; 17-dec-26-89
#    shipped labelled 17-dec-26-88 exactly this way. The tag stays local until
#    step 5, so a failed build costs nothing:
git tag 17-dec-26-79

# 3. APK — releases attach the debug APK as app-debug.apk:
cd android && ./gradlew :app:assembleDebug
#    asset: android/app/build/outputs/apk/debug/app-debug.apk

# 4. Verify the APK carries the change, not just the workspace — and that its
#    About-page label names THIS release:
unzip -p app-debug.apk assets/host/cline-host.cjs | grep -c '<new host symbol>'
unzip -p app-debug.apk 'classes*.dex' | grep -ac '<new kotlin string>'
unzip -p app-debug.apk assets/build-info.json   # → {"androidReleaseTag":"17-dec-26-79",...}

# 5. Push branch + tag, create the release:
git push origin main && git push origin 17-dec-26-79
gh release create 17-dec-26-79 android/app/build/outputs/apk/debug/app-debug.apk \
  --title "17-dec-26-79" --notes "<the changelog body above>"
```

## Traps

- `versionCode` in `app/build.gradle.kts` is a static `1` — the tag's build
  number is the only build counter that exists; never read it from gradle.
- **A timed-out `gh release create` can leave the release in draft with the
  asset already uploaded.** The APK is ~260 MB, and a short tool window can
  cut gh's create → upload → publish flow between steps: `gh release view`
  then shows the release and its asset, but the release is `draft: true` and
  `gh api repos/<owner>/<repo>/releases/tags/<tag>` 404s for drafts. Before
  re-uploading, check the asset's real state —
  `gh api repos/<owner>/<repo>/releases -q '.[] | select(.tag_name=="<tag>")
  | .assets[] | {size, state}'` — `uploaded` with the exact byte count means
  the bytes are done and only the publish is missing:
  `gh release edit <tag> --draft=false`. Re-running `gh release upload` over
  a completed asset needs `--clobber` and pays the upload again.
- `build-info.json` (the About page's release label) is baked at build time from
  `git describe --tags --always --dirty`. The `--always --dirty` is deliberate:
  `--abbrev=0` alone returns the *previous* tag whenever HEAD has moved past it,
  silently — that is how 17-dec-26-89 shipped labelled 17-dec-26-88, and it sent
  the tester hunting a stale APK. An untagged build now reads `tag-N-g<sha>` or
  `…-dirty` instead of lying, and the recipe tags before `assembleDebug`.
- If you verified on a device, the tag goes on the commit that device build was
  made from — nothing uncommitted between them.