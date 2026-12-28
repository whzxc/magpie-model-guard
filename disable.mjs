import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { isAbsolute } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { promisify } from "node:util";
import { alias, config, disableSince, one, record, run, transaction } from "./ledger.mjs";

const execute = promisify(execFile);
const delays = [60000, 300000];
class Failure extends Error {}

async function magpie(reason, ...args) {
  try {
    if (!isAbsolute(config.magpie)) throw new Failure(reason);
    const { stdout } = await execute(config.magpie, args, {
      timeout: args[0] === "accounts" ? 30000 : 15000,
      killSignal: "SIGKILL",
      maxBuffer: 2 ** 21,
    });
    return args.includes("--json") ? JSON.parse(stdout) : stdout.trim();
  } catch {
    // Child errors include stdout and stderr, which can contain gateway credentials.
    throw new Failure(reason);
  }
}

export async function accounts() {
  const rows = await magpie("accounts-unavailable", "accounts", "codex", "--json");
  if (!Array.isArray(rows)) throw new Failure("accounts-invalid");
  return rows;
}

async function target(account) {
  const matches = (await accounts()).filter((row) => alias(row?.user) === account);
  if (matches.length !== 1 || typeof matches[0].on !== "boolean")
    throw new Failure("account-unresolved");
  return matches[0];
}

async function gateway() {
  const status = await magpie("gateway-unavailable", "status", "--json");
  if (!status?.running) throw new Failure("gateway-unavailable");
  const match = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})\/?$/.exec(status.url);
  if (!match || !+match[2] || +match[2] > 65535) throw new Failure("invalid-gateway");
  return { host: match[1] === "[::1]" ? "::1" : "127.0.0.1", port: Number(match[2]) };
}

async function keyId(name) {
  const list = await magpie("key-list", "gateway-key", "list");
  const [header, ...rows] = list.split(/\r?\n/);
  if (!/^ID\s+/i.test(header)) throw new Failure("key-list");
  const matches = rows.map((row) => row.trim().split(/\s+/)).filter((fields) => fields[1] === name);
  if (matches.length === 0 && !list.includes(name)) return null;
  const id = matches[0]?.[0];
  if (
    matches.length !== 1 ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/.test(id) ||
    id.startsWith("sk-")
  )
    throw new Failure("key-id");
  return id;
}

async function cleanup(id, name, knownId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await wait(attempt * 1000);
    try {
      const key = (attempt === 0 && knownId) || (await keyId(name));
      if (key) {
        await magpie("key-remove", "gateway-key", "remove", key);
        if (await keyId(name)) continue;
      }
      run("UPDATE disable_jobs SET keyName=NULL WHERE incident=?", id);
      return;
    } catch {}
  }
  throw new Failure("key-cleanup");
}

function postOff(address, user, token) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        ...address,
        agent: false,
        method: "POST",
        path: "/v1/magpie/admin/login/off",
        signal: AbortSignal.timeout(8000),
        headers: { "Content-Type": "application/json" },
      },
      (res) => {
        res.destroy();
        if (res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Failure("off-rejected"));
      },
    );
    req.on("error", () => reject(new Failure("off-unavailable")));
    req.setHeader("Authorization", "Bearer " + token);
    req.end(JSON.stringify({ agent: "codex", user }));
  });
}

const eligible = `SELECT i.id,i.account FROM incidents i
  WHERE i.id=? AND i.opened>=? AND i.verdict='confirmed' AND i.probe='finished'
  AND i.closed IS NULL AND i.account<>''
  AND EXISTS(SELECT 1 FROM alerts a WHERE a.incident=i.id AND a.observe=0)
  AND EXISTS(SELECT 1 FROM journal WHERE incident=i.id AND event='L1')
  AND EXISTS(SELECT 1 FROM journal WHERE incident=i.id AND event='L2')
  AND NOT EXISTS(SELECT 1 FROM journal WHERE incident=i.id AND event='account-disabled')`;

// Only the live probe's verdict transaction can create work. Never infer it from old findings.
export function enqueueDisable(id) {
  if (!disableSince || Date.now() < disableSince || !one(eligible, id, disableSince)) return false;
  run("INSERT INTO disable_jobs(incident,since) VALUES(?,?)", id, disableSince);
  return true;
}

async function disable(item, readOnly) {
  const before = await target(item.account);
  if (!before.on) return "already-off";
  if (readOnly) throw new Failure("interrupted");
  const address = await gateway();
  const name = "guard-off-" + randomBytes(12).toString("hex");
  if (await keyId(name)) throw new Failure("key-conflict");
  if (one(eligible, item.id, disableSince)?.account !== item.account)
    throw new Failure("incident-changed");
  // Persist the non-secret name before add, including the ambiguous timeout/crash window.
  run("UPDATE disable_jobs SET keyName=? WHERE incident=?", name, item.id);
  let key;
  try {
    const grant = await magpie("key-add", "gateway-key", "add", name);
    const token = grant.match(/(?:^|\s)(sk-magpie-key-[a-zA-Z0-9_-]+)(?=\s|$)/)?.[1];
    if (!token) throw new Failure("key-invalid");
    key = await keyId(name);
    if (!key) throw new Failure("key-id");
    await magpie("key-admin", "gateway-key", "admin", key, "local");
    if (one(eligible, item.id, disableSince)?.account !== item.account)
      throw new Failure("incident-changed");
    await postOff(address, before.user, token);
  } finally {
    await cleanup(item.id, name, key);
  }
  const after = await target(item.account);
  if (after.user !== before.user || after.on !== false) throw new Failure("off-unverified");
  return "disabled";
}

let checkRemovalAt = 0;
export async function processDisables(notify) {
  for (;;) {
    // Never grant a second key while removal of an earlier one is unverified.
    const job =
      one("SELECT * FROM disable_jobs WHERE keyName IS NOT NULL LIMIT 1") ||
      one("SELECT * FROM disable_jobs WHERE nextAt<=? ORDER BY nextAt LIMIT 1", Date.now());
    if (!job || job.nextAt > Date.now()) return;
    const id = job.incident;
    if (job.nextAt === null) {
      // Once retries are exhausted only check for manual removal. Never issue another grant here.
      if (Date.now() < checkRemovalAt) return;
      checkRemovalAt = Date.now() + 60000;
      try {
        if (await keyId(job.keyName)) return;
      } catch {
        return;
      }
      run("UPDATE disable_jobs SET keyName=NULL WHERE incident=?", id);
      continue;
    }
    const readOnly = job.attempts > delays.length;
    run("UPDATE disable_jobs SET attempts=attempts+?, nextAt=-1 WHERE incident=?", +!readOnly, id);
    let result;
    try {
      if (job.keyName) await cleanup(id, job.keyName);
      const item = job.since === disableSince && one(eligible, id, disableSince);
      if (!item) {
        run("DELETE FROM disable_jobs WHERE incident=?", id);
        continue;
      }
      result = await disable(item, readOnly);
    } catch (error) {
      const reason = error instanceof Failure ? error.message : "disable-error";
      const delay = delays[job.attempts];
      transaction(() => {
        run(
          "UPDATE disable_jobs SET nextAt=?,reason=? WHERE incident=?",
          delay ? Date.now() + delay : null,
          reason,
          id,
        );
        record(id, "account-disable-failed", { reason });
      });
      if (reason === "key-cleanup" && job.reason !== reason)
        notify({ id }, "临时管理员密钥清理未核实，请立即查看 model-guard status");
      else if (!delay || !job.reason)
        notify(
          { id },
          "已确认 Astra 响应异常，账号停用未核实" + (delay ? "，将自动重试" : "，请手动检查"),
        );
      continue;
    }
    transaction(() => {
      record(id, "account-disabled", { result, verified: true });
      run("DELETE FROM disable_jobs WHERE incident=?", id);
    });
    const review =
      config.neon && one("SELECT id FROM alerts WHERE incident=? AND blocked=0 LIMIT 1", id);
    notify(
      { id },
      "已确认 Astra 响应异常，" +
        (result === "disabled" ? "已全局停用 Codex 账号" : "Codex 账号已处于停用状态") +
        (review ? "，请查看 Neon 复核进度" : ""),
    );
  }
}
