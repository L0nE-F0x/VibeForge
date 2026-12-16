# Working on VibeForge

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/principles.md](docs/principles.md) first. Check [docs/status.md](docs/status.md), [docs/todo.md](docs/todo.md) and the changelog for recent work.

## Protect active sessions

- The main checkout may be shared by running terminals and synced to another machine. For substantial changes, fetch origin and use a short-lived branch in a sibling worktree under `../VibeForge.worktrees/` based on `origin/main`. Run `npm ci` there. Keep the user's branch, work in progress and running desktop intact.
- Build in that worktree. Use the isolated profiles described in CONTRIBUTING for manual checks. Never point a test build at the installed app's config, data or Electron profile. Avoid restarting the installed app from a terminal it hosts.
- Follow the existing architecture and privacy rules. Add regression coverage, including an end-to-end scenario for user interactions. Use condition-based waits and scratch data. For terminal changes verify focus, output, and that existing sessions survive layout changes.

## Ship the feature and its explanation together

Every visible feature belongs in **one PR** with its tests, user guidance, illustrations and release files. Before merging, compare the actual behavior and the changes since the last release with the following places. Check all of them for minor and major releases. For patches update what changed. Internal changes with no visible effect need no promotional copy.

- **README and docs**. Show how to find and use the feature. Check the overview, feature table, keys, screenshots, alt text and relevant sections. Keep “Which one do I use?” in sync with the English catalog. Update verification notes in `docs/status.md` and shipped items in `docs/todo.md`. Check whether the principles or a guide changed.
- **Website**. Check the hero and rail, feature cards, examples, keyboard list, tour tabs, screenshots, captions and alt text in `site/`. Show the feature in context. Capture affected screens from the built app with a scratch profile and example data. Check desktop and phone widths, including the new content and controls.
- **In-app guidance**. Check the first-run tour, Help → Tour of every view, “Which one do I use?”, shortcuts, rail tips and relevant hints. Explain the steps and show the result where useful. Update all seven catalogs in `src/ui/i18n/`. Drive both tours on the built app and check that the target is highlighted and the text fits, including in translation.
- Use plain language and the exact UI labels. Check what was already available before describing something as new. Mention in the PR how the feature and these surfaces were verified, including any gaps.

## Verify and release

1. Follow semantic versioning in CONTRIBUTING. Record user-facing changes under Unreleased until preparing a release. For a release, align `package.json`, the lockfile, `packaging/aur/PKGBUILD`, docs and website versions (including cache keys, installer and update examples). Date the CHANGELOG section and update its release and comparison links. Read `npm run release-notes X.Y.Z` as the text users will see in Update.
2. Run focused tests and the project checks. Use `npm run coverage` for the full test suite (`node scripts/fetch-syncthing.mjs` enables the sync scenario), `npm run typecheck`, `npm run lint`, `npm run build`, `SMOKE_HEADLESS=1 npm run smoke` and `npm run e2e`. Repeat new scenarios. Review the diff and keep generated evidence and private data out of git.
3. Use Conventional Commits. For a request to ship, take the change through one PR to main, squash merge after the checks pass and review requirements are satisfied, then publish and verify the release. Respect explicit scope limits such as PR-only work. Never replace the PR with a direct push to main.
4. Check CI on the exact merge commit on main. Verify its package version and that the release tag is unused. Push an annotated `vX.Y.Z` tag on that commit. The Release workflow builds, tests upgrades, attests and publishes both architectures. Do not publish a second release by hand or move an existing tag.
5. Follow the workflow to completion. Verify the release is GitHub's latest stable release for a normal update, the notes and installer digest match, both architectures and checksums are present, and the live site reflects the release. Report the PR, version, links, checks and anything still pending. Publishing makes the update available. Applying it and restarting remain in the user's hands.
