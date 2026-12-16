// Testes do fallback Opus → Sonnet. Sem chamadas à API: o `claude` é um executável falso
// que registra como foi chamado e simula edição, falha ou nada.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as fb from "../hooks/fallback-sonnet.js";

const SECRET = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";

const line = (o: object) => JSON.stringify(o);
const user = (uuid: string, text: string) => line({ type: "user", uuid, message: { role: "user", content: text } });
const toolResult = (uuid: string) =>
  line({ type: "user", uuid, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "SAIDA-DE-FERRAMENTA" }] } });
const assistant = (uuid: string, extra: object = {}, text = "ok") =>
  line({ type: "assistant", uuid, requestedModel: "claude-opus-5-5", message: { role: "assistant", model: "claude-opus-5-5", stop_reason: "end_turn", content: [{ type: "text", text }, { type: "thinking", thinking: "RACIOCINIO-INTERNO" }] }, ...extra });
const refusal = (uuid: string, category = fb.ERROR_TYPE) =>
  line({
    type: "assistant",
    uuid,
    requestedModel: "claude-opus-5-5",
    message: {
      role: "assistant",
      model: "<synthetic>",
      stop_reason: "refusal",
      stop_details: { type: "refusal", category },
      content: [{ type: "text", text: "API Error: Opus 5.5's safeguards flagged this message" }],
    },
  });

function sh(cwd: string, ...args: string[]) {
  const r = spawnSync(args[0], args.slice(1), { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
}

// Projeto git com um teste que passa e um transcript que termina em recusa.
function setup(opts: { testExit?: number; transcript?: string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "fb-"));
  const proj = join(root, "proj");
  const claude = join(root, "claude");
  mkdirSync(proj);
  mkdirSync(claude);
  writeFileSync(join(proj, "package.json"), JSON.stringify({ scripts: { test: `node -e "process.exit(${opts.testExit ?? 0})"` } }));
  writeFileSync(join(proj, "a.txt"), "a\n");
  sh(proj, "git", "init", "-q");
  sh(proj, "git", "config", "user.email", "t@t");
  sh(proj, "git", "config", "user.name", "t");
  sh(proj, "git", "add", ".");
  sh(proj, "git", "commit", "-q", "-m", "init", "--no-gpg-sign");

  const transcript = join(root, "t.jsonl");
  writeFileSync(
    transcript,
    `${(opts.transcript ?? [
      user("u1", "primeira tarefa"),
      assistant("a1"),
      user("u2", `refatora o módulo, usando API_KEY=${SECRET}`),
      assistant("a2"),
      toolResult("u3"),
      refusal("a3"),
    ]).join("\n")}\n`,
  );

  // `claude` falso: registra argumentos, stdin e a trava anti-loop; FAKE_MODE decide o que faz.
  const fake = join(root, "fake.mjs");
  writeFileSync(
    fake,
    `import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const stdin = readFileSync(0, "utf8");
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args: process.argv.slice(2), stdin, guard: process.env.CLAUDE_AUDIT_FALLBACK, cwd: process.cwd() }) + "\\n");
const mode = process.env.FAKE_MODE;
if (mode === "edit") writeFileSync("novo.txt", "feito\\n");
if (mode === "multi") { writeFileSync("a.txt", "mudou\\n"); rmSync("package.json"); writeFileSync("b.txt", "novo\\n"); }
if (mode === "fail") { console.error("boom"); process.exit(1); }
console.log(JSON.stringify({ result: "feito", session_id: "sonnet-1", is_error: false, total_cost_usd: 0.01 }));
`,
  );
  const bin = join(root, process.platform === "win32" ? "claude-fake.cmd" : "claude-fake");
  if (process.platform === "win32") writeFileSync(bin, `@echo off\r\nnode "%~dp0fake.mjs" %*\r\n`);
  else {
    writeFileSync(bin, `#!/bin/sh\nexec node "$(dirname "$0")/fake.mjs" "$@"\n`);
    chmodSync(bin, 0o755);
  }
  const fakeLog = join(root, "fake.log");

  const env = (mode: string, extra: Record<string, string> = {}) => {
    const { CLAUDE_AUDIT_FALLBACK: _g, ...rest } = process.env;
    return {
      ...rest,
      CLAUDE_AUDIT_FALLBACK_SYNC: "1",
      CLAUDE_AUDIT_FALLBACK_DELAY_MS: "0",
      CLAUDE_AUDIT_FALLBACK_CLAUDE: bin,
      FAKE_LOG: fakeLog,
      FAKE_MODE: mode,
      ...extra,
    };
  };
  const payload = (extra: object = {}) => ({
    session_id: "sess-1",
    transcript_path: transcript,
    cwd: proj,
    hook_event_name: "StopFailure",
    error: "unknown",
    last_assistant_message: "API Error: Opus 5.5's safeguards flagged this message\nDetails: [reasoning_extraction]",
    ...extra,
  });
  const calls = () => (existsSync(fakeLog) ? readFileSync(fakeLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const records = () => {
    const d = fb.auditDir(claude);
    if (!existsSync(d)) return [];
    return readdirSync(d)
      .filter((f) => f.endsWith(".jsonl"))
      .flatMap((f) => readFileSync(join(d, f), "utf8").trim().split("\n").map((l) => JSON.parse(l)));
  };
  const rawAudit = () =>
    readdirSync(fb.auditDir(claude)).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(fb.auditDir(claude), f), "utf8")).join("");
  return { root, proj, claude, transcript, env, payload, calls, records, rawAudit };
}

const finished = (recs: any[]) => recs.filter((r) => r.event === "finished");

test("detecta reasoning_extraction no transcript e no payload", () => {
  const t = setup();
  const recs = readFileSync(t.transcript, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(fb.findRefusal(recs));
  assert.equal(fb.payloadMentions(t.payload()), true);
  // recusa antiga, seguida de outra resposta: não conta
  assert.equal(fb.findRefusal([...recs, JSON.parse(assistant("a9"))]), null);
});

test("não aciona para outros erros de API nem para outras recusas", async () => {
  const outros = [
    ["rate limit", { error: "rate_limit", last_assistant_message: "API Error: Rate limit reached" }],
    ["auth", { error: "authentication_failed", last_assistant_message: "API Error: 401 invalid x-api-key" }],
    ["servidor", { error: "server_error", last_assistant_message: "API Error: 529 overloaded" }],
    ["permissão", { error: "invalid_request", last_assistant_message: "API Error: permission denied" }],
  ] as const;
  for (const [nome, extra] of outros) {
    const t = setup({ transcript: [user("u1", "oi"), assistant("a1")] });
    const r = await fb.hookMain(t.claude, t.payload(extra), t.env("edit"));
    assert.equal(r.action, "ignored", nome);
    assert.equal(t.calls().length, 0, nome);
    assert.equal(t.records().length, 0, nome);
  }
  // recusa de outra categoria no transcript
  const t = setup({ transcript: [user("u1", "oi"), refusal("a1", "frontier_llm")] });
  const r = await fb.hookMain(t.claude, t.payload({ last_assistant_message: "API Error: flagged [frontier_llm]" }), t.env("edit"));
  assert.equal(r.action, "ignored");
  assert.equal(t.calls().length, 0);
});

test("recupera só texto digitado pelo usuário, sem raciocínio nem ferramentas, e tira segredos", () => {
  const t = setup();
  const recs = readFileSync(t.transcript, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const prompts = fb.extractPrompts(recs, fb.findRefusal(recs));
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].startsWith("refatora"), true);
  const { prompt, redactions } = fb.buildPrompt(prompts, t.proj);
  assert.ok(prompt.startsWith(fb.INSTRUCTION));
  assert.ok(prompt.includes(t.proj));
  assert.ok(!prompt.includes(SECRET));
  assert.ok(!prompt.includes("RACIOCINIO-INTERNO"));
  assert.ok(!prompt.includes("SAIDA-DE-FERRAMENTA"));
  assert.ok(redactions >= 1);
});

test("inicia o Sonnet independente, no mesmo projeto, sem afrouxar permissões, e audita", async () => {
  const t = setup();
  const r = await fb.hookMain(t.claude, t.payload(), t.env("edit"));
  assert.equal(r.action, "done");

  const [call] = t.calls();
  assert.equal(t.calls().length, 1);
  assert.deepEqual(call.args.slice(0, 3), ["-p", "--model", "sonnet"]);
  assert.ok(!call.args.includes("--dangerously-skip-permissions"));
  assert.ok(!call.args.includes("--permission-mode"));
  assert.ok(!call.args.includes("--resume") && !call.args.includes("--continue"));
  assert.equal(call.guard, "1");
  assert.equal(call.cwd.toLowerCase().replace(/\\/g, "/").replace(/^\/private/, ""), t.proj.toLowerCase().replace(/\\/g, "/").replace(/^\/private/, ""));
  assert.ok(call.stdin.startsWith(fb.INSTRUCTION));
  assert.ok(call.stdin.includes("refatora o módulo"));
  assert.ok(!call.stdin.includes(SECRET));

  const recs = t.records();
  assert.deepEqual(recs.map((x) => x.event), ["started", "finished"]);
  const f = finished(recs)[0];
  assert.equal(f.status, "completed");
  assert.equal(f.original_session_id, "sess-1");
  assert.equal(f.original_model, "claude-opus-5-5");
  assert.equal(f.error_type, "reasoning_extraction");
  assert.equal(f.trigger, "StopFailure:transcript");
  assert.equal(f.fallback_model, "sonnet");
  assert.equal(f.sonnet_session_id, "sonnet-1");
  assert.deepEqual(f.files, { created: ["novo.txt"], modified: [], deleted: [] });
  assert.equal(f.tests.status, "passed");
  assert.equal(typeof f.duration_ms, "number");
  assert.ok(f.ts && f.fallback_id);
  assert.ok(!t.rawAudit().includes(SECRET));
  assert.ok(!existsSync(join(fb.auditDir(t.claude), "jobs", `${f.fallback_id}.json`)), "job removido");
});

test("no máximo um fallback por sessão original", async () => {
  const t = setup();
  const a = await fb.hookMain(t.claude, t.payload({ hook_event_name: "StopFailure" }), t.env("edit"));
  const b = await fb.hookMain(t.claude, t.payload({ hook_event_name: "Stop" }), t.env("edit"));
  assert.equal(a.action, "done");
  assert.deepEqual(b, { action: "skipped", reason: "duplicate" });
  assert.equal(t.calls().length, 1);
  assert.ok(t.records().some((r) => r.event === "skipped" && /duplicate/.test(r.reason)));
  // outra sessão tem a sua própria vez
  const c = await fb.hookMain(t.claude, t.payload({ session_id: "sess-2" }), t.env("edit"));
  assert.equal(c.action, "done");
});

test("sessão Sonnet não aciona outro fallback (anti-loop)", async () => {
  const t = setup();
  const r = await fb.hookMain(t.claude, t.payload(), { ...t.env("edit"), CLAUDE_AUDIT_FALLBACK: "1" });
  assert.deepEqual(r, { action: "ignored", reason: "inside_fallback" });
  assert.equal(t.calls().length, 0);
  assert.equal(t.records().length, 0);
  // o Sonnet filho recebe a trava, e o hook como processo também sai sem fazer nada
  const proc = spawnSync(process.execPath, [join(process.cwd(), "dist", "hooks", "fallback-sonnet.js")], {
    input: JSON.stringify(t.payload()),
    env: { ...t.env("edit"), CLAUDE_AUDIT_FALLBACK: "1" },
    encoding: "utf8",
  });
  assert.equal(proc.status, 0);
  assert.equal(t.calls().length, 0);
});

test("falha do Sonnet vira 'failed' e não roda testes", async () => {
  const t = setup();
  await fb.hookMain(t.claude, t.payload(), t.env("fail"));
  const f = finished(t.records())[0];
  assert.equal(f.status, "failed");
  assert.match(f.reason, /sonnet_exit_1/);
  assert.equal(f.sonnet_exit_code, 1);
  assert.equal(f.tests.status, "not_run");
  assert.match(f.sonnet_stderr_tail, /boom/);

  // executável que não existe
  const t2 = setup();
  await fb.hookMain(t2.claude, t2.payload(), t2.env("edit", { CLAUDE_AUDIT_FALLBACK_CLAUDE: join(t2.root, "nao-existe") }));
  const f2 = finished(t2.records())[0];
  assert.equal(f2.status, "failed");
  assert.match(f2.reason, /spawn_error/);
  assert.deepEqual(readdirSync(join(fb.auditDir(t2.claude), "jobs")), [], "sem arquivos temporários sobrando");
});

test("código zero não basta: sem mudanças é parcial, teste quebrado é parcial", async () => {
  const sem = setup();
  await fb.hookMain(sem.claude, sem.payload(), sem.env("noop"));
  const a = finished(sem.records())[0];
  assert.equal(a.status, "partial");
  assert.match(a.reason, /no_changes_detected/);
  assert.deepEqual(a.files, { created: [], modified: [], deleted: [] });

  const quebrado = setup({ testExit: 1 });
  await fb.hookMain(quebrado.claude, quebrado.payload(), quebrado.env("edit"));
  const b = finished(quebrado.records())[0];
  assert.equal(b.status, "partial");
  assert.equal(b.reason, "tests_failed");
  assert.equal(b.tests.status, "failed");
});

test("valida alterações: criados, modificados e apagados, e não confunde sujeira prévia", async () => {
  const t = setup();
  writeFileSync(join(t.proj, "previa.txt"), "já estava aqui\n"); // alteração anterior do usuário
  await fb.hookMain(t.claude, t.payload(), t.env("multi"));
  const f = finished(t.records())[0];
  assert.deepEqual(f.files.created, ["b.txt"]);
  assert.deepEqual(f.files.modified, ["a.txt"]);
  assert.deepEqual(f.files.deleted, ["package.json"]);
  assert.ok(!JSON.stringify(f.files).includes("previa.txt"));
  assert.match(f.diff_stat, /a\.txt/);
});

test("sem como recuperar a tarefa com segurança: não executa e registra", async () => {
  // payload cita o erro, mas não há transcript
  const t = setup();
  const r = await fb.hookMain(t.claude, t.payload({ transcript_path: join(t.root, "nao-existe.jsonl") }), t.env("edit"));
  assert.deepEqual(r, { action: "skipped", reason: "unrecoverable" });
  assert.equal(t.calls().length, 0);
  assert.match(t.records()[0].reason, /task_unrecoverable/);

  // transcript existe mas sem nenhum prompt de usuário
  const t2 = setup({ transcript: [assistant("a1"), refusal("a2")] });
  await fb.hookMain(t2.claude, t2.payload(), t2.env("edit"));
  assert.equal(t2.calls().length, 0);
  const f = finished(t2.records())[0];
  assert.equal(f.status, "failed");
  assert.match(f.reason, /task_unrecoverable/);
});

test("redact cobre chaves, tokens, .env e credenciais em URL", () => {
  const casos = [
    "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "AKIAABCDEFGHIJKLMNOP",
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123",
    "DB_PASSWORD=hunter2hunter2",
    "postgres://usuario:senhasecreta@host/db",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----",
  ];
  for (const c of casos) {
    const r = fb.redact(`antes ${c} depois`);
    assert.ok(r.count >= 1, c);
    assert.ok(r.text.includes("[REDACTED]"), c);
  }
  assert.equal(fb.redact("texto normal sem segredo").count, 0);
});
