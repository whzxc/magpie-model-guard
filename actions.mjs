import { spawnSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";
import { config, one, all, run, show, record, alias, transaction, taskRoute } from "./ledger.mjs";
import { accounts, enqueueDisable, processDisables } from "./disable.mjs";

const execute = promisify(execFile);
const cli = (bin, args, input) => {
  if (!bin || !isAbsolute(bin)) throw Error("Missing absolute executable path");
  const r = spawnSync(bin, args, { encoding: "utf8", input, timeout: 10000, maxBuffer: 2 ** 21 });
  if (r.status !== 0) throw Error("Local command failed: " + args[0] + " " + args[1]);
  return r.stdout.trim();
};
export async function accountStatus() {
  return (await accounts())
    .filter((row) => row.user)
    .map((row) => {
      const account = alias(row.user);
      const open = all(
        "SELECT id,verdict,quarantine FROM incidents WHERE account=? AND closed IS NULL",
        account,
      );
      return {
        label: row.user.split("@")[0].slice(0, 4) + "…",
        account,
        plan: row.plan,
        enabled: row.on,
        open,
      };
    });
}
const arc = (op, id, input) =>
  JSON.parse(cli(config.arc, ["guard", op, ...(id ? [id] : [])], input && JSON.stringify(input)));
const seen = (id, event) =>
  one("SELECT at FROM journal WHERE incident=? AND event=? ORDER BY seq LIMIT 1", id, event);

function quarantine(item, remove = false) {
  if (!item.ref || !config.manageQuarantine) return "unavailable";
  const call = (...args) => cli(config.magpie, ["plugin", "options", config.plugin, ...args]);
  const read = () => {
    const raw = call();
    return raw.startsWith("No options set.") ? {} : JSON.parse(raw);
  };
  const options = read();
  if (options.observeOnly && !remove) return "observe";
  if (options.quarantine && !Array.isArray(options.quarantine)) throw Error("Invalid quarantine");
  const refs = new Set(options.quarantine || []);
  if (remove) {
    if (one("SELECT id FROM incidents WHERE closed IS NULL AND ref=? AND id<>?", item.ref, item.id))
      return "shared";
    refs.delete(item.ref);
  } else refs.add(item.ref);
  call(JSON.stringify({ ...options, quarantine: [...refs] }));
  if ((read().quarantine || []).includes(item.ref) === remove)
    throw Error("Quarantine readback failed");
  return remove ? "released" : "configured";
}

function publish(item) {
  if (!config.arc || item.released) return;
  let prior;
  for (const a of all(
    `SELECT a.id,a.at,a.session,a.phase,a.created,a.completed,a.blocked,r.at AS started,0 AS risk FROM alerts a LEFT JOIN routes r ON r.id=a.id
    WHERE incident=? AND coalesce(reported,'')<>?
    UNION ALL SELECT r.id,r.at,r.session,NULL,NULL,NULL,0,r.at,1 FROM risks x JOIN routes r ON r.id=x.id
    WHERE x.incident=? AND x.reported IS NULL`,
    item.id,
    item.verdict,
    item.id,
  )) {
    if (prior === undefined) prior = show(item.id).prior;
    const payload = {
      id: item.id,
      responseId: a.id.startsWith("missing-") ? "" : a.id,
      session: a.session,
      phase: a.phase,
      created: a.created,
      completed: a.completed,
      previous: prior && new Date(prior.at).toISOString(),
      verdict: item.verdict,
      at: new Date(Math.min(a.started || a.at, a.at)).toISOString(),
      hold: !a.blocked,
    };
    if (!payload.responseId && !payload.session) continue;
    const response = arc("report", null, payload);
    if (response.id !== item.id) throw Error("ARC incident mismatch");
    run(`UPDATE ${a.risk ? "risks" : "alerts"} SET reported=? WHERE id=?`, item.verdict, a.id);
    record(item.id, "arc", {
      verdict: item.verdict,
      responseId: a.id,
      held: payload.hold,
      matched: response.exposures.some((x) => x.responseId === a.id && x.thread),
    });
  }
}

function context(item) {
  if (!item.account || seen(item.id, "route-context")) return;
  const history = one(
    `SELECT count(*) requests,count(distinct r.session) sessions,min(r.at) since,
    sum(CASE WHEN r.at>? THEN 1 ELSE 0 END) lastHour,
    sum(CASE WHEN r.at+r.duration>=? THEN 1 ELSE 0 END) overlapping,
    sum(CASE WHEN s.completed=1 AND s.success=1 AND s.explicit=0 THEN 1 ELSE 0 END) expected
    FROM routes r LEFT JOIN signals s ON r.id=s.id WHERE r.account=? AND r.at BETWEEN ? AND ?`,
    item.opened - 3600000,
    item.opened,
    item.account,
    item.opened - 86400000,
    item.opened,
  );
  record(item.id, "route-context", { prior: show(item.id).prior, history });
}

async function probe(item) {
  if (
    !run(
      "UPDATE incidents SET probe='started' WHERE id=? AND probe IS NULL AND closed IS NULL",
      item.id,
    ).changes
  )
    return;
  let verdict = "inconclusive",
    stages = [];
  try {
    const pool = (await accounts()).filter((x) => x.on && x.user);
    const target = pool.find((x) => alias(x.user) === item.account);
    if (!target) throw Error("target-unavailable");
    const control = pool.find(
      (x) =>
        x !== target &&
        !one("SELECT id FROM incidents WHERE account=? AND closed IS NULL", alias(x.user)),
    );
    const [exe, ...args] = config.probe;
    if (!isAbsolute(exe)) throw Error("invalid-adapter");
    args.push("--account", target.user, "--model", "gpt-6.3-astra");
    if (control) args.push("--control", control.user);
    const windows = (target.windows || []).map(({ name, used, remaining, resetsAt }) => ({
      name,
      used,
      remaining,
      resetsAt,
    }));
    record(item.id, "probe-start", {
      plan: target.plan,
      windows,
      control: control && alias(control.user),
    });
    const { stdout } = await execute(exe, args, { timeout: 420000, maxBuffer: 2 ** 21 });
    const data = JSON.parse(stdout);
    if (
      data.version !== 1 ||
      !["confirmed", "clear", "suspect", "inconclusive"].includes(data.verdict) ||
      !Array.isArray(data.stages) ||
      !data.stages.length ||
      data.stages.length > 3 ||
      (["confirmed", "clear"].includes(data.verdict) && data.stages.length < 2) ||
      data.stages.some(
        (s, i) =>
          s.level !== ["L1", "L2", "L3"][i] || typeof s.decision !== "string" || !s.decision.trim(),
      )
    )
      throw Error("invalid-result");
    stages = data.stages;
    verdict = data.verdict;
  } catch (e) {
    record(item.id, "probe-error", {
      reason: e.message === "target-unavailable" ? e.message : "adapter-unavailable-or-invalid",
    });
  }
  const queued = transaction(() => {
    for (const stage of stages) record(item.id, stage.level, stage);
    run("UPDATE incidents SET verdict=?,probe='finished' WHERE id=?", verdict, item.id);
    record(item.id, "verdict", { verdict });
    return verdict === "confirmed" && enqueueDisable(item.id);
  });
  if (queued) return;
  const results = {
    confirmed: "已确认 Astra 响应异常",
    suspect: "检测结果可疑，需要核查",
    clear: "复测未重现异常，原处置保留",
    inconclusive: "检测证据不足，需要核查",
  };
  const exposed = one("SELECT id FROM alerts WHERE incident=? AND blocked=0 LIMIT 1", item.id);
  notify(item, results[verdict] + (exposed && config.neon ? "，等待 Neon 复核" : ""));
}

const jobs = new Map(),
  next = new Map();
function schedule(key, job, delay = 0) {
  if (jobs.has(key) || Date.now() < (next.get(key) || 0)) return;
  const task = job()
    .catch(() => record("", "worker-error", { key }))
    .finally(() => {
      jobs.delete(key);
      if (delay) next.set(key, Date.now() + delay);
    });
  jobs.set(key, task);
}
export async function drain() {
  while (jobs.size) await Promise.allSettled([...jobs.values()]);
}
function notify(item, message) {
  console.error("Model Guard", item.id, message);
  if (config.notifyMac === true && process.platform === "darwin") {
    const channel = config.arc ? "arc" : "osascript";
    schedule("notify-" + item.id + "-" + message, async () => {
      try {
        if (config.arc) {
          const request = execute(config.arc, ["guard", "notify", item.id], { timeout: 10000 });
          request.child.stdin.once("error", () => request.child.kill());
          request.child.stdin.end(JSON.stringify({ message }));
          if (JSON.parse((await request).stdout).sent !== true)
            throw Error("No notification receipt");
        } else {
          const body = JSON.stringify(message + " · " + item.id.slice(0, 8));
          await execute(
            "/usr/bin/osascript",
            ["-e", "display notification " + body + ' with title "Model Guard"'],
            { timeout: 5000 },
          );
        }
        record(item.id, "notification-sent", { channel, message });
      } catch {
        record(item.id, "notification-failed", { channel, message });
        console.error("Model Guard", item.id, "notification failed", channel);
      }
    });
  }
}

const terminal = new Set([
  "completed",
  "failed",
  "aborted",
  "interrupted",
  "cancelled",
  "canceled",
  "rejected",
  "unconfirmed",
  "operator-required",
]);
async function writerReady(item, field) {
  const { id } = item;
  const key = field + "-" + id;
  let row;
  try {
    const { stdout } = await execute(config.arc, ["guard", "show", id], {
      timeout: 10000,
      maxBuffer: 2 ** 21,
    });
    row = JSON.parse(stdout);
  } catch {}
  if (!one("SELECT id FROM incidents WHERE id=? AND released IS NULL AND closed IS NULL", id))
    return false;
  if (
    row?.id !== id ||
    (row.writerStopped !== undefined && typeof row.writerStopped !== "boolean")
  ) {
    if (!seen(id, "writer-read-error")) {
      record(id, "writer-read-error");
      notify(item, "暂时无法确认原回合是否结束，将自动重试");
    }
    next.set(key, Date.now() + 30000);
    return false;
  }
  if (row.resolved) {
    next.set(key, Infinity);
    return false;
  }
  if (row[field]) {
    // A receipt already owned by ARC must be reconciled without another reservation.
    run(
      `UPDATE incidents SET ${field}='submitted' WHERE id=? AND ${field} IS NULL AND closed IS NULL AND released IS NULL`,
      id,
    );
    return false;
  }
  if (row.writerStopped !== false) return true;

  const event = field + "-waiting-for-stop";
  const wait = seen(id, event);
  if (!wait) record(id, event, { reason: "awaiting-stop-or-interrupt" });
  const overdue = wait && Date.now() - wait.at >= 300000;
  if (overdue && !seen(id, event + "-timeout")) {
    record(id, event + "-timeout");
    notify(
      item,
      field === "review"
        ? "尚未确认原回合结束，仅派发 Neon 只读复核"
        : "尚未确认原回合结束，暂缓 Astra 接力，将自动重试",
    );
  }
  if (overdue && field === "review") return true;
  next.set(key, Date.now() + (overdue ? 60000 : 15000));
  return false;
}

async function dispatch(item, field, direct = false) {
  if ((field === "handoff" || direct) && !(await writerReady(item, field))) return;
  // New exposure can be linked while the asynchronous ARC lookup is in flight.
  if (field === "handoff" && hasRisk(item.id)) return;
  const op = field === "review" ? "review" : "handoff";
  if (
    !run(
      `UPDATE incidents SET ${field}='reserved' WHERE id=? AND ${field} IS NULL AND closed IS NULL AND released IS NULL`,
      item.id,
    ).changes
  )
    return;
  record(item.id, op + "-reserved");
  try {
    const { stdout } = await execute(config.arc, ["guard", op, item.id], {
      cwd: config.reviewDirectory,
      timeout: 120000,
    });
    const row = JSON.parse(stdout);
    if (!row.requestId) throw Error("No receipt");
    record(item.id, op + "-submitted", {
      requestId: row.requestId,
      taskId: row.taskId || row.threadId,
      turnId: row.turnId,
    });
    run(`UPDATE incidents SET ${field}='submitted' WHERE id=?`, item.id);
  } catch {
    let receipt;
    try {
      receipt = arc("show", item.id)[field];
    } catch {}
    record(item.id, op + "-dispatch-error", { requestId: receipt });
    run(
      `UPDATE incidents SET ${field}=? WHERE id=?`,
      receipt ? "submitted" : "unconfirmed",
      item.id,
    );
    if (!receipt) notify(item, "请检查 ARC 派发状态");
  }
}

const readFailures = new Map();
async function reconcile(item, field) {
  const key = field + "-" + item.id;
  const op = field === "review" ? "result" : "recovery";
  try {
    const { stdout } = await execute(config.arc, ["guard", op, item.id], {
      cwd: config.reviewDirectory,
      timeout: 30000,
      maxBuffer: 2 ** 21,
    });
    const row = JSON.parse(stdout);
    const state = row.state === "not-found" ? "unconfirmed" : row.state;
    if (!row.requestId || !state) throw Error("Unknown receipt");
    readFailures.delete(key);
    if (state === item[field]) return;
    // The native conversation owns the review text. The local journal keeps a stable reference.
    const { requestId, taskId, turnId, sessionId } = row;
    const decision =
      field === "review" && ["REPAIR", "KEEP", "ESCALATE"].includes(row.decision)
        ? row.decision
        : null;
    transaction(() => {
      record(item.id, field + "-state", {
        requestId,
        taskId,
        turnId,
        sessionId,
        state,
        decision,
        reason: row.reason === "permission-denied" ? row.reason : undefined,
      });
      run(
        `UPDATE incidents SET ${field}=?,reviewDecision=coalesce(?,reviewDecision) WHERE id=?`,
        state,
        decision,
        item.id,
      );
    });
    if (terminal.has(state) || state === "awaiting-approval") {
      const label = field === "review" ? "Neon 复核" : "Astra 接力";
      const outcome =
        {
          KEEP: "成果可保留，原会话待解除限制",
          REPAIR: "建议修复，接力前需确认原任务已停止",
          ESCALATE: "需要你确认，请查看复核结果",
          completed: "已完成，请查看结果",
          "awaiting-approval": "等待授权",
          failed:
            row.reason === "permission-denied" ? "权限被拒，复核未完成" : "执行失败，请检查任务",
        }[decision || state] || "未能确认完成，请检查任务";
      notify(item, label + " · " + outcome);
    }
  } catch {
    const failures = (readFailures.get(key) || 0) + 1;
    readFailures.set(key, failures);
    if (failures === 1) record(item.id, field + "-read-error");
    if (failures === 4) {
      record(item.id, field + "-read-stalled");
      notify(
        item,
        (field === "review" ? "Neon 复核" : "Astra 接力") + " · 暂时无法读取进度，保留会话限制",
      );
    }
  }
}

function hasAdditionalRisk(id) {
  // Earlier versions opened separate reviews for unobserved UI requests.
  // Only disregard one after closure and with all original route evidence intact.
  return all("SELECT data FROM journal WHERE incident=? AND event='additional-risk'", id).some(
    (row) => {
      const linked = JSON.parse(row.data).incident;
      return !one(
        `SELECT i.id FROM incidents i WHERE i.id=? AND i.probe='linked' AND i.closed IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM alerts WHERE incident=i.id)
      AND EXISTS(SELECT 1 FROM risks WHERE incident=i.id)
      AND NOT EXISTS(SELECT 1 FROM risks x LEFT JOIN routes r ON r.id=x.id WHERE x.incident=i.id AND (r.kind IS NULL OR ${taskRoute}))`,
        linked,
      );
    },
  );
}

function hasRisk(id) {
  return one("SELECT id FROM risks WHERE incident=? LIMIT 1", id) || hasAdditionalRisk(id);
}

function collaborate(item) {
  if (!config.neon || !config.arc || item.released) return;
  const id = item.id;
  const needs = one(
    `SELECT id FROM alerts WHERE incident=? AND blocked=0 AND session<>'' AND reported IS NOT NULL
    UNION ALL SELECT r.id FROM risks x JOIN routes r ON r.id=x.id
    WHERE x.incident=? AND r.session<>'' AND x.reported IS NOT NULL LIMIT 1`,
    id,
    id,
  );
  if (!needs) return;
  if (!item.review) {
    if (item.verdict !== "pending")
      schedule("review-" + id, () => {
        const direct =
          !needs.id.startsWith("missing-") &&
          !hasRisk(id) &&
          !one("SELECT id FROM alerts WHERE incident=? AND blocked=0 AND id<>? LIMIT 1", id, needs.id);
        return dispatch(item, "review", direct);
      });
    return;
  }
  for (const field of ["review", "handoff"]) {
    if (item[field] && !terminal.has(item[field])) {
      const key = field + "-" + id;
      schedule(key, () => reconcile(item, field), readFailures.get(key) >= 4 ? 120000 : 15000);
      return;
    }
  }
  if (
    !config.handoff ||
    item.handoff ||
    item.reviewDecision !== "REPAIR" ||
    item.review !== "completed" ||
    hasRisk(id) ||
    item.verdict !== "confirmed" ||
    item.quarantine !== "configured"
  )
    return;
  const healthy = one(
    `SELECT r.id FROM routes r JOIN signals s ON r.id=s.id WHERE ${taskRoute} AND r.account<>? AND r.account<>''
    AND s.success=1 AND s.completed=1 AND s.explicit=0 AND r.at>? AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.account=r.account AND i.closed IS NULL)
    AND NOT EXISTS(SELECT 1 FROM alerts WHERE id=r.id) AND NOT EXISTS(SELECT 1 FROM gaps WHERE id=r.id) LIMIT 1`,
    item.account,
    Math.max(item.opened, Date.now() - 1800000),
  );
  if (healthy) schedule("handoff-" + id, () => dispatch(item, "handoff"));
  else if (!seen(id, "waiting-for-healthy-route")) record(id, "waiting-for-healthy-route");
}

const retries = new Map();
function attempt(item, part, fn) {
  const key = part + item.id;
  if ((retries.get(key) || 0) > Date.now()) return;
  try {
    fn();
    retries.delete(key);
  } catch {
    retries.set(key, Date.now() + 10000);
    if (!seen(item.id, part + "-error")) record(item.id, part + "-error");
  }
}
export function advance() {
  if (one("SELECT 1 FROM disable_jobs WHERE nextAt<=? OR keyName IS NOT NULL LIMIT 1", Date.now()))
    schedule("disable", () => processDisables(notify), 1000);
  if (config.observeOnly) return;
  for (const item of all("SELECT * FROM incidents WHERE closed IS NULL")) {
    const id = item.id;
    // A late signal can race the next tool. Publish its hold before the routing CLI round trip.
    const late = one(
      "SELECT id FROM alerts WHERE incident=? AND blocked=0 AND reported IS NULL LIMIT 1",
      id,
    );
    if (late) attempt(item, "arc", () => publish(item));
    if (!item.quarantine || item.quarantine === "failed") {
      attempt(item, "quarantine", () => {
        let result;
        try {
          result = quarantine(item);
        } catch {
          result = "failed";
        }
        if (result !== item.quarantine) {
          run("UPDATE incidents SET quarantine=? WHERE id=?", result, id);
          record(id, "quarantine", { result });
          const exposed = one("SELECT id FROM alerts WHERE incident=? AND blocked=0 LIMIT 1", id);
          const finding =
            item.probe === "linked"
              ? "发现缺少采样的关联任务"
              : exposed
                ? "Astra 异常输出可能已送达"
                : "已拦截 Astra 异常响应";
          const action = result === "configured" ? "已隔离可疑路由" : "未能隔离，请检查账号";
          notify(item, finding + "，" + action);
        }
        if (result === "failed") throw Error("Could not quarantine");
      });
    }
    if (!late) attempt(item, "arc", () => publish(item));
    context(item);
    if (
      ["pending", "inconclusive"].includes(item.verdict) &&
      !item.probe &&
      config.probe &&
      item.account
    )
      schedule("probe-" + id, () => probe(item));
    else if (
      item.verdict === "pending" &&
      !item.probe &&
      (!config.probe || Date.now() - item.opened > 120000)
    ) {
      run("UPDATE incidents SET verdict='inconclusive' WHERE id=?", id);
      record(id, "incomplete", { reason: config.probe ? "missing-route" : "no-adapter" });
    }
    collaborate(item);
  }
}

export function release(id, keepAccount) {
  const item = show(id);
  if (
    item.closed ||
    item.probe === "started" ||
    [item.review, item.handoff].some((v) => v && !terminal.has(v))
  )
    throw Error("Incident closed or still processing");
  if (!item.released && config.arc && [...item.alerts, ...item.risks].some((a) => a.reported)) {
    const result = arc("resolve", id);
    if (!result.resolved) throw Error("ARC still holds this incident");
  }
  if (!item.released) {
    run("UPDATE incidents SET released=? WHERE id=?", Date.now(), id);
    record(id, "session-released");
  }
  if (keepAccount) return show(id);
  const result = item.quarantine === "configured" ? quarantine(item, true) : "unchanged";
  run("UPDATE incidents SET closed=?,quarantine=? WHERE id=?", Date.now(), result, id);
  record(id, "closed", { quarantine: result });
  return show(id);
}
