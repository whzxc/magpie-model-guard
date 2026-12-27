import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  openSync,
  closeSync,
  readSync,
  fstatSync,
  statSync,
  mkdirSync,
  readFileSync,
  chmodSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const dir = join(homedir(), ".magpie-model-guard");
process.umask(0o077);
mkdirSync(dir, { recursive: true, mode: 0o700 });
chmodSync(dir, 0o700);
export const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
export const db = new DatabaseSync(join(dir, "guard.sqlite"));
db.exec(`PRAGMA busy_timeout=4000; PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS cursor(source TEXT PRIMARY KEY, inode TEXT, offset INTEGER);
CREATE TABLE IF NOT EXISTS routes(id TEXT PRIMARY KEY, at INTEGER, session TEXT, account TEXT, kind TEXT,
  served TEXT, endpoint TEXT, duration INTEGER, transport TEXT);
CREATE INDEX IF NOT EXISTS routes_time ON routes(at);
CREATE INDEX IF NOT EXISTS by_account ON routes(account,at);
CREATE TABLE IF NOT EXISTS signals(id TEXT PRIMARY KEY, at INTEGER, session TEXT, explicit INTEGER, success INTEGER, completed REAL);
CREATE INDEX IF NOT EXISTS signal_time ON signals(at);
CREATE TABLE IF NOT EXISTS gaps(id TEXT PRIMARY KEY, at INTEGER, created REAL, completed REAL);
CREATE TABLE IF NOT EXISTS alerts(id TEXT PRIMARY KEY, at INTEGER, ref TEXT, phase TEXT, created REAL, completed REAL,
  blocked INTEGER, incident TEXT, reported TEXT, session TEXT, mismatch TEXT, observe INTEGER DEFAULT 0, recovered TEXT);
CREATE INDEX IF NOT EXISTS by_incident ON alerts(incident);
CREATE TABLE IF NOT EXISTS incidents(id TEXT PRIMARY KEY, opened INTEGER, ref TEXT, account TEXT, verdict TEXT,
  probe TEXT, quarantine TEXT, review TEXT, closed INTEGER, handoff TEXT, reviewDecision TEXT, released INTEGER);
CREATE INDEX IF NOT EXISTS incidents_open ON incidents(closed,ref);
CREATE TABLE IF NOT EXISTS journal(seq INTEGER PRIMARY KEY, at INTEGER, incident TEXT, event TEXT, data TEXT);
CREATE INDEX IF NOT EXISTS journal_incident ON journal(incident,seq);
CREATE TABLE IF NOT EXISTS health(name TEXT PRIMARY KEY, value TEXT);`);

const stmt = new Map();
function query(sql) {
  if (!stmt.has(sql)) stmt.set(sql, db.prepare(sql));
  return stmt.get(sql);
}
export const one = (sql, ...args) => query(sql).get(...args);
export const all = (sql, ...args) => query(sql).all(...args);
export const run = (sql, ...args) => query(sql).run(...args);
export const alias = (email) =>
  typeof email === "string" && email
    ? createHash("sha256").update(email.toLowerCase()).digest("hex").slice(0, 24)
    : "";
const uuid = (s) =>
  typeof s === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s) ? s : "";
const response = (id) =>
  typeof id === "string" && /^resp_[a-zA-Z0-9_-]{1,160}$/.test(id) ? id : "";
const numeric = (n) => (typeof n === "number" && Number.isFinite(n) ? n : null);
export function transaction(fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
export function health(key, value) {
  run("INSERT OR REPLACE INTO health VALUES (?,?)", key, String(value));
}
export function record(id, event, data = {}) {
  run(
    "INSERT INTO journal(at,incident,event,data) VALUES(?,?,?,?)",
    Date.now(),
    id,
    event,
    JSON.stringify(data),
  );
}
function route(r) {
  if (
    r?.agent !== "codex" ||
    !response(r.response_id) ||
    !["gpt-6.3-astra", "codex/gpt-6.3-astra"].includes(r.req || r.model)
  )
    return;
  const account = alias(r.providerAccount);
  if (!Number.isFinite(Date.parse(r.t))) return;
  const kind = typeof r.kind === "string" && /^[a-z_-]{1,40}$/.test(r.kind) ? r.kind : "main";
  const served = /^(codex\/)?gpt-[a-z0-9.-]{1,64}$/.test(r.served) ? r.served : "";
  const endpoint = [
    "/backend-api/codex/responses",
    "/v1/responses",
    "/backend-api/codex/responses/compact",
  ].includes(r.ep)
    ? r.ep
    : "other";
  run(
    `INSERT OR IGNORE INTO routes VALUES(?,?,?,?,?,?,?,?,?)`,
    r.response_id,
    Date.parse(r.t),
    uuid(r.session) || uuid(r.native_session),
    account,
    kind,
    served,
    endpoint,
    numeric(r.ms),
    r.ws ? "ws" : "http",
  );
}
function signal(r) {
  if (!Number.isSafeInteger(r?.time)) return;
  const id = response(r.responseId);
  run(
    "INSERT OR IGNORE INTO signals VALUES (?,?,?,?,?,?)",
    id || randomUUID(),
    r.time,
    uuid(r.session),
    +!!r.explicit,
    +!!r.success,
    numeric(r.completed),
  );
  if (
    id &&
    r.success === true &&
    r.explicit === false &&
    numeric(r.completed) !== null &&
    r.completed !== 1 &&
    r.time >= (config.since || 0)
  ) {
    run(
      "INSERT OR IGNORE INTO alerts(id,at,phase,completed,ref,blocked,session) VALUES(?,?,'callback',?,'',0,?)",
      id,
      r.time,
      r.completed,
      uuid(r.session),
    );
  }
}
function warning(line) {
  const tag = " middleware " + config.plugin + " [warn]: MODEL_GUARD_1 ";
  const at = line.indexOf(tag);
  if (at < 0) return;
  const stamp = line.slice(0, at);
  if (!/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d(?:\.\d+)?$/.test(stamp)) return;
  const time = Date.parse(stamp.replaceAll("/", "-").replace(" ", "T"));
  const r = JSON.parse(line.slice(at + tag.length));
  if (r?.phase === "gap" && response(r.responseId) && Number.isSafeInteger(time)) {
    run(
      "INSERT OR IGNORE INTO gaps VALUES(?,?,?,?)",
      r.responseId,
      time,
      numeric(r.created),
      numeric(r.completed),
    );
    return;
  }
  const mismatch = /^gpt-[a-z0-9.-]{1,64}$/.test(r?.mismatch) ? r.mismatch : "";
  if (
    !["created", "completed", "json"].includes(r?.phase) ||
    !Number.isSafeInteger(time) ||
    time + 999 < (config.since || 0) ||
    (!mismatch && ![r.created, r.completed].some((n) => numeric(n) !== null && n !== 1))
  )
    return;
  const ref = /^[0-9a-f]{32}$/.test(r.ref) ? r.ref : "";
  const id = response(r.responseId) || "missing-" + randomUUID();
  run(
    `INSERT INTO alerts(id,at,phase,created,completed,ref,blocked,mismatch,observe) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET ref=excluded.ref,created=coalesce(excluded.created,created),
    completed=coalesce(excluded.completed,completed),mismatch=coalesce(nullif(excluded.mismatch,''),mismatch),
    phase=CASE WHEN phase='callback' THEN excluded.phase ELSE phase END,
    blocked=max(blocked,excluded.blocked),observe=excluded.observe,at=min(at,excluded.at)`,
    id,
    time,
    r.phase,
    numeric(r.created),
    numeric(r.completed),
    ref,
    +(r.blocked === true),
    mismatch,
    +(r.observe === true),
  );
}

const sources = [
  ["app", config.log, warning],
  ["ledger", join(config.data, "usage.jsonl"), (line) => route(JSON.parse(line))],
  ["callbacks", join(dir, "responses.jsonl"), (line) => signal(JSON.parse(line))],
];

export function ingest() {
  let changed = false;
  for (const [key, path, parse] of sources) {
    let fd;
    try {
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat) continue;
      const prev = one("SELECT * FROM cursor WHERE source=?", key);
      if (prev && prev.inode === String(stat.ino) && prev.offset === stat.size) continue;
      fd = openSync(path, "r");
      const { ino, size } = fstatSync(fd);
      let start = prev && prev.inode === String(ino) && prev.offset <= size ? prev.offset : 0;
      if (size === 0) continue;
      changed = true;
      transaction(() => {
        if (prev && (prev.inode !== String(ino) || prev.offset > size))
          record("", key + "-rotated");
        const buf = Buffer.allocUnsafe(Math.min(size, 1024 * 1024));
        while (start < size) {
          const bytes = readSync(fd, buf, 0, Math.min(buf.length, size - start), start);
          const end = buf.subarray(0, bytes).lastIndexOf(10);
          if (end < 0) {
            if (bytes < buf.length || bytes < 1024 * 1024) break;
            start += bytes;
            record("", key + "-oversize");
            continue;
          }
          for (const line of buf.toString("utf8", 0, end).split("\n")) {
            if (!line) continue;
            try {
              parse(line);
            } catch (e) {
              if (!(e instanceof SyntaxError)) throw e;
              record("", key + "-malformed");
            }
          }
          start += end + 1;
        }
        run("INSERT OR REPLACE INTO cursor VALUES(?,?,?)", key, String(ino), start);
        health(key, Date.now());
      });
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return changed;
}

export function assign() {
  transaction(() => {
    for (const a of all(`SELECT a.*,r.account,r.session AS root FROM alerts a LEFT JOIN routes r ON r.id=a.id
      WHERE a.incident IS NULL ORDER BY a.at`)) {
      if (a.phase === "callback" && Date.now() - a.at < 1500) continue;
      const observe = config.observeOnly === true || a.observe;
      const existing =
        !observe &&
        one(
          `SELECT id FROM incidents WHERE closed IS NULL AND released IS NULL AND opened>=?
        AND ((ref<>'' AND ref=?) OR (account<>'' AND account=?)) AND review IS NULL ORDER BY opened DESC LIMIT 1`,
          a.at - 180000,
          a.ref,
          a.account || "",
        );
      const id = existing?.id || randomUUID();
      if (!existing)
        run(
          "INSERT INTO incidents(id,opened,ref,account,verdict,closed) VALUES(?,?,?,?,?,?)",
          id,
          a.at,
          a.ref,
          a.account || "",
          observe ? "observed" : "pending",
          observe ? Date.now() : null,
        );
      run("UPDATE alerts SET incident=?,session=? WHERE id=?", id, a.root || a.session || "", a.id);
      record(id, "L0", {
        responseId: a.id,
        phase: a.phase,
        created: a.created,
        completed: a.completed,
        mismatch: a.mismatch,
        blocked: !!a.blocked,
        rule: "astra-1",
      });
    }
    run(`UPDATE alerts SET session=(SELECT session FROM routes WHERE routes.id=alerts.id),reported=NULL
      WHERE incident IS NOT NULL AND session='' AND EXISTS (SELECT 1 FROM routes r WHERE r.id=alerts.id AND r.session<>'')`);
    run(`UPDATE incidents SET account=coalesce((SELECT r.account FROM routes r JOIN alerts a ON a.id=r.id
      WHERE a.incident=incidents.id AND r.account<>'' LIMIT 1),'') WHERE account='' AND closed IS NULL`);
    run(`UPDATE incidents SET ref=(SELECT ref FROM alerts a WHERE a.incident=incidents.id AND a.ref<>'' LIMIT 1),quarantine=NULL
      WHERE closed IS NULL AND ref='' AND EXISTS (SELECT 1 FROM alerts a WHERE a.incident=incidents.id AND a.ref<>'')`);
    for (const row of all(
      `SELECT a.id,a.incident,a.session,i.account,r.at AS started FROM alerts a
      JOIN incidents i ON a.incident=i.id JOIN routes r ON r.id=a.id
      WHERE a.blocked=1 AND a.recovered IS NULL AND i.account<>'' AND a.session<>'' AND i.closed IS NULL AND a.at>?`,
      Date.now() - 300000,
    )) {
      const next = one(
        `SELECT r.id,r.account,r.at,s.at AS completed FROM routes r JOIN signals s ON s.id=r.id
       WHERE r.session=? AND r.at>? AND r.at<? AND s.success=1 AND s.explicit=0 AND s.completed=1
       AND r.account<>'' AND r.account<>? AND NOT EXISTS(SELECT 1 FROM alerts other WHERE other.id=r.id)
       AND NOT EXISTS (SELECT 1 FROM gaps WHERE id=r.id)
       ORDER BY r.at LIMIT 1`,
        row.session,
        row.started,
        row.started + 300000,
        row.account,
      );
      if (next) {
        run("UPDATE alerts SET recovered=? WHERE id=?", next.id, row.id);
        record(row.incident, "healthy-route-observed", {
          responseId: row.id,
          next: next.id,
          account: next.account,
          elapsedMs: next.completed - row.started,
        });
      }
    }
  });
}

export function show(id) {
  const incident = one("SELECT * FROM incidents WHERE id=?", id);
  if (!incident) throw Error("Unknown incident");
  const alerts = all(
    `SELECT a.*,r.kind,r.at AS started,r.served,r.transport,r.duration FROM alerts a LEFT JOIN routes r ON r.id=a.id WHERE a.incident=? ORDER BY a.at`,
    id,
  );
  const prior =
    incident.account &&
    one(
      `SELECT r.at,r.id,r.session FROM routes r JOIN signals s ON s.id=r.id
    WHERE r.account=? AND s.at<? AND s.explicit=0 AND s.completed=1 AND s.success=1 AND NOT EXISTS(SELECT 1 FROM alerts a WHERE a.id=r.id) AND NOT EXISTS (SELECT 1 FROM gaps WHERE id=r.id) ORDER BY s.at DESC LIMIT 1`,
      incident.account,
      incident.opened,
    );
  const journal = all("SELECT at,event,data FROM journal WHERE incident=? ORDER BY seq", id).map(
    (r) => ({ ...r, data: JSON.parse(r.data) }),
  );
  return {
    ...incident,
    prior: prior || journal.find((j) => j.event === "route-context")?.data.prior || null,
    alerts,
    journal,
  };
}
export function status() {
  const last = Object.fromEntries(
    all("SELECT name,value FROM health").map((r) => [r.name, r.value]),
  );
  const cutoff = Date.now() - 86400000;
  const coverage = one(
    `SELECT count(*) requests,count(s.id) matched,
    count(*) FILTER(WHERE s.success=1 AND s.explicit=0 AND s.completed=1 AND a.id IS NULL AND g.id IS NULL) expected,
    count(a.id) alerts,
    count(*) FILTER(WHERE s.explicit=1) explicit,
    count(*) FILTER(WHERE a.id IS NULL AND (g.id IS NOT NULL OR s.id IS NULL OR s.completed IS NULL OR s.success=0)) unknown
    FROM routes r LEFT JOIN signals s ON r.id=s.id LEFT JOIN alerts a ON a.id=r.id LEFT JOIN gaps g ON g.id=r.id WHERE r.at>? AND r.at>=?`,
    cutoff,
    Number(last.since || 0),
  );
  return {
    last,
    online: Date.now() - Number(last.heartbeat) < 45000,
    mode: config.observeOnly ? "observe" : "protect",
    arc: !!config.arc,
    neon: !!config.neon,
    handoff: !!config.handoff,
    coverage,
    open: all("SELECT * FROM incidents WHERE closed IS NULL"),
    gaps: all("SELECT at,event FROM journal WHERE incident='' ORDER BY seq DESC LIMIT 12"),
  };
}
