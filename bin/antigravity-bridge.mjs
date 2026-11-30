#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  atomicWriteFile,
  PatchError,
  runPacmanHook,
  runPatchOrSync,
  runRestore,
  runSelfTest,
  runVerify,
} from '../src/asar.mjs';
import { variantsFor } from '../src/catalog.mjs';
import {
  buildSampleConfig,
  ConfigError,
  ConfigLoader,
  defaultConfigPath,
  defaultDataDir,
  loadConfigFile,
  MODEL_PREFIX,
  resolveApiKey,
} from '../src/config.mjs';
import { getAdapter, startBridgeServer } from '../src/proxy.mjs';
import { resolveProxyUrl } from '../src/wire.mjs';

const PKG_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
const VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(PKG_PATH, 'utf8')).version || '0.1.0';
  } catch {
    return '0.1.0';
  }
})();

const HELP_TEXT = `antigravity-bridge v${VERSION}
Local loopback bridge bringing third-party models natively into Antigravity Desktop (Linux).

Usage:
  antigravity-bridge <command> [options]

Commands:
  serve         Start the 127.0.0.1 loopback proxy server (hot-reads config.json)
  init          Generate an anonymized template config.json (0600)
  probe         Test configured external model(s) through native protocol adapters
  self-test     Read-only ASAR round-trip, dist/lsDefaults.js anchor & V8 syntax check
  patch         Apply append-only AGY_CLOUD_CODE_ENDPOINT hook to app.asar with backup
  sync          Post-upgrade idempotent sync for Pacman Hook (refreshes backup on upgrade)
  verify        Entry-level ASAR health check (coexists with antigravity-uipatch) + config check
  restore       Atomically restore pristine app.asar from paired backup
  pacman-hook   Print or write a root-audited 98-antigravity-bridge.hook

Common Options:
  --config <path>       Path to config.json (default: ~/.config/antigravity-bridge/config.json)
  --data-dir <path>     Path to runtime data directory (default: ~/.local/share/antigravity-bridge)
  --listen <host:port>  Override loopback listen address for serve (e.g. 127.0.0.1:18425)
  --model <id>          Model id or variant id to probe (default: probe all configured models)
  --tool-test           Include a function tool declaration during probe
  --timeout <ms>        Per-model timeout in milliseconds for probe (default: 30000)
  --install-dir <path>  Antigravity install directory (default: /opt/Antigravity)
  --backup-dir <path>   Override ASAR backup directory
  --user <username>     Target non-root desktop user when running under sudo/root
  --script-path <path>  Installed script path for pacman-hook
  --write <path>        Destination file for pacman-hook (performs root-chain security audit)
  --dry-run             Validate without writing any files
  --force               Allow overwriting existing config (init) or non-exact restore
  --quiet               Suppress non-error output for patch/sync
  -h, --help            Show this help message
  -v, --version         Show version
`;

export function parseArgs(argv) {
  const opts = {
    command: null,
    config: null,
    dataDir: null,
    listen: null,
    model: null,
    toolTest: false,
    timeout: 30000,
    installDir: null,
    backupDir: null,
    user: null,
    scriptPath: null,
    writePath: null,
    dryRun: false,
    force: false,
    quiet: false,
    help: false,
    version: false,
  };

  const valueFlags = new Map([
    ['--config', 'config'],
    ['--data-dir', 'dataDir'],
    ['--listen', 'listen'],
    ['--model', 'model'],
    ['--timeout', 'timeout'],
    ['--install-dir', 'installDir'],
    ['--backup-dir', 'backupDir'],
    ['--user', 'user'],
    ['--script-path', 'scriptPath'],
    ['--write', 'writePath'],
  ]);

  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      opts.version = true;
      continue;
    }
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (arg === '--force') {
      opts.force = true;
      continue;
    }
    if (arg === '--quiet' || arg === '-q') {
      opts.quiet = true;
      continue;
    }
    if (arg === '--tool-test') {
      opts.toolTest = true;
      continue;
    }

    let flagName = arg;
    let inlineValue;
    const eqIdx = arg.indexOf('=');
    if (arg.startsWith('--') && eqIdx > 2) {
      flagName = arg.slice(0, eqIdx);
      inlineValue = arg.slice(eqIdx + 1);
    }
    if (valueFlags.has(flagName)) {
      const key = valueFlags.get(flagName);
      const val = inlineValue !== undefined ? inlineValue : argv[++i];
      if (val === undefined || val.trim() === '' || (inlineValue === undefined && val.startsWith('--'))) {
        throw new PatchError(`Option ${flagName} requires a value`, 2);
      }
      if (key === 'timeout') {
        const parsed = Number(val);
        if (!Number.isInteger(parsed) || parsed < 1000) {
          throw new PatchError('--timeout must be an integer >= 1000 (ms)', 2);
        }
        opts.timeout = parsed;
      } else {
        opts[key] = val;
      }
      continue;
    }

    if (arg.startsWith('-')) {
      throw new PatchError(`Unknown option: ${arg}`, 2);
    }
    positional.push(arg);
  }

  opts.command = positional[0] || null;
  opts.positional = positional.slice(1);
  return opts;
}

function cmdInit(opts, { out = console.log } = {}) {
  const configPath = path.resolve(opts.config || defaultConfigPath());
  const sample = JSON.stringify(buildSampleConfig(), null, 2) + '\n';
  if (opts.dryRun) {
    out(`dry-run: would write sample config to ${configPath} (mode 0600, 0 files written)\n`);
    out(sample);
    return 0;
  }
  if (fs.existsSync(configPath) && !opts.force) {
    throw new PatchError(
      `Config file already exists at ${configPath}.\nPass --force to overwrite it.`,
      1
    );
  }
  atomicWriteFile(configPath, sample, { mode: 0o600, dirMode: 0o700 });
  out(`Created sample configuration: ${configPath} (mode 0600)`);
  out('Edit providers/models to match your setup, then test with: antigravity-bridge probe');
  return 0;
}

async function cmdServe(opts, { out = console.log, env = process.env } = {}) {
  const configPath = path.resolve(opts.config || defaultConfigPath(env));
  const dataDir = path.resolve(opts.dataDir || defaultDataDir(env));
  const loader = new ConfigLoader(configPath, { listenOverride: opts.listen || undefined });
  const initialConfig = loader.load();
  const resolvedCloudProxy = resolveProxyUrl(initialConfig.upstreamCloudEndpoint, {
    upstreamProxy: initialConfig.upstreamProxy,
    env,
  });

  const bridge = await startBridgeServer({
    configLoader: loader,
    dataDir,
    env,
  });

  const variantCount = initialConfig.models.reduce(
    (sum, m) => sum + variantsFor(m).variants.length,
    0
  );

  out(`antigravity-bridge v${VERSION} listening on ${bridge.url}`);
  out(`  config   : ${configPath} (hot-read on fetchAvailableModels / listExperiments)`);
  out(`  data dir : ${dataDir}`);
  out(`  upstream : ${initialConfig.upstreamCloudEndpoint} (${resolvedCloudProxy ? `via proxy ${resolvedCloudProxy.origin}` : 'direct'})`);
  out(`  models   : ${initialConfig.models.length} model(s), ${variantCount} variant(s)`);
  out(`  env hint : AGY_CLOUD_CODE_ENDPOINT="${bridge.url}"`);

  let closing = false;
  const shutdown = async (signalName) => {
    if (closing) return;
    closing = true;
    out(`\n[antigravity-bridge] Received ${signalName}; shutting down cleanly...`);
    await bridge.close();
    process.exit(0);
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  await new Promise(() => {});
}

async function cmdProbe(opts, { out = console.log, env = process.env } = {}) {
  const configPath = path.resolve(opts.config || defaultConfigPath(env));
  const config = loadConfigFile(configPath);
  if (!config.models.length) {
    out(`No models configured in ${configPath}.`);
    return 0;
  }

  const targets = [];
  if (opts.model) {
    const query = opts.model.trim();
    for (const modelConfig of config.models) {
      const { group, variants } = variantsFor(modelConfig);
      if (modelConfig.id === query || group === query) {
        targets.push(variants[0]);
      } else {
        const match = variants.find((v) => v.id === query || `${MODEL_PREFIX}${query}` === v.id);
        if (match) targets.push(match);
      }
    }
    if (!targets.length) {
      throw new PatchError(
        `No configured model matched --model "${opts.model}" in ${configPath}`,
        2
      );
    }
  } else {
    for (const modelConfig of config.models) {
      targets.push(variantsFor(modelConfig).variants[0]);
    }
  }

  let failures = 0;
  for (const variant of targets) {
    const { modelConfig, effort } = variant;
    const provider = config.providers[modelConfig.provider];
    const startMs = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${opts.timeout}ms`)), opts.timeout);

    try {
      const apiKey = resolveApiKey(provider.apiKey, env);
      const adapter = getAdapter(modelConfig.protocol);
      const request = {
        systemInstruction: {
          parts: [{ text: 'You are a terse health-check probe. Reply concisely.' }],
        },
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: opts.toolTest
                  ? 'Call the echo_ping tool with message "ok".'
                  : 'Reply with exactly the word OK.',
              },
            ],
          },
        ],
        generationConfig: { maxOutputTokens: Math.min(2048, modelConfig.maxOutputTokens) },
        ...(opts.toolTest
          ? {
              tools: [
                {
                  functionDeclarations: [
                    {
                      name: 'echo_ping',
                      description: 'Echoes a short health-check message.',
                      parameters: {
                        type: 'OBJECT',
                        properties: { message: { type: 'STRING' } },
                        required: ['message'],
                      },
                    },
                  ],
                },
              ],
            }
          : {}),
      };

      let textOut = '';
      let thoughtOut = '';
      const toolCalls = [];
      let usage = null;

      await adapter({
        provider,
        apiKey,
        modelConfig,
        request,
        reasoningEffort: effort,
        cache: { key: `agy-bridge-probe-${modelConfig.id}` },
        signal: controller.signal,
        upstreamProxy: config.upstreamProxy,
        env,
        onChunk: async (chunk) => {
          if (chunk.usageMetadata) usage = chunk.usageMetadata;
          for (const candidate of chunk.candidates || []) {
            for (const part of candidate.content?.parts || []) {
              if (part.thought && typeof part.text === 'string') thoughtOut += part.text;
              else if (typeof part.text === 'string') textOut += part.text;
              else if (part.functionCall) toolCalls.push(part.functionCall.name);
            }
          }
        },
      });

      if (opts.toolTest && toolCalls.length === 0) {
        throw new Error('Tool test requested echo_ping, but model returned no tool calls');
      }
      if (!opts.toolTest && !textOut && !thoughtOut && toolCalls.length === 0) {
        throw new Error('Model returned an empty response');
      }

      const ms = Date.now() - startMs;
      const preview = textOut.replace(/\s+/g, ' ').trim().slice(0, 60);
      const usageSummary = usage
        ? `in=${usage.promptTokenCount ?? 0} cached=${usage.cachedContentTokenCount ?? 0} out=${usage.candidatesTokenCount ?? 0}`
        : 'usage=none';
      const extras = [
        thoughtOut ? `thought=${thoughtOut.length}ch` : null,
        toolCalls.length ? `tools=[${toolCalls.join(',')}]` : null,
        preview ? `reply=${JSON.stringify(preview)}` : null,
      ]
        .filter(Boolean)
        .join(' ');
      out(
        `[OK]   ${variant.id} (${modelConfig.protocol} -> ${provider.baseUrl}, ${ms}ms) ${usageSummary} ${extras}`
      );
    } catch (error) {
      failures += 1;
      const ms = Date.now() - startMs;
      out(
        `[FAIL] ${variant.id} (${modelConfig.protocol} -> ${provider.baseUrl}, ${ms}ms): ${error.message}`
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return failures === 0 ? 0 : 1;
}

function cmdVerifyWithConfig(opts, { out = console.log, env = process.env } = {}) {
  const { hooked, problems, account } = runVerify(opts, { out, deferSummary: true, env });
  const explicitConfig = Boolean(opts.config);
  const configPath = opts.config
    ? path.resolve(opts.config)
    : env.AGY_BRIDGE_CONFIG
      ? path.resolve(env.AGY_BRIDGE_CONFIG)
      : account?.user
        ? path.join(account.home, '.config', 'antigravity-bridge', 'config.json')
        : path.resolve(defaultConfigPath(env));

  if (explicitConfig || fs.existsSync(configPath)) {
    try {
      const cfg = loadConfigFile(configPath);
      const variantCount = cfg.models.reduce((sum, m) => sum + variantsFor(m).variants.length, 0);
      out(`config    : ${configPath} (OK: ${cfg.models.length} model(s), ${variantCount} variant(s), listen=${cfg.listen.raw})`);
    } catch (err) {
      out(`config    : ERROR - ${err.message}`);
      problems.push(`config validation failed: ${err.message}`);
    }
  } else {
    out(`config    : ${configPath} (not initialized yet; run 'antigravity-bridge init')`);
  }

  if (problems.length > 0) {
    out(`unhealthy : ${problems.length} problem(s)`);
    for (const p of problems) out(`  - ${p}`);
    return 1;
  }
  out('healthy   : OK');
  return hooked ? 0 : 1;
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const opts = parseArgs(argv);
    if (opts.version) {
      console.log(`antigravity-bridge ${VERSION}`);
      return 0;
    }
    if (opts.help || !opts.command) {
      console.log(HELP_TEXT);
      return opts.help ? 0 : 2;
    }

    switch (opts.command) {
      case 'serve':
        await cmdServe(opts);
        return 0;
      case 'init':
        return cmdInit(opts);
      case 'probe':
        return await cmdProbe(opts);
      case 'self-test':
        return runSelfTest(opts);
      case 'patch':
      case 'install':
        return runPatchOrSync(opts, { mode: 'patch' });
      case 'sync':
        return runPatchOrSync(opts, { mode: 'sync' });
      case 'verify':
      case 'status':
        return cmdVerifyWithConfig(opts);
      case 'restore':
      case 'uninstall':
        return runRestore(opts);
      case 'pacman-hook':
        return runPacmanHook(opts);
      default:
        throw new PatchError(`Unknown command "${opts.command}". Run with --help for usage.`, 2);
    }
  } catch (err) {
    if (err instanceof PatchError) {
      console.error(`error: ${err.message}`);
      return err.exitCode;
    }
    if (err instanceof ConfigError) {
      console.error(`config error: ${err.message}`);
      return 2;
    }
    console.error(`error: ${err.message}`);
    return 1;
  }
}

const isEntrypoint =
  process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
