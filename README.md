# Felixia

One OpenAI-compatible provider in front of many inference servers.

Felixia discovers the models served by your llama.cpp, Ollama and other
OpenAI-compatible backends, merges them into a single catalog, and routes each
request to a healthy replica. Clients see one endpoint; Felixia handles
failover, circuit breaking and warm-model-aware load balancing.

```
            OpenAI clients
                  │
                  ▼
        ┌───────────────────┐
        │      Felixia      │  /v1/models, /v1/chat/completions,
        │  catalog+router   │  /v1/completions, /v1/embeddings
        └───────────────────┘
           │       │       │
           ▼       ▼       ▼
     llama.cpp  ollama   vLLM …
```

## Install

```sh
npm install -g felixia
# or run it without installing
npx felixia start --config ./felixia.yaml
```

Requires Node.js 22 or newer.

## Quick start

```sh
felixia setup
```

The TUI wizard walks you through the listen address, API keys, backends
(scan localhost, add manually, or import a URL file), an optional egress proxy,
and client integrations. It writes `felixia.yaml` and can configure:

- **OpenCode** – adds a `felixia` provider to `opencode.json`
- **Claude Code** – writes the `env` block in `~/.claude/settings.json`
- **Pi** – adds a `felixia` provider to `~/.pi/agent/models.json`

Then start it:

```sh
felixia start
```

The server listens on `http://0.0.0.0:7070` by default. Point any OpenAI client
at it:

```ts
const client = new OpenAI({ baseURL: 'http://localhost:7070/v1', apiKey: 'unused' });
await client.chat.completions.create({ model: 'qwen2.5-7b', messages: [...] });
```

## How routing works

For every request Felixia picks a replica of the requested model using:

1. **Warmth first** – models already loaded in memory win. Ollama warmth comes
   from `/api/ps`; a healthy llama.cpp server is warm by definition.
2. **Least pending requests** – backends currently generating less work win.
3. **Round robin** – ties rotate.

Backends are probed on jittered intervals (bounded concurrency, so hundreds of
servers are fine). Unhealthy probes feed a per-backend circuit breaker. If a
request fails *before the first byte is streamed*, Felixia retries another
replica; once streaming starts the response is committed and never retried.

## Functional health checks

Discovery only proves a server answers HTTP. With `health.functional.enabled`,
Felixia also runs a real 1-token generation on each Ollama backend every
`intervalMs` (default 5 min):

- a random **local** model, to verify the server can actually generate;
- a random **cloud** model (models tagged `:cloud`), to verify the server
  supports cloud models.

Each check gets its own timeout (`timeoutMs`, default 120s), because a cold
model load can be slow. Results show up in `GET /admin/status`,
`GET /admin/backends`, `POST /admin/backends/:name/check`, and as
`felixia_functional_check_ok` / `felixia_functional_check_latency_ms` metrics.

Checks are informational: one broken model does not remove the backend from
routing. Note that checking a random model can load it into the server's memory
and evict another one; set `keepAlive` if you want the check to unload it.

## Security & privacy

- **Front-door auth** – set `server.apiKeys`; clients then need
  `Authorization: Bearer <key>`. `server.adminApiKey` protects `/admin/*` and
  `/metrics`. Keys are compared in constant time.
- **Admin lockdown** – `server.adminLocalOnly: true` rejects admin requests
  from anything but loopback. Only set `server.trustProxy` behind a reverse
  proxy you control.
- **Secrets from env** – `${VAR}` references in the YAML are expanded when the
  config loads, so keys can live in the environment instead of the file.
- **Egress proxy** – all backend traffic (inference *and* probes) can go
  through an HTTP(S) CONNECT or SOCKS5 proxy, globally or per backend:

  ```yaml
  proxy:
    url: socks5://127.0.0.1:9050   # e.g. Tor
    noProxy: [localhost, 127.0.0.1]
  ```

  With SOCKS5 the hostname is resolved by the proxy, not locally. Note that
  `proxychains`-style syscall interception does not apply to a Node process;
  configure the proxy here (or route at the OS level). Multi-hop chains belong
  in the proxy itself, not in Felixia.
- **Client metadata** – the OpenAI `user` field is stripped unless
  `privacy.forwardUserField: true`.
- **Persistence** – snapshots may contain backend API keys; files are written
  owner-only (`0600`) on POSIX.
- **Limits** – `server.bodyLimitBytes` caps request size.
- **Inbound TLS** – serve the API over HTTPS with `server.tls.keyFile` and
  `server.tls.certFile` (optional `caFile` / `passphrase`).
- **Plaintext backends** – `http://` backend URLs mean prompts and completions
  travel unencrypted; Felixia warns at startup. Prefer `https://` where the
  server supports it.

## Persistence

Backends, the last known model catalog and aliases are snapshotted locally so a
restart does not start from zero:

- `node:sqlite` when available (Node 23.4+ / 24+) → `data/felixia.db`
- otherwise an atomic JSON snapshot → `data/felixia.json`

On boot the cached catalog is served immediately while probes reconcile it in
the background.

## Configuration

See [`felixia.example.yaml`](./felixia.example.yaml) for every option.

| Backend type | Discovery | Warmth / queue |
| --- | --- | --- |
| `llama.cpp` | `/health`, `/v1/models`, `/props`, `/slots` | model loaded when healthy, busy slots as queue depth |
| `ollama` | `/api/tags`, `/api/ps` | loaded models from `/api/ps` |
| `openai` | `/v1/models` | none |

## API

OpenAI-compatible:

- `GET /v1/models`
- `POST /v1/chat/completions` (streaming and non-streaming)
- `POST /v1/completions`
- `POST /v1/embeddings`

Anthropic-compatible (for Claude Code and other Messages API clients):

- `POST /v1/messages` (streaming and non-streaming, including tool use)
- `POST /v1/messages/count_tokens` (approximate)

Admin (protect with `server.adminApiKey`):

- `GET/POST /admin/backends`, `PATCH/DELETE /admin/backends/:name`
- `POST /admin/backends/:name/probe`
- `GET /admin/status`, `GET /admin/models`
- `GET/PUT /admin/aliases`, `DELETE /admin/aliases/:alias`
- `GET /metrics` (Prometheus text format)

`GET /health` reports Felixia's own liveness.

## CLI

```sh
felixia setup    [--config felixia.yaml]   # interactive TUI wizard
felixia start    [--config felixia.yaml]
felixia validate [--config felixia.yaml]
felixia doctor   [--config felixia.yaml]   # probe every backend once
felixia version
```

## Development

```sh
npm install
npm run build
npm test
npm run dev -- start --config felixia.example.yaml
```

## License

MIT
