import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { setTimeout as wait } from "node:timers/promises";

const home = homedir();
const dir = join(home, ".magpie-model-guard");
const plugin = join(home, ".local/share/magpie-model-guard/plugin");
const shim = join(home, ".local/bin/model-guard");
const label = "io.github.whzxc.magpie-model-guard";
const plist = join(home, "Library/LaunchAgents", label + ".plist");
const settings = join(dir, "config.json");
const domain = "gui/" + process.getuid();
const service = domain + "/" + label;
const launch = "/bin/launchctl";
const run = (bin, args, options = {}) =>
  execFileSync(bin, args, {
    encoding: "utf8",
    timeout: 30000,
    stdio: ["pipe", "pipe", "pipe"],
    ...options,
  }).trim();
const node = process.execPath.includes("/Cellar/") ? executable(null, "node") : process.execPath;
const parsed = (path) => JSON.parse(readFileSync(path, "utf8"));
const local = (path) => join(import.meta.dirname, path);
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const string = { type: "string" },
  flag = { type: "boolean" };
const files = [
  "guard.hooks.mjs",
  "guard.middleware.js",
  "package.json",
  "guard.mjs",
  "ledger.mjs",
  "actions.mjs",
  "disable.mjs",
  "setup.mjs",
  "codex-hooks.mjs",
  "probe/guard_probe.py",
  "LICENSE",
];
const marker = "# Managed by magpie-model-guard";

function save(path, data, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + process.pid + ".tmp";
  writeFileSync(tmp, data, { flag: "wx", mode });
  renameSync(tmp, path);
}
function executable(value, name) {
  const path = value || run("/usr/bin/which", [name]);
  if (!isAbsolute(path) || /[\r\n]/.test(path) || !statSync(path).isFile())
    throw Error("Expected an absolute path for " + name);
  accessSync(path, constants.X_OK);
  return path;
}
function live() {
  try {
    run(launch, ["print", service]);
    return true;
  } catch {
    return false;
  }
}
function stop() {
  if (live()) run(launch, ["bootout", service]);
}
const shimOwned = () =>
  existsSync(shim) && readFileSync(shim, "utf8").startsWith("#!/bin/sh\n" + marker + "\n");
function pluginOptions(magpie) {
  const list = JSON.parse(run(magpie, ["plugin", "list", "--json"]));
  return list.plugins.find((x) => x.spec === plugin);
}
function setMode(magpie, observeOnly, retained = []) {
  const current = pluginOptions(magpie);
  if (!current) throw Error("Magpie plugin is missing");
  const quarantine = [...new Set([...(current.options?.quarantine || []), ...retained])];
  run(magpie, [
    "plugin",
    "options",
    plugin,
    JSON.stringify({ ...current.options, observeOnly, quarantine }),
  ]);
  if (pluginOptions(magpie)?.options?.observeOnly !== observeOnly)
    throw Error("Plugin mode readback failed");
}
function checkIdle() {
  if (
    !existsSync(settings) ||
    !existsSync(join(dir, "guard.sqlite")) ||
    !existsSync(join(plugin, "guard.mjs"))
  )
    return [];
  const { open, accountDisable, online } = JSON.parse(
    run(node, [join(plugin, "guard.mjs"), "status"]),
  );
  if (accountDisable?.cleanup)
    throw Error("Check temporary gateway key cleanup in model-guard status");
  if (online && accountDisable?.pending.some((job) => job.nextAt === -1))
    throw Error("Wait for the account check before changing installation");
  if (open.some((i) => i.probe === "started" || [i.review, i.handoff].includes("reserved")))
    throw Error("Wait for the active investigation before changing installation");
  return open.filter((i) => i.ref && i.quarantine === "configured").map((i) => i.ref);
}
function uninstall() {
  const cfg = parsed(settings);
  checkIdle();
  if (cfg.codex) run(node, [join(plugin, "codex-hooks.mjs"), "uninstall"]);
  stop();
  if (pluginOptions(cfg.magpie)) run(cfg.magpie, ["plugin", "rm", plugin]);
  if (existsSync(plist)) unlinkSync(plist);
  if (shimOwned()) unlinkSync(shim);
  save(
    settings,
    JSON.stringify(
      { plugin, magpie: cfg.magpie, log: cfg.log, data: cfg.data, observeOnly: true },
      null,
      2,
    ) + "\n",
  );
  return { installed: false, retained: dir };
}
async function install(opts) {
  const previous = existsSync(settings) ? parsed(settings) : {};
  if (opts["disable-confirmed"] && (opts.observe || opts["no-disable-confirmed"]))
    throw Error(
      "--disable-confirmed requires protection mode and conflicts with --no-disable-confirmed",
    );
  const retainedOptIn =
    previous.disableConfirmed === true &&
    previous.observeOnly === false &&
    Number.isSafeInteger(previous.disableConfirmedSince) &&
    previous.disableConfirmedSince > 0;
  const disableConfirmed =
    !opts.observe &&
    !opts["no-disable-confirmed"] &&
    (opts["disable-confirmed"] === true || retainedOptIn);
  const magpie = executable(opts.magpie || previous.magpie, "magpie");
  const python = executable(opts.python || previous.probe?.[0], "python3");
  run(python, ["-B", "-c", "import sys;sys.exit(sys.version_info < (3,10))"]);
  const gateway = JSON.parse(run(magpie, ["status", "--json"]));
  if (!gateway.running || !isAbsolute(gateway.file)) throw Error("Start the Magpie gateway first");
  const arc = opts.arc || previous.arc;
  const codex = opts.codex || previous.codex;
  const reviewDirectory = opts.neon || previous.reviewDirectory;
  if (!!arc !== !!codex || (reviewDirectory && !arc) || (opts.handoff && !reviewDirectory))
    throw Error("Specify --arc and --codex together, and --neon DIR for handoff");
  if (reviewDirectory && (!isAbsolute(reviewDirectory) || !statSync(reviewDirectory).isDirectory()))
    throw Error("Expected an absolute review directory");
  if (arc) {
    executable(codex, "codex");
    const status = JSON.parse(run(executable(arc, "arc"), ["guard", "status"]));
    if (
      !Object.hasOwn(status, "heldIncidents") ||
      !run(arc, ["guard", "--help"]).includes("notify <incident>")
    )
      throw Error("Upgrade ARC to 0.9.66 or newer before enabling hooks");
  }
  const hooks = !!codex;
  if (existsSync(shim) && !shimOwned())
    throw Error("An unrelated model-guard command already exists");
  for (const name of files) accessSync(local(name), constants.R_OK);
  const path = [
    dirname(magpie),
    dirname(python),
    dirname(node),
    dirname(executable(null, "npm")),
    join(home, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
  const env = { PATH: path, HOME: home, NODE_NO_WARNINGS: "1" };
  if (process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME;
  const log = run(magpie, ["log", "--path"]);
  if (!isAbsolute(log)) throw Error("Expected a local Magpie log");
  const cfg = {
    ...previous,
    plugin,
    log,
    magpie,
    data: dirname(gateway.file),
    arc,
    codex,
    probe: [python, "-B", join(plugin, "probe/guard_probe.py")],
    reviewDirectory,
    manageQuarantine: true,
    notifyMac: true,
    neon: !!reviewDirectory,
    handoff: opts.handoff || previous.handoff || false,
    observeOnly: !!opts.observe,
    since: previous.since || Date.now(),
  };
  if (!opts.observe) {
    const detector = readFileSync(local("probe/guard_probe.py"), "utf8").match(
      /^DETECTOR = "(lmfpd@[\d.]+)"/m,
    )?.[1];
    if (!detector) throw Error("Missing detector version");
    run(
      "npm",
      [
        "exec",
        "--offline",
        "--yes",
        "--ignore-scripts",
        "--package=" + detector,
        "--",
        "fpd",
        "--help",
      ],
      { env: { ...env, FPD_NO_UPDATE_CHECK: "1", npm_config_cache: join(dir, "npm-cache") } },
    );
  }
  const retained = checkIdle();
  stop();
  for (const name of files) save(join(plugin, name), readFileSync(local(name)));
  if (!pluginOptions(magpie)) run(magpie, ["plugin", "add", "--yes", plugin]);
  run(magpie, ["plugin", "on", plugin]);
  setMode(magpie, true, retained);
  if (hooks) {
    const result = JSON.parse(
      run(node, [join(plugin, "codex-hooks.mjs"), "install", "--arc", arc, "--codex", codex]),
    );
    if (!result.verified) throw Error("Codex did not verify the hooks");
  }
  cfg.disableConfirmed = disableConfirmed;
  cfg.disableConfirmedSince = disableConfirmed
    ? retainedOptIn
      ? previous.disableConfirmedSince
      : Date.now()
    : null;
  save(settings, JSON.stringify(cfg, null, 2) + "\n");
  save(
    shim,
    "#!/bin/sh\n" +
      marker +
      '\nexport NODE_NO_WARNINGS=1\ncase "$1" in\n  uninstall) exec ' +
      quote(node) +
      " " +
      quote(join(plugin, "setup.mjs")) +
      " uninstall;;\n  *) exec " +
      quote(node) +
      " " +
      quote(join(plugin, "guard.mjs")) +
      ' "$@";;\nesac\n',
    0o700,
  );
  const unit = {
    Label: label,
    ProgramArguments: [node, join(plugin, "guard.mjs"), "watch"],
    EnvironmentVariables: env,
    WorkingDirectory: dir,
    KeepAlive: true,
    ThrottleInterval: 10,
    ProcessType: "Background",
    Umask: 63,
    StandardErrorPath: join(dir, "worker.log"),
  };
  save(
    unit.StandardErrorPath,
    existsSync(unit.StandardErrorPath)
      ? readFileSync(unit.StandardErrorPath).subarray(-524288)
      : "",
  );
  save(
    plist,
    run("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input: JSON.stringify(unit) }) +
      "\n",
  );
  const started = Date.now();
  run(launch, ["bootstrap", domain, plist]);
  let ready = false;
  for (let i = 0; i < 40; i++) {
    await wait(250);
    if (!existsSync(join(dir, "worker.pid"))) continue;
    const status = JSON.parse(run(node, [join(plugin, "guard.mjs"), "status"]));
    if (status.online && Number(status.last.heartbeat) >= started && live()) {
      ready = true;
      break;
    }
  }
  if (!ready)
    throw Error("Worker did not become ready. Inspect worker.log before enabling protection.");
  if (!opts.observe) setMode(magpie, false);
  return {
    installed: true,
    mode: opts.observe ? "observe" : "protect",
    hooks,
    neon: cfg.neon,
    handoff: cfg.handoff,
    disableConfirmed,
    disableConfirmedSince: cfg.disableConfirmedSince,
    shim,
    settings,
  };
}

process.umask(0o077);
try {
  const [action, ...args] = process.argv.slice(2);
  if (process.platform !== "darwin" || Number(process.versions.node.split(".")[0]) < 24)
    throw Error("Setup requires macOS and Node.js 24 or newer");
  const { values } = parseArgs({
    args,
    options: {
      observe: flag,
      "disable-confirmed": flag,
      "no-disable-confirmed": flag,
      arc: string,
      codex: string,
      magpie: string,
      python: string,
      neon: string,
      handoff: flag,
    },
  });
  if (!["install", "uninstall"].includes(action))
    throw Error(
      "Use install [--observe | --disable-confirmed | --no-disable-confirmed] [--arc PATH --codex PATH [--neon DIR [--handoff]]] or uninstall",
    );
  console.log(JSON.stringify(action === "install" ? await install(values) : uninstall(), null, 2));
} catch (error) {
  console.error(error.stderr?.trim() || error.message);
  process.exitCode = 1;
}
