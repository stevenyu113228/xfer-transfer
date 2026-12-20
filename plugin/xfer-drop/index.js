import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

const TRANSFER_ROOT = path.join(os.homedir(), ".openclaw", "transfer");
const SESSIONS_FILE = path.join(TRANSFER_ROOT, "sessions.json");
const DEFAULT_BIN = path.join(os.homedir(), ".openclaw", "workspace", "bin", "xfer");

function loadSessions() {
  try {
    return JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
  } catch {
    return [];
  }
}

async function saveSessions(list) {
  await fsp.mkdir(TRANSFER_ROOT, { recursive: true });
  await fsp.writeFile(SESSIONS_FILE, JSON.stringify(list, null, 2));
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function pruneSessions() {
  const list = loadSessions().filter((s) => alive(s.pid));
  await saveSessions(list);
  return list;
}

function humanSize(n) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let f = Number(n) || 0;
  let i = 0;
  while (f >= 1024 && i < units.length - 1) {
    f /= 1024;
    i += 1;
  }
  return i === 0 ? `${f} B` : `${f.toFixed(1)} ${units[i]}`;
}

function fmtTime(ms) {
  const d = new Date(ms);
  const pad = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Start `xfer serve` detached and return its first JSON line {url, dir, pid, ...}.
 */
async function startServer({ binPath, dir, readonly, ttl, name }) {
  const args = [binPath, "serve"];
  if (dir) args.push(dir);
  args.push("--ttl", String(ttl));
  if (readonly) args.push("--readonly");
  if (name) args.push("--name", name);

  const child = spawn("python3", args, {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, PYTHONUNBUFFERED: "1" },
  });

  const info = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error("xfer server did not announce a URL in time")), 8000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl >= 0) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buf.slice(0, nl)));
        } catch (err) {
          reject(err);
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      buf += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`xfer server exited early (code ${code}): ${buf.slice(0, 300)}`));
    });
  });

  child.stdout.resume();
  child.stderr.resume();
  child.unref();

  const entry = {
    ...info,
    readonly: Boolean(readonly),
    expiresAt: Date.now() + ttl * 1000,
    createdAt: Date.now(),
  };
  const list = await pruneSessions();
  list.push(entry);
  await saveSessions(list);
  return entry;
}

function resolveBin(api) {
  const cfg = api?.config ?? {};
  const fromCfg = cfg?.plugins?.entries?.["xfer-drop"]?.config?.bin;
  const candidate = fromCfg || DEFAULT_BIN;
  return fs.existsSync(candidate) ? candidate : DEFAULT_BIN;
}

function defaultTtl(api) {
  const cfg = api?.config ?? {};
  const n = cfg?.plugins?.entries?.["xfer-drop"]?.config?.defaultTtlSeconds;
  return Number.isInteger(n) && n >= 60 ? n : 3600;
}

function describeEntry(e) {
  const mins = Math.max(0, Math.round((e.expiresAt - Date.now()) / 60000));
  return `${e.readonly ? "download" : "upload"} ${e.url}\n   dir: ${e.dir} (expires in ${mins} min)`;
}

async function openInbox(api, { ttl, name }) {
  const ttlSec = ttl || defaultTtl(api);
  const entry = await startServer({
    binPath: resolveBin(api),
    dir: null,
    readonly: false,
    ttl: ttlSec,
    name: name || "upload",
  });
  return entry;
}

async function openOutbox(api, { files, ttl, name }) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const dir = path.join(TRANSFER_ROOT, "outbox", `${stamp}-${Math.random().toString(36).slice(2, 8)}`);
  await fsp.mkdir(dir, { recursive: true });
  const copied = [];
  for (const raw of files) {
    const src = path.resolve(raw);
    const st = await fsp.stat(src);
    if (st.isDirectory()) {
      const base = path.basename(src);
      await fsp.cp(src, path.join(dir, base), { recursive: true });
      copied.push(`${base}/`);
    } else {
      await fsp.copyFile(src, path.join(dir, path.basename(src)));
      copied.push(`${path.basename(src)} (${humanSize(st.size)})`);
    }
  }
  const ttlSec = ttl || defaultTtl(api);
  const entry = await startServer({
    binPath: resolveBin(api),
    dir,
    readonly: true,
    ttl: ttlSec,
    name: name || "download",
  });
  return { entry, copied };
}

async function listTransferDirs() {
  const out = [];
  for (const kind of ["inbox", "outbox"]) {
    const base = path.join(TRANSFER_ROOT, kind);
    let dirs = [];
    try {
      dirs = await fsp.readdir(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const full = path.join(base, d.name);
      const files = [];
      for (const f of await fsp.readdir(full, { withFileTypes: true })) {
        if (f.name.startsWith(".") || f.name.endsWith(".part")) continue;
        const st = await fsp.stat(path.join(full, f.name));
        files.push({ name: f.name, size: humanSize(st.size), mtime: st.mtimeMs });
      }
      files.sort((a, b) => b.mtime - a.mtime);
      const st = await fsp.stat(full);
      out.push({ kind, dir: full, name: d.name, mtime: st.mtimeMs, files });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

async function closeSessions({ pid, all }) {
  const list = await pruneSessions();
  const keep = [];
  const closed = [];
  for (const s of list) {
    if (all || s.pid === pid) {
      try {
        process.kill(s.pid, "SIGTERM");
      } catch {}
      closed.push(s);
    } else {
      keep.push(s);
    }
  }
  await saveSessions(keep);
  return closed;
}

async function buildStatus(api) {
  const list = await pruneSessions();
  const dirs = await listTransferDirs();
  const lines = [];
  if (list.length) {
    lines.push("Active shares:");
    for (const e of list) lines.push(`- ${describeEntry(e)}`);
  } else {
    lines.push("No active shares.");
  }
  const recent = dirs.slice(0, 6);
  if (recent.length) {
    lines.push("", "Recent transfer folders:");
    for (const d of recent) {
      const names = d.files.map((f) => `${f.name} (${f.size})`).join(", ") || "(empty)";
      lines.push(`- [${d.kind}] ${d.name} ${fmtTime(d.mtime)} -> ${names}`);
    }
  }
  return lines.join("\n");
}

async function handleOpenUpload(api, args) {
  let ttl = defaultTtl(api);
  let name = "upload";
  for (const a of args) {
    if (/^\d+$/.test(a)) ttl = Number(a);
    else if (a.startsWith("ttl=")) ttl = Number(a.slice(4)) || ttl;
    else name = a;
  }
  const entry = await openInbox(api, { ttl, name });
  return [
    `Upload page is open (tailnet only):`,
    entry.url,
    ``,
    `Drag files onto the page or click to choose them; no 25MB limit. TTL ${Math.round(ttl / 60)} min, closes automatically afterwards.`,
    `Uploads are saved to ${entry.dir}.`,
  ].join("\n");
}

async function handleShare(api, args) {
  if (!args.length) {
    return 'Usage: xfer_drop action=share files=["/path/to/file"] [ttl=seconds]';
  }
  let ttl = defaultTtl(api);
  const files = [];
  for (const a of args) {
    if (/^\d+$/.test(a) && fs.existsSync(path.resolve(a)) === false) ttl = Number(a);
    else if (a.startsWith("ttl=")) ttl = Number(a.slice(4)) || ttl;
    else files.push(a);
  }
  const { entry, copied } = await openOutbox(api, { files, ttl, name: "download" });
  return [
    `Download share is open (read-only, tailnet only):`,
    entry.url,
    ``,
    `Files: ${copied.join(", ")}`,
    `TTL ${Math.round(ttl / 60)} min. Run xfer_drop action=close when you are done.`,
  ].join("\n");
}

export default definePluginEntry({
  id: "xfer-drop",
  name: "xfer drop",
  description: "Tailnet-only temporary file drop web server.",
  register(api) {
    api.registerCommand({
      name: "xfer",
      description: "Open a temporary tailnet-only file transfer page",
      acceptsArgs: true,
      async handler(ctx) {
        try {
          const raw = String(ctx.args || "").trim();
          const parts = raw ? raw.split(/\s+/) : [];
          const sub = parts[0]?.toLowerCase() || "";
          if (sub === "list" || sub === "status") {
            return { text: await buildStatus(api) };
          }
          if (sub === "close") {
            const closed = await closeSessions({ all: true });
            return { text: closed.length ? `Closed ${closed.length} share(s).` : "No active shares." };
          }
          if (sub === "share" || sub === "send") {
            return { text: await handleShare(api, parts.slice(1)) };
          }
          return { text: await handleOpenUpload(api, parts) };
        } catch (err) {
          return { text: `xfer failed: ${err?.message || err}` };
        }
      },
    });

    api.registerTool((_toolCtx) => ({
      name: "xfer_drop",
      label: "xfer drop",
      description:
        "Tailnet-only temporary file transfer. action=open_upload starts an upload page (returns URL); " +
        "action=share files=[paths] starts a read-only download page for files/dirs; " +
        "action=list shows active shares and recent transfer folders; action=close stops shares.",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["open_upload", "share", "list", "close"] },
          files: { type: "array", items: { type: "string" }, description: "Files or directories to share (share action)." },
          ttl: { type: "integer", minimum: 60, description: "Lifetime in seconds (default 3600)." },
          name: { type: "string", description: "Optional label for the session." },
          all: { type: "boolean", description: "For close: close every active share." },
        },
        required: ["action"],
        additionalProperties: false,
      },
      async execute(_toolCallId, params) {
        try {
          const action = String(params?.action || "").toLowerCase();
          const ttl = params?.ttl || defaultTtl(api);
          let text = "";
          if (action === "open_upload") {
            const entry = await openInbox(api, { ttl, name: params?.name });
            text = `Upload page: ${entry.url}\nDir: ${entry.dir}\nTTL: ${Math.round(ttl / 60)} min`;
          } else if (action === "share") {
            const files = Array.isArray(params?.files) ? params.files : [];
            if (!files.length) throw new Error("files is required for share");
            const { entry, copied } = await openOutbox(api, { files, ttl, name: params?.name });
            text = `Download page: ${entry.url}\nFiles: ${copied.join(", ")}\nTTL: ${Math.round(ttl / 60)} min`;
          } else if (action === "list") {
            text = await buildStatus(api);
          } else if (action === "close") {
            const list = await pruneSessions();
            const closed = params?.all
              ? await closeSessions({ all: true })
              : await closeSessions({ pid: list[list.length - 1]?.pid });
            text = closed.length ? `Closed ${closed.length} share(s).` : "No active shares.";
          } else {
            text = `Unknown action ${action}`;
          }
          return { content: [{ type: "text", text }], details: { action } };
        } catch (err) {
          return { content: [{ type: "text", text: `xfer_drop failed: ${err?.message || err}` }], details: { error: String(err?.message || err) } };
        }
      },
    }));
  },
});
