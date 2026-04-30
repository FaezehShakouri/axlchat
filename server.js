#!/usr/bin/env node
// Tiny zero-dependency proxy that serves the chat UI and bridges the browser
// to the local AXL HTTP API (which has no CORS and is not directly reachable
// from a browser).
//
//   browser  <--HTTP/SSE-->  this proxy  <--HTTP-->  AXL node (127.0.0.1:9002)
//
// Usage:
//   node server.js                       # listen on http://127.0.0.1:8080
//   WEB_PORT=3000 AXL_HOST=127.0.0.1 AXL_PORT=9002 node server.js

const http = require('http');
const fs = require('fs');
const path = require('path');

const WEB_PORT = parseInt(process.env.WEB_PORT || '8080', 10);
const AXL_HOST = process.env.AXL_HOST || '127.0.0.1';
const AXL_PORT = parseInt(process.env.AXL_PORT || '9002', 10);
const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS || '400', 10);

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

// --- AXL proxy helpers -----------------------------------------------------

function axlRequest({ method, path: reqPath, headers = {}, body = null, timeoutMs = 0 }) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;
    let timer = null;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(arg);
    };
    const req = http.request(
      {
        host: AXL_HOST,
        port: AXL_PORT,
        method,
        path: reqPath,
        headers,
        signal: controller.signal,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          finish(resolve, {
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
        res.on('error', (e) => finish(reject, e));
      }
    );
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        controller.abort(new Error(`axl request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    req.on('error', (e) => finish(reject, e));
    if (body) req.write(body);
    req.end();
  });
}

// --- SSE fan-out -----------------------------------------------------------

const sseClients = new Set();

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

// Background loop: drain AXL's /recv queue and fan out chat envelopes.
async function pollLoop() {
  while (true) {
    try {
      const r = await axlRequest({ method: 'GET', path: '/recv' });
      if (r.status === 200 && r.body.length > 0) {
        const fromPeerId = r.headers['x-from-peer-id'] || '';
        let envelope;
        try {
          envelope = JSON.parse(r.body.toString('utf8'));
        } catch (_) {
          envelope = { type: 'raw', text: r.body.toString('utf8') };
        }
        if (envelope && envelope.type === 'chat' && typeof envelope.text === 'string') {
          broadcast('message', {
            from: fromPeerId,
            text: envelope.text,
            ts: envelope.ts || Date.now(),
          });
        }
        continue; // immediately try to drain more
      }
    } catch (err) {
      broadcast('node-status', { ok: false, error: String(err.message || err) });
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
  }
}

// --- HTTP server -----------------------------------------------------------

function sendJSON(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
  });
  res.end(body);
}

async function handleSend(req, res) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (e) {
    return sendJSON(res, 400, { error: 'invalid JSON body' });
  }
  const { peerId, text } = parsed || {};
  if (typeof peerId !== 'string' || !/^[0-9a-fA-F]{64}$/.test(peerId.trim())) {
    return sendJSON(res, 400, { error: 'peerId must be 64-char hex' });
  }
  if (typeof text !== 'string' || text.length === 0) {
    return sendJSON(res, 400, { error: 'text must be a non-empty string' });
  }
  const envelope = Buffer.from(
    JSON.stringify({ type: 'chat', text, ts: Date.now() })
  );
  const startedAt = Date.now();
  try {
    const r = await axlRequest({
      method: 'POST',
      path: '/send',
      headers: {
        'X-Destination-Peer-Id': peerId.trim(),
        'Content-Type': 'application/octet-stream',
        'Content-Length': envelope.length,
      },
      body: envelope,
      timeoutMs: 10000,
    });
    process.stderr.write(
      `[send] -> ${peerId.trim().slice(0, 12)}… ${envelope.length}B status=${r.status} took=${Date.now() - startedAt}ms\n`
    );
    if (r.status >= 200 && r.status < 300) {
      return sendJSON(res, 200, { ok: true, sentBytes: envelope.length });
    }
    return sendJSON(res, 502, {
      error: 'axl /send failed',
      status: r.status,
      detail: r.body.toString('utf8'),
    });
  } catch (err) {
    process.stderr.write(
      `[send] -> ${peerId.trim().slice(0, 12)}… err=${err.message} took=${Date.now() - startedAt}ms\n`
    );
    return sendJSON(res, 502, { error: 'axl unreachable', detail: String(err.message || err) });
  }
}

async function handleTopology(_req, res) {
  try {
    const r = await axlRequest({ method: 'GET', path: '/topology' });
    res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(r.body);
  } catch (err) {
    sendJSON(res, 502, { error: 'axl unreachable', detail: String(err.message || err) });
  }
}

function handleStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  res.write(`event: hello\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
  sseClients.add(res);
  const ka = setInterval(() => {
    try {
      res.write(`: keepalive ${Date.now()}\n\n`);
    } catch (_) {
      /* ignore */
    }
  }, 15000);
  req.on('close', () => {
    clearInterval(ka);
    sseClients.delete(res);
  });
}

function handleStatic(req, res) {
  let urlPath = req.url.split('?')[0];
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, urlPath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/api/topology') return handleTopology(req, res);
  if (req.method === 'POST' && url === '/api/send') return handleSend(req, res);
  if (req.method === 'GET' && url === '/api/stream') return handleStream(req, res);
  if (req.method === 'GET') return handleStatic(req, res);
  res.writeHead(405, { 'Content-Type': 'text/plain' });
  res.end('method not allowed');
});

server.listen(WEB_PORT, '127.0.0.1', () => {
  process.stderr.write(
    `web-chat: serving http://127.0.0.1:${WEB_PORT}  ->  AXL ${AXL_HOST}:${AXL_PORT}\n`
  );
  pollLoop();
});
