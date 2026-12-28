// Magpie creates one ctx.state per request. Never rely on JS globals across requests.
export function onRequest(body, ctx) {
  const options = ctx.options || {};
  const model = (ctx.model || "").replace(/^codex\//, "");
  ctx.state.watch =
    ctx.protocol === "responses" &&
    (ctx.agent === "codex" || ctx.path === "/backend-api/codex/responses") &&
    model === "gpt-6.3-astra";
  ctx.state.explicit = body.top_p != null;
  ctx.state.enforce = options.observeOnly === false;
}

export function onAccount(account, ctx) {
  if (!ctx.state.watch || !ctx.state.enforce || account.kind !== "codex") return;
  const skip = (ctx.options || {}).quarantine;
  if (Array.isArray(skip) && skip.indexOf(account.ref) !== -1) return { skip: true };
}

function failure(id) {
  return {
    id,
    object: "response",
    status: "failed",
    output: [],
    error: {
      code: "model_guard",
      headers: { "retry-after": "3" },
      message: "Model Guard rejected an unexpected Astra response before output.",
    },
  };
}

function inspect(reply, ctx, phase) {
  const state = ctx.state;
  if (!reply || !state.watch || state.blocked || (ctx.account && ctx.account.kind !== "codex"))
    return false;
  const value = !state.explicit && typeof reply.top_p === "number" ? reply.top_p : null;
  if (phase === "created") state.created = value;
  if (typeof reply.id === "string" && /^resp_[a-zA-Z0-9_-]{1,160}$/.test(reply.id))
    state.id = reply.id;
  const served = typeof reply.model === "string" ? reply.model.replace(/^codex\//, "") : "";
  const mismatch = /^gpt-[a-z0-9.-]{1,64}$/.test(served) && served !== "gpt-6.3-astra";
  if (state.explicit && !mismatch) return false;
  if (ctx.options && ctx.options.diagnostics === true && phase === "created") {
    console.info(
      "MODEL_GUARD_CHECK " +
        JSON.stringify({
          responseId: state.id || "",
          value,
          subscription: !!ctx.account,
          served: /^gpt-[a-z0-9.-]{1,64}$/.test(served) ? served : "",
          enforce: state.enforce,
        }),
    );
  }
  if (!mismatch && (value === null || value === 1)) {
    if (
      phase !== "created" &&
      (value === null || (phase === "completed" && state.created == null))
    ) {
      console.warn(
        "MODEL_GUARD_1 " +
          JSON.stringify({
            responseId: state.id || "",
            phase: "gap",
            created: state.created == null ? null : state.created,
            completed: value,
          }),
      );
    }
    return false;
  }
  const blocked = state.enforce && phase !== "completed" && !state.started;
  // A failed SSE stream can be absent from the asynchronous completion hook.
  console.warn(
    "MODEL_GUARD_1 " +
      JSON.stringify({
        responseId: state.id || "",
        ref: ctx.account ? ctx.account.ref : "",
        phase,
        mismatch: mismatch ? served : "",
        observe: !state.enforce,
        created: state.created == null ? null : state.created,
        completed: phase === "created" ? null : value,
        prelude: state.prelude,
        blocked,
      }),
  );
  state.blocked = blocked;
  return blocked;
}

export function onEvent(event, ctx) {
  if (!ctx.state.watch) return;
  if (ctx.state.blocked) return null;
  if (event.type === "response.created") {
    ctx.state.sawCreated = true;
    if (inspect(event.response, ctx, "created")) {
      return {
        type: "response.failed",
        sequence_number: event.sequence_number || 0,
        response: failure(ctx.state.id),
      };
    }
  } else if (event.type === "response.completed") {
    inspect(event.response, ctx, "completed");
  } else {
    const metadata = [
      "response.in_progress",
      "response.queued",
      "response.metadata",
      "codex.response.metadata",
      "codex.rate_limits",
      "keepalive",
    ].includes(event.type);
    if (!metadata) ctx.state.started = true;
    if (!ctx.state.sawCreated) {
      const prelude = ctx.state.prelude || (ctx.state.prelude = []);
      const kind = metadata ? event.type : "other";
      if (!prelude.includes(kind)) prelude.push(kind);
    }
  }
}

export function onResponse(reply, ctx) {
  if (ctx.status === 200 && inspect(reply, ctx, "json")) return failure(ctx.state.id);
}
