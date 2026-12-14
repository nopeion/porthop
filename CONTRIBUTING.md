# Contributing

Thanks for helping. porthop stays small on purpose: one runtime dependency
(`ws`), no build step, plain JavaScript on Node.js 20 or newer.

## Development

```sh
npm ci
npm test
```

The tests start real servers and clients on free local ports; they take a
few seconds. To try a change by hand without TLS:

```sh
node bin/porthop.js server --domain localhost:8080 --scheme http --token devtoken
node bin/porthop.js authtoken devtoken --server localhost:8080
node bin/porthop.js http 3000 --insecure
# → http://<name>.localhost:8080
```

## Pull requests

- Keep a change focused, and add a test that fails without it.
- No new runtime dependencies.
- For a change users will notice, add a line under `## [Unreleased]` at the
  top of `CHANGELOG.md`.
- `deploy/install.sh` must pass `shellcheck -S warning`. CI also runs it end
  to end on Ubuntu 22.04, 24.04 and 26.04 (x64) and on 24.04 (arm64).

Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Releasing (maintainers)

1. Rename `## [Unreleased]` in `CHANGELOG.md` to the new version and date.
2. Run `npm version <x.y.z> --no-git-tag-version` and set `VERSION` in
   `src/util.js` to the same value (a test checks that they match).
3. Commit, push, then tag and push the tag: `git tag v<x.y.z> && git push origin v<x.y.z>`.
   The release workflow tests the tag, stages it on npm with provenance and
   creates the GitHub release from the changelog entry.
4. Approve the staged version, which asks for your 2FA:
   `npm stage list porthop`, then `npm stage approve <stage-id>` (or use the
   Staged Packages tab on npmjs.com). Do it soon: an unapproved stage expires
   and its version number cannot be used again.
