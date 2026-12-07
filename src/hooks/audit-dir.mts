// Pasta central do audit: <claude>/audit/<projeto>/{logs,sessoes,resumos}/ e
// <claude>/audit/relatorios/ para os relatórios gerais.
// <projeto> é o nome da pasta raiz do projeto (a home vira "_home").
// <claude>/audit/projetos.json guarda nome → caminho, para que dois projetos com
// o mesmo nome não dividam a pasta: o segundo vira <pai>-<nome>.
// Importado pelos hooks check-session-log.mjs e historico.mjs.
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Este arquivo fica em <claude>/hooks/.
const CLAUDE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const AUDIT_DIR = join(CLAUDE_DIR, "audit");
export const RELATORIOS = join(AUDIT_DIR, "relatorios");
const MAPA = join(AUDIT_DIR, "projetos.json");
// Nomes que já são pastas de audit/ e não podem virar nome de projeto.
const RESERVADOS = new Set(["relatorios"]);

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function lerMapa(): Record<string, string> {
  try {
    const m = JSON.parse(readFileSync(MAPA, "utf8"));
    return m && typeof m === "object" && !Array.isArray(m) ? m : {};
  } catch {
    return {};
  }
}

// Nome da pasta do projeto em audit/. Com criar=false só consulta: null quando o
// projeto ainda não tem pasta.
export function nomeAudit(projetoPath: string, criar = true): string | null {
  if (!projetoPath) return null;
  const path = real(projetoPath);
  const mapa = lerMapa();
  const achado = Object.keys(mapa).find((n) => mapa[n] === path);
  if (achado) return achado;
  if (!criar) return null;
  const base = path === real(homedir()) ? "_home" : basename(path) || "_raiz";
  const pai = basename(dirname(path));
  const ocupado = (n: string) => n in mapa || RESERVADOS.has(n);
  let nome = base;
  if (ocupado(nome)) nome = `${pai}-${base}`;
  for (let i = 2; ocupado(nome); i++) nome = `${pai}-${base}-${i}`;
  mapa[nome] = path;
  const ordenado = Object.fromEntries(Object.entries(mapa).sort(([a], [b]) => a.localeCompare(b)));
  mkdirSync(AUDIT_DIR, { recursive: true });
  writeFileSync(MAPA, `${JSON.stringify(ordenado, null, 2)}\n`);
  return nome;
}

// Pastas de projeto em audit/ (tudo menos relatorios/ e arquivos soltos).
export function pastasProjetos(): string[] {
  try {
    return readdirSync(AUDIT_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !RESERVADOS.has(d.name))
      .map((d) => join(AUDIT_DIR, d.name));
  } catch {
    return [];
  }
}

export function pastaLogs(projetoPath: string, criar = true): string | null {
  const nome = nomeAudit(projetoPath, criar);
  return nome ? join(AUDIT_DIR, nome, "logs") : null;
}
