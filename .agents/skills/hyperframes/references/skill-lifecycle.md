# Skill installation and freshness

Read this reference when diagnosing unexpected skill behavior, or when setting up HyperFrames in CI (see `HYPERFRAMES_SKIP_SKILLS` below). Do not install skills through the HyperFrames or skills CLI. The skills this project uses are already present under `.agents/skills`; ask the person to refresh them with `bun scripts/update-skills.js` from the repository root.

For a plugin installation, follow [plugin execution rules](plugin-installation.md); the plugin manager owns updates and every skill is bundled. The notes below apply only to standalone skills.

- **Core set:** `/hyperframes`, `/hyperframes-cli`, `/hyperframes-registry`, `/media-use`, `/reverse-any-video` and `/style-sampling`.
- **On demand:** `/figma`, `/slideshow` and `/remotion-to-hyperframes`, which are already present in the project's skills folder.

## What `init` does

Without `--skip-skills`, `bunx hyperframes init` installs the core set when it is missing and leaves every skill that is already installed as it is: it never refreshes, replaces or removes one. Installing the core set is not this project's path, so pass `--skip-skills` whenever you run `init`. The skills this project uses are already present under `.agents/skills`; ask the person to refresh them with `bun scripts/update-skills.js` from the repository root. Offline or rate-limited checks degrade gracefully and do not fail project scaffolding.

`--skip-skills` makes `init` leave skills alone. `HYPERFRAMES_SKIP_SKILLS=1` does the same for CI and tests, and it keeps an install pinned to one commit pinned.

## Stale-skills notice

After `render`, `lint` and `validate`, the CLI prints `N HyperFrames skills out of date or missing` to stderr when the cached check finds stale skills, so an agent run without a terminal sees it too. It is off in CI, in dev, with `HYPERFRAMES_NO_UPDATE_CHECK=1` and with `HYPERFRAMES_SKIP_SKILLS=1`, and runs with `--json` too, since it only writes stderr and leaves `--json` stdout untouched.

If the CLI prints it, relay the reminder to the person and keep working from the installed skills; do not continue from a remembered skill. A refresh is theirs: `bun scripts/update-skills.js` from the repository root.

## Keep the project's CLI current

For standalone skills, use the launcher from the loaded skill installation. Plugins keep their bundled CLI.

A scaffolded project pins `hyperframes@<version>` in its `package.json` scripts so renders stay reproducible; the pin never advances on its own, and a pinned run of an older CLI prints no warning about it. The pin is the project's record, not a choice of CLI: do not pass a version read from the project to `--cli-version` unless the person asks for that release. When resuming a project whose scripts carry a pin, probe once before the first render-affecting command:

```bash
node "<SKILLS>/hyperframes/scripts/plugin-cli.mjs" --cli-version latest upgrade --project . --check
```

The probe reads the current pin and the latest release. Keep the explicit `.` so older releases parse the project directory correctly. If the probe, the stale-pin notice, or the JSON update metadata shows the project is behind, apply the upgrade. Then use the exact version the upgrade reported to check the project:

```bash
node "<SKILLS>/hyperframes/scripts/plugin-cli.mjs" --cli-version latest upgrade --project .
node "<SKILLS>/hyperframes/scripts/plugin-cli.mjs" --cli-version <new-version> check
```

Report the old and new versions. The check validates the compositions. A project with no compositions yet can skip it. If validation fails, revert the pin changes, report the old version, the new version and the failure, and stop. Do not go back to the project's pinned release on your own, above all for a project received from someone else or of unknown origin. If the person explicitly asks to keep working on the original release, pass it with `--cli-version <old-version>`. The launcher refuses a release older than its floor; relay that refusal, so the person can fix the project on the new release instead.
