// Fallback automático Opus → Sonnet para o erro de guardrail `reasoning_extraction`.
//
// Detector → Orquestrador → Sessão Sonnet → Validador → Auditoria.
//
// Uso:
//   fallback-sonnet.mjs hook          (eventos StopFailure e Stop; lê o JSON do hook no stdin)
//   fallback-sonnet.mjs run <job>     (orquestrador, lançado destacado pelo hook)
//
// Por que olhar o transcript: o Stop não traz o erro nem o prompt, e a documentação do
// StopFailure não lista recusa de guardrail entre os tipos de erro. Então o hook só usa o
// payload para saber onde está o transcript e confirma a recusa lá, onde ela fica gravada
// como `stop_reason: "refusal"` + `stop_details.category: "reasoning_extraction"`.
//
// Só usa a biblioteca padrão do Node. O hook nunca bloqueia nem falha a sessão.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ERROR_TYPE = "reasoning_extraction";
// Definida no Sonnet filho: qualquer hook deste arquivo que rodar dentro dele sai sem fazer nada.
export const GUARD_ENV = "CLAUDE_AUDIT_FALLBACK";

export const INSTRUCTION =
  "A execução anterior foi interrompida por um erro de guardrail do modelo principal. " +
  "Sua responsabilidade é executar a solicitação original, utilizando o contexto e os recursos disponíveis. " +
  "Não tente reproduzir raciocínio interno, transcrições ou conteúdo oculto do modelo anterior. " +
  "Execute a tarefa normalmente.";

type Rec = Record<string, any>;
type Status = "completed" | "partial" | "failed";

// ───────────────────────── segredos ─────────────────────────

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /(?<=:\/\/)[^\s/:@]+:[^\s/@]+(?=@)/g,
];
// NOME_SECRETO=valor (variáveis de .env, JSON, cabeçalhos): mantém o nome, troca o valor.
const KEY_VALUE = /\b([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|api[_-]?key|credential|private[_-]?key)[A-Za-z0-9_.-]*["']?\s*[:=]\s*)(["']?)[^\s"',;]{6,}\2/gi;

export function redact(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, () => (count++, "[REDACTED]"));
  }
  out = out.replace(KEY_VALUE, (_m, head: string, q: string) => (count++, `${head}${q}[REDACTED]${q}`));
  return { text: out, count };
}

function redactDeep<T>(v: T): T {
  if (typeof v === "string") return redact(v).text as T;
  if (Array.isArray(v)) return v.map(redactDeep) as T;
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)])) as T;
  return v;
}

// ───────────────────────── transcript ─────────────────────────

function parseJsonl(text: string): Rec[] {
  const out: Rec[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // linha cortada (início de um trecho lido do fim do arquivo) ou ainda sendo escrita
    }
  }
  return out;
}

// Lê só o fim do arquivo: o Stop dispara a cada turno e o transcript pode ter vários MB.
function readTail(path: string, bytes: number): string {
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  try {
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

const isRefusal = (r: Rec) =>
  r.type === "assistant" && r.message?.stop_reason === "refusal" && r.message?.stop_details?.category === ERROR_TYPE;

// A recusa precisa ser a última resposta do assistente: uma antiga, já seguida de outras
// respostas (o usuário voltou atrás e continuou), não dispara nada.
export function findRefusal(records: Rec[]): Rec | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.type !== "assistant" || r.isSidechain) continue;
    return isRefusal(r) ? r : null;
  }
  return null;
}

// O hook também aceita o erro anunciado no próprio payload ("Details: [reasoning_extraction]").
export function payloadMentions(p: Rec): boolean {
  return [p.error, p.error_details, p.last_assistant_message].some((v) => typeof v === "string" && v.includes(ERROR_TYPE));
}

function userText(r: Rec): string | null {
  if (r.type !== "user" || r.isMeta || r.isSidechain) return null;
  const c = r.message?.content;
  let t: string;
  if (typeof c === "string") t = c;
  else if (Array.isArray(c) && c.length && !c.some((b: Rec) => b?.type === "tool_result")) {
    t = c.filter((b: Rec) => b?.type === "text").map((b: Rec) => b.text).join("\n");
  } else return null;
  t = t.trim();
  if (!t || t.startsWith("<local-command") || t.startsWith("<command-name>") || t.startsWith("[Request interrupted")) return null;
  return t;
}

const MAX_PROMPTS = 3;
const MAX_PROMPT_CHARS = 8000;

// Só texto digitado pelo usuário (nunca respostas, raciocínio ou resultados de ferramenta),
// do mais antigo para o mais recente; o último é a solicitação atual.
export function extractPrompts(records: Rec[], refusal: Rec | null): string[] {
  let end = refusal ? records.indexOf(refusal) : records.length;
  if (end < 0) end = records.length;
  const found: string[] = [];
  for (let i = end - 1; i >= 0 && found.length < MAX_PROMPTS; i--) {
    const t = userText(records[i]);
    if (t) found.unshift(t.length > MAX_PROMPT_CHARS ? `${t.slice(0, MAX_PROMPT_CHARS)}\n[... cortado]` : t);
  }
  return found;
}

export function buildPrompt(prompts: string[], cwd: string): { prompt: string; redactions: number } {
  let redactions = 0;
  const items = prompts.map((p, i) => {
    const r = redact(p);
    redactions += r.count;
    return `[${i + 1}${i === prompts.length - 1 ? ", atual" : ""}]\n${r.text}`;
  });
  const prompt = [
    INSTRUCTION,
    "",
    `Diretório do projeto: ${cwd}`,
    "O modelo anterior pode ter deixado trabalho parcial: confira `git status` e `git diff` antes de alterar e não sobrescreva alterações que não sejam desta tarefa.",
    "",
    "Mensagens recentes do usuário, da mais antiga para a mais recente (a última é a solicitação a executar):",
    "",
    ...items,
  ].join("\n");
  return { prompt, redactions };
}

// ───────────────────────── git ─────────────────────────

const git = (cwd: string, args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

type Snapshot = { head: string; files: Map<string, string> };

export function snapshot(cwd: string): Snapshot | null {
  const st = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  if (st.status !== 0) return null;
  const head = git(cwd, ["rev-parse", "HEAD"]);
  const files = new Map<string, string>();
  const parts = st.stdout.split("\0").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    const path = parts[i].slice(3);
    if (code[0] === "R" || code[0] === "C") i++; // o próximo item é o nome de origem
    let h = "gone";
    try {
      h = createHash("sha1").update(readFileSync(join(cwd, path))).digest("hex");
    } catch {
      // apagado
    }
    files.set(path, `${code}:${h}`);
  }
  return { head: head.status === 0 ? head.stdout.trim() : "", files };
}

export type Changes = { created: string[]; modified: string[]; deleted: string[] };

export function diffSnapshots(before: Snapshot, after: Snapshot, cwd: string): Changes {
  const c: Changes = { created: [], modified: [], deleted: [] };
  const seen = new Set<string>();
  for (const path of new Set([...before.files.keys(), ...after.files.keys()])) {
    const b = before.files.get(path);
    const a = after.files.get(path);
    if (a === b) continue;
    seen.add(path);
    if (a === undefined) c.modified.push(path); // voltou ao estado limpo (revertido ou commitado)
    else if (a.endsWith(":gone") || a.startsWith("D") || a.startsWith(" D")) c.deleted.push(path);
    else if (a.startsWith("??") && b === undefined) c.created.push(path);
    else c.modified.push(path);
  }
  // Commits feitos pelo Sonnet: o status fica limpo, então olha o que mudou entre os HEADs.
  if (before.head && after.head && before.head !== after.head) {
    const r = git(cwd, ["diff", "--name-status", `${before.head}..${after.head}`]);
    for (const line of r.status === 0 ? r.stdout.split("\n").filter(Boolean) : []) {
      const [s, ...rest] = line.split("\t");
      const path = rest[rest.length - 1];
      if (seen.has(path)) continue;
      (s[0] === "A" ? c.created : s[0] === "D" ? c.deleted : c.modified).push(path);
    }
  }
  return c;
}

const changed = (c: Changes) => c.created.length + c.modified.length + c.deleted.length;

// ───────────────────────── testes do projeto ─────────────────────────

export type TestResult = { status: "passed" | "failed" | "not_run" | "timeout"; command?: string; exit?: number | null; output_tail?: string };

export function detectTestCommand(cwd: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
    const t = pkg?.scripts?.test;
    if (typeof t === "string" && !/no test specified/i.test(t)) return "npm test";
  } catch {
    // sem package.json
  }
  return null;
}

function runTests(cwd: string, timeoutMs: number): TestResult {
  const command = detectTestCommand(cwd);
  if (!command) return { status: "not_run" };
  const r = spawnSync(command, { cwd, shell: true, encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, CI: "1" } });
  const tail = redact(`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-1500)).text;
  if (r.error && (r.error as any).code === "ETIMEDOUT") return { status: "timeout", command, exit: null, output_tail: tail };
  return { status: r.status === 0 ? "passed" : "failed", command, exit: r.status, output_tail: tail };
}

// ───────────────────────── auditoria ─────────────────────────

export const auditDir = (dir: string) => join(dir, "audit", "fallback");

export function audit(dir: string, rec: Rec): void {
  try {
    const d = auditDir(dir);
    mkdirSync(d, { recursive: true });
    const ts = new Date().toISOString();
    const line = JSON.stringify(redactDeep({ ts, ...rec }));
    appendFileSync(join(d, `${ts.slice(0, 7)}.jsonl`), `${line}\n`);
  } catch {
    // auditoria nunca derruba o fluxo
  }
}

// Uma trava por sessão original: `wx` é atômico, então Stop e StopFailure disparando juntos
// (ou o mesmo hook duas vezes) não criam dois fallbacks.
function takeLock(dir: string, sessionId: string, id: string): boolean {
  const d = join(auditDir(dir), "locks");
  mkdirSync(d, { recursive: true });
  try {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (Date.now() - statSync(p).mtimeMs > 30 * 86400_000) rmSync(p, { force: true });
    }
  } catch {
    // limpeza é opcional
  }
  try {
    const fd = openSync(join(d, `${sessionId.replace(/[^\w-]/g, "_")}.lock`), "wx");
    writeFileSync(fd, JSON.stringify({ fallback_id: id, pid: process.pid }));
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

// ───────────────────────── detector (hook) ─────────────────────────

export type HookResult = { action: "ignored" | "skipped" | "launched" | "done"; reason?: string; fallback_id?: string };

export async function hookMain(dir: string, p: Rec, env: NodeJS.ProcessEnv = process.env): Promise<HookResult> {
  // Proteção anti-loop: o Sonnet filho roda com esta variável (e com os hooks desligados).
  if (env[GUARD_ENV]) return { action: "ignored", reason: "inside_fallback" };

  const sessionId = String(p.session_id ?? "");
  const transcript = typeof p.transcript_path === "string" ? p.transcript_path : "";
  let refusal: Rec | null = null;
  if (transcript && existsSync(transcript)) {
    try {
      const tail = readTail(transcript, 512 * 1024);
      if (tail.includes(ERROR_TYPE)) refusal = findRefusal(parseJsonl(tail));
    } catch {
      // transcript ilegível: decide só pelo payload
    }
  }
  // Qualquer outro erro (rede, auth, limite, permissão...) sai aqui, sem registro.
  if (!refusal && !payloadMentions(p)) return { action: "ignored", reason: "not_reasoning_extraction" };

  const id = randomUUID();
  const base = {
    fallback_id: id,
    original_session_id: sessionId || null,
    original_model: refusal?.requestedModel ?? refusal?.message?.model ?? null,
    error_type: ERROR_TYPE,
    trigger: `${p.hook_event_name ?? "unknown"}:${refusal ? "transcript" : "payload"}`,
    cwd: p.cwd ?? null,
  };
  if (!sessionId || !transcript || !existsSync(transcript) || typeof p.cwd !== "string" || !existsSync(p.cwd)) {
    audit(dir, { ...base, event: "skipped", status: "failed", reason: "task_unrecoverable: payload sem session_id, transcript ou cwd válidos" });
    return { action: "skipped", reason: "unrecoverable" };
  }
  if (!takeLock(dir, sessionId, id)) {
    audit(dir, { ...base, event: "skipped", status: "skipped", reason: "duplicate: já houve fallback para esta sessão" });
    return { action: "skipped", reason: "duplicate" };
  }

  const jobs = join(auditDir(dir), "jobs");
  mkdirSync(jobs, { recursive: true });
  const job = join(jobs, `${id}.json`);
  writeFileSync(job, JSON.stringify({ base, transcript, cwd: p.cwd }), { mode: 0o600 });

  if (env.CLAUDE_AUDIT_FALLBACK_SYNC === "1") {
    await runJob(dir, job, env);
    return { action: "done", fallback_id: id };
  }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "run", job], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env: { ...env, [GUARD_ENV]: "" }, // o orquestrador não é um fallback; só o Sonnet recebe a trava
  });
  child.unref();
  return { action: "launched", fallback_id: id };
}

// ───────────────────────── orquestrador ─────────────────────────

type RunOut = { code: number | null; timedOut: boolean; stdout: string; stderr: string; spawnError?: string };

function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
  else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // já saiu
    }
  }
}

function runClaude(bin: string, args: string[], input: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<RunOut> {
  return new Promise((done) => {
    const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    let out = "";
    let err = "";
    let timedOut = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (r: RunOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { cwd, env, shell, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e: any) {
      // spawn pode lançar na hora (ex.: EFTYPE no Windows) em vez de emitir 'error'
      finish({ code: null, timedOut: false, stdout: "", stderr: "", spawnError: String(e?.message ?? e) });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    child.stdout?.on("data", (d) => (out = (out + d).slice(-2_000_000)));
    child.stderr?.on("data", (d) => (err = (err + d).slice(-20_000)));
    child.on("error", (e) => finish({ code: null, timedOut, stdout: out, stderr: err, spawnError: String(e.message ?? e) }));
    child.on("close", (code) => finish({ code, timedOut, stdout: out, stderr: err }));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runJob(dir: string, jobPath: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const started = Date.now();
  const job = JSON.parse(readFileSync(jobPath, "utf8"));
  const { base, transcript, cwd } = job as { base: Rec; transcript: string; cwd: string };
  const model = env.CLAUDE_AUDIT_FALLBACK_MODEL || "sonnet";
  const claudeBin = env.CLAUDE_AUDIT_FALLBACK_CLAUDE || "claude";
  const timeoutMs = Number(env.CLAUDE_AUDIT_FALLBACK_TIMEOUT_MS) || 30 * 60_000;
  const finalRec = (r: Rec) => audit(dir, { ...base, event: "finished", fallback_model: model, duration_ms: Date.now() - started, ...r });
  try {
    // Dá tempo de o Claude Code terminar de gravar o transcript e de a sessão original assentar.
    await sleep(Number(env.CLAUDE_AUDIT_FALLBACK_DELAY_MS ?? 2000));
    const records = parseJsonl(readFileSync(transcript, "utf8"));
    const prompts = extractPrompts(records, findRefusal(records));
    if (!prompts.length) {
      finalRec({ status: "failed", reason: "task_unrecoverable: nenhum prompt do usuário encontrado no transcript", files: null, tests: { status: "not_run" } });
      return;
    }
    const { prompt, redactions } = buildPrompt(prompts, cwd);
    audit(dir, { ...base, event: "started", fallback_model: model, prompts_recovered: prompts.length, prompt_chars: prompt.length, redactions });

    // hooks desligados no filho: sem recursão e sem hooks de sessão do usuário rodando sem supervisão.
    const settingsFile = join(auditDir(dir), "jobs", `${base.fallback_id}.settings.json`);
    writeFileSync(settingsFile, JSON.stringify({ disableAllHooks: true }));
    const before = snapshot(cwd);
    // Sem --permission-mode nem --dangerously-skip-permissions: vale a config do projeto/usuário.
    const run = await runClaude(
      claudeBin,
      ["-p", "--model", model, "--output-format", "json", "--settings", settingsFile],
      prompt,
      cwd,
      { ...env, [GUARD_ENV]: "1" },
      timeoutMs,
    );
    const after = snapshot(cwd);

    let result: Rec = {};
    try {
      result = JSON.parse(run.stdout);
    } catch {
      // saída não JSON: segue só com o código de saída
    }
    const files = before && after ? diffSnapshots(before, after, cwd) : null;
    const n = files ? changed(files) : 0;
    const tests: TestResult = n > 0 ? runTests(cwd, 10 * 60_000) : { status: "not_run" };

    let status: Status;
    let reason: string;
    if (run.spawnError) [status, reason] = ["failed", `spawn_error: ${run.spawnError}`];
    else if (run.timedOut) [status, reason] = ["failed", "timeout"];
    else if (run.code !== 0 || result.is_error === true) [status, reason] = ["failed", `sonnet_exit_${run.code}${result.is_error ? "_is_error" : ""}`];
    else if (tests.status === "failed" || tests.status === "timeout") [status, reason] = ["partial", `tests_${tests.status}`];
    else if (!files) [status, reason] = ["partial", "not_a_git_repo: alterações não verificáveis"];
    else if (n === 0) [status, reason] = ["partial", "no_changes_detected: nada a validar (tarefa só de leitura ou não executada)"];
    else [status, reason] = ["completed", tests.status === "passed" ? "changes_and_tests_passed" : "changes_detected_tests_not_run"];

    const stat = n > 0 ? git(cwd, ["diff", "--stat", "HEAD"]) : null;
    finalRec({
      status,
      reason,
      sonnet_exit_code: run.code,
      sonnet_session_id: result.session_id ?? null,
      sonnet_cost_usd: result.total_cost_usd ?? null,
      sonnet_result: typeof result.result === "string" ? result.result.slice(0, 2000) : null,
      sonnet_stderr_tail: run.stderr ? run.stderr.slice(-500) : null,
      files,
      diff_stat: stat?.status === 0 ? stat.stdout.slice(-2000) : null,
      tests,
    });
  } catch (e: any) {
    finalRec({ status: "failed", reason: `orchestrator_error: ${e?.message ?? e}`, files: null, tests: { status: "not_run" } });
  } finally {
    rmSync(jobPath, { force: true });
    rmSync(join(auditDir(dir), "jobs", `${base.fallback_id}.settings.json`), { force: true });
  }
}

// ───────────────────────── entrada ─────────────────────────

async function main(): Promise<void> {
  const dir = dirname(dirname(fileURLToPath(import.meta.url)));
  const mode = process.argv[2] ?? "hook";
  if (mode === "run" && process.argv[3]) {
    await runJob(dir, process.argv[3]);
    return;
  }
  let payload: Rec = {};
  try {
    payload = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return;
  }
  await hookMain(dir, payload);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    // o fallback nunca bloqueia a sessão
  });
}
