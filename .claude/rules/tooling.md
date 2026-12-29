---
paths:
  - "scripts/**"
  - ".github/**"
  - "package.json"
  - "src-tauri/tauri.conf.json"
  - "src-tauri/Cargo.toml"
  - "src-tauri/linux/**"
  - "CONTRIBUTING.md"
---

# Release and build tooling

- `pnpm clean:build` (`scripts/clean-build.mjs`): deletes `src-tauri/target/<profile>/build/ffmpegnodes/<hash>` and `incremental/*` folders with no file written for 7 days (`--days N`, `--dry-run`); nothing while cargo or rustc runs. It runs before every `pnpm tauri …` (`pretauri`) and prints only when it deleted something. Cargo keeps one folder per build configuration and never removes old ones, and the app crate's are large. Dependencies are left alone: their files aren't rewritten while in use, so their age says nothing. Folder times are ignored (`cargo clean -p` touches them); a build without changes writes no files. Not in `build.rs`: Cargo seldom reruns it.
- Release:
  1. Run `pnpm release:prep X.Y.Z`. It sets the version in `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`, runs `cargo check` to update `Cargo.lock`, and regenerates the ffmpeg docs. Review the diff.
  2. Commit, push `main`, and push a tag `vX.Y.Z`.
  3. `.github/workflows/release.yml` builds Windows, macOS and Linux installers into a **draft** release.
  4. When it finishes, publish the draft with release notes: a "What's new" section, then the download and install notes ("Which file?" to the links) exactly as written in `releaseBody` in `release.yml`.
  - `.github/workflows/test.yml` runs typecheck and the tests on pushes to `main`.
  - `.github/dependabot.yml` opens weekly update pull requests for npm, Cargo and GitHub Actions.
  - Contributor docs: `CONTRIBUTING.md`, `SECURITY.md`, the issue forms in `.github/ISSUE_TEMPLATE/` and `.github/pull_request_template.md`. Keep `CONTRIBUTING.md` in line with the commands and conventions here.
  - In-app updates: `tauri-action` signs the update packages with the `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secrets and uploads `latest.json` to the draft. The app reads `releases/latest/download/latest.json`, which only resolves once the draft is published. The public key is `plugins.updater.pubkey` in `tauri.conf.json`; a new key pair breaks updates for every installed version. A local `pnpm tauri build` needs the private key, or `--config '{"bundle":{"createUpdaterArtifacts":false}}'`.
  - Linux menu entry: the .deb, .rpm and AppImage (which reuses the .deb's) get their `.desktop` file from `src-tauri/linux/ffmpegnodes.desktop` (`bundle.linux.*.desktopTemplate`), a copy of Tauri's default template with fixed `Categories=AudioVideo;Video;AudioVideoEditing;`. `bundle.category` (`Video`) is for macOS.
  - `release.yml` fails when the bundled ffmpeg docs are from an older FFmpeg major/minor release than the newest one (`scripts/check-filter-docs.mjs`).
