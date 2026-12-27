import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function onRequest(body, ctx) {
  if (
    !["local", "magpie-key"].includes(ctx.origin) ||
    ctx.protocol !== "responses" ||
    (ctx.agent !== "codex" && ctx.path !== "/backend-api/codex/responses") ||
    ctx.model?.replace(/^codex\//, "") !== "gpt-6.3-astra"
  )
    return;
  ctx.state.watch = true;
  ctx.state.explicit = body.top_p != null;
}

export function onResponse(reply, ctx) {
  if (!ctx.state.watch) return;
  const dir = join(homedir(), ".magpie-model-guard");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const entry = {
    time: Date.now(),
    responseId: /^resp_[a-zA-Z0-9_-]{1,160}$/.test(reply?.id) ? reply.id : "",
    session: /^[0-9a-f-]{36}$/i.test(ctx.session) ? ctx.session : "",
    kind: ["collab_spawn", "subagent"].includes(ctx.kind) ? "subagent" : "main",
    completed: typeof reply?.top_p === "number" ? reply.top_p : null,
    explicit: ctx.state.explicit,
    success: ctx.success === true,
  };
  appendFileSync(join(dir, "responses.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
}
