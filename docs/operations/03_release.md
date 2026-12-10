# Release Runbook

Two workflows build everything nekocode ships:

- `.github/workflows/release.yml` builds the Android APK, the `t3` CLI archives, and the desktop installers. Every push to `main` releases the version in `apps/server/package.json` unless that release already has `SHA256SUMS` (the publish job's last upload), so pushes without a version bump are skipped. A manual run builds any version and only publishes when "publish" is ticked.
- `.github/workflows/relay-image.yml` publishes the relay to `ghcr.io/<owner>/nekocode-relay`: `edge` from `main`, and, called by `release.yml` after publishing, the version plus `latest` for stable versions, with a short-SHA tag every time. `infra/relay/docker-compose.yml` pulls `latest`.

GitHub only offers manual runs for workflows on the default branch, so merge workflow changes to `main` before dispatching them.

## Cutting a release

```bash
node scripts/update-release-package-versions.ts 0.2.1
```

Commit the bumped manifests and push to `main`. The publish job creates the `v0.2.1` tag and release. A version with a `-` suffix publishes a prerelease, which the desktop updater and `scripts/install.sh` skip.

## Invariants

- **Release assets feed updates.** Desktop updates read `latest*.yml` and the blockmaps from the newest release; `scripts/install.sh` and server self-update read the `t3-<version>-<platform>-<arch>.tar.gz` archives and `SHA256SUMS`. Never delete these from a published release.
- **Node pin.** `engines.node` in the root `package.json` must stay exact: the CLI is a Node single-executable build and rejects a mismatched runtime.
- **No macOS x64 CLI.** Node SEA does not support it; Intel Macs use the desktop app.
- **Windows desktop has no WSL runtime.** Upstream embedded the Linux CLI archive in the Windows installer for the WSL backend. The workflow does not pass `--wsl-runtime`, so the WSL backend is unavailable on Windows builds until it does.
- **Android version codes.** The APK's version code is the workflow run number, so each release installs over the previous one. The version name is the release version.

## Optional signing

Unsigned builds work: macOS asks users to allow the app in System Settings, and Windows SmartScreen warns on first launch.

### Android

Without secrets, the APK is signed with the Expo template's debug key, which is identical on every runner. Switching to a real key later forces users to uninstall once, so set it up before the first public release:

```bash
keytool -genkeypair -v -keystore nekocode.keystore -alias nekocode -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 nekocode.keystore
```

Store the output as secret `ANDROID_KEYSTORE_BASE64`, plus `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and `ANDROID_KEY_PASSWORD`. Keep the keystore safe; losing it means users must reinstall.

### macOS and Windows

`scripts/build-desktop-artifact.ts` still supports `--signed` with Apple (`CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, `APPLE_TEAM_ID`, `MACOS_PROVISIONING_PROFILE`) or Azure Trusted Signing credentials. The release workflow does not wire these up yet.

## Mobile over-the-air updates

The app takes Expo updates only when built with `EAS_PROJECT_ID` set to your own EAS project. APKs from the release workflow have updates off and change only through new releases.
