#!/usr/bin/env node
// porthop CLI. Thin dispatch over util.parseArgs (no commander).
import { parseArgs } from 'node:util';
import process from 'node:process';
import { setColorEnabled, colorize, ansi, VERSION } from '../src/util.js';

setColorEnabled(process.stdout.isTTY === true && !process.env.NO_COLOR);

if (process.argv.includes('--version') || process.argv.includes('-v')) {
  process.stdout.write(`porthop v${VERSION}\n`);
  process.exit(0);
}

if (process.argv.includes('--help') || process.argv.includes('-h') || process.argv.length <= 2) {
  printUsage();
  process.exit(0);
}

process.on('uncaughtException', (err) => {
  process.stderr.write(`${colorize(ansi.red, `porthop: uncaught exception: ${err.stack ?? err.message}`)}\n`);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  process.stderr.write(`${colorize(ansi.red, `porthop: unhandled rejection: ${err?.stack ?? err?.message ?? err}`)}\n`);
});

const COMMANDS = new Set(['server', 'http', 'serve', 'authtoken', 'keys', 'config', 'help']);
let [command, ...rest] = process.argv.slice(2);
// `porthop 3000` is `porthop http 3000`.
if (command !== undefined && !COMMANDS.has(command) && looksLikeTarget(command)) {
  rest = [command, ...rest];
  command = 'http';
}

function looksLikeTarget(value) {
  return /^\d{1,5}$/.test(value)
    || /^https?:\/\//i.test(value)
    || /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):\d{1,5}$/i.test(value);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  // Set up here so Ctrl+C always terminates the process if a run function has
  // not yet installed its own graceful handler.
  process.on(signal, () => setTimeout(() => process.exit(0), 900).unref());
}

try {
  switch (command) {
    case 'server':
      cmdServer(rest);
      break;
    case 'http':
      cmdHttp(rest);
      break;
    case 'serve':
      cmdServe(rest);
      break;
    case 'authtoken':
      cmdAuthtoken(rest);
      break;
    case 'keys':
      cmdKeys(rest);
      break;
    case 'config':
      cmdConfig(rest);
      break;
    case 'help':
      printUsage();
      break;
    default:
      printUsage();
      fail(`unknown command "${command}"`);
  }
} catch (err) {
  // parseArgs TypeError or a validation error from the run functions.
  fail(String(err.message ?? err));
}

function fail(msg) {
  process.stderr.write(`${colorize(ansi.red, `porthop: ${msg}`)}\n`);
  process.exit(1);
}

function cmdServer(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      'ask-port': { type: 'string' },
      domain: { type: 'string' },
      tokens: { type: 'string' },
      token: { type: 'string', multiple: true },
      scheme: { type: 'string' },
    },
    allowPositionals: false,
    strict: true,
  });
  if (!values.domain) fail('porthop server requires --domain <host> (e.g. tunnel.example.com)');
  // Lazy imports keep `porthop --help` instant.
  import('../src/server.js')
    .then(({ runServer }) => runServer({
      host: values.host,
      port: values.port ?? 8080,
      'ask-port': values['ask-port'],
      domain: values.domain,
      tokens: values.tokens,
      token: values.token,
      scheme: values.scheme,
    }))
    .catch((err) => fail(String(err.message ?? err)));
}

// Options shared by `porthop http` and `porthop serve`. A function: the
// commands run while this file is still loading.
function tunnelOptionSpec() {
  return {
    subdomain: { type: 'string' },
    'basic-auth': { type: 'string' },
    'allow-ip': { type: 'string' },
    ttl: { type: 'string' },
    'no-inspect': { type: 'boolean' },
    'no-copy': { type: 'boolean' },
    insecure: { type: 'boolean' },
  };
}

function tunnelOptions(values) {
  return {
    subdomain: values.subdomain,
    // The environment keeps the password out of the process list.
    basicAuth: values['basic-auth'] ?? (process.env.PORTHOP_BASIC_AUTH || undefined),
    allowIp: values['allow-ip'],
    ttl: values.ttl,
    inspect: !values['no-inspect'],
    noCopy: values['no-copy'],
    insecure: values.insecure,
  };
}

function cmdHttp(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { ...tunnelOptionSpec(), 'host-header': { type: 'string' } },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 1) {
    fail('usage: porthop http <port | host:port | https://host:port> [options]  (see porthop --help)');
  }
  if (values['host-header'] != null && values['host-header'] !== 'rewrite') {
    fail('--host-header only accepts "rewrite"');
  }
  import('../src/client.js')
    .then(({ runHttpTunnel }) => runHttpTunnel(positionals[0], {
      ...tunnelOptions(values),
      hostHeader: values['host-header'],
    }))
    .catch((err) => fail(String(err.message ?? err)));
}

function cmdServe(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: tunnelOptionSpec(),
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length > 1) fail('usage: porthop serve [folder] [options]  (see porthop --help)');
  const folder = positionals[0] ?? '.';
  Promise.all([import('../src/serve.js'), import('../src/client.js')])
    .then(async ([{ startStaticServer }, { runHttpTunnel }]) => {
      const site = await startStaticServer(folder);
      try {
        runHttpTunnel(`127.0.0.1:${site.port}`, {
          ...tunnelOptions(values),
          targetLabel: `folder ${folder}`,
          onStop: () => site.close(),
        });
      } catch (err) {
        site.close();
        throw err;
      }
    })
    .catch((err) => fail(String(err.message ?? err)));
}

function cmdAuthtoken(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      server: { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 1) fail('usage: porthop authtoken <TOKEN> [--server <host>]');
  const token = String(positionals[0]);
  if (/\s/.test(token)) fail('token must not contain whitespace');
  import('../src/config.js')
    .then(({ saveConfig, configPath, normalizeServerHost }) => {
      const patch = { authtoken: token };
      if (values.server !== undefined) patch.server = normalizeServerHost(values.server);
      const cfg = saveConfig(patch);
      let out = `${colorize(ansi.green, 'authtoken saved')} → ${configPath()}\n`;
      if (patch.server) out += `${colorize(ansi.green, 'server saved')}: ${patch.server}\n`;
      out += cfg.server
        ? `ready: porthop http <local-port>\n`
        : `next: porthop config set-server <your-server-host>\n`;
      process.stdout.write(out);
    })
    .catch((err) => fail(String(err.message ?? err)));
}

// Server-side key management on the tokens file. A running server picks up
// the change on its own within a few seconds.
function cmdKeys(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      tokens: { type: 'string' },
      name: { type: 'string' },
      subdomain: { type: 'string' },
      'any-subdomain': { type: 'boolean' },
      json: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  });
  const [action, idArg] = positionals;
  const usage = 'usage: porthop keys create [--name label] [--subdomain name] [--any-subdomain] [--json]\n'
    + '       porthop keys list [--json]\n'
    + '       porthop keys revoke <id>\n'
    + '       (all take --tokens <file>, default $PORTHOP_TOKENS)';
  if (!['create', 'list', 'revoke'].includes(action)) fail(usage);
  if (positionals.length !== (action === 'revoke' ? 2 : 1)) fail(usage);
  const tokensPath = values.tokens ?? process.env.PORTHOP_TOKENS;
  if (!tokensPath) fail('porthop keys needs --tokens <file> (or PORTHOP_TOKENS)');
  const domain = process.env.PORTHOP_DOMAIN || undefined;

  Promise.all([import('../src/token-store.js'), import('../src/util.js')])
    .then(([{ TokenStore }, { randomSubdomain, RESERVED_SUBDOMAINS }]) => {
      const store = new TokenStore(tokensPath, [], { quiet: true });
      if (action === 'list') {
        const keys = store.list();
        if (values.json) {
          process.stdout.write(`${JSON.stringify(keys, null, 2)}\n`);
          return;
        }
        if (keys.length === 0) {
          process.stdout.write('no keys yet. Create one: porthop keys create --name <label>\n');
          return;
        }
        const rows = [['ID', 'NAME', 'SUBDOMAIN', 'CREATED']];
        for (const key of keys) {
          const subdomain = `${key.subdomain ?? '(random)'}${key.anySubdomain ? ' +any' : ''}`;
          rows.push([key.id, key.name, subdomain, key.createdAt?.slice(0, 10) ?? '-']);
        }
        const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
        for (const row of rows) {
          process.stdout.write(`${row.map((cell, column) => cell.padEnd(widths[column])).join('  ').trimEnd()}\n`);
        }
        return;
      }

      if (action === 'revoke') {
        const matches = store.list().filter((key) => key.id === idArg || key.id.startsWith(idArg));
        if (matches.length === 0) fail(`no key with id "${idArg}"`);
        if (matches.length > 1) fail(`id "${idArg}" matches ${matches.length} keys; give more characters`);
        store.revoke(matches[0].id);
        process.stdout.write(`revoked ${matches[0].id} (${matches[0].name})\n`);
        return;
      }

      let subdomain = values.subdomain?.trim().toLowerCase();
      if (!subdomain) {
        do subdomain = randomSubdomain(6);
        while (RESERVED_SUBDOMAINS.has(subdomain) || store.isReservedForOtherToken('', subdomain));
      }
      const key = store.create({
        name: values.name ?? 'default',
        subdomain,
        anySubdomain: values['any-subdomain'] === true,
      });
      const url = domain ? `https://${key.subdomain}.${domain}` : undefined;
      if (values.json) {
        const shown = { id: key.id, name: key.name, subdomain: key.subdomain, anySubdomain: !key.allowed_subdomains, token: key.token };
        if (url) shown.url = url;
        process.stdout.write(`${JSON.stringify(shown, null, 2)}\n`);
        return;
      }
      let out = `${colorize(ansi.green, 'key created')}: ${key.name} (id ${key.id})\n`
        + `  stable URL  ${url ?? `${key.subdomain}.<your domain>`}${key.allowed_subdomains ? '' : ' (other subdomains allowed too)'}\n`
        + `  secret      ${key.token}\n`
        + `  The secret is shown only once. A running server picks the key up within a few seconds.\n`;
      out += `\non the client:\n  porthop authtoken ${key.token} --server ${domain ?? '<your domain>'}\n  porthop http 3000\n`;
      process.stdout.write(out);
    })
    .catch((err) => fail(String(err.message ?? err)));
}

function cmdConfig(argv) {
  const { positionals } = parseArgs({
    args: argv,
    options: {},
    allowPositionals: true,
    strict: true,
  });
  const [sub, value] = positionals;
  import('../src/config.js')
    .then(async ({ saveConfig, loadConfig, configPath, normalizeServerHost }) => {
      if (sub === 'set-server') {
        if (positionals.length !== 2) fail('usage: porthop config set-server <host>[:port]');
        const server = normalizeServerHost(value);
        saveConfig({ server });
        process.stdout.write(`${colorize(ansi.green, 'server saved')}: ${server}\n(without --insecure the client will use ${`wss://${server}/_control`})\n`);
        return;
      }
      if (sub === 'show') {
        const cfg = loadConfig();
        const shown = {
          configPath: configPath(),
          server: cfg.server ?? '(not set)',
          authtoken: cfg.authtoken ? `${String(cfg.authtoken).slice(0, 6)}…` : '(not set)',
        };
        process.stdout.write(`${JSON.stringify(shown, null, 2)}\n`);
        return;
      }
      printUsage();
      fail(`unknown config subcommand "${sub ?? ''}" (expected set-server <host> or show)`);
    })
    .catch((err) => fail(String(err.message ?? err)));
}

function printUsage() {
  process.stdout.write(`porthop v${VERSION}: share a local app over HTTPS from your own server

Usage
  porthop <port>                       same as porthop http <port>
  porthop http <target> [options]      target: 3000, host:port or https://host:port
  porthop serve [folder] [options]     share a folder (default: the current one)
  porthop authtoken <key> --server <host>
  porthop config show
  porthop config set-server <host>

Options for http and serve
  --subdomain <name>       ask for this subdomain
  --basic-auth <user:pw>   ask visitors for a password (or set PORTHOP_BASIC_AUTH)
  --allow-ip <list>        allow only these addresses or ranges, comma separated
  --ttl <duration>         close the tunnel after 30m, 2h, 1d and so on
  --host-header rewrite    send the target's host as Host (http only)
  --no-inspect             turn off the inspector at http://127.0.0.1:4040
  --no-copy                do not copy the address to the clipboard
  --insecure               use ws:// for a server without TLS (local testing)

Server
  porthop server --domain <host> [--port 8080] [--host 0.0.0.0] [--tokens tokens.json]
                 [--token <key>]... [--ask-port 8081] [--scheme http]
  porthop keys create [--name laptop] [--subdomain name] [--any-subdomain] [--json]
  porthop keys list [--json]
  porthop keys revoke <id>
  Key commands use --tokens <file> or PORTHOP_TOKENS.

Docs: https://github.com/nopeion/porthop
`);
}
