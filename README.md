# Stale Docs Detector

**Catch release & CI claims in your docs that no longer match your repo** — workflow names, release tags and asset filenames, Gradle tasks and versions, branch names, env vars, and repo/Pages URLs, verified against your `.github/workflows`, `build.gradle(.kts)`, `.env.example` and git remote.

👉 **Try it in your browser:** https://noctsaku.github.io/stale-docs-detector/

No install, no sign-up, nothing uploaded — paste your README and workflow YAML and the check runs locally in the page. The same engine ships as a zero-dependency Node CLI for CI.

## Why another docs checker?

Good generic stale-docs tools already exist, and this one deliberately does not duplicate them:

- [amagi-staleref](https://pypi.org/project/amagi-staleref/) — paths, links, npm/make targets in agent instruction files and READMEs.
- [staledocs](https://pypi.org/project/staledocs/2.1.0/) — doc/code pair ledger with git hashes and anchor liveness.
- staleproof, docs-truth-check and friends — paths, anchors, scripts and symbols against the working tree.

What none of them verify is the **release & CI layer** indie and Android devs document most: the badge pointing at a renamed workflow, the download instructions naming an asset your release workflow stopped producing, the version your README swears by after three releases, the env var your docs tell users to set that nothing reads anymore. That gap is the whole scope of this tool.

## What it checks

| Rule | Severity | Stale claim it catches |
| --- | --- | --- |
| SD001 | error | Workflow file paths, badge URLs and workflow names in docs that match no file in `.github/workflows/` |
| SD002 | error / warning | Release asset filenames in download instructions that no workflow produces (release files, upload-artifact names, built artifact paths) |
| SD003 | error | Release tags in download commands and release URLs that match no workflow tag pattern or current version |
| SD004 | error | Gradle tasks in build instructions that do not exist (standard, Android-variant and custom tasks are understood) |
| SD005 | error | versionName / versionCode / asset-embedded versions that disagree with the build files |
| SD006 | warning | Branch names in clone/checkout instructions that no workflow triggers on |
| SD007 | error | Clone/install URLs pointing at a different owner/repo than the git remote |
| SD008 | warning | Env vars documented but never used, and workflow secrets/env vars documented nowhere (names only, never values) |
| SD009 | error / warning | GitHub Pages URLs whose owner/repo no longer matches the git remote |

Every finding cites the doc file and line, the stale claim, and the repo fact that contradicts it.

## Example: a stale mobile README

The repo ships a small Android-style example with intentionally stale docs under `examples/mobile-releases/`. Running the CLI on it:

```bash
node stale-docs-detector.mjs examples/mobile-releases
```

```text
stale-docs-detector v1.0.0 — 6 error(s), 3 warning(s) across 1 doc(s), 1 workflow(s)
! SD008 .github/workflows/release.yml — workflow uses KEYSTORE_PASSWORD but docs and .env.example never mention it
✗ SD001 README.md:3 — docs reference workflow file "build.yml" which does not exist (.github/workflows/release.yml)
✗ SD005 README.md:5 — docs claim version 1.0.0 but the current version is 1.2.0
✗ SD005 README.md:5 — docs claim versionCode 10 but build files set versionCode 12
✗ SD005 README.md:9 — docs name asset "PeakStrike-1.0.apk" (version 1.0) but the current version is 1.2.0
✗ SD002 README.md:10 — docs promise release asset "PeakStrike-Setup.exe" but no workflow produces it (workflows produce: PeakStrike-*.apk)
! SD006 README.md:19 — docs check out branch "develop" but no workflow triggers on it (workflow branches: main)
✗ SD004 README.md:21 — docs run "./gradlew publishRelease" but task "publishRelease" does not exist (android plugin present; task is not a standard, variant or custom task)
! SD008 README.md:26 — docs document env var FIREBASE_API_KEY but nothing in workflows, code or .env.example uses it
Fix the docs (or the repo) so they agree. Placeholders like <tag> and Example sections are ignored.
```

Note what it does *not* flag: `gh release download v1.0.0` is fine because the workflow's tag pattern `v*` allows it. The tool only reports mismatches it can prove.

## Use it

### Browser

Open the live demo, paste your README and workflow YAML (Gradle file, `.env.example` and git remote are optional), and hit **Check my docs**. Two samples are built in: a stale mobile README and its cleaned-up twin.

### CLI

```bash
git clone https://github.com/noctsaku/stale-docs-detector.git
cd stale-docs-detector
node stale-docs-detector.mjs /path/to/your/repo
```

Options: `--json` for CI output, `--strict` to fail on warnings too, `--quiet` for errors only, `--include-examples` to also scan docs under `examples/`, `test/` and `fixtures/`. Exit codes: `0` clean, `1` stale claims found, `2` usage error or no docs found. Node 18+, zero dependencies.

In CI, add one step to your workflow:

```yaml
- uses: actions/checkout@v4
- run: node stale-docs-detector.mjs . --json
```

### How it avoids false alarms

- Placeholders are ignored: `<tag>`, `vX.Y.Z`, `your-app`, globs and template expressions never produce findings.
- Sections under an "Example" heading (H2 or deeper) are skipped, as are lines marked with a `stale-docs-ignore` comment.
- A check that cannot establish the truth reports nothing: no workflows means no workflow-name findings, no build files means no version findings, no git remote means no URL findings.
- Docs under `test/`, `fixtures/` and `examples/` are skipped by default, so fixture READMEs do not cry wolf.
- It is conservative by design: objective mismatches are errors; likely-stale claims (branches, env vars) are warnings that only fail CI under `--strict`.

## Honest limits

- It checks claims that can be decided statically. It cannot tell whether a sentence is still *true*, only whether the names, versions, tags and files it mentions still exist.
- Workflow YAML is parsed with a small line-based reader, not a full YAML parser; exotic YAML (anchors, multi-line flow maps) may hide a fact, which only ever makes the tool quieter, never louder.
- Release assets built with fully dynamic names may not be verifiable; those downgrade to warnings instead of errors.
- It never executes a command from your docs, never touches the network, and never reads secret values — env checks compare names only. Generic path/link/script drift is out of scope on purpose; pair it with one of the tools named above.

## Tests

```bash
node --test
```

26 tests, zero dependencies. The suite covers every rule, false-positive fixtures (placeholder tags, example assets, monorepo workflows), a mobile-releases fixture, the Vanva-style dead-URL case, CLI exit codes, browser/CLI core parity, and a dogfood run: the tool must find no errors in its own repo.

## License

[MIT](LICENSE) — made by [Sakura (@noctsaku)](https://github.com/noctsaku). Sister tools: [PinForge](https://github.com/noctsaku/pinforge), [Video Pin Converter](https://github.com/noctsaku/video-pin-converter), [Thumbnail Hook Checker](https://github.com/noctsaku/thumbnail-hook-checker).
