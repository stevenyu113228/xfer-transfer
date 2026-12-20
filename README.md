# xfer — tailnet file drop for OpenClaw

Tiny, zero-dependency file transfer between an OpenClaw agent and its human, over a
private [Tailscale](https://tailscale.com/) tailnet. No public exposure, no cloud relay,
no Discord upload limit.

`xfer` spins up a short-lived HTTP server bound **only** to the machine's tailnet IP,
protected by a random per-session bearer token in the URL, and shuts itself down when
the TTL expires.

Two directions:

- **Human → Agent** (`/xfer`): an upload page you can drag files onto.
- **Agent → Human** (`xfer_drop action=share` or `/xfer share <path>`): a read-only
  download page for files or directories.

## Why not croc / magic-wormhole / dufs / miniserve?

Those are all fine tools. What was missing was the glue: a one-liner inside the chat
flow that opens a drop, posts the URL, and closes itself. `xfer` is a single-file
Python server (stdlib only) plus a small OpenClaw plugin that wraps it as a slash
command and an agent tool. Nothing to install, nothing to configure, no third-party
services.

## Requirements

- Python 3.9+ (stdlib only)
- `tailscale` CLI on `PATH`, with the host logged in to your tailnet
- For the slash command / agent tool: OpenClaw with a local plugin directory
  (`~/.openclaw/extensions/`)

## Layout

```
bin/xfer                        standalone CLI (serve / list / clean)
plugin/xfer-drop/index.js       OpenClaw plugin: /xfer command + xfer_drop tool
plugin/xfer-drop/package.json
plugin/xfer-drop/openclaw.plugin.json
```

## CLI usage

```bash
# Start an upload page (writes to ~/.openclaw/transfer/inbox/<stamp>/)
bin/xfer serve
# -> {"url": "http://100.x.y.z:41234/?t=...", "dir": "...", "readonly": false, "ttl": 3600, "pid": ...}

# Upload page with options
bin/xfer serve --ttl 1800 --name demo --port 8080

# Serve an existing directory (upload + download)
bin/xfer serve /path/to/dir --ttl 600

# Read-only download page for a directory
bin/xfer serve /path/to/dir --readonly --ttl 600

# Housekeeping
bin/xfer list            # list transfer dirs with file counts
bin/xfer clean --days 7  # delete transfer dirs older than N days
```

The first line on stdout is a JSON object with the share URL, the backing directory,
the TTL and the PID. Subsequent lines are request logs (`UPLOAD name bytes`).

### HTTP surface

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/` | Upload page (HTML) |
| `GET` | `/healthz` | Unauthenticated liveness probe |
| `GET` | `/api/list` | JSON file listing |
| `POST` | `/api/upload?name=<file>` | Raw body upload, 403 in `--readonly` mode |
| `GET` | `/f/<name>` | Download, supports `Range` |

Auth: `?t=<token>` query parameter (a `Cookie` header containing the token is also
accepted). Missing or wrong token → `401`.

Filenames are sanitised (`basename`, control chars stripped, 200-char cap) and collisions
get a `-1`, `-2` suffix. Uploads land in a `.part` file and are renamed atomically on
completion. Dotfiles are hidden from listings and never downloadable.

## OpenClaw plugin

Install from this repo's `plugin/xfer-drop` directory:

```bash
mkdir -p ~/.openclaw/extensions
cp -R plugin/xfer-drop ~/.openclaw/extensions/xfer-drop
mkdir -p ~/.openclaw/extensions/xfer-drop/node_modules
ln -s "$(npm root -g)/openclaw" ~/.openclaw/extensions/xfer-drop/node_modules/openclaw
openclaw plugins install ~/.openclaw/extensions/xfer-drop --force
openclaw plugins list --json | grep xfer-drop   # expect enabled: true, status: loaded
```

Config keys (optional, under `plugins.entries.xfer-drop.config`):

| Key | Default | Meaning |
| --- | --- | --- |
| `bin` | `~/.openclaw/workspace/bin/xfer` | Path to the `xfer` script |
| `defaultTtlSeconds` | `3600` | Default session lifetime |

### Slash command

- `/xfer` — open an upload page, reply with the URL
- `/xfer 1800 name` — TTL in seconds and a label
- `/xfer list` — active shares + recent transfer folders
- `/xfer close` — stop every active share
- `/xfer share <path> [path...]` — open a read-only download page

### Agent tool `xfer_drop`

- `action: "open_upload"` — `{ ttl?, name? }` → upload URL
- `action: "share"` — `{ files: [paths], ttl? }` → download URL (files or directories are copied into `outbox/<stamp>/`)
- `action: "list"` — active shares and recent folders
- `action: "close"` — `{ all? }` → stop one or all shares

Active sessions are tracked in `~/.openclaw/transfer/sessions.json`; entries whose PID is
gone are pruned on every read.

## Storage

```
~/.openclaw/transfer/
├── inbox/<YYYYMMDD-HHMMSS-xxxxxx>/   uploads
├── outbox/<YYYYMMDD-HHMMSS-xxxxxx>/  files staged for download
└── sessions.json                     active shares
```

Clean up with `xfer clean --days N` or just delete the directories.

## Security notes

- The listener binds to the tailnet IPv4 address from `tailscale ip -4`, never `0.0.0.0`.
  If Tailscale is down it falls back to `127.0.0.1` rather than exposing anything.
- Every request needs the random token (`secrets.token_urlsafe(16)`). The token is in the
  URL, so treat the URL itself as the credential — it is a bearer link.
- TTL is enforced by a watchdog thread; `SIGTERM`/`SIGINT` also shut the server down cleanly.
- No TLS: traffic stays inside the WireGuard tunnel. Do not port-forward this listener.
- Read-only mode refuses `POST /api/upload` outright.

## Contributing

Issues and pull requests are welcome. Please keep `bin/xfer` dependency-free (Python
stdlib only) and test changes against a local tailnet before opening a PR.

## License

MIT — see [LICENSE](LICENSE).
