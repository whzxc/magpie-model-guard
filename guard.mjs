#!/usr/bin/env node
import { join } from "node:path";
import { readFileSync, existsSync, statSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import {
  config,
  dir,
  db,
  one,
  all,
  run,
  ingest,
  assign,
  show,
  status,
  record,
  health,
  transaction,
} from "./ledger.mjs";
import { advance, drain, release, accountStatus } from "./actions.mjs";

function maintain() {
  const cutoff = Date.now() - 14 * 86400000;
  run("DELETE FROM gaps WHERE at<?", cutoff);
  run("DELETE FROM routes WHERE at<? AND id NOT IN (SELECT id FROM alerts)", cutoff);
  run("DELETE FROM signals WHERE at<? AND id NOT IN (SELECT id FROM alerts)", cutoff);
  const path = join(dir, "responses.jsonl");
  const size = statSync(path, { throwIfNoEntry: false })?.size;
  if (
    size > 16 * 1024 * 1024 &&
    size === one("SELECT offset FROM cursor WHERE source='callbacks'")?.offset
  ) {
    const next = path + ".previous";
    renameSync(path, next);
    if (statSync(next).size !== size) record("", "callback-rotation-gap");
  }
}
function recover() {
  transaction(() => {
    for (const r of all("SELECT id FROM incidents WHERE probe='started' AND closed IS NULL")) {
      record(r.id, "probe-interrupted");
      run("UPDATE incidents SET probe='interrupted',verdict='inconclusive' WHERE id=?", r.id);
    }
    if (!one("SELECT name FROM health WHERE name='since'"))
      health("since", config.since || Date.now());
    health("pid", process.pid);
    health("error", "");
  });
}
async function watch(once) {
  const lock = join(dir, "worker.pid");
  if (existsSync(lock)) {
    const pid = Number(readFileSync(lock, "utf8"));
    try {
      process.kill(pid, 0);
      throw Error("Worker already running");
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
    unlinkSync(lock);
  }
  writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  let closing = false,
    beat = 0,
    last = 0,
    recheck = 0;
  for (const sig of ["SIGINT", "SIGTERM"])
    process.once(sig, () => {
      closing = true;
    });
  try {
    recover();
    do {
      if (ingest() || Date.now() >= recheck) {
        assign();
        advance();
        recheck = Date.now() + 1000;
      }
      if (Date.now() - beat > 15000) {
        health("heartbeat", Date.now());
        beat = Date.now();
      }
      if (Date.now() - last > 3600000) {
        maintain();
        last = Date.now();
      }
      if (once) {
        await drain();
        ingest();
        assign();
        advance();
        await drain();
        break;
      }
      await wait(300);
    } while (!closing);
    await drain();
  } catch (e) {
    health("error", e.code || "worker-failed");
    throw e;
  } finally {
    health("heartbeat", 0);
    unlinkSync(lock);
  }
}

const [command, id] = process.argv.slice(2);
let result;
try {
  switch (command) {
    case "watch":
    case "once":
      await watch(command === "once");
      result = status();
      break;
    case "list":
      result = all("SELECT * FROM incidents ORDER BY opened DESC LIMIT 100");
      break;
    case "status":
      result = status();
      break;
    case "accounts":
      result = accountStatus();
      break;
    case "show":
      result = show(id);
      break;
    case "resume":
    case "release":
      result = release(id, command === "resume");
      break;
    default:
      throw Error("Use watch, once, status, accounts, list, show ID, resume ID or release ID");
  }
  console.log(JSON.stringify(result, null, 2));
} finally {
  db.close();
}
