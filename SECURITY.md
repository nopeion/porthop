# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately
through GitHub instead: open the repository's **Security** tab and choose
**Report a vulnerability**, or go straight to
<https://github.com/nopeion/porthop/security/advisories/new>.

Include:

- the porthop version (`porthop --version`) and Node.js version
- whether it affects the server, the client, the owner panel or the installer
- steps to reproduce, and what an attacker could do with it

porthop is maintained by one person, so reports are handled on a best-effort
basis. Please give a fix time to ship before disclosing the problem publicly.

## Supported versions

Security fixes go into the latest release on npm and the `main` branch.

## Scope

In scope: the tunnel server (routing, auth tokens, the owner panel at
`/_admin`), the client and its local inspector, and `deploy/install.sh`.

Out of scope: problems in the local service you expose through a tunnel.
A tunnel makes that service reachable by anyone who knows its URL, so only
expose what you would put on the internet yourself, and keep auth tokens
private.
