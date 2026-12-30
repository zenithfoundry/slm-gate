import { afterEach, describe, expect, it } from '@jest/globals';
import * as fc from 'fast-check';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { isLocalRequest, isLoopbackAddress, keySafeAt, listenOnThisComputer } from '../../src/utils/local-only.js';

describe('isLocalRequest', () => {
  it.each(['localhost:8787', '127.0.0.1:8787', '[::1]:8787', 'LOCALHOST:8787', 'localhost'])('accepts a request addressed to %s', host => {
    expect(isLocalRequest({ host })).toBe(true);
  });

  it.each(['evil.test:8787', '192.168.1.5:8787', 'localhost.:8787', '127.0.0.1.evil.test:8787'])('refuses a request addressed to %s', host => {
    expect(isLocalRequest({ host })).toBe(false);
  });

  it('refuses a request with no Host header', () => {
    expect(isLocalRequest({})).toBe(false);
  });

  it('accepts a web page served from this computer', () => {
    expect(isLocalRequest({ host: 'localhost:8787', origin: 'http://localhost:3000' })).toBe(true);
    expect(isLocalRequest({ host: 'localhost:8787', origin: 'http://[::1]:3000' })).toBe(true);
  });

  it.each(['https://evil.test', 'null', 'http://127.0.0.1.evil.test', 'file:///tmp/page.html'])('refuses a web page from %s', origin => {
    expect(isLocalRequest({ host: 'localhost:8787', origin })).toBe(false);
  });

  // Another machine as a browser writes it in Host and Origin: a domain (lookalikes such as
  // localhost.evil.test included), an IPv4 or an [IPv6] address, maybe a port.
  const lookalike = fc.tuple(fc.constantFrom('localhost', '127.0.0.1'), fc.domain()).map(([local, domain]) => `${local}.${domain}`);
  const remote = fc.tuple(
    fc.constantFrom('http', 'https'),
    fc.oneof(fc.domain(), lookalike, fc.ipV4(), fc.ipV6().map(ip => `[${ip}]`)),
    fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
  ).map(([scheme, name, port]) => new URL(`${scheme}://${name}${port === undefined ? '' : `:${port}`}`))
    .filter(url => !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));

  it('refuses every Host naming another machine (a DNS-rebinding page sends its own name)', () => {
    fc.assert(fc.property(remote, url => !isLocalRequest({ host: url.host })));
  });

  it('refuses every web page served from another machine', () => {
    fc.assert(fc.property(remote, url => !isLocalRequest({ host: 'localhost:8787', origin: url.origin })));
  });
});

describe('isLoopbackAddress', () => {
  it.each(['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1', '::FFFF:127.0.0.1'])('accepts the loopback peer %s', address => {
    expect(isLoopbackAddress(address)).toBe(true);
  });

  it.each(['192.168.1.5', '10.0.0.1', '::ffff:192.168.1.5', 'fe80::1', '::', '0.0.0.0', '127.0.0.1.evil.test', ''])('refuses the peer %p', address => {
    expect(isLoopbackAddress(address)).toBe(false);
  });

  it('refuses a socket with no peer address (already closed)', () => {
    expect(isLoopbackAddress(undefined)).toBe(false);
  });
});

/** Resolves true when something accepts a TCP connection at host:port. */
function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host, port, timeout: 1000 }, () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
    socket.on('timeout', () => { socket.destroy(); resolve(false); });
  });
}

const lanAddress = Object.values(os.networkInterfaces()).flat()
  .find(address => address && address.family === 'IPv4' && !address.internal)?.address;
const ipv6Loopback = Object.values(os.networkInterfaces()).flat().some(address => address?.address === '::1');

describe('keySafeAt (a key may be sent to this address)', () => {
  it.each(['https://api.example.test/v1', 'https://192.168.1.20:8443', 'http://localhost:11434', 'http://127.0.0.1:8080/v1', 'http://127.1.2.3', 'http://[::1]:11434'])(
    'accepts %s: encrypted, or this computer', address => {
      expect(keySafeAt(address)).toBe(true);
      expect(keySafeAt(new URL(address))).toBe(true);
    },
  );

  it.each(['http://192.168.1.20:8080/v1', 'http://10.0.0.5:11434', 'http://api.example.test/v1', 'http://localhost.evil.test', 'http://0.0.0.0:11434', 'localhost:11434', 'not a url'])(
    'refuses %s: plain http to another computer, or not a full address', address => {
      expect(keySafeAt(address)).toBe(false);
    },
  );
});

describe('listenOnThisComputer', () => {
  let servers: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    servers = [];
  });

  it('is reachable on both loopback addresses, on one port', async () => {
    servers = await listenOnThisComputer({ handler: (_req, res) => res.end('ok'), port: 0 });
    const port = (servers[0].address() as net.AddressInfo).port;
    expect(await canConnect('127.0.0.1', port)).toBe(true);
    if (ipv6Loopback) expect(await canConnect('::1', port)).toBe(true);
  });

  (lanAddress ? it : it.skip)('is not reachable at this computer\'s network address', async () => {
    servers = await listenOnThisComputer({ handler: (_req, res) => res.end('ok'), port: 0 });
    const port = (servers[0].address() as net.AddressInfo).port;
    expect(await canConnect(lanAddress!, port)).toBe(false);
  });

  it('fails on a port another loopback-only server holds (what doctor\'s port check relies on)', async () => {
    servers = await listenOnThisComputer({ handler: () => {}, port: 0 });
    const port = (servers[0].address() as net.AddressInfo).port;
    await expect(listenOnThisComputer({ handler: () => {}, port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('fails, leaving nothing listening, when the port is already taken', async () => {
    const holder = http.createServer();
    await new Promise<void>(resolve => holder.listen(0, '127.0.0.1', resolve));
    const port = (holder.address() as net.AddressInfo).port;
    try {
      await expect(listenOnThisComputer({ handler: () => {}, port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
      if (ipv6Loopback) expect(await canConnect('::1', port)).toBe(false);
    } finally {
      await new Promise(resolve => holder.close(resolve));
    }
  });
});
