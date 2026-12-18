// Testes de ponta a ponta: instala numa pasta temporária, roda os hooks e desinstala.
// Rodam em Linux, macOS e Windows no CI.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(dirname(fileURLToPath(import.meta.url))), "cli.js");

function cli(dir: string, ...args: string[]): string {
  const r = spawnSync(process.execPath, [CLI, ...args, "--yes", "--dir", dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

// Sem CLAUDE_PROJECT_DIR: os testes podem rodar dentro de uma sessão do Claude Code,
// e os hooks preferem essa variável ao cwd do JSON.
const { CLAUDE_PROJECT_DIR: _ignorado, CLAUDE_CONFIG_DIR: _ignorado2, ...ENV } = process.env;

function hook(file: string, input: object, ...args: string[]) {
  return spawnSync(process.execPath, [file, ...args], { input: JSON.stringify(input), encoding: "utf8", env: ENV });
}

// Pasta de logs de um projeto dentro da instalação em `dir`.
const logsDe = (dir: string, nome: string) => join(dir, "audit", nome, "logs");

const settingsOf = (dir: string) => JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));

test("instala, é idempotente e preserva o que é do usuário", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-audit-"));
  writeFileSync(join(dir, "CLAUDE.md"), "# Meu\n\nfoo\n");
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "meu-hook" }] }] } }),
  );

  cli(dir);
  for (const f of ["rules/como-trabalhar.md", "rules/auditoria.md", "rules/licoes.md", "templates/session-log.md",
    "hooks/check-session-log.mjs", "hooks/claude-notify.mjs", "hooks/historico.mjs", "hooks/audit-dir.mjs",
    "hooks/fallback-sonnet.mjs",
    "hooks/exportar.mjs", "skills/exportar/SKILL.md", "skills/revisar-logs/SKILL.md",
    "skills/relatorio/SKILL.md", "skills/push/SKILL.md", "agents/audit-logger.md"]) {
    assert.ok(existsSync(join(dir, f)), f);
  }
  const claudeMd = readFileSync(join(dir, "CLAUDE.md"), "utf8");
  assert.ok(claudeMd.startsWith("# Meu"));
  assert.ok(claudeMd.includes("<!-- claude-audit:start -->"));

  const settings = settingsOf(dir);
  const stop = settings.hooks.Stop.flatMap((e: any) => e.hooks.map((h: any) => h.command));
  assert.equal(stop.length, 3);
  assert.ok(stop.includes("meu-hook"));
  assert.ok(stop.some((c: string) => c.includes("fallback-sonnet.mjs")));
  assert.ok(settings.hooks.StopFailure[0].hooks[0].command.includes("fallback-sonnet.mjs"));
  assert.equal(settings.attribution.commit, "");
  for (const ev of ["SessionStart", "SessionEnd"]) {
    assert.ok(settings.hooks[ev][0].hooks[0].command.includes("historico.mjs"), ev);
  }

  const again = cli(dir);
  assert.ok(!again.includes("  + "), again);
});

test("hook de log bloqueia sem log e libera com log da sessão", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-audit-"));
  cli(dir);
  // Fora da pasta de config: o hook ignora edições dentro dela.
  const proj = mkdtempSync(join(tmpdir(), "claude-audit-proj-"));
  const transcript = join(dir, "t.jsonl");
  writeFileSync(
    transcript,
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Write", input: { file_path: join(proj, "a.txt") } }] },
    }),
  );
  const input = { session_id: "abc", transcript_path: transcript, cwd: proj };
  const file = join(dir, "hooks", "check-session-log.mjs");

  const blocked = hook(file, input);
  assert.equal(blocked.status, 0, blocked.stderr);
  const out = JSON.parse(blocked.stdout);
  assert.equal(out.decision, "block");
  assert.ok(out.reason.includes(join(dir, "templates", "session-log.md")));
  assert.ok(out.reason.includes("audit-logger"), out.reason);
  // O log vai para a pasta central, com o nome da pasta do projeto.
  const nome = basename(proj);
  assert.ok(out.reason.includes(logsDe(dir, nome)), out.reason);
  const mapa = JSON.parse(readFileSync(join(dir, "audit", "projetos.json"), "utf8"));
  assert.equal(mapa[nome], realpathSync(proj));

  // Log no local antigo (<projeto>/.claude/logs/) não conta mais.
  mkdirSync(join(proj, ".claude", "logs"), { recursive: true });
  writeFileSync(join(proj, ".claude", "logs", "x.md"), "---\nsession: abc\n---\n");
  assert.equal(JSON.parse(hook(file, input).stdout).decision, "block");

  mkdirSync(logsDe(dir, nome), { recursive: true });
  writeFileSync(join(logsDe(dir, nome), "x.md"), "---\nsession: abc\n---\n");
  const released = hook(file, input);
  assert.equal(released.status, 0, released.stderr);
  assert.equal(released.stdout.trim(), "");

  // Outro projeto com o mesmo nome em outra pasta ganha <pai>-<nome>.
  const outroPai = mkdtempSync(join(tmpdir(), "claude-audit-pai-"));
  const homonimo = join(outroPai, nome);
  mkdirSync(homonimo);
  writeFileSync(
    transcript,
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", name: "Write", input: { file_path: join(homonimo, "a.txt") } }] },
    }),
  );
  const colisao = JSON.parse(hook(file, { ...input, cwd: homonimo }).stdout);
  assert.ok(colisao.reason.includes(logsDe(dir, `${basename(outroPai)}-${nome}`)), colisao.reason);
});

test("hook de notificação nunca falha", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-audit-"));
  cli(dir);
  const file = join(dir, "hooks", "claude-notify.mjs");
  assert.equal(hook(file, { background_tasks: [{ status: "running" }] }, "stop").status, 0);
  assert.equal(hook(file, {}, "input").status, 0);
});

test("histórico: arquiva conversa em ficha, busca e avisa mês fechado", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-audit-"));
  cli(dir);
  const proj = mkdtempSync(join(tmpdir(), "claude-audit-proj-"));
  const copia = mkdtempSync(join(tmpdir(), "claude-audit-proj-"));
  mkdirSync(join(dir, "audit"), { recursive: true });
  writeFileSync(
    join(dir, "audit", "projetos.json"),
    JSON.stringify({ [basename(proj)]: realpathSync(proj), [basename(copia)]: realpathSync(copia) }),
  );
  const log = "---\nsession: s1\ndate: 2020-01-15\nrevisao: pendente\n---\n\n# Webhook do Asaas\n";
  // Cópia idêntica em outro projeto conta uma vez só.
  for (const p of [proj, copia]) {
    mkdirSync(logsDe(dir, basename(p)), { recursive: true });
    writeFileSync(join(logsDe(dir, basename(p)), "2020-01-15-webhook.md"), log);
  }
  const linhas = (cwd: string, ...entradas: object[]) => entradas.map((e) => JSON.stringify({ cwd, ...e })).join("\n");
  mkdirSync(join(dir, "projects", "p"), { recursive: true });
  writeFileSync(
    join(dir, "projects", "p", "s1.jsonl"),
    linhas(
      proj,
      { type: "ai-title", aiTitle: "Webhook do pagamento" },
      { type: "user", timestamp: "2020-01-15T12:00:00Z", origin: { kind: "human" }, message: { content: "faz o webhook<system-reminder>ruído</system-reminder>" } },
      { type: "user", timestamp: "2020-01-15T12:00:01Z", message: { content: "<command-name>/relatorio</command-name><command-args>busca x</command-args>" } },
      { type: "user", timestamp: "2020-01-15T12:00:02Z", origin: { kind: "task-notification" }, message: { content: "não é do usuário" } },
      { type: "user", timestamp: "2020-01-15T12:00:03Z", isMeta: true, message: { content: "meta" } },
      // Mesma resposta em duas linhas (uma por bloco): o uso conta uma vez, o de maior saída.
      {
        type: "assistant",
        timestamp: "2020-01-15T12:04:59Z",
        requestId: "r1",
        message: { id: "m1", model: "claude-opus-5-5", content: [], usage: { input_tokens: 1000, output_tokens: 500 } },
      },
      {
        type: "assistant",
        timestamp: "2020-01-15T12:05:00Z",
        requestId: "r1",
        message: {
          id: "m1",
          model: "claude-opus-5-5",
          // 1000×4 + 2000×20 + 10000×0,2 + 4000×4×2 (1 h) = US$ 0,078
          usage: {
            input_tokens: 1000,
            output_tokens: 2000,
            cache_read_input_tokens: 10000,
            cache_creation_input_tokens: 4000,
            cache_creation: { ephemeral_1h_input_tokens: 4000, ephemeral_5m_input_tokens: 0 },
          },
          content: [
            { type: "tool_use", name: "Write", input: { file_path: join(proj, "src", "a.ts") } },
            { type: "tool_use", name: "Bash", input: { command: "git commit -m 'feat: x'" } },
          ],
        },
      },
      { type: "user", timestamp: "2020-01-15T12:06:00Z", message: { content: [{ type: "tool_result", is_error: true, content: "falhou" }] } },
    ),
  );
  // Subagente: 1000×2 + 1000×10 + 1 busca na web = US$ 0,022
  mkdirSync(join(dir, "projects", "p", "s1", "subagents"), { recursive: true });
  writeFileSync(
    join(dir, "projects", "p", "s1", "subagents", "agent-a.jsonl"),
    linhas(proj, {
      type: "assistant",
      isSidechain: true,
      requestId: "r2",
      message: {
        id: "m2",
        model: "claude-sonnet-5-5",
        content: [],
        usage: { input_tokens: 1000, output_tokens: 1000, server_tool_use: { web_search_requests: 1 } },
      },
    }),
  );
  writeFileSync(join(dir, "projects", "p", "s2.jsonl"),linhas(copia, { type: "user", timestamp: "2020-01-16T12:00:00Z", message: { content: "outra" } }));
  const hist = join(dir, "hooks", "historico.mjs");
  const rodar = (...args: string[]) => spawnSync(process.execPath, [hist, ...args], { encoding: "utf8", env: ENV });

  assert.match(rodar("arquivar").stdout, /^2 conversa/);
  assert.match(rodar("arquivar").stdout, /^0 conversa/, "idempotente");

  // Fichas ficam em audit/<projeto>/sessoes/AAAA-MM/, ao lado dos logs do projeto.
  const fichaDe = (p: string, id: string) =>
    JSON.parse(readFileSync(join(dir, "audit", basename(p), "sessoes", "2020-01", `${id}.json`), "utf8"));
  const ficha = fichaDe(proj, "s1");
  assert.equal(ficha.titulo, "Webhook do pagamento");
  assert.deepEqual(ficha.mensagens, ["faz o webhook", "/relatorio busca x"]);
  assert.deepEqual(ficha.arquivos, [join("src", "a.ts")]);
  assert.equal(ficha.commits, 1);
  assert.equal(ficha.erros_ferramenta, 1);
  assert.equal(ficha.ativo_min, 6);
  assert.ok(ficha.log.endsWith("2020-01-15-webhook.md"));
  assert.equal(ficha.custo_usd, 0.1);
  assert.equal(ficha.custo_subagentes_usd, 0.022);
  assert.deepEqual(ficha.tokens, { entrada: 2000, saida: 3000, cache_leitura: 10000, cache_escrita: 4000 });
  assert.deepEqual(ficha.modelos, {
    "claude-opus-5-5": { requisicoes: 1, custo_usd: 0.078 },
    "claude-sonnet-5-5": { requisicoes: 1, custo_usd: 0.022 },
  });
  const s2 = fichaDe(copia, "s2");
  assert.equal(s2.custo_usd, null, "sem uso registrado: sem custo");

  const digest = rodar("mes", "2020-01").stdout;
  assert.match(digest, /custo estimado \(preço de API\): US\$ 0\.10 \(1 sessão\(ões\) sem medição\)/);
  assert.match(digest, /custo: US\$ 0\.10 \(subagentes US\$ 0\.02\)/);
  assert.match(digest, /1 log\(s\) de auditoria/);
  assert.match(digest, /cópia idêntica em/);
  // O digest diz onde a skill escreve cada resumo.
  assert.ok(digest.includes(join(dir, "audit", "relatorios", "2020", "01")), digest);
  assert.ok(digest.includes(join(dir, "audit", basename(proj), "resumos", "2020-01.md")), digest);

  // Com o resumo geral do mês escrito, o mês deixa de ser pendente.
  mkdirSync(join(dir, "audit", "relatorios", "2020", "01"), { recursive: true });
  assert.match(rodar("pendentes").stdout, /2020-01/);
  writeFileSync(join(dir, "audit", "relatorios", "2020", "01", "resumo.md"), "resumo");
  assert.doesNotMatch(rodar("pendentes").stdout, /2020-01/);
  writeFileSync(join(dir, "audit", "relatorios", "2020", "01", "indice.md"), "- 2020-01-15 · x · Pix do checkout · palavras-chave: cobrança\n");
  assert.match(rodar("buscar", "cobrança").stdout, /\[índice\]/);
  rmSync(join(dir, "audit", "relatorios", "2020", "01", "resumo.md")); // o aviso do SessionStart abaixo precisa do mês pendente

  // Mês por nome, abreviação ou número; sem ano = ano atual.
  for (const args of [["janeiro", "2020"], ["jan/2020"], ["01/2020"], ["1", "2020"], ["jan/20"], ["2020-1"]]) {
    assert.match(rodar("mes", ...args).stdout, /^# Digest 2020-01/, args.join(" "));
  }
  const ano = new Date().getFullYear();
  assert.match(rodar("mes", "março").stdout, new RegExp(`^# Digest ${ano}-03`));
  assert.match(rodar("mes", "11").stdout, new RegExp(`^# Digest ${ano}-11`));
  assert.equal(rodar("mes", "xyz").status, 1);

  // Filtro por uma ou mais pastas (tudo que está dentro delas).
  assert.match(rodar("mes", "jan", "2020", proj).stdout, /1 sessão\(ões\) com ficha/);
  assert.match(rodar("mes", "jan", "2020", copia).stdout, /1 sessão\(ões\) com ficha · 1 log/);
  assert.match(rodar("mes", "jan", "2020", proj, copia).stdout, /2 sessão\(ões\) com ficha · 1 log/);
  assert.match(rodar("mes", "jan", "2020", tmpdir()).stdout, /2 sessão\(ões\) com ficha/);

  const busca = rodar("buscar", "webhook", "asaas").stdout;
  assert.match(busca, /\[log\].*Webhook do Asaas.*termos 2\/2/);
  assert.match(rodar("buscar", "inexistente").stdout, /Nada encontrado/);

  const inicio = hook(hist, { hook_event_name: "SessionStart" });
  assert.equal(inicio.status, 0, inicio.stderr);
  assert.match(JSON.parse(inicio.stdout).hookSpecificOutput.additionalContext, /\/relatorio 2020-01/);
  assert.equal(hook(hist, { hook_event_name: "SessionStart" }).stdout.trim(), "", "avisa no máximo uma vez por dia");

  // Com o cwd da sessão, o SessionStart diz ao Claude onde ficam os logs do projeto.
  const comCwd = JSON.parse(hook(hist, { hook_event_name: "SessionStart", cwd: proj }).stdout);
  assert.ok(comCwd.hookSpecificOutput.additionalContext.includes(logsDe(dir, basename(proj))));
});

test("exporta e restaura em outra home, trocando os caminhos", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-audit-"));
  cli(dir);
  const script = join(dir, "hooks", "exportar.mjs");
  const rodar = (...args: string[]) => {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: ENV });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout;
  };
  const cod = (p: string) => p.replace(/[^a-zA-Z0-9]/g, "-");

  // Máquina de origem: home falsa com um projeto dentro e outro fora dela.
  const casa = realpathSync(mkdtempSync(join(tmpdir(), "claude-audit-casa-")));
  const C = join(casa, ".claude");
  const proj = join(casa, "proj");
  // Fora da home e inexistente na máquina nova (o /tmp do teste é o mesmo nas duas).
  const fora = `${casa}-fora-que-sumiu`;
  const escrever = (path: string, texto: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, texto);
  };
  escrever(join(C, "audit", "projetos.json"), JSON.stringify({ proj, fora }));
  escrever(join(C, "audit", "proj", "logs", "2020-01-01-x.md"), `editei ${proj}/a.ts\n`);
  escrever(join(C, "rules", "licoes.md"), "# minhas lições\n");
  escrever(join(C, "settings.json"), JSON.stringify({
    hooks: { Stop: [{ hooks: [{ type: "command", command: `"/nao/existe/node" "${C}/hooks/meu.sh"` }] }] },
    enabledPlugins: { "x@y": true },
  }));
  escrever(join(C, "hooks", "meu.sh"), `echo ${C}\n`);
  escrever(join(C, "hooks", "historico.mjs"), "do pacote: não exporta");
  escrever(join(C, ".credentials.json"), "segredo");
  escrever(join(C, "projects", cod(proj), "memory", "m.md"), `projeto em ${proj}\n`);
  escrever(join(C, "projects", cod(proj), "s.jsonl"), `{"cwd":"${proj}"}\n`);
  escrever(join(casa, ".claude-mem", "db.sqlite"), "banco");
  escrever(join(casa, ".claude.json"), JSON.stringify({ mcpServers: { db: { command: "srv", env: { TOKEN: "abc" } } } }));
  escrever(join(proj, ".claude", "rules", "licoes.md"), "# lições do projeto\n");
  escrever(join(proj, ".claude", "logs", "velho.md"), "log antigo");
  // Nome que o Windows e o exFAT recusam (só dá para criar fora do Windows).
  const nomeRuim = process.platform !== "win32";
  if (nomeRuim) escrever(join(C, "audit", "proj", "logs", "a:b?.md"), "x");

  const destino = mkdtempSync(join(tmpdir(), "claude-audit-pendrive-"));
  const exportado = rodar("exportar", destino, "--home", casa);
  assert.match(exportado, /Exportado/);
  const pacote = join(destino, readdirSync(destino)[0]);
  if (nomeRuim) {
    assert.match(exportado, /renomeado/);
    assert.ok(existsSync(join(pacote, "claude", "audit", "proj", "logs", "a_b_.md")));
  }
  for (const f of ["LEIAME.md", "manifesto.json", "restaurar.mjs", "claude/rules/licoes.md", "claude/hooks/meu.sh",
    "claude-mem/db.sqlite", "projetos/proj/rules/licoes.md"]) {
    assert.ok(existsSync(join(pacote, f)), f);
  }
  for (const f of ["claude/.credentials.json", "claude/hooks/historico.mjs", "projetos/proj/logs/velho.md"]) {
    assert.ok(!existsSync(join(pacote, f)), f);
  }
  assert.ok(!readFileSync(join(pacote, "manifesto.json"), "utf8").includes("abc"), "segredo de MCP fora do pacote");

  // Máquina nova: outra home, com o projeto no mesmo lugar relativo; "fora" não existe lá.
  const nova = realpathSync(mkdtempSync(join(tmpdir(), "claude-audit-nova-")));
  const N = join(nova, ".claude");
  mkdirSync(join(nova, "proj"));
  const restaurar = (...extra: string[]) => {
    const r = spawnSync(process.execPath, [join(pacote, "restaurar.mjs"), "restaurar", pacote, "--home", nova, ...extra], { encoding: "utf8", env: ENV });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    return r.stdout;
  };
  const saida = restaurar();
  assert.match(saida, new RegExp(`fora: origem ${fora.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}`));
  assert.match(saida, /\/nao\/existe\/node/);
  assert.match(saida, /claude plugin install x@y/);
  assert.match(saida, /-e TOKEN=<preencher>/);

  // Caminhos trocados saem com "/" (vale em qualquer sistema); o mapa sai no formato nativo.
  const fwd = (p: string) => p.replace(/\\/g, "/");
  const mapa = JSON.parse(readFileSync(join(N, "audit", "projetos.json"), "utf8"));
  assert.equal(mapa.proj, join(nova, "proj"));
  assert.equal(readFileSync(join(N, "audit", "proj", "logs", "2020-01-01-x.md"), "utf8"), `editei ${fwd(join(nova, "proj"))}/a.ts\n`);
  assert.equal(readFileSync(join(N, "hooks", "meu.sh"), "utf8"), `echo ${fwd(N)}\n`);
  assert.ok(readFileSync(join(N, "settings.json"), "utf8").includes(`${fwd(N)}/hooks/meu.sh`), "caminho trocado dentro do JSON");
  assert.equal(readFileSync(join(N, "projects", cod(join(nova, "proj")), "memory", "m.md"), "utf8"), `projeto em ${fwd(join(nova, "proj"))}\n`);
  assert.equal(readFileSync(join(N, "projects", cod(join(nova, "proj")), "s.jsonl"), "utf8"), `{"cwd":"${proj}"}\n`, "conversa intacta");
  assert.equal(readFileSync(join(nova, ".claude-mem", "db.sqlite"), "utf8"), "banco");
  assert.equal(readFileSync(join(nova, "proj", ".claude", "rules", "licoes.md"), "utf8"), "# lições do projeto\n");
  assert.ok(!existsSync(join(N, ".credentials.json")));

  // De novo, mapeando o projeto que faltava: sem duplicar e sem backups.
  const novoFora = mkdtempSync(join(tmpdir(), "claude-audit-novo-fora-"));
  const again = restaurar("--mapear", `${fora}=${novoFora}`);
  assert.doesNotMatch(again, /Projetos não encontrados/);
  assert.match(again, /0 backup/);
  assert.equal(JSON.parse(readFileSync(join(N, "audit", "projetos.json"), "utf8")).fora, novoFora);
});

test("troca de caminhos entre Windows, Linux e macOS", async () => {
  const { criarTroca } = await import("../hooks/exportar.js");
  // Windows → Linux, em JSON: caminho escapado, unidade em minúscula, resto das pastas.
  const winLinux = criarTroca([["C:\\Users\\jal", "/home/ana"]], true);
  assert.equal(
    winLinux(JSON.stringify({ a: "C:\\Users\\jal\\proj\\x.md", b: "c:/Users/jal/y", c: "C:\\Users\\jal\\z\nfim" })),
    JSON.stringify({ a: "/home/ana/proj/x.md", b: "/home/ana/y", c: "/home/ana/z\nfim" }),
  );
  // Windows → Linux, em texto.
  assert.equal(criarTroca([["C:\\Users\\jal", "/home/ana"]], false)("ver C:\\Users\\jal\\proj\\a.ts agora"), "ver /home/ana/proj/a.ts agora");
  // Linux → Windows, em JSON: sai com "/", sem barra solta que quebre o JSON.
  const linuxWin = criarTroca([["/var/home/jal", "C:\\Users\\ana"]], true);
  const saida = linuxWin(JSON.stringify({ cmd: 'node "/var/home/jal/.claude/hooks/x.mjs"' }));
  assert.deepEqual(JSON.parse(saida), { cmd: 'node "C:/Users/ana/.claude/hooks/x.mjs"' });
  // Vários caminhos seguidos, com e sem aspas, e pasta com espaço.
  assert.deepEqual(
    JSON.parse(criarTroca([["/home/jal", "/home/ana"]], true)(JSON.stringify({ m: "cp '/home/jal/a.png' '/home/jal/b' e /home/jal/c /home/jal/d" }))),
    { m: "cp '/home/ana/a.png' '/home/ana/b' e /home/ana/c /home/ana/d" },
  );
  assert.equal(criarTroca([["C:\\Users\\jal", "/home/ana"]], false)("C:\\Users\\jal\\Área de Trabalho\\x.md"), "/home/ana/Área de Trabalho/x.md");
  // Linux diferencia maiúsculas: troca o caminho exato e só ele.
  assert.equal(criarTroca([["/tmp/Casa-Ab", "/home/ana"]], false)("/tmp/Casa-Ab/x /tmp/casa-ab/x"), "/home/ana/x /tmp/casa-ab/x");
  // Não troca um caminho que só começa igual.
  assert.equal(criarTroca([["/home/jal", "/home/ana"]], false)("/home/jal2/x e /home/jal/x"), "/home/jal2/x e /home/ana/x");
});

test("desinstala só o que é do pacote", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-audit-"));
  writeFileSync(join(dir, "CLAUDE.md"), "# Meu\n\nfoo\n");
  writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "meu-hook" }] }] } }),
  );
  cli(dir);
  mkdirSync(join(dir, "audit", "relatorios", "2020", "01"), { recursive: true });
  writeFileSync(join(dir, "audit", "relatorios", "2020", "01", "resumo.md"), "meu histórico");
  cli(dir, "uninstall");

  assert.ok(!existsSync(join(dir, "hooks", "check-session-log.mjs")));
  assert.ok(!existsSync(join(dir, "hooks", "historico.mjs")));
  assert.ok(!existsSync(join(dir, "hooks", "fallback-sonnet.mjs")));
  assert.ok(!existsSync(join(dir, "skills", "relatorio", "SKILL.md")));
  assert.equal(readFileSync(join(dir, "audit", "relatorios", "2020", "01", "resumo.md"), "utf8"), "meu histórico");
  assert.ok(!existsSync(join(dir, "rules", "auditoria.md")));
  assert.equal(readFileSync(join(dir, "CLAUDE.md"), "utf8"), "# Meu\n\nfoo\n");
  assert.deepEqual(settingsOf(dir).hooks, { Stop: [{ hooks: [{ type: "command", command: "meu-hook" }] }] });
});
