# PeakStrike (example repo with intentionally stale docs)

![Build](https://github.com/example/peakstrike/actions/workflows/build.yml/badge.svg)

Current version: versionName 1.0.0 (versionCode 10).

## Download

Grab `PeakStrike-1.0.apk` from the latest release. A Windows build,
`PeakStrike-Setup.exe`, is attached to every release too. Or use the GitHub CLI:

```bash
gh release download v1.0.0
```

## Build from source

```bash
git checkout develop
./gradlew assembleRelease
./gradlew publishRelease
```

## Configuration

Set the `FIREBASE_API_KEY` env var before building so analytics works.
See `.env.example` for the channel setting.
