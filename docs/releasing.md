# Releasing

How a Shareloom release is built, published and rolled back. Two workflows do the work:
`release.yml` builds a `v*` tag into a draft release in the public releases repo
(`denislavprinov/shareloom-releases`), and `publish.yml`, run by hand, publishes that draft and
commits its `latest.json`, which the updater and the website's `/download` page read.

## Versioning

- One version, in `package.json`. `src-tauri/tauri.conf.json` reads it (`"version": "../package.json"`),
  and `npm run release:bump -- X.Y.Z` keeps `src-tauri/Cargo.toml`'s `[package] version` equal.
  `npm run release:check -- --tag vX.Y.Z` checks the tag, the three files and the CHANGELOG
  section; the tag build runs it too.
- SemVer, `0.x` until a public 1.0. Patch versions for fixes, minor versions for features.
- Pre-releases (`X.Y.Z-beta.N`, `X.Y.Z-rc.N`) are allowed: NSIS ignores the pre-release part of
  `VIProductVersion`, and there is no MSI. They are for testers: `publish.yml` publishes them as
  GitHub pre-releases and never commits them to `latest.json`.

## Before the first release

- The owner items from the spec are done: the Realtime Database, the Desktop OAuth client and the
  relay server.
- The Firestore and RTDB rules from Plan 1 are deployed (the deploy line in `AGENTS.md` Commands).
- The real updater public key has replaced the placeholder `REPLACE_WITH_THE_UPDATER_PUBLIC_KEY` in
  `src-tauri/tauri.conf.json` (`plugins.updater.pubkey`). It changes together with the
  `TAURI_SIGNING_PRIVATE_KEY` secret; until then the tag build stops at its key check.
- The secrets and variables below are set.

## Each release

1. Run `npm run release:bump -- X.Y.Z` and write the CHANGELOG section (`## X.Y.Z`).
2. Merge to `main` with CI green.
3. If Firestore or RTDB rules change, deploy them first, and only in a form the previous app
   version still works with: people update at different times.
4. Run `git tag -a vX.Y.Z -m "Shareloom X.Y.Z" && git push origin vX.Y.Z`.
5. Wait for `release.yml`. The draft should hold 4 installers (`.dmg`, `-setup.exe`, `.AppImage`,
   `.deb`), `.app.tar.gz`, 4 `.sig` files and 3 `build-info-*.json` files. Check the signed flags
   (`"signed"` in `build-info-macos.json` and `build-info-windows.json`).
6. Install the draft builds on two machines and run the two-machine test scripts for local
   network (`docs/testing/two-machine-lan.md`), for internet copies
   (`docs/testing/two-machine-internet.md`) and for internet split
   (`docs/testing/two-machine-internet-split.md`, with a third machine as the standby). Record the
   result in the release body.
7. Run `gh workflow run publish.yml -f tag=vX.Y.Z`.
8. Within 5 minutes (raw.githubusercontent.com caches for `max-age=300`),
   `https://shareloom-d0d23.web.app/download` shows X.Y.Z.
9. On one machine per OS running the previous version, account menu › Check for updates › Restart
   to update. The app comes back on X.Y.Z with its looms serving again.

`publish.yml` builds `latest.json` before anything goes public (it fails on a missing asset, a
missing `build-info-*.json` or a signature from another key), publishes the draft, waits until
every URL in it answers 200, and only then commits it. It can be re-run: a published release is
not published again. For each unsigned download the release body gets the website's warning.

A tag build can be re-run too (Re-run all jobs, Re-run failed jobs, or the tag pushed again at a
fixed commit): it reuses the draft, `prepare` deletes the draft's `build-info-*.json` files, and each
build job first deletes its own platform's. A platform whose latest attempt didn't finish has none,
so `publish.yml` stops at "Missing build info" instead of shipping bundles that failed their checks.

A dry run is `gh workflow run release.yml --ref main`: it builds every platform and uploads
workflow artifacts, and publishes nothing. The tag build also runs
`node scripts/catalogue/check-catalogue.mjs`.

## Rollback

Revert the `latest.json` commit in `shareloom-releases`, which puts the updater and the site back.
Running apps that downloaded the bad version but haven't installed it drop it at their next check,
within a day. Mark the bad GitHub release as a pre-release. Fix forward with a patch release: installed apps
never downgrade.

## Secrets

In the app repo, Settings › Secrets and variables › Actions.

| Name | Kind | Needed for | Without it |
|---|---|---|---|
| `RELEASES_TOKEN` | secret | tag releases | tag build fails in `prepare` |
| `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | secret | tag releases | tag build fails; a dry run builds without updater artifacts |
| `RELEASES_REPO` | variable | optional | `denislavprinov/shareloom-releases` |
| every `.env.example` key without a value: `SHARELOOM_GOOGLE_CLIENT_ID`, `SHARELOOM_GOOGLE_CLIENT_SECRET` (keys with a value, such as `SHARELOOM_RELAY_URL`, are defaults a variable may override; commented-out keys are ignored) | variable | all builds | build fails, listing the missing keys |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_API_ISSUER`, `APPLE_API_KEY`, `APPLE_API_KEY_P8` + variable `APPLE_SIGNING_IDENTITY` | secret/var | macOS signing + notarization | ad-hoc signed, `signed: false` |
| `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_TENANT_ID` + variables `AZURE_SIGNING_ENDPOINT`, `AZURE_SIGNING_ACCOUNT`, `AZURE_SIGNING_PROFILE` | secret/var | Windows signing | unsigned, `signed: false` |

The `TAURI_SIGNING_PRIVATE_KEY` secret and `plugins.updater.pubkey` in `tauri.conf.json` change
together: with the placeholder pubkey, every build with updater artifacts fails, and the tag build
already fails earlier at the key check.

`RELEASES_TOKEN` is a fine-grained personal access token: resource owner `denislavprinov`,
repository access only `shareloom-releases`, Repository › Contents: Read and write, with an expiry
and a calendar reminder to renew it. To renew: GitHub › Settings › Developer settings › Personal
access tokens › Fine-grained tokens, open the token, Regenerate token, then paste the new value into
the `RELEASES_TOKEN` secret and set the next reminder. An expired token fails the tag build in
`prepare` and `publish.yml` at "Find the release".

The owner holds the updater private key and its password.

**Losing the updater key strands every installed app.**
