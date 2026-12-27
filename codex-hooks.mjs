import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual, parseArgs } from "node:util";

const events = [
  "PreModelRequest",
  "PostModelRequest",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "Interrupt",
];
const hooks = "hooks.json";
const config = "config.toml";
const receipt = ".magpie-model-guard-hooks.json";
const marker = "# >>> magpie-model-guard codex-hooks";
const home = process.env.CODEX_HOME ?? join(homedir(), ".codex");
const json = (value) => JSON.stringify(value, null, 2) + "\n";
const digest = (text) => (text === null ? null : createHash("sha256").update(text).digest("hex"));
const check = (ok, message) => {
  if (!ok) throw Error(message);
};
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const absolute = (path) =>
  typeof path === "string" && isAbsolute(path) && !/[\x00-\x1f\x7f]/.test(path);

function options() {
  const [action, ...args] = process.argv.slice(2);
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: { arc: { type: "string" }, codex: { type: "string" } },
  });
  const valid =
    action === "install"
      ? tokens.length === 2 && values.arc && values.codex
      : action === "status"
        ? !args.length || (tokens.length === 1 && values.codex)
        : action === "uninstall" && !args.length;
  check(
    valid && tokens.every((t) => t.kind === "option"),
    "Usage: install --arc PATH --codex PATH | status [--codex PATH] | uninstall",
  );
  for (const path of Object.values(values)) {
    check(absolute(path), "Expected an absolute executable path");
    const file = statSync(path);
    check(
      file.isFile() && !(file.mode & 0o002),
      "Expected a regular, non-world-writable executable",
    );
    accessSync(path, constants.X_OK);
  }
  return { action, ...values };
}

function safe(path, directory = false) {
  const s = lstatSync(path, { throwIfNoEntry: false });
  if (!s) return false;
  check(
    (directory ? s.isDirectory() : s.isFile() && s.nlink === 1) &&
      s.uid === process.getuid() &&
      !(s.mode & 0o022),
    "Unsafe file type, owner or permissions: " + path,
  );
  return true;
}

function read(path) {
  if (!safe(path)) return null;
  const bytes = readFileSync(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  const text = bytes.toString("utf8");
  check(Buffer.from(text).equals(bytes), "Expected a UTF-8 file");
  return text;
}

function replace(path, old, text) {
  const tmp = path + "." + randomUUID();
  const fd = text === null ? null : openSync(tmp, "wx", 0o600);
  try {
    if (fd !== null) {
      try {
        writeFileSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    check(read(path) === old, "File changed during operation: " + path);
    if (text === null) unlinkSync(path);
    else renameSync(tmp, path);
  } finally {
    if (text !== null && lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
  }
}

async function list(codex, dir) {
  const child = spawn(codex, ["app-server", "--stdio", "--strict-config"], {
    cwd: dir,
    env: { ...process.env, CODEX_HOME: dir },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("close", resolve);
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
  const send = (method, params, id) =>
    child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
  child.stdin.on("error", () => child.kill());
  try {
    const lines = createInterface({ input: child.stdout });
    send(
      "initialize",
      {
        clientInfo: { name: "magpie_model_guard", version: "1" },
        capabilities: { experimentalApi: true },
      },
      1,
    );
    let entry;
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.id === 1) {
        check(msg.result?.codexHome === dir, "Codex did not open the requested home");
        send("initialized", {});
        send("hooks/list", { cwds: [dir] }, 2);
      } else if (msg.id === 2) {
        const data = msg.result?.data;
        check(
          !entry &&
            data?.length === 1 &&
            data[0].cwd === dir &&
            data[0].errors?.length === 0 &&
            Array.isArray(data[0].hooks),
          "Could not enumerate Codex hooks",
        );
        entry = data[0];
        child.stdin.end();
      }
    }
    check((await closed) === 0 && entry, "Codex app-server failed or timed out");
    return entry.hooks;
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await closed;
    clearTimeout(timer);
  }
}

function command(arc) {
  const path = /^[a-zA-Z0-9_./+@-]+$/.test(arc) ? arc : "'" + arc.replaceAll("'", "'\\''") + "'";
  return path + " guard hook";
}

function group(arc, event) {
  return {
    hooks: [{ type: "command", command: command(arc), timeout: event === "Interrupt" ? 1 : 5 }],
  };
}

function key(dir, event, index) {
  const name = event.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()).slice(1);
  return join(dir, hooks) + ":" + name + ":" + index + ":0";
}

// Bind the server's hash to the exact user file, event and handler slot before granting trust.
function verify(rows, dir, state, trust) {
  const hashes = events.map((event, i) => {
    const name = event[0].toLowerCase() + event.slice(1);
    const id = key(dir, event, state.positions[i]);
    const match = rows.filter(
      (h) => h.key === id || (h.eventName === name && h.command === command(state.arc)),
    );
    const h = match[0];
    check(
      match.length === 1 &&
        h.key === id &&
        h.eventName === name &&
        h.source === "user" &&
        h.sourcePath === join(dir, hooks) &&
        h.isManaged === false &&
        !h.pluginId &&
        h.handlerType === "command" &&
        h.command === command(state.arc) &&
        h.enabled === true &&
        h.matcher === null &&
        h.async === false &&
        h.timeoutSec === group(state.arc, event).hooks[0].timeout &&
        h.trustStatus === trust &&
        /^sha256:[0-9a-f]{64}$/.test(h.currentHash) &&
        rows.filter((row) => row.currentHash === h.currentHash).length === 1,
      "Missing, ambiguous or unexpected Codex hook: " + event,
    );
    return h.currentHash;
  });
  if (state.hashes) check(isDeepStrictEqual(hashes, state.hashes), "Codex hook hashes changed");
  return hashes;
}

function trustBlock(dir, state) {
  return (
    "\n" +
    marker +
    "\n" +
    events
      .map(
        (event, i) =>
          "[hooks.state." +
          JSON.stringify(key(dir, event, state.positions[i])) +
          "]\n" +
          "trusted_hash = " +
          JSON.stringify(state.hashes[i]) +
          "\n",
      )
      .join("") +
    "# <<< magpie-model-guard codex-hooks\n"
  );
}

function document(text) {
  // Refuse JSON that would lose members or integer precision on serialization.
  const raw = text ?? "{}";
  let keys = 0;
  const doc = JSON.parse(raw, (_, value) => {
    if (object(value)) keys += Object.keys(value).length;
    if (typeof value === "number")
      check(
        Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)),
        "Unsafe number in hooks.json",
      );
    return value;
  });
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/gu)) if (token[1]) keys--;
  check(keys === 0, "Duplicate key in hooks.json");
  check(object(doc) && (!Object.hasOwn(doc, "hooks") || object(doc.hooks)), "Invalid hooks.json");
  doc.hooks ??= {};
  return doc;
}

function inspect(dir, files) {
  const text = files[config] ?? "";
  if (files[receipt] === null) {
    check(!text.includes(marker), "Missing installation receipt");
    return null;
  }
  const state = JSON.parse(files[receipt]);
  check(
    state?.version === 1 &&
      absolute(state.arc) &&
      typeof state.createdConfig === "boolean" &&
      Array.isArray(state.createdEvents) &&
      state.createdEvents.every((event) => events.includes(event)) &&
      Array.isArray(state.positions) &&
      state.positions.length === events.length &&
      state.positions.every((n) => Number.isSafeInteger(n) && n >= 0) &&
      Array.isArray(state.hashes) &&
      state.hashes.length === events.length &&
      state.hashes.every((s) => /^sha256:[0-9a-f]{64}$/.test(s)) &&
      /^[a-f0-9-]{36}$/.test(state.backup),
    "Invalid installation receipt",
  );
  const block = trustBlock(dir, state);
  check(text.split(marker).length === 2 && text.includes(block), "Managed trust section changed");
  const doc = document(files[hooks]);
  for (const [i, event] of events.entries()) {
    const groups = doc.hooks[event];
    check(
      Array.isArray(groups) &&
        isDeepStrictEqual(groups[state.positions[i]], group(state.arc, event)) &&
        groups.filter((g) => isDeepStrictEqual(g, group(state.arc, event))).length === 1,
      "Managed hook moved, duplicated or changed: " + event,
    );
  }
  return state;
}

async function run({ action, arc, codex }) {
  check(
    absolute(home) && typeof process.getuid === "function",
    "Expected an absolute POSIX CODEX_HOME",
  );
  if (action === "install") mkdirSync(home, { recursive: true, mode: 0o700 });
  if (!safe(home, true)) return { installed: false };
  const dir = realpathSync(home);
  const lock = join(dir, ".magpie-model-guard-hooks.lock");
  const writes = action !== "status";
  if (writes) closeSync(openSync(lock, "wx", 0o600));
  const undo = [];
  try {
    const files = Object.fromEntries(
      [hooks, config, receipt].map((name) => [name, read(join(dir, name))]),
    );
    const current = () => {
      for (const [name, text] of Object.entries(files))
        check(read(join(dir, name)) === text, "Concurrent edit detected: " + name);
    };
    function change(name, next) {
      current();
      const path = join(dir, name);
      const old = files[name];
      if (next === old) return;
      replace(path, old, next);
      undo.push(() => replace(path, next, old));
      files[name] = next;
    }

    const state = inspect(dir, files);
    if (!state && action !== "install") return { installed: false };
    if (state && action !== "uninstall") {
      check(
        !arc || state.arc === arc,
        "Uninstall the existing ARC integration before changing its path",
      );
      if (codex) verify(await list(codex, dir), dir, state, "trusted");
      current();
      return { installed: true, verified: !!codex, arc: state.arc, events };
    }

    const id = randomUUID();
    const backup = join(dir, ".magpie-model-guard-backup-" + id);
    const doc = document(files[hooks]);
    const text = files[config] ?? "";
    let before;
    if (!state) {
      before = await list(codex, dir);
      check(
        !before.some(
          (h) =>
            h.command === command(arc) &&
            events.includes(h.eventName[0].toUpperCase() + h.eventName.slice(1)),
        ),
        "ARC hook already exists outside this installation",
      );
      current();
    }
    mkdirSync(backup, { mode: 0o700 });
    for (const [name, value] of Object.entries(files))
      if (value !== null) replace(join(backup, name), null, value);

    if (state) {
      const block = trustBlock(dir, state);
      const [left, right] = text.split(block);
      const remaining =
        left +
        (left && !left.endsWith("\n") && right && !right.startsWith("\n") ? "\n" : "") +
        right;
      const originalDir = join(dir, ".magpie-model-guard-backup-" + state.backup);
      const original = safe(originalDir, true) ? read(join(originalDir, hooks)) : null;
      for (const [i, event] of events.entries()) {
        const groups = doc.hooks[event];
        groups.splice(state.positions[i], 1);
        if (!groups.length && state.createdEvents.includes(event)) delete doc.hooks[event];
      }
      if (state.createdRoot && !Object.keys(doc.hooks).length) delete doc.hooks;
      // Restore original formatting only if doing so cannot discard later edits.
      const restore =
        digest(original) === state.original && isDeepStrictEqual(doc, JSON.parse(original ?? "{}"));
      change(config, remaining || (state.createdConfig ? null : ""));
      change(hooks, restore ? original : json(doc));
      change(receipt, null);
      return { installed: false, backup };
    }

    const next = {
      version: 1,
      arc,
      backup: id,
      createdConfig: files[config] === null,
      original: digest(files[hooks]),
      createdRoot: !Object.hasOwn(JSON.parse(files[hooks] ?? "{}"), "hooks"),
      createdEvents: events.filter((event) => !Object.hasOwn(doc.hooks, event)),
    };
    next.positions = events.map((event) => {
      if (!Object.hasOwn(doc.hooks, event)) doc.hooks[event] = [];
      const groups = doc.hooks[event];
      check(Array.isArray(groups), "Invalid hook groups for " + event);
      return groups.push(group(arc, event)) - 1;
    });
    change(hooks, json(doc));
    const pending = await list(codex, dir);
    check(pending.length === before.length + events.length, "Unexpected change in hook inventory");
    next.hashes = verify(pending, dir, next, "untrusted");
    change(receipt, json(next));
    change(config, text + trustBlock(dir, next));
    const after = await list(codex, dir);
    current();
    verify(after, dir, next, "trusted");
    check(after.length === pending.length, "Hook inventory changed during trust verification");
    for (const old of before) {
      const found = after.filter((h) => h.key === old.key);
      check(
        found.length === 1 &&
          found[0].currentHash === old.currentHash &&
          found[0].trustStatus === old.trustStatus &&
          found[0].enabled === old.enabled,
        "Another hook changed during installation",
      );
    }
    return { installed: true, verified: true, arc, events, backup };
  } catch (error) {
    for (const revert of undo.reverse()) revert();
    throw error;
  } finally {
    if (writes) unlinkSync(lock);
  }
}

try {
  console.log(JSON.stringify(await run(options())));
} catch (error) {
  console.error(error instanceof SyntaxError ? "Invalid JSON input" : error.message);
  process.exitCode = 1;
}
