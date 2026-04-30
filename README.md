# Web Chat over AXL

A tiny browser-based messaging app that talks peer-to-peer over an AXL node
using only public keys for addressing — no servers, no accounts, no relay.

```
  browser  <--HTTP/SSE-->  Node.js proxy  <--HTTP-->  AXL node (127.0.0.1:9002)
```

The proxy is **zero-dependency** (pure Node.js stdlib). It exists only because
the AXL HTTP API is local-only and emits no CORS headers, so a browser cannot
talk to it directly.

## What it does

- Shows your AXL public key with a one-click copy
- Lets you paste a peer's 64-char hex public key to open a chat with them
- Sends messages via `POST /send` and streams inbound messages via a
  background poll of `GET /recv`
- Fans out new messages to every open browser tab via Server-Sent Events
- Wraps each chat in a JSON envelope `{"type":"chat","text":"…","ts":…}` so it
  doesn't accidentally hit the MCP/A2A discriminators and reliably lands in the
  `/recv` queue

## Run it

You need two AXL nodes that can reach each other (e.g. two machines on the
same LAN, or two nodes with peers configured). On each machine:

```bash
# 1. Start the AXL node (in repo root)
make build
./node -config node-config.json

# 2. In another terminal, start the chat web app
cd examples/web-chat
node server.js
# -> serving http://127.0.0.1:8080  ->  AXL 127.0.0.1:9002
```

Open <http://127.0.0.1:8080> in your browser. Copy your public key from the
sidebar, share it with the other person, paste their key into "Add peer", and
start chatting.

### Environment variables

| Var               | Default     | Purpose                                  |
|-------------------|-------------|------------------------------------------|
| `WEB_PORT`        | `8080`      | Port the chat UI is served on            |
| `AXL_HOST`        | `127.0.0.1` | Host of the local AXL node               |
| `AXL_PORT`        | `9002`      | Port of the local AXL node's HTTP API    |
| `POLL_INTERVAL_MS`| `400`       | Idle poll interval against `/recv`       |

## How it maps to AXL

| UI action              | AXL call                                                              |
|------------------------|------------------------------------------------------------------------|
| Show your public key   | `GET /topology` → `our_public_key`                                     |
| Send a message         | `POST /send` with `X-Destination-Peer-Id: <peer hex>`, body = envelope |
| Receive messages       | `GET /recv` polled in the background, body parsed as the envelope      |

## Files

- `server.js` — Node.js proxy + SSE fan-out
- `public/index.html` — single-file chat UI (vanilla JS, no build step)
