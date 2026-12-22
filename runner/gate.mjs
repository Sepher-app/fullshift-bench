// The gate: the cost meter reached through the gate's address, and a proxy that lets through
// only the package registries and the hosts a job names. A code host is never let through.
import http from 'node:http';
import net from 'node:net';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCostMeter } from './cost-meter.mjs';
import { loadPrices } from './meter-usage.mjs';
import { REGISTRY_HOSTS, isCodeHost, normalizeHost } from './host-lists.mjs';

const HOP = new Set(['connection', 'proxy-connection', 'proxy-authorization', 'keep-alive', 'transfer-encoding', 'te', 'upgrade']);

function listen(server, host) {
  return new Promise((r, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => r(server.address().port));
  });
}

export async function startGate({ upstream, key, prices, moneyStopUsd, hosts = [], listenHost = '127.0.0.1' }) {
  const meter = key ? await startCostMeter({ upstream, key, prices, moneyStopUsd }) : null;
  const allowedHosts = new Set([...REGISTRY_HOSTS, ...hosts.map(normalizeHost)]);
  const asked = new Map();
  const sockets = new Set();
  const track = (server) => server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  function decide(rawHost) {
    const host = normalizeHost(rawHost);
    const allowed = allowedHosts.has(host) && !isCodeHost(host);
    const entry = asked.get(host) ?? { host, allowed, times: 0 };
    entry.times += 1;
    asked.set(host, entry);
    return allowed;
  }

  const refuseText = (host) => `The gate does not let this run reach ${host}. Only the package registries and the hosts the job names are open.\n`;

  // the meter's door: every request goes on unchanged, pieces as they come
  const meterServer = http.createServer((req, res) => {
    const out = http.request(
      { host: '127.0.0.1', port: new URL(meter.url).port, method: req.method, path: req.url, headers: req.headers },
      (up) => {
        res.writeHead(up.statusCode, up.headers);
        up.pipe(res);
        up.on('error', () => res.destroy());
      },
    );
    out.on('error', () => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('The cost meter could not be reached.\n');
    });
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  track(meterServer);

  const proxy = http.createServer((req, res) => {
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' });
      return res.end('This is a proxy: send the full address of the page.\n');
    }
    if (target.protocol !== 'http:' || !decide(target.hostname)) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      return res.end(refuseText(target.hostname));
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
    const out = http.request(
      { host: target.hostname.replace(/^\[|\]$/g, ''), port: target.port || 80, method: req.method, path: target.pathname + target.search, headers },
      (up) => {
        res.writeHead(up.statusCode, up.headers);
        up.pipe(res);
      },
    );
    out.on('error', () => {
      if (res.headersSent) return res.destroy();
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('The host could not be reached.\n');
    });
    res.on('close', () => out.destroy());
    req.pipe(out);
  });
  track(proxy);
  proxy.on('connect', (req, clientSocket, head) => {
    clientSocket.on('error', () => {});
    const m = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(req.url ?? '');
    if (!m) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nBad address.\n');
      return;
    }
    const host = m[1] ?? m[2];
    if (!decide(host)) {
      const text = refuseText(host);
      clientSocket.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
      return;
    }
    const upstreamSocket = net.connect(Number(m[3]), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    sockets.add(clientSocket);
    sockets.add(upstreamSocket);
    clientSocket.on('close', () => { sockets.delete(clientSocket); upstreamSocket.destroy(); });
    upstreamSocket.on('close', () => { sockets.delete(upstreamSocket); clientSocket.destroy(); });
    upstreamSocket.on('error', () => {
      if (!clientSocket.destroyed && !clientSocket.writableEnded && upstreamSocket.connecting !== false) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      }
      clientSocket.destroy();
    });
  });

  const meterPort = meter ? await listen(meterServer, listenHost) : null;
  const proxyPort = await listen(proxy, listenHost);
  const shown = listenHost === '0.0.0.0' || listenHost === '::' ? '127.0.0.1' : listenHost;
  let closing = null;

  return {
    meterAddress: meter ? `http://${shown}:${meterPort}` : null,
    proxyAddress: `http://${shown}:${proxyPort}`,
    meterPort,
    proxyPort,
    token: meter ? meter.token : null,
    spentUsd: () => (meter ? meter.spentUsd() : 0),
    close() {
      closing ??= (async () => {
        for (const s of sockets) s.destroy();
        const stopServer = (server) => new Promise((r) => (server.listening ? server.close(() => r()) : r()));
        await Promise.all([stopServer(meterServer), stopServer(proxy)]);
        const record = meter ? await meter.close() : null;
        return { meter: record, hosts: [...asked.values()].map((e) => ({ ...e })) };
      })();
      return closing;
    },
  };
}

async function main() {
  const env = process.env;
  const key = env.FULLSHIFT_KEY || undefined;
  const moneyStopUsd = Number(env.FULLSHIFT_MONEY_STOP_USD);
  const gate = await startGate({
    upstream: env.FULLSHIFT_UPSTREAM,
    key,
    prices: key ? loadPrices() : {},
    moneyStopUsd: Number.isFinite(moneyStopUsd) ? moneyStopUsd : Infinity,
    hosts: (env.FULLSHIFT_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
    listenHost: env.FULLSHIFT_LISTEN || '0.0.0.0',
  });
  const say = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  say({ event: 'ready', meterPort: gate.meterPort, proxyPort: gate.proxyPort, token: gate.token });
  let stopped = false;
  const watch = key && Number.isFinite(moneyStopUsd)
    ? setInterval(() => {
        if (!stopped && gate.spentUsd() >= moneyStopUsd) {
          stopped = true;
          say({ event: 'money stop' });
        }
      }, 200)
    : null;
  let ending = false;
  const end = async () => {
    if (ending) return;
    ending = true;
    if (watch) clearInterval(watch);
    const record = await gate.close();
    if (env.FULLSHIFT_RECORD) {
      try {
        writeFileSync(env.FULLSHIFT_RECORD, JSON.stringify(record));
      } catch {
        // the record cannot be written: the exit code still says the gate ended on request
      }
    }
    process.exit(0);
  };
  process.on('SIGTERM', end);
  process.on('SIGINT', end);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`gate failed: ${String(e?.message ?? e).split(env_key()).join('[key]')}\n`);
    process.exit(1);
  });
}

function env_key() {
  return process.env.FULLSHIFT_KEY || '\u0000';
}
