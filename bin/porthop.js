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

if (process.argv.includes('--help') || process.argv.includes('-h') || process.argv.length <= 1) {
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

const [command, ...rest] = process.argv.slice(2);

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
    case 'authtoken':
      cmdAuthtoken(rest);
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

function cmdHttp(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      subdomain: { type: 'string' },
      'host-header': { type: 'string' },
      'no-inspect': { type: 'boolean' },
      insecure: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 1) fail('usage: porthop http <localPort> [--subdomain name] [--host-header rewrite] [--no-inspect]');
  if (values['host-header'] != null && values['host-header'] !== 'rewrite') {
    fail('--host-header only accepts "rewrite"');
  }
  const localPort = positionals[0];
  if (!/^\d+$/.test(String(localPort))) fail(`local port "${localPort}" is not numeric`);
  import('../src/client.js')
    .then(({ runHttpTunnel }) => runHttpTunnel(localPort, {
      subdomain: values.subdomain,
      hostHeader: values['host-header'],
      inspect: !values['no-inspect'],
      insecure: values.insecure,
    }))
    .catch((err) => fail(String(err.message ?? err)));
}

function cmdAuthtoken(argv) {
  const { positionals } = parseArgs({
    args: argv,
    options: {},
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 1) fail('usage: porthop authtoken <TOKEN>');
  const token = String(positionals[0]);
  if (/\s/.test(token)) fail('token must not contain whitespace');
  import('../src/config.js')
    .then(({ saveConfig, configPath }) => {
      const cfg = saveConfig({ authtoken: token });
      process.stdout.write(
        `${colorize(ansi.green, 'authtoken saved')} → ${configPath()}\n`
        + `next: porthop config set-server <your-server-host>\n`,
      );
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
  process.stdout.write(
    `porthop v${VERSION}, a tiny self-hosted ngrok

  server side (on your VPS):
    porthop server --domain tunnel.example.com [--port 8080] [--host 0.0.0.0]
                    [--tokens tokens.json] [--token <t>]... [--ask-port 8081]
                    [--scheme http]

  client side (on your machine):
    porthop authtoken <TOKEN>
    porthop config set-server tunnel.example.com      # plain host, optional :port
    porthop config show
    porthop http 8081                                 # random 6-char subdomain
    porthop http 3000 --subdomain myapp               # request a fixed subdomain
    porthop http 3000 --host-header rewrite           # rewrite Host: localhost:3000
    porthop http 3000 --no-inspect                    # disable the 127.0.0.1:4040 UI
    porthop http 3000 --insecure                      # use ws:// (dev against localhost)

  help: porthop help | porthop <cmd> ... --help via man page of this README
`,
  );
}
