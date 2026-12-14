# Security policy

## Reporting a vulnerability

Do not open a public issue for a security problem. Report it privately on
GitHub instead: open the repository's **Security** tab and choose **Report a
vulnerability**, or go to
<https://github.com/nopeion/porthop/security/advisories/new>.

Please include:

- the porthop and Node.js versions (`porthop --version`, `node --version`)
- the part affected: server, client, owner panel, inspector or installer
- steps to reproduce, and what an attacker could do with it

porthop has one maintainer, so reports are handled as time allows. Please
allow time for a fix to ship before you disclose the problem.

## Supported versions

Fixes go into the latest release on npm and the `main` branch.

## Scope

In scope: the tunnel server (routing, keys, the owner panel at `/_admin`),
the client, its inspector and `porthop serve`, and `deploy/install.sh`.

Out of scope: problems in the app you expose through a tunnel. A tunnel makes
that app reachable by anyone who knows the address, so expose only what you
would put on the internet, protect it with `--basic-auth` or `--allow-ip`
where needed, and keep keys private.
