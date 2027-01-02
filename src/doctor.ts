/**
 * Preflight Check (Doctor) Script
 * 
 * Why it is written this way:
 * 1. Fail-Fast Diagnostics: Instead of crashing deep within the application logic when a required
 *    resource is missing (e.g., Ollama is down, port is bound), the `doctor` command acts as a 
 *    proactive health-check.
 * 2. Actionable Feedback: Every check strictly reports a human-readable success/failure message 
 *    alongside an actionable `Fix` instruction.
 * 3. Graceful Network Tolerance: It uses non-throwing network checks (catching fetch/net errors)
 *    so the diagnostic tool itself doesn't crash if the environment is heavily misconfigured.
 */
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG } from './config.js';
import { cloudKeyProblem } from './cloud-key.js';
import { detectHardware, recommendPreset, recommendNumCtx, getPresetRank, MIN_RAM_GB, modelsForRam, ramPresets } from './hardware.js';
import { isPackageInstall } from './home-dir.js';
import { ledgerFileProblem, ledgerPermissionProblem } from './ledger/db.js';
import { getModelsFootprint } from './models/footprint.js';
import { getProviderRegistry } from './pricing/providers.js';
import { checkLocalModels } from './setup/local-models.js';
import { cliCommand, GATE_LOG_FILE, isStoppedByUser, portOwner, probeGate } from './setup/model-gate.js';
import { downstreamScript } from './setup/downstream-script.js';
import { findStrandedServers } from './setup/parent-watch.js';
import { toolSettings, UNROUTABLE_TOOLS } from './setup/tool-settings.js';
import { listenOnThisComputer } from './utils/local-only.js';

/**
 * Checks whether slm-gate's HTTP server could start on a port, by making exactly the binds it makes
 * (127.0.0.1 and ::1) and closing them again. A plain `listen(port)` would bind every interface, which
 * macOS allows next to a server bound to 127.0.0.1 only, so a busy port would look free.
 *
 * @param port - The network port number to check (e.g., 8788).
 * @returns A promise resolving to true if the port is free, false otherwise.
 */
async function checkPortFree(port: number): Promise<boolean> {
  try {
    const servers = await listenOnThisComputer({ handler: () => {}, port });
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    return true;
  } catch {
    return false;
  }
}

/** Days without a model-gate event before doctor warns that per-prompt savings are not measured. */
const MODEL_GATE_QUIET_DAYS = 7;

/**
 * The newest model-gate event in the ledger, benchmark runs excluded (they are not real traffic).
 * Opens the ledger read-only: doctor must not create or migrate it, which getDb() would.
 *
 * @returns The event's timestamp, null when there is none, or the error that stopped the read.
 */
function lastModelGateEventTs(): { ts: string | null; error?: string } {
  // A refused LEDGER_PATH is reported in step 8; a file it names relative to this folder is not the gates' ledger.
  if (CONFIG.LEDGER_PATH_PROBLEM || !fs.existsSync(CONFIG.LEDGER_PATH)) return { ts: null };
  let db: Database.Database | null = null;
  try {
    db = new Database(CONFIG.LEDGER_PATH, { readonly: true });
    const row = db.prepare("SELECT MAX(ts) AS ts FROM events WHERE layer = 'llm' AND (environment IS NULL OR environment != 'bench')").get() as { ts: string | null };
    return { ts: row.ts };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // A ledger that has never recorded an event has no table yet.
    return /no such table/i.test(message) ? { ts: null } : { ts: null, error: message };
  } finally {
    db?.close();
  }
}

/**
 * The Langfuse environments the gate's real traffic sits in: every environment in the ledger except
 * the benchmark's, plus the one new events go to. History can sit apart from new traffic — events
 * written before LANGFUSE_ENVIRONMENT defaulted to 'slm-gate' stay in 'default', because Langfuse
 * never moves a score to a new environment.
 */
function dashboardEnvironments(): { environments: string[]; error?: string } {
  const environments = new Set([CONFIG.LANGFUSE_ENVIRONMENT]);
  if (CONFIG.LEDGER_PATH_PROBLEM || !fs.existsSync(CONFIG.LEDGER_PATH)) return { environments: [...environments] };
  let db: Database.Database | null = null;
  try {
    db = new Database(CONFIG.LEDGER_PATH, { readonly: true });
    const rows = db.prepare("SELECT DISTINCT environment FROM events WHERE environment IS NOT NULL AND environment != 'bench'").all() as { environment: string }[];
    for (const row of rows) environments.add(row.environment);
    return { environments: [...environments].sort() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return /no such table/i.test(message) ? { environments: [...environments] } : { environments: [...environments], error: message };
  } finally {
    db?.close();
  }
}

/**
 * Main execution flow for the doctor command.
 * Sequentially tests critical dependencies: Hardware capabilities, Node version, Environment vars, Ollama and
 * the configured local models, Downstream MCP config, Ledger write-permissions, and the model gate (running,
 * or what holds its port). Then prints the setting that points each coding tool at the gate.
 * 
 * This function will force a process.exit(1) if any issues are detected, preventing the application
 * from starting in a broken state.
 * 
 * @example
 * // Usually invoked via CLI
 * // $ node dist/cli.js doctor
 * run().catch(err => console.error(err));
 */
async function run() {
  console.log('=== SMALL-LANGUAGE-MODEL-GATE DOCTOR ===\n');
  let issues = 0;

  /**
   * Helper to format and track the result of a single check.
   */
  function report(success: boolean, msg: string, fix?: string) {
    if (success) {
      console.log(`✓ ${msg}`);
    } else {
      console.log(`✗ ${msg}`);
      if (fix) console.log(`  Fix: ${fix}`);
      issues++;
    }
  }

  // 0. Hardware Check
  const hw = detectHardware();
  report(true, `Hardware: ${hw.totalRamGB}GB RAM, ${hw.arch}, ${hw.accelerator} accelerator${hw.unifiedMemory ? ' (Unified Memory)' : ''}`);
  report(hw.totalRamGB >= MIN_RAM_GB, `At least ${MIN_RAM_GB} GB of RAM (found ${hw.totalRamGB} GB)`,
    `slm-gate needs ${MIN_RAM_GB} GB of RAM or more, to keep both local models loaded next to your other apps.`);

  const recPreset = recommendPreset(hw.totalRamGB);
  const recNumCtx = recommendNumCtx(hw.totalRamGB);
  report(true, `Recommended settings: RAM_PRESET=${recPreset}, NUM_CTX=${recNumCtx}`);

  // Compare the user's specifically configured models against the defaults for their preset
  // This highlights potential mismatches where a user expects the performance of a preset but has overridden the models
  const defaultModelsForPreset = ramPresets[CONFIG.RAM_PRESET] || ramPresets['custom'];
  if (CONFIG.SLM_BRAIN_MODEL !== defaultModelsForPreset.brain || CONFIG.SLM_GATE_MODEL !== defaultModelsForPreset.gate) {
    console.log(`  Note: Configured models (${CONFIG.SLM_BRAIN_MODEL} + ${CONFIG.SLM_GATE_MODEL}) differ from preset defaults (${defaultModelsForPreset.brain} + ${defaultModelsForPreset.gate})`);
  }

  let memoryWarning = false;
  // Above 128 GB the recommendation is `custom`, and every preset fits.
  const recRank = recPreset === 'custom' ? Infinity : getPresetRank(recPreset);
  const curRank = getPresetRank(CONFIG.RAM_PRESET);

  if (recRank < curRank) {
    memoryWarning = true;
  }
  
  if (!memoryWarning && CONFIG.SLM_PROVIDER === 'ollama') {
    try {
      const footprint = await getModelsFootprint([CONFIG.SLM_BRAIN_MODEL, CONFIG.SLM_GATE_MODEL]);
      const totalBytes = Object.values(footprint).reduce((a, b) => a + b, 0);
      let totalGB = totalBytes / (1024 * 1024 * 1024);
      
      // If footprint is 0 (Ollama down or models not pulled yet), estimate sizes from the model name's parameter count
      if (totalGB === 0) {
        // Heuristic: ~0.7GB per billion parameters (typical for 4-bit/5-bit quants)
        const est = (m: string) => { const match = m.match(/(\d+(?:\.\d+)?)b/i); return match ? parseFloat(match[1]) * 0.7 : 0; };
        totalGB = est(CONFIG.SLM_BRAIN_MODEL) + est(CONFIG.SLM_GATE_MODEL);
      }

      // Warn if the combined model sizes exceed 70% of total physical RAM
      if (totalGB > hw.totalRamGB * 0.7) {
        memoryWarning = true;
      }
    } catch {
      // ignore
    }
  }

  // If a memory constraint is detected, actively intervene by writing a known-safe fallback configuration
  // The system or user can then choose to load this fallback instead of crashing
  if (memoryWarning) {
    const fallbackModels = modelsForRam(hw.totalRamGB);
    const fallbackConfig = {
      RAM_PRESET: recPreset,
      SLM_BRAIN_MODEL: fallbackModels.brain,
      SLM_GATE_MODEL: fallbackModels.gate,
      NUM_CTX: recNumCtx
    };
    const fallbackPath = path.join(CONFIG.HOME_DIR, '.slm-gate-fallback.json');
    fs.writeFileSync(fallbackPath, JSON.stringify(fallbackConfig, null, 2));
    
    report(false, `Memory constraint: Current models/preset likely exceed available memory (eviction/thrash risk).`, `A safe fallback config was written to .slm-gate-fallback.json`);
  }

  // 1. Node version check
  // Node 22 is the floor set by package.json `engines`: better-sqlite3 >= 13 (N-API prebuilds)
  // requires it, and it is the oldest release still receiving prebuilt binaries.
  const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
  report(nodeMajor >= 22, `Node version ≥ 22 (found v${process.versions.node})`, 'Upgrade Node.js to v22 or later.');

  // 2. .env presence and CONFIG parsing
  // The shared model gate reads only this file, never a coding tool's MCP env block, so without it the
  // gate runs on built-in default models (src/setup/model-gate.ts gateEnvironment).
  const envPath = path.join(CONFIG.HOME_DIR, '.env');
  const envExists = fs.existsSync(envPath);
  report(envExists, envExists ? `Settings file is present (${envPath})` : `No settings file (${envPath})`,
    `Run \`${cliCommand('init')}\`, then the \`ollama pull …\` line it prints, then \`${cliCommand('restart')}\`. The model gate reads only this file, so without it the gate uses built-in default models, whatever a coding tool's own settings say.`);
  report(true, 'Configuration parses successfully'); // If we reached here without throwing, CONFIG parsed correctly.

  // 3. Ollama and the local models the settings name (the same check the MCP server runs at start-up).
  if (CONFIG.SLM_PROVIDER === 'ollama') {
    const models = await checkLocalModels();
    for (const problem of models.problems) report(false, problem.message, problem.fix);
    if (models.problems.length === 0) {
      report(true, `Ollama is running at ${CONFIG.OLLAMA_HOST} and has every local model the settings name`);
    }
  } else {
    report(true, `SLM_PROVIDER is openai; assuming SLM endpoint is reachable.`);
  }

  // The cloud key is not tested against its host: the model gate forwards each coding tool's own login, and
  // CLOUD_* is read only by the benchmark, the optional resolver cloud tier and an OpenAI-compatible
  // SLM_PROVIDER. Only where it would be sent is checked, the same check that stops both gates from starting.
  const cloudKey = cloudKeyProblem();
  if (cloudKey) report(false, cloudKey.message, cloudKey.fix);

  // 6 & 7. Downstream MCP Configuration & TLS Adapter rules
  // Ensures that if the user explicitly enabled the TLS adapter, the downstream MCP target is physically present on disk.
  if (CONFIG.DOWNSTREAM_MCP) {
    report(true, 'DOWNSTREAM_MCP is configured');

    if ('command' in CONFIG.DOWNSTREAM_MCP) {
      // Only a toolbox started from a file has one to check; `npx -y tech-lead-stack@1` names none.
      const cmdArgs = CONFIG.DOWNSTREAM_MCP.args || [];
      const targetFile = downstreamScript(cmdArgs);

      if (!targetFile) {
        report(true, `DOWNSTREAM_MCP is started by ${path.basename(CONFIG.DOWNSTREAM_MCP.command)}; file check skipped`);
      } else {
        const resolvedTarget = path.resolve(targetFile);
        const targetExists = fs.existsSync(resolvedTarget);
        
        let fixMsg = `Ensure the file exists at ${resolvedTarget}`;
        if (!targetExists && resolvedTarget.includes('tech-lead-stack') && resolvedTarget.includes('mcp-server.mjs')) {
          const tlsDir = resolvedTarget.split('/dist/')[0];
          fixMsg = `build it: cd ${tlsDir} && pnpm run mcp:build`;
        }
        
        report(targetExists, `DOWNSTREAM_MCP target file exists (${resolvedTarget})`, fixMsg);
      }
    }
  } else {
    report(!CONFIG.TLS_ADAPTER, 'DOWNSTREAM_MCP is blank (standalone mode)',
      'TLS_ADAPTER=on needs a tech-lead-stack server in DOWNSTREAM_MCP. Not using tech-lead-stack? Set TLS_ADAPTER=off.');
  }

  // 8. SQLite Ledger path & permissions
  // MCP hosts spawn the gate in the project folder the coding tool has open (or one that may not exist), so a
  // relative LEDGER_PATH is refused everywhere (src/config.ts); doctor says why, where it was set and the fix.
  if (CONFIG.LEDGER_PATH_PROBLEM) {
    report(false, CONFIG.LEDGER_PATH_PROBLEM.message, CONFIG.LEDGER_PATH_PROBLEM.fix);
  } else if (CONFIG.LEDGER_PATH === ':memory:') {
    report(true, 'Ledger is kept in memory (LEDGER_PATH=:memory:): each gate records only until it stops');
  } else {
    const ledgerDir = path.dirname(CONFIG.LEDGER_PATH);
    try {
      if (!fs.existsSync(ledgerDir)) {
        // The owner's alone, as getDb() creates it: the ledger holds raw tool output.
        fs.mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
      }
      fs.accessSync(ledgerDir, fs.constants.W_OK);
      const ledgerProblem = ledgerFileProblem(CONFIG.LEDGER_PATH);
      if (ledgerProblem) {
        report(false, `Ledger file cannot be opened (${CONFIG.LEDGER_PATH}): ${ledgerProblem}`,
          `Make it readable and writable by you: chmod u+rw "${CONFIG.LEDGER_PATH}". If it is damaged, move it aside with its -wal and -shm ` +
          `files (keep them: the old rows are in them) or set LEDGER_PATH to a new file, then run \`${cliCommand('restart')}\` and reopen your coding tools.`);
      } else {
        report(true, `Ledger path is writable (${CONFIG.LEDGER_PATH})`);
      }
      // The ledger holds raw tool output (elision originals, cached text, conversation summaries).
      const ledgerPermissions = ledgerPermissionProblem(CONFIG.LEDGER_PATH);
      report(ledgerPermissions === null, ledgerPermissions
        ? `Ledger is not private: ${ledgerPermissions.problem}, so they can read the tool output it stores`
        : 'Ledger can be read only by you', ledgerPermissions?.fix);
    } catch (e) {
      report(false, `Ledger path is not writable (${CONFIG.LEDGER_PATH})`, 'Fix permissions for the output directory.');
    }
  }

  // 8b. Window budgets. Without one, that provider's cycle cards never fill in.
  // A note, not a failure: the gate itself works fine without them.
  const cycleCards = { claude: 'Claude', chatgpt: 'ChatGPT', gemini: 'Gemini', mistral: 'Mistral' } as const;
  const registry = getProviderRegistry();
  for (const [id, label] of Object.entries(cycleCards)) {
    if (!registry[id]?.windowBudget) {
      console.log(`  Note: no usage-window budget for ${label} (set SUBSCRIPTION_PLAN, or ${id.toUpperCase()}_WINDOW_BUDGET for a measured figure), so cycle-minute figures stay unavailable.`);
    }
  }

  // 9. The model gate: every coding tool pointed at it fails while it is down, so this warns loudly.
  const gatePort = CONFIG.MODEL_GATE_PORT;
  const gateAddress = `http://localhost:${gatePort}`;
  const toolsFail = `EVERY CODING TOOL POINTED AT ${gateAddress} CANNOT REACH ITS AI PROVIDER.`;
  const [start, restart, doctor] = [cliCommand('start'), cliCommand('restart'), cliCommand('doctor')];
  const repair = isPackageInstall(CONFIG.ROOT_DIR)
    ? '`npm install -g @zenithfoundry/slm-gate@latest`'
    : `\`cd ${CONFIG.ROOT_DIR} && pnpm install && pnpm run build\``;
  const reinstall = `If it still does not start, see ${GATE_LOG_FILE}; a broken install is repaired with ${repair}, then \`${restart}\`.`;
  const gate = await probeGate({ port: gatePort });
  if (gate.kind === 'slm-gate') {
    report(true, `Model gate is running on ${gateAddress} (pid ${gate.health.pid}, started ${gate.health.startedAt})`);
    if (gate.stale) {
      report(false, 'The running model gate is an older slm-gate build than the one installed',
        `\`${restart}\` when no coding tool is in the middle of an answer.`);
    }
  } else if (gate.kind === 'other') {
    const owner = portOwner(gatePort) ?? 'another program';
    report(false, `MODEL GATE CANNOT RUN: port ${gatePort} is taken by ${owner}. ${toolsFail}`,
      `Either quit ${owner}, then run \`${start}\`. Or move the gate to a free port: set LLM_GATE_PORT=<new port> in ${path.join(CONFIG.HOME_DIR, '.env')}, run \`${restart}\`, then run \`${doctor}\` again, paste the new lines below into each coding tool and restart them.`);
  } else if (isStoppedByUser()) {
    report(false, `MODEL GATE IS STOPPED (you ran \`slm-gate stop\`). ${toolsFail}`,
      `\`${start}\` (it also starts again by itself after a reboot). ${reinstall}`);
  } else {
    const startsItself = CONFIG.LLM_GATE_AUTOSTART
      ? `It starts by itself when a coding tool starts slm-gate's MCP server; to start it now run \`${start}\`.`
      : `LLM_GATE_AUTOSTART is off, so nothing starts it for you: run \`${start}\`.`;
    report(false, `MODEL GATE IS NOT RUNNING on ${gateAddress}. ${toolsFail}`, `${startsItself} ${reinstall}`);
  }

  if (CONFIG.MCP_GATE_TRANSPORT === 'http') {
    const mcpPortFree = await checkPortFree(CONFIG.MCP_GATE_PORT);
    report(mcpPortFree, `MCP_GATE_PORT (${CONFIG.MCP_GATE_PORT}) is free`, `Kill the process using port ${CONFIG.MCP_GATE_PORT}`);
    report(Boolean(CONFIG.LLM_GATE_CLIENT_TOKEN), 'LLM_GATE_CLIENT_TOKEN is set, so the MCP server in HTTP mode can start',
      `Add LLM_GATE_CLIENT_TOKEN to ${path.join(CONFIG.HOME_DIR, '.env')} (\`openssl rand -hex 32\` makes one), and have your coding tool send it as the header "Authorization: Bearer <token>".`);
  }

  // 9b. MCP servers whose coding tool went away. Current builds stop themselves; ones started by an
  // older build cannot, and go on checking Ollama and showing notifications until the next reboot.
  const stranded = findStrandedServers();
  report(stranded.length === 0, 'No slm-gate MCP servers are left over from closed coding tools',
    `${stranded.length} slm-gate MCP server${stranded.length === 1 ? '' : 's'} still running with no coding tool attached (pid ${stranded.join(', ')}). ` +
    `Each keeps checking Ollama and can show notifications from the build it was started with. Stop them with: kill ${stranded.join(' ')}`);

  // 9c. Per-prompt savings (shrunk requests, window time per provider) are only measured on
  // model-gate traffic. MCP tool calls alone keep the ledger busy while those cards stay empty, so the
  // gap is called out here. A warning, not an issue: the gate itself works.
  const lastModelGateEvent = lastModelGateEventTs();
  if (lastModelGateEvent.error) {
    console.log(`  Note: could not read the ledger to check for model-gate traffic: ${lastModelGateEvent.error}`);
  } else if (!lastModelGateEvent.ts || Date.now() - Date.parse(lastModelGateEvent.ts) > MODEL_GATE_QUIET_DAYS * 86_400_000) {
    console.log(`⚠ No model request has gone through the model gate in the last ${MODEL_GATE_QUIET_DAYS} days (last: ${lastModelGateEvent.ts ?? 'never'}). ` +
      'Per-prompt savings (shrunk requests, window time saved) are not being measured; only MCP tool calls are reaching slm-gate.');
    console.log(`  Fix: point a coding tool at ${gateAddress} with the settings printed below.`);
  }

  // 9d. Langfuse's dashboard shows one Env selection at a time; set to the wrong one it looks empty.
  if (CONFIG.LANGFUSE_PUBLIC_KEY && CONFIG.LANGFUSE_SECRET_KEY && CONFIG.LANGFUSE_HOST) {
    const dashboard = dashboardEnvironments();
    if (dashboard.error) console.log(`  Note: could not read the ledger's environments: ${dashboard.error}`);
    console.log(`  Langfuse dashboard: set the Env selector to ${dashboard.environments.map(e => `"${e}"`).join(' and ')}` +
      ` (new traffic goes to "${CONFIG.LANGFUSE_ENVIRONMENT}"; leave "bench" out unless you want benchmark runs).`);
  }

  // 10. The setting that sends each coding tool's model requests through the gate (on the current port).
  console.log(`\n--- Coding tool settings: paste these to send a tool's model requests through ${gateAddress} ---`);
  for (const setting of toolSettings(gatePort)) {
    console.log(`\n${setting.tool}  (works with: ${setting.login})`);
    for (const line of setting.lines) console.log(`  ${line}`);
  }
  console.log('\nThese cannot send their model requests through the gate (slm-gate\'s MCP tools still work in them):');
  for (const unroutable of UNROUTABLE_TOOLS) console.log(`  ${unroutable.tool}: ${unroutable.reason}`);

  console.log('\n=============================================');
  if (issues === 0) {
    console.log('READY');
  } else {
    console.log(`${issues} issue(s) to fix`);
    process.exit(1); // Fail the script execution so CI pipelines or scripts can catch it
  }
}

run().catch(err => {
  console.error('Doctor check failed unexpectedly:', err);
  process.exit(1);
});
