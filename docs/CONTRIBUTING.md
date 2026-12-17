# Contributing to dsh-cc-bridge

Thanks for helping. Reporting a bug, pointing out a missing step or sharing a confusing error can make the bridge better. You don’t need to write code or spend Claude quota to help.

## Report a problem or suggest an improvement

Check [Troubleshooting](troubleshooting.md) and search [Issues](https://github.com/LocalhostRonin/dsh-cc-bridge/issues) first. If someone has reported the same problem, add what you found there. Otherwise, open an issue.

Already fixed a compatibility problem in your fork? Telling us which versions didn’t work together helps, even if you don’t send a pull request.

- **Bug:** Include the bridge, dsh and Node versions, the smallest steps that reproduce it, what you expected and what happened. Include the error code if you have one. For a session problem, the `mode` and `reason` fields help; leave out the session ID.
- **Idea:** Describe what you’re trying to do, what gets in the way and one example of the result you’d like.

Issues and pull requests are public. Leave out credentials, private prompts, transcripts, raw logs, configuration files, account details and identifying paths. Review screenshots and examples before sharing them.

**Security concern?** Don’t post details publicly. Look for “Report a vulnerability” under [Security](https://github.com/LocalhostRonin/dsh-cc-bridge/security). If it’s unavailable, open an issue asking only for a private contact.

## Proposing a change to this project

Small documentation fixes and focused bug fixes with regression tests can go straight to a pull request. For anything else, ask in an issue and wait for a maintainer’s invitation before starting.

Keep discussion kind and specific. Focus on the change, not the person.

## Send a pull request

1. Fork this repository with the `dev` branch included. Create a topic branch from the latest `dev`. Use a full Git clone, not a shallow clone or a ZIP: the tests check Git history.
2. Keep each pull request to one change. For documentation, preview the page and follow its links. For code, use the checks below.
3. Open the pull request against **`LocalhostRonin/dsh-cc-bridge` → `dev`**, not `main`. Link the issue if there is one. Describe the problem, what changed, what you checked and anything you couldn’t verify.

## Check a code change

Use Node 24 for the commands below. See [Development](development.md) for other supported versions and the full checks.

```sh
npm ci
npm run prepack
npm run coverage
```

`prepack` runs lint, type checks, tests and the build. It doesn’t publish anything. The tests run offline without a Claude login. Live checks can use your quota and aren’t required for a pull request.

- For a bug fix, include an offline test that fails before the fix and passes afterward. Keep the coverage floor intact.
- If you change how the bridge tracks what Claude Code has seen, update and check the [Quint session model](../specs/session-continuity/README.md) before changing the code.
- When you change `src/`, include any resulting `lib/` changes in the same commit. CI checks that rebuilding leaves the tree clean.

Contribute only work you have the right to share under the project’s [MIT license](../LICENSE).
