import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

// Markers, the gate's log and its ledger all go to a throwaway folder, never the real output/.
const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-model-gate-'));
jest.unstable_mockModule('../../src/config.js', () => ({
  CONFIG: { OUTPUT_DIR: outputDir, HOME_DIR: outputDir, ROOT_DIR: process.cwd(), MODEL_GATE_PORT: 1 },
  CONFIG_ENV_KEYS: ['LEDGER_PATH', 'LLM_GATE_DISTILL'],
}));

const gate = await import('../../src/setup/model-gate.js');

function listen(server: http.Server): Promise<number> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function canListen(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = http.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/**
 * A port nothing listens on, which no other test can take. Other suites listen on port 0, which the OS
 * serves from its ephemeral range (macOS 49152+, Linux 32768+), so they can never be handed a port below
 * it, not even in the moment between a gate stopping and the check that nothing is left on it. Each Jest
 * worker gets its own block of 100, and ports already in use on this computer are skipped.
 */
async function uniquePort(): Promise<number> {
  const base = 21000 + Number(process.env.JEST_WORKER_ID ?? 1) * 100;
  for (let port = base; port < base + 100; port++) {
    if (await canListen(port)) return port;
  }
  throw new Error(`No free port in ${base}-${base + 99}`);
}

const servers: http.Server[] = [];
async function serve(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  return listen(server);
}

afterAll(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  fs.rmSync(outputDir, { recursive: true, force: true });
});

describe('probeGate', () => {
  const entry = path.join(outputDir, 'server.js');
  let build: string;

  beforeAll(() => {
    fs.writeFileSync(entry, '');
    build = String(Math.round(fs.statSync(entry).mtimeMs));
  });

  const healthServer = (health: object) => serve((req, res) => {
    res.writeHead(req.url === gate.HEALTH_PATH ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify(health));
  });

  it('recognises a running gate started from the installed build', async () => {
    const port = await healthServer({ service: 'slm-gate', pid: 42, port: 0, entry, build, startedAt: 'now' });
    const probe = await gate.probeGate({ port });
    expect(probe).toMatchObject({ kind: 'slm-gate', stale: false, health: { pid: 42 } });
  });

  it('flags a running gate started from an older build', async () => {
    const port = await healthServer({ service: 'slm-gate', pid: 42, port: 0, entry, build: '1', startedAt: 'now' });
    expect(await gate.probeGate({ port })).toMatchObject({ kind: 'slm-gate', stale: true });
  });

  it('reports a health answer that names the service but not the rest as other, not as a gate', async () => {
    const port = await healthServer({ service: 'slm-gate', pid: 'forty-two', entry, build });
    expect(await gate.probeGate({ port })).toEqual({ kind: 'other' });
  });

  it('reports another program on the port as other', async () => {
    const port = await serve((_req, res) => { res.writeHead(404); res.end('<html>not found</html>'); });
    expect(await gate.probeGate({ port })).toEqual({ kind: 'other' });
  });

  it('reports a port nothing listens on as nothing', async () => {
    expect(await gate.probeGate({ port: await uniquePort() })).toEqual({ kind: 'nothing' });
  });

  it('reports a gate that just stopped listening as nothing, not as other', async () => {
    // What the gate does on SIGTERM: close its listener and its idle connections. A probe that reused a kept-alive
    // connection from the earlier probe would get a reset ("other") instead of a refusal.
    const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); });
    const port = await listen(server);
    await gate.probeGate({ port });
    await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
    expect(await gate.probeGate({ port })).toEqual({ kind: 'nothing' });
  });
});

describe('gateEnvironment', () => {
  it('drops every variable slm-gate reads, so the gate takes its settings only from its own .env', () => {
    const env = gate.gateEnvironment({ LEDGER_PATH: '/tmp/x', LLM_GATE_DISTILL: 'off', PATH: '/bin', HOME: '/home/me' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/home/me' });
  });
});

describe('launching and stopping a real gate', () => {
  let port: number;

  beforeAll(async () => {
    port = await uniquePort();
  });

  afterAll(async () => {
    await gate.stopModelGate({ port });
  });

  it('starts one gate however many sessions try at once, and stop keeps it stopped', async () => {
    const launch = () => gate.launchModelGate({
      port,
      execArgv: ['--import', 'tsx'],
      envOverrides: {
        LEDGER_PATH: path.join(outputDir, 'ledger.sqlite'),
        LLM_GATE_DISTILL: 'off',
        LANGFUSE_PUBLIC_KEY: '',
        LANGFUSE_SECRET_KEY: '',
        LANGFUSE_HOST: '',
      },
    });

    const results = [launch(), launch(), launch()];
    expect(results.map(result => result.launched)).toEqual([true, false, false]);

    const health = await gate.waitForModelGate({ port, timeoutMs: 20_000 });
    expect(health).toMatchObject({ service: 'slm-gate', port });
    expect(gate.isStoppedByUser()).toBe(false);

    const stopped = await gate.stopModelGate({ port });
    expect(stopped?.pid).toBe(health?.pid);
    expect(await gate.probeGate({ port })).toEqual({ kind: 'nothing' });
    expect(gate.isStoppedByUser()).toBe(true);
    expect(fs.readFileSync(gate.GATE_LOG_FILE, 'utf8')).toContain(`LLM Gate running on port ${port}`);
  }, 40_000);

  it('writes a client token next to a provider key in the settings file before the gate starts', async () => {
    const settingsFile = path.join(outputDir, '.env');
    fs.writeFileSync(settingsFile, 'UPSTREAM_MISTRAL_KEY=mk-for-the-launch-test\nLLM_GATE_CLIENT_TOKEN=\n');
    try {
      jest.spyOn(console, 'error').mockImplementation(() => {});
      expect(gate.launchModelGate({ port, execArgv: ['--import', 'tsx'], ignoreCooldown: true, envOverrides: { LEDGER_PATH: path.join(outputDir, 'ledger.sqlite') } }).launched).toBe(true);

      const written = fs.readFileSync(settingsFile, 'utf8');
      expect(written).toMatch(/^LLM_GATE_CLIENT_TOKEN=[0-9a-f]{64}$/m);
      expect(fs.statSync(settingsFile).mode & 0o777).toBe(0o600);
    } finally {
      jest.restoreAllMocks();
      await gate.waitForModelGate({ port, timeoutMs: 20_000 });
      await gate.stopModelGate({ port });
      fs.rmSync(settingsFile, { force: true });
    }
  }, 40_000);
});

describe('the "stopped by you" marker', () => {
  const marker = path.join(outputDir, '.gate-stopped');
  const bootMinute = () => Math.round((Date.now() - os.uptime() * 1000) / 60_000);
  const hasOsBootId = process.platform === 'darwin' || process.platform === 'linux';

  afterAll(() => fs.rmSync(marker, { force: true }));

  (hasOsBootId ? it : it.skip)('keeps a stop in force when the clock jumps (keyed to the OS boot ID)', async () => {
    await gate.stopModelGate({ port: await uniquePort() });
    expect(fs.readFileSync(marker, 'utf8')).not.toMatch(/^\d+$/);
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now + 5 * 60_000);
    try {
      expect(gate.isStoppedByUser()).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('ends a stop recorded in an earlier boot', () => {
    fs.writeFileSync(marker, '00000000-0000-0000-0000-000000000000');
    expect(gate.isStoppedByUser()).toBe(false);
  });

  it('still honours a stop written by an older slm-gate (a boot minute)', () => {
    fs.writeFileSync(marker, String(bootMinute()));
    expect(gate.isStoppedByUser()).toBe(true);
  });
});

describe('stopModelGate', () => {
  afterAll(() => fs.rmSync(path.join(outputDir, '.gate-stopped'), { force: true }));

  it('waits until the port is free, not just until the gate stops answering', async () => {
    // A stand-in process takes the SIGTERM. The "gate" answers its first health check, does not answer the next
    // (as a busy machine might not within the stop loop's 300 ms), and closes on the one after.
    const standIn = (await import('node:child_process')).spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = new Promise(resolve => standIn.once('exit', resolve));
    let requests = 0;
    const server = http.createServer((_req, res) => {
      requests += 1;
      if (requests === 1) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ service: 'slm-gate', pid: standIn.pid, port: 0, entry: 'gone', build: '1', startedAt: 'now' }));
      } else if (requests === 3) {
        server.close();
        server.closeAllConnections();
      }
    });
    const port = await listen(server);
    try {
      expect(await gate.stopModelGate({ port })).toMatchObject({ pid: standIn.pid });
      expect(await gate.probeGate({ port })).toEqual({ kind: 'nothing' });
    } finally {
      server.close();
      server.closeAllConnections();
      standIn.kill('SIGKILL');
      await exited;
    }
  }, 15_000);
});
