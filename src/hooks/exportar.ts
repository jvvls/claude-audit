// Exporta e restaura o que o instalador do claude-audit não cobre: tudo de
// <claude>/audit/, lições, CLAUDE.md, settings, memória e conversas dos projetos,
// hooks/skills/agents avulsos, banco do claude-mem e a config de projeto que não
// está no git. Não leva o login (.credentials.json) nem caches.
//
// Autossuficiente (só a biblioteca padrão do Node): o pacote exportado leva uma
// cópia deste arquivo como restaurar.mjs, que roda antes de instalar qualquer coisa.
//
// Uso:
//   exportar.mjs exportar [destino]        → <destino>/claude-export-AAAA-MM-DD/ (padrão: a home)
//   exportar.mjs restaurar <pasta> [--mapear <caminho de origem>=<caminho novo>]...
//   opções: --home <pasta> (padrão: a home do usuário)
//           --claude <pasta> (padrão: $CLAUDE_CONFIG_DIR ou <home>/.claude)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const VERSAO = 1;
const ESTE = fileURLToPath(import.meta.url);
// O que o instalador do claude-audit já põe no lugar: não vai no pacote.
const HOOKS_DO_REPO = new Set(["historico.mjs", "check-session-log.mjs", "audit-dir.mjs", "claude-notify.mjs", "exportar.mjs"]);
const SKILLS_DO_REPO = new Set(["push", "relatorio", "revisar-logs", "exportar"]);
// Arquivos de texto em que os caminhos da máquina de origem são trocados.
const TEXTO = new Set([".json", ".md", ".sh", ".py", ".mjs", ".js", ".txt", ".yml", ".yaml", ".toml"]);
const MARCADOR = ".restaurado.json";

type Manifesto = {
  versao: number;
  criado: string;
  origem: { home: string; home_real: string; claude: string };
  projetos: Record<string, string>;
  plugins: string[];
  marketplaces: Record<string, any>;
  mcpServers: Record<string, any>;
  arquivos: number;
  bytes: number;
};

// ---------- argumentos ----------

const args = process.argv.slice(2);
function opcao(nome: string): string | undefined {
  const i = args.indexOf(nome);
  if (i < 0) return undefined;
  const valor = args[i + 1];
  args.splice(i, 2);
  return valor;
}
function opcoes(nome: string): string[] {
  const out: string[] = [];
  for (let v = opcao(nome); v !== undefined; v = opcao(nome)) out.push(v);
  return out;
}
const HOME = resolve(opcao("--home") ?? homedir());
const CLAUDE = resolve(opcao("--claude") ?? process.env.CLAUDE_CONFIG_DIR ?? join(HOME, ".claude"));
const MAPEAR = opcoes("--mapear");

// ---------- utilidades ----------

const pad = (n: number) => String(n).padStart(2, "0");
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const sha = (b: Buffer) => createHash("sha1").update(b).digest("hex");
const posix = (p: string) => p.split(sep).join("/");
// Nome que o Claude Code dá à pasta de um projeto em <claude>/projects/.
const codificar = (p: string) => p.replace(/[^a-zA-Z0-9]/g, "-");
const ehBackup = (nome: string) => /\.bak(-|$)/.test(nome) || nome.startsWith(MARCADOR);

function lerJson<T>(path: string, padrao: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return padrao;
  }
}

// Arquivos (sem links) abaixo de `dir`, relativos a ele.
function listar(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (ehBackup(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...listar(p, base));
    else if (e.isFile()) out.push(relative(base, p));
  }
  return out;
}

function gravar(dest: string, conteudo: Buffer, mtime: Date): void {
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, conteudo);
  utimesSync(dest, mtime, mtime); // o histórico compara mtimes
}

const mb = (b: number) => `${(b / 1024 / 1024).toFixed(1)} MB`;

const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Troca caminhos da máquina de origem pelos desta, em texto. Entende as três formas
// em que um caminho aparece: nativa (C:\Users\x), com barras (C:/Users/x) e, em JSON,
// escapada (C:\\Users\\x). O resultado usa sempre "/": vale no Windows, no Linux e no
// macOS e não quebra JSON. O resto do caminho (as pastas depois da home) também passa
// para "/", para que um caminho do Windows funcione no Linux e vice-versa.
export function criarTroca(pares: [string, string][], json: boolean): (texto: string) => string {
  // Caminho do Windows não diferencia maiúsculas (c:\ e C:\); Linux e macOS, sim.
  const windows = pares.some(([a]) => /^[A-Za-z]:/.test(a));
  const chave = (s: string) => (windows ? s.toLowerCase() : s);
  const novos = new Map<string, string>();
  for (const [antigo, novo] of pares) {
    const formas = [antigo, antigo.replace(/\\/g, "/")];
    if (json) formas.push(antigo.replace(/\\/g, "\\\\"));
    for (const f of formas) if (!novos.has(chave(f))) novos.set(chave(f), novo.replace(/\\/g, "/"));
  }
  if (!novos.size) return (t) => t;
  const chaves = [...novos.keys()].sort((a, b) => b.length - a.length);
  const flags = windows ? "gi" : "g";
  // Em JSON, "\" sozinha é escape (\n, \"), não separador: só "\\" e "/" separam.
  const separador = json ? String.raw`(?:\\\\|/)` : String.raw`[\\/]`;
  // Nome de pasta: aceita espaço entre palavras ("Área de Trabalho"), mas para em aspas
  // e antes de " /", para não engolir o caminho seguinte ("cp '/a/x' '/a/y'", "a /b").
  const palavra = String.raw`[^\\/\s"'\x60<>|*?]+`;
  const pasta = `${palavra}(?: ${palavra})*`;
  const re = new RegExp(`(${chaves.map(escapar).join("|")})(?![\\w.-])((?:${separador}${pasta})*)`, flags);
  const barra = json ? /\\\\/g : /\\/g;
  return (texto) => texto.replace(re, (_, antigo: string, resto: string) => novos.get(chave(antigo))! + resto.replace(barra, "/"));
}

// Nome válido no Windows e em pendrive FAT/exFAT.
const NOME_INVALIDO = /[<>:"|?*\x00-\x1f]|[. ]$/;
const nomeSeguro = (nome: string) => nome.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, (m) => "_".repeat(m.length));

// Segredos de MCP (env, headers) não vão no pacote: ficam as chaves.
function semSegredos(servers: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = {};
  for (const [nome, srv] of Object.entries(servers ?? {})) {
    const s = { ...srv };
    for (const campo of ["env", "headers"]) {
      if (s[campo]) s[campo] = Object.fromEntries(Object.keys(s[campo]).map((k) => [k, "<preencher>"]));
    }
    out[nome] = s;
  }
  return out;
}

// ---------- exportar ----------

function exportar(destinoBase?: string): void {
  const d = new Date();
  const pasta = join(resolve(destinoBase ?? HOME), `claude-export-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
  if (existsSync(pasta)) throw new Error(`${pasta} já existe: apague ou escolha outro destino`);

  const itens: { de: string; para: string }[] = [];
  const add = (de: string, para: string) => {
    if (!existsSync(de)) return;
    if (statSync(de).isDirectory()) for (const rel of listar(de)) itens.push({ de: join(de, rel), para: join(para, rel) });
    else itens.push({ de, para });
  };
  const C = (rel: string) => join(CLAUDE, rel);

  for (const rel of ["audit", "rules", "CLAUDE.md", "settings.json", "keybindings.json", "projects"]) add(C(rel), join("claude", rel));
  const topo = (rel: string) => (existsSync(C(rel)) ? readdirSync(C(rel)) : []).filter((n) => !ehBackup(n) && !n.startsWith("gsd-"));
  for (const n of topo("hooks")) if (!HOOKS_DO_REPO.has(n)) add(C(join("hooks", n)), join("claude", "hooks", n));
  for (const n of topo("skills")) if (!SKILLS_DO_REPO.has(n) && n !== "synced") add(C(join("skills", n)), join("claude", "skills", n));
  for (const n of topo("agents")) add(C(join("agents", n)), join("claude", "agents", n));
  add(join(HOME, ".claude-mem"), "claude-mem");

  // Config dos projetos que um clone do repositório não traz: fora do git, sem os logs antigos.
  const projetos = lerJson<Record<string, string>>(C(join("audit", "projetos.json")), {});
  for (const [nome, raiz] of Object.entries(projetos)) {
    const dir = join(raiz, ".claude");
    if (real(dir) === real(CLAUDE) || !existsSync(dir)) continue;
    const git = spawnSync("git", ["-C", raiz, "ls-files", "-z", "--", ".claude"], { encoding: "utf8" });
    const noGit = new Set(git.status === 0 ? git.stdout.split("\0").filter(Boolean) : []);
    for (const rel of listar(dir)) {
      const primeiro = rel.split(sep)[0];
      if (primeiro === "logs" || primeiro === "worktrees" || noGit.has(`.claude/${posix(rel)}`)) continue;
      itens.push({ de: join(dir, rel), para: join("projetos", nome, rel) });
    }
  }

  let bytes = 0;
  const renomeados: string[] = [];
  for (const item of itens) {
    const st = statSync(item.de);
    // Nomes que o Windows ou um pendrive FAT/exFAT recusam: troca os caracteres por "_".
    const partes = item.para.split(sep);
    if (partes.some((p) => NOME_INVALIDO.test(p))) {
      const seguro = partes.map(nomeSeguro).join(sep);
      renomeados.push(`${item.para} → ${seguro}`);
      item.para = seguro;
    }
    mkdirSync(dirname(join(pasta, item.para)), { recursive: true });
    copyFileSync(item.de, join(pasta, item.para));
    utimesSync(join(pasta, item.para), st.atime, st.mtime);
    bytes += st.size;
  }

  const settings = lerJson<any>(C("settings.json"), {});
  const manifesto: Manifesto = {
    versao: VERSAO,
    criado: d.toISOString(),
    origem: { home: HOME, home_real: real(HOME), claude: CLAUDE },
    projetos,
    plugins: Object.keys(settings.enabledPlugins ?? {}),
    marketplaces: settings.extraKnownMarketplaces ?? {},
    mcpServers: semSegredos(lerJson<any>(join(HOME, ".claude.json"), {}).mcpServers ?? {}),
    arquivos: itens.length,
    bytes,
  };
  writeFileSync(join(pasta, "manifesto.json"), `${JSON.stringify(manifesto, null, 2)}\n`);
  copyFileSync(ESTE, join(pasta, "restaurar.mjs"));
  writeFileSync(join(pasta, "LEIAME.md"), leiame(manifesto));

  console.log(`Exportado: ${pasta}`);
  console.log(`${itens.length} arquivo(s), ${mb(bytes)} · ${Object.keys(projetos).length} projeto(s) no audit`);
  console.log("Fora do pacote: login (.credentials.json), caches, plugins e GSD (reinstalam), o que o claude-audit instala.");
  if (renomeados.length) {
    console.log(`\n${renomeados.length} arquivo(s) com nome inválido no Windows/exFAT, renomeado(s) no pacote:`);
    for (const r of renomeados) console.log(`- ${r}`);
  }
}

function leiame(m: Manifesto): string {
  return `# Exportação do Claude Code

Criada em ${m.criado.slice(0, 10)} a partir de \`${m.origem.home}\`: ${m.arquivos} arquivo(s), ${mb(m.bytes)}.

## Para o Claude que está lendo isto

O usuário quer restaurar esta exportação neste computador. Faça, na ordem:

1. Confira que o Claude Code está instalado e logado. O login não vem no pacote.
2. Se ainda não estiver instalado, instale o claude-audit: \`npx github:jvvls/claude-audit\` (regras, hooks e skills).
3. Rode \`node "<esta pasta>/restaurar.mjs" restaurar "<esta pasta>"\`. O script:
   - copia tudo para \`~/.claude/\`, \`~/.claude-mem/\` e para \`.claude/\` de cada projeto;
   - troca \`${m.origem.home_real}\` pela home deste computador nos arquivos de texto, no \`audit/projetos.json\` e nos nomes das pastas em \`~/.claude/projects/\`;
   - faz backup \`.bak-restaurar-<data>\` de qualquer arquivo diferente que já estava aqui;
   - pode rodar de novo sem duplicar nada.
4. Leia as **pendências** que o script imprime:
   - **Projetos não encontrados**: pergunte ao usuário, numa pergunta só, onde está cada um neste computador. Rode o script de novo com \`--mapear <caminho de origem>=<caminho novo>\` para cada resposta (um prefixo vale para tudo que está dentro dele).
   - **Executáveis ausentes**: hooks do settings.json que apontam para programas que não existem aqui (ex.: node em outro caminho). Proponha a correção ao usuário.
   - **Plugins e MCP**: mostre os comandos e rode depois que o usuário confirmar. Valores \`<preencher>\` são segredos que não vieram no pacote.
5. Peça ao usuário para reiniciar o Claude Code.

## Conteúdo

| Pasta | Vai para |
|---|---|
| \`claude/\` | \`~/.claude/\` (audit, regras, CLAUDE.md, settings, keybindings, projects, hooks/skills/agents avulsos) |
| \`claude-mem/\` | \`~/.claude-mem/\` |
| \`projetos/<nome>/\` | \`<projeto>/.claude/\`, com \`<projeto>\` vindo de \`manifesto.json\` → \`projetos\` |

Plugins da origem: ${m.plugins.join(", ") || "nenhum"}.
`;
}

// ---------- restaurar ----------

// O conteúdo é lido só na hora de gravar: conversas e claude-mem somam centenas de MB.
type Escrita = { origem: string; dest: string; reescrever: boolean };

function restaurar(pasta: string): void {
  pasta = resolve(pasta);
  const m = lerJson<Manifesto | null>(join(pasta, "manifesto.json"), null);
  if (!m) throw new Error(`${pasta} não tem manifesto.json: não é uma exportação do claude-audit`);

  // Pares (origem → destino), do mais específico ao mais geral, aplicados numa passada só.
  const pares = new Map<string, string>();
  for (const par of MAPEAR) {
    const i = par.indexOf("=");
    if (i <= 0) throw new Error(`--mapear espera <origem>=<novo>: ${par}`);
    pares.set(par.slice(0, i).replace(/[\\/]+$/, ""), resolve(par.slice(i + 1)));
  }
  const novaHome = real(HOME);
  for (const h of [m.origem.home_real, m.origem.home]) if (!pares.has(h)) pares.set(h, novaHome);
  if (!pares.has(m.origem.claude)) pares.set(m.origem.claude, CLAUDE);
  const antigos = [...pares.keys()].sort((a, b) => b.length - a.length);
  const trocarJson = criarTroca([...pares], true);
  const trocar = criarTroca([...pares], false);
  const reCod = new RegExp(`^(${antigos.map((a) => escapar(codificar(a))).join("|")})(?=-|$)`);
  const codNovo = new Map(antigos.map((a) => [codificar(a), codificar(pares.get(a)!)]));
  const trocarCodificado = (nome: string) => nome.replace(reCod, (a) => codNovo.get(a)!);

  const escritas: Escrita[] = [];
  const ler = (origem: string, dest: string, reescrever: boolean) => escritas.push({ origem, dest, reescrever });
  const mapaProjetos = join(CLAUDE, "audit", "projetos.json");
  const carregar = (e: Escrita) => {
    const conteudo = readFileSync(e.origem);
    if (!e.reescrever || !TEXTO.has(extname(e.origem))) return conteudo;
    const json = extname(e.origem) === ".json";
    let texto = (json ? trocarJson : trocar)(conteudo.toString("utf8"));
    // O mapa é comparado com caminhos reais: grava no formato nativo deste sistema.
    if (e.dest === mapaProjetos) {
      const mapa = JSON.parse(texto) as Record<string, string>;
      texto = `${JSON.stringify(Object.fromEntries(Object.entries(mapa).map(([n, p]) => [n, resolve(p)])), null, 2)}\n`;
    }
    return Buffer.from(texto, "utf8");
  };

  for (const rel of listar(join(pasta, "claude"))) {
    const partes = rel.split(sep);
    const emProjects = partes[0] === "projects";
    if (emProjects) partes[1] = trocarCodificado(partes[1]);
    // Conversas (.jsonl) ficam como estão: são o registro do que aconteceu.
    ler(join(pasta, "claude", rel), join(CLAUDE, ...partes), !emProjects || partes.includes("memory"));
  }
  for (const rel of listar(join(pasta, "claude-mem"))) ler(join(pasta, "claude-mem", rel), join(HOME, ".claude-mem", rel), false);

  const faltando: { nome: string; origem: string; esperado: string }[] = [];
  for (const [nome, origem] of Object.entries(m.projetos)) {
    const esperado = resolve(trocar(origem));
    const arquivos = listar(join(pasta, "projetos", nome));
    if (!existsSync(esperado)) {
      faltando.push({ nome, origem, esperado });
      continue;
    }
    for (const rel of arquivos) ler(join(pasta, "projetos", nome, rel), join(esperado, ".claude", rel), true);
  }

  // Escreve, com backup do que já existia e era diferente (e não veio de uma restauração anterior).
  const marcadorPath = join(CLAUDE, "audit", MARCADOR);
  const anterior = lerJson<Record<string, string>>(marcadorPath, {});
  const atual: Record<string, string> = {};
  const stamp = new Date().toISOString().slice(0, 10);
  let novos = 0;
  let iguais = 0;
  const backups: string[] = [];
  for (const e of escritas) {
    const conteudo = carregar(e);
    const h = sha(conteudo);
    atual[e.dest] = h;
    if (existsSync(e.dest)) {
      const existente = sha(readFileSync(e.dest));
      if (existente === h) {
        iguais++;
        continue;
      }
      if (anterior[e.dest] !== existente) {
        const bak = `${e.dest}.bak-restaurar-${stamp}`;
        copyFileSync(e.dest, bak);
        backups.push(bak);
      }
    }
    gravar(e.dest, conteudo, statSync(e.origem).mtime);
    novos++;
  }
  // Arquivos de uma restauração anterior que não saem desta (ex.: --mapear mudou o destino)
  // e não foram alterados desde então: removidos.
  let removidos = 0;
  for (const [dest, h] of Object.entries(anterior)) {
    if (dest in atual || !existsSync(dest) || sha(readFileSync(dest)) !== h) continue;
    rmSync(dest);
    removidos++;
  }
  mkdirSync(dirname(marcadorPath), { recursive: true });
  writeFileSync(marcadorPath, `${JSON.stringify(atual, null, 2)}\n`);

  console.log(`Restaurado de ${pasta}`);
  console.log(`${novos} arquivo(s) gravado(s), ${iguais} já igual(is), ${removidos} removido(s) de restauração anterior, ${backups.length} backup(s).`);
  for (const b of backups.slice(0, 20)) console.log(`  backup: ${b}`);
  if (backups.length > 20) console.log(`  … e mais ${backups.length - 20}`);
  console.log(`Caminhos trocados: ${antigos.map((a) => `${a} → ${pares.get(a)}`).join(" · ")}`);

  console.log("\n## Pendências");
  if (faltando.length) {
    console.log("\n### Projetos não encontrados (pergunte onde estão e rode de novo com --mapear <origem>=<novo>)");
    for (const f of faltando) console.log(`- ${f.nome}: origem ${f.origem} · esperado ${f.esperado}`);
  }
  const ausentes = executaveisAusentes(lerJson<any>(join(CLAUDE, "settings.json"), {}));
  if (ausentes.length) {
    console.log("\n### Executáveis ausentes no settings.json");
    for (const a of ausentes) console.log(`- ${a}`);
  }
  const cmds = comandosPlugins(m);
  if (cmds.length) {
    console.log("\n### Plugins e MCP (rode depois que o usuário confirmar)");
    for (const c of cmds) console.log(`- \`${c}\``);
  }
  if (!faltando.length && !ausentes.length && !cmds.length) console.log("nenhuma");
}

// Primeiro token de cada comando de hook/statusLine que é caminho absoluto e não existe.
function executaveisAusentes(settings: any): string[] {
  const comandos: string[] = [];
  for (const entradas of Object.values<any>(settings.hooks ?? {})) {
    for (const e of entradas ?? []) for (const h of e?.hooks ?? []) if (typeof h?.command === "string") comandos.push(h.command);
  }
  if (typeof settings.statusLine?.command === "string") comandos.push(settings.statusLine.command);
  const ausentes = new Set<string>();
  for (const c of comandos) {
    const t = c.trim();
    const primeiro = t.startsWith('"') ? t.slice(1, t.indexOf('"', 1)) : t.split(/\s+/)[0];
    if ((primeiro.startsWith("/") || /^[A-Za-z]:[\\/]/.test(primeiro)) && !existsSync(primeiro)) ausentes.add(primeiro);
  }
  return [...ausentes];
}

function comandosPlugins(m: Manifesto): string[] {
  const out: string[] = [];
  for (const [nome, mk] of Object.entries<any>(m.marketplaces)) {
    const s = mk?.source ?? {};
    const fonte = s.repo ?? s.url ?? s.path ?? JSON.stringify(s);
    out.push(`claude plugin marketplace add ${fonte}  # ${nome}`);
  }
  for (const p of m.plugins) out.push(`claude plugin install ${p}`);
  for (const [nome, srv] of Object.entries<any>(m.mcpServers)) {
    if (srv.url) out.push(`claude mcp add --scope user --transport ${srv.type ?? "http"} ${nome} ${srv.url}`);
    else if (srv.command) {
      const env = Object.entries<string>(srv.env ?? {}).map(([k, v]) => `-e ${k}=${v}`).join(" ");
      out.push(`claude mcp add --scope user ${env ? `${env} ` : ""}${nome} -- ${[srv.command, ...(srv.args ?? [])].join(" ")}`);
    }
  }
  return out;
}

// ---------- main ----------

// Só roda como programa; importado (nos testes), expõe criarTroca.
const ehPrograma = process.argv[1] !== undefined && real(resolve(process.argv[1])) === real(ESTE);

if (ehPrograma) try {
  const [cmd, alvo] = args;
  if (cmd === "exportar") exportar(alvo);
  else if (cmd === "restaurar" && alvo) restaurar(alvo);
  else {
    console.log(
      "Uso: exportar.mjs exportar [destino]\n" +
        "     exportar.mjs restaurar <pasta> [--mapear <origem>=<novo>]...\n" +
        "     opções: --home <pasta> --claude <pasta>",
    );
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`exportar: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
}
