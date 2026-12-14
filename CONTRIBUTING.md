# Contributing

porthop stays small on purpose: plain JavaScript, no build step, Node.js 20
or newer, and `ws` as the only runtime dependency. Changes that keep it that
way are the easiest to accept.

## Setup

```sh
npm ci
npm test
```

The tests start real servers and clients on free local ports and take a few
seconds. To try a change by hand without TLS:

```sh
node bin/porthop.js server --domain localhost:8080 --scheme http --token devtoken
node bin/porthop.js authtoken devtoken --server localhost:8080
node bin/porthop.js 3000 --insecure
```

## Pull requests

- Keep each pull request to one change, with a test that fails without it.
- Do not add runtime dependencies.
- Note user-visible changes under `## [Unreleased]` at the top of
  `CHANGELOG.md`.
- `deploy/install.sh` must pass `shellcheck -S warning`. CI also runs it end
  to end on Ubuntu.

Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## Releases

For maintainers:

1. In `CHANGELOG.md`, rename `## [Unreleased]` to the new version and date.
2. Run `npm version <x.y.z> --no-git-tag-version` and set `VERSION` in
   `src/util.js` to match. A test checks that the two agree.
3. Commit and push, then push a tag: `git tag v<x.y.z> && git push origin v<x.y.z>`.
   The release workflow tests the tag, stages it on npm with provenance and
   creates the GitHub release from the changelog.
4. Approve the staged version with two-factor authentication:
   `npm stage list porthop`, then `npm stage approve <id>`, or use the Staged
   Packages tab on npmjs.com. Unapproved versions expire, and npm never
   accepts their number again.
