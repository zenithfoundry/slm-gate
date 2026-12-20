import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCHEDULE = path.resolve('scripts/dashboard-schedule.sh');
const PUBLISH = path.resolve('scripts/dashboard-publish.sh');
// The Node major the repo pins for a checkout (and so for the scheduled job).
const PINNED_MAJOR = fs.readFileSync('.nvmrc', 'utf8').trim().replace(/^v/, '').split('.')[0];

describe('scripts/dashboard-schedule.sh print', () => {
  let toolsDir: string;

  beforeAll(() => {
    // Stand-ins for pnpm and the pinned node, in a folder of their own: the test then does not depend on
    // what is installed, and runs the same on a CI machine whose Node is not the pinned one.
    toolsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-schedule-'));
    fs.writeFileSync(path.join(toolsDir, 'pnpm'), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(toolsDir, 'node'), `#!/bin/sh\necho ${PINNED_MAJOR}\n`, { mode: 0o755 });
  });
  afterAll(() => fs.rmSync(toolsDir, { recursive: true, force: true }));

  const print = (params: { args?: string[]; path?: string; nvmDir?: string } = {}) =>
    spawnSync('bash', [SCHEDULE, 'print', ...(params.args ?? [])], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: params.path ?? `${toolsDir}:${process.env.PATH}`,
        NVM_DIR: params.nvmDir ?? '/nonexistent',
      },
    });

  it('runs the publish script every day at 21:00, with no weekday', () => {
    const { status, stdout } = print();
    expect(status).toBe(0);
    expect(stdout).toContain('<key>Hour</key><integer>21</integer>');
    expect(stdout).toContain('<key>Minute</key><integer>0</integer>');
    expect(stdout).not.toContain('Weekday');
    expect(stdout).toContain(`${path.resolve('.')}/scripts/dashboard-publish.sh`);
  });

  it('puts the pinned Node first on the job PATH, since launchd starts jobs with a bare one', () => {
    expect(print().stdout).toContain(`<key>PATH</key><string>${toolsDir}:`);
  });

  it('stops with a clear message when the pinned Node is not installed', () => {
    const oldNode = fs.mkdtempSync(path.join(os.tmpdir(), 'slm-gate-oldnode-'));
    try {
      fs.writeFileSync(path.join(oldNode, 'pnpm'), '#!/bin/sh\n', { mode: 0o755 });
      fs.writeFileSync(path.join(oldNode, 'node'), '#!/bin/sh\necho 20\n', { mode: 0o755 });
      const { status, stderr } = print({ path: `${oldNode}:/usr/bin:/bin` });
      expect(status).toBe(1);
      expect(stderr).toContain(`Node ${PINNED_MAJOR} is needed`);
    } finally {
      fs.rmSync(oldNode, { recursive: true, force: true });
    }
  });

  it('leaves LEDGER_PATH out unless asked, so the checkout .env stays the single source', () => {
    expect(print().stdout).not.toContain('LEDGER_PATH');
    expect(print({ args: ['--ledger', '/Users/me/.slm-gate/output/ledger.sqlite'] }).stdout).toContain(
      '<key>LEDGER_PATH</key><string>/Users/me/.slm-gate/output/ledger.sqlite</string>',
    );
  });

  it('refuses a relative ledger path', () => {
    const { status, stderr } = print({ args: ['--ledger', 'output/ledger.sqlite'] });
    expect(status).toBe(1);
    expect(stderr).toContain('must be a full path');
  });
});

describe('scripts/dashboard-publish.sh failing', () => {
  it('says what failed and what to do, and exits 1, instead of stopping quietly', () => {
    // No pnpm on this PATH: the first thing the script checks. The notification is switched off for the test.
    const { status, stdout, stderr } = spawnSync('bash', [PUBLISH], {
      encoding: 'utf8',
      env: { HOME: os.homedir(), PATH: '/usr/bin:/bin', DASHBOARD_PUBLISH_NOTIFY: 'off' },
    });
    expect(status).toBe(1);
    const output = stdout + stderr;
    expect(output).toContain('FAILED: pnpm not found on PATH');
    expect(output).toContain('Nothing was published');
  });
});
