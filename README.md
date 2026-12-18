# claude-audit

Regras de trabalho, logs de sessão auditáveis e lições revisadas por humano para o Claude Code. O Claude registra o que fez e onde errou; você revisa; os erros que podem se repetir viram regras que carregam em toda sessão futura.

## Instalação

```bash
npx github:jvvls/claude-audit
npx github:jvvls/claude-audit uninstall
```

Para fixar uma versão, use uma tag ou commit: `npx github:jvvls/claude-audit#v0.1.0`.

Funciona em Linux, macOS e Windows (testado no CI nos três). Só requer Node ≥ 20; instalador e hooks são TypeScript compilado, sem outras dependências. O instalador:

- copia para `~/.claude/` (ou `$CLAUDE_CONFIG_DIR`) as regras, o template de log, o agente `audit-logger`, os hooks e as skills `/revisar-logs`, `/relatorio` e `/push`, com backup `.bak-<data>` do que for sobrescrito (`rules/licoes.md` nunca é sobrescrito);
- adiciona ao `~/.claude/CLAUDE.md` um bloco de commits entre marcadores `claude-audit`;
- registra no `settings.json` o hook de log, o de histórico e o do fallback Opus → Sonnet, e desliga o trailer `Co-Authored-By`;
- pergunta se ativa a notificação de desktop (desativada por padrão; usa `notify-send` no Linux, `osascript` no macOS, toast do PowerShell no Windows);
- pergunta se instala os plugins recomendados.

`--yes` aceita os padrões sem perguntar (sem notificação, sem plugins). `--dir <pasta>` instala em outra pasta. Rodar de novo é seguro: só altera o que mudou, e a resposta sobre notificação liga ou desliga os hooks dela.

`uninstall` remove os arquivos que não foram alterados (pergunta sobre os alterados, como um `licoes.md` com lições suas), o bloco do `CLAUDE.md` e os hooks do pacote no `settings.json`, mantendo seus outros hooks. Tudo em `~/.claude/audit/` (logs, fichas e relatórios) e os plugins ficam.

## O que vem no pacote

| Peça | Destino | Função |
|---|---|---|
| `como-trabalhar.md` | `rules/` | Escopo, perguntar uma vez, baseline, evidência, diagnóstico como hipótese, relatório final |
| `auditoria.md` | `rules/` | Onde e quando escrever o log de sessão; ciclo log → revisão → lição |
| `licoes.md` | `rules/` | Lições globais aprovadas por humano (começa com L1–L2) |
| `session-log.md` | `templates/` | Estrutura do log: hipóteses, decisões com fonte, correções, validação |
| `audit-logger.md` | `agents/` | Agente Sonnet que grava o log de sessão: o Claude principal passa os fatos, o agente cria ou atualiza o arquivo |
| `check-session-log.mjs` | `hooks/` (Stop) | Bloqueia o fim do turno se a sessão editou arquivos do projeto e não há log com o `session:` dela; pede o log pelo `audit-logger` |
| `claude-notify.mjs` | `hooks/` (Stop e Notification, opcional) | Notifica ao terminar (exceto com subagents ainda rodando) e ao pedir input |
| `historico.mjs` | `hooks/` (SessionStart e SessionEnd) | Guarda cada conversa como ficha (com custo estimado) em `audit/<projeto>/sessoes/AAAA-MM/` antes que o Claude Code a apague (30 dias); avisa de mês fechado sem relatório; no início da sessão, informa a pasta de logs do projeto |
| `fallback-sonnet.mjs` | `hooks/` (StopFailure e Stop) | Se o Opus for barrado pelo guardrail `reasoning_extraction`, refaz a tarefa numa sessão Sonnet independente, valida e audita (ver [Fallback Opus → Sonnet](#fallback-opus--sonnet)) |
| `exportar.mjs` + `exportar` | `hooks/` e `skills/` | `/exportar`: copia o que este pacote não instala para levar a outro computador, e restaura |
| `audit-dir.mjs` | `hooks/` (módulo) | Resolve a pasta de logs `audit/<projeto>/logs/` e mantém o mapa `audit/projetos.json`; usado pelos dois hooks acima |
| `revisar-logs` | `skills/` | Revisão humana dos logs e promoção de lições |
| `relatorio` | `skills/` | Relatório mensal e anual (geral ou por projeto) cruzado com as lições, e busca de tarefas antigas |
| `push` | `skills/` | `/push`: commita o que está pendente em commits atômicos (Conventional Commits, sem `Co-Authored-By`) e faz push para a branch atual, sem nunca forçar; só roda quando você digita |
| bloco de commits | `CLAUDE.md` | Conventional Commits, `--no-gpg-sign`, sem `Co-Authored-By`, um commit por tarefa |

## Fluxo de uso

1. **Trabalhe normalmente.** Ao iniciar uma tarefa, o Claude lê os logs de `~/.claude/audit/<projeto>/logs/` com slug parecido.
2. **Durante a tarefa**, o Claude escreve `~/.claude/audit/<projeto>/logs/AAAA-MM-DD-<slug>.md` com hipóteses (inclusive descartadas), decisões e suas fontes, e onde foi corrigido. O campo `revisao: pendente` só é alterado por você.
3. **No fim do turno**, o hook confere: houve edição no projeto sem log desta sessão? Então o Claude é obrigado a escrever o log antes de parar. Para desligar num projeto, crie `.claude/audit-off`.
4. **Quando quiser revisar**, rode `/revisar-logs`. A skill lista os logs pendentes, aponta erros e diagnósticos furados e propõe lições. Você aprova cada uma e escolhe o nível: global (`~/.claude/rules/licoes.md`) ou do projeto (`<projeto>/.claude/rules/licoes.md`).
5. **As lições aprovadas** carregam em toda sessão seguinte. Quando uma vira regra permanente num CLAUDE.md, sai do arquivo de lições.

## Histórico e relatórios

O `/insights` nativo sobrescreve o relatório anterior, analisa só parte das sessões e não lê os logs de auditoria. Este pacote mantém um histórico próprio:

- **Fichas, sem chamar modelo.** No início e no fim de cada sessão, o hook `historico.mjs` lê as conversas de `~/.claude/projects/` e grava uma ficha por sessão em `~/.claude/audit/<projeto>/sessoes/AAAA-MM/<id>.json`: título, projeto, minutos ativos, mensagens do usuário (cada uma limitada a 2000 caracteres), arquivos editados, erros de ferramenta, commits e o log de auditoria ligado. Só código, sem modelo.
- **Custo por sessão.** A ficha também traz os tokens (entrada, saída, leitura e escrita de cache), o custo por modelo e o total em `custo_usd`, com os subagentes incluídos e mostrados à parte em `custo_subagentes_usd`. É uma estimativa a preço de API, feita com a tabela em `historico.mjs`, e não o que a assinatura cobra. Conversas que o Claude Code já apagou não podem ser medidas, então as fichas delas ficam sem custo.
- **`/relatorio <mês> [pastas...]`** — mês por nome, abreviação ou número (`novembro`, `nov`, `11`, `11/2026`; sem ano, o atual), filtrado por uma ou mais pastas (entra tudo que está dentro delas) — escreve `audit/<projeto>/resumos/AAAA-MM.md`, e em `audit/relatorios/AAAA/MM/` o `resumo.md` geral do mês e um `indice.md` com palavras-chave por tarefa. A fonte principal são os logs de auditoria; cada projeto e cada tarefa aparecem, independente do tamanho da conversa. O relatório cruza com as lições: quais nasceram no mês, quais erros voltaram apesar de já haver lição, quais logs seguem pendentes de revisão.
- **`/relatorio ano [AAAA] [pastas...]`** monta o anual a partir dos mensais (sem ano, o atual). `~/Documentos/dataviva` junta todos os repos dentro dela; um texto que não é pasta vale como trecho do caminho.
- **`/relatorio busca <descrição>`** procura nos logs, nas fichas e nos índices (e no claude-mem, se instalado) e responde data, projeto e o caminho do log.
- **Lembrete:** quando um mês fecha sem relatório, a sessão seguinte começa oferecendo `/relatorio AAAA-MM` (no máximo uma vez por dia).

O script também roda à mão: `node ~/.claude/hooks/historico.mjs arquivar | mes <mês> [ano] [pastas...] | buscar <termos...> | pendentes`.

Logs ficam numa pasta central, `~/.claude/audit/<projeto>/logs/`, fora dos repositórios: não vão para o git e acompanham o `~/.claude` num backup ou numa troca de máquina. `<projeto>` é o nome da pasta onde a sessão começou (`_home` para a home). `~/.claude/audit/projetos.json` liga cada nome ao caminho do projeto; um segundo projeto com o mesmo nome vira `<pai>-<nome>`. Ao trocar de máquina com outro caminho de home, ajuste os caminhos nesse arquivo. Logs no local antigo (`<projeto>/.claude/logs/`) não são mais lidos; para migrar, copie cada pasta para `~/.claude/audit/<projeto>/logs/` e registre o projeto no `projetos.json`.

## Fallback Opus → Sonnet

Quando o Opus responde `API Error: Opus 5.5's safeguards flagged this message` com `Details: [reasoning_extraction]`, a sessão para. Este hook refaz a tarefa sozinho numa sessão Sonnet, sem depender de o modelo bloqueado fazer algo (não é uma instrução no `CLAUDE.md`). Vem instalado por padrão.

```
Detector ──► Orquestrador ──► claude -p (Sonnet) ──► Validador ──► Auditoria
(hook)       (processo         sessão nova, mesmo      git + testes   audit/fallback/
              destacado)       diretório, hooks off                   AAAA-MM.jsonl
```

- **Detector** (`StopFailure` e `Stop`, o mesmo script). Só lê o transcript: a recusa fica gravada ali como `stop_reason: "refusal"` com `stop_details.category: "reasoning_extraction"`, e precisa ser a última resposta do assistente. Qualquer outro erro (rede, autenticação, limite, permissão, outras categorias de recusa) é ignorado sem registro. Lê só o fim do arquivo, porque o `Stop` dispara a cada turno.
- **Orquestrador.** Lançado destacado, para o hook retornar na hora. Recupera **só o texto que você digitou** nas últimas 3 mensagens (nunca respostas, raciocínio ou resultados de ferramenta), tira segredos (chaves `sk-`, tokens GitHub/AWS/Slack, JWT, `Bearer`, `NOME_SECRETO=valor`, credenciais em URL, chaves privadas) e chama `claude -p --model sonnet` com a instrução fixa, o diretório do projeto e essas mensagens, pelo stdin.
- **Permissões.** O Sonnet herda a config do projeto/usuário: não recebe `--permission-mode` nem `--dangerously-skip-permissions`. Ações que pediriam aprovação falham (ninguém para aprovar) e a execução sai como `partial` ou `failed`.
- **Validador.** Compara `git status` (com hash do conteúdo) antes e depois, e os HEADs se o Sonnet commitou: lista arquivos criados, modificados e apagados, ignorando sujeira que já existia. Se houve mudança e há `scripts.test` no `package.json`, roda `npm test`. Código de saída 0 não basta: `completed` exige mudanças detectadas e testes sem falha; sem mudanças ou com teste quebrado é `partial`; saída ≠ 0, timeout ou erro ao iniciar é `failed`.
- **Proteções.** Uma trava atômica por sessão (`audit/fallback/locks/<session_id>.lock`) permite no máximo um fallback por execução original, mesmo com `Stop` e `StopFailure` disparando juntos. O Sonnet filho roda com `CLAUDE_AUDIT_FALLBACK=1` e `disableAllHooks`, então não aciona outro fallback. Prompt não recuperável, transcript ausente ou `cwd` inválido: não executa nada e registra `task_unrecoverable`. Timeout de 30 min.
- **Configuração** (variáveis de ambiente): `CLAUDE_AUDIT_FALLBACK_MODEL` (padrão `sonnet`), `CLAUDE_AUDIT_FALLBACK_TIMEOUT_MS`, `CLAUDE_AUDIT_FALLBACK_CLAUDE` (caminho do executável).
- **Desinstalar.** `npx github:jvvls/claude-audit uninstall` remove o hook (e os do `settings.json`). Os logs em `audit/fallback/` ficam. Para desligar só o fallback, apague as duas entradas `fallback-sonnet.mjs` (`Stop` e `StopFailure`) do `settings.json`.

### Limitações da API de hooks

- **Não se sabe se o `StopFailure` dispara na recusa de guardrail.** A documentação lista os tipos `rate_limit`, `authentication_failed`, `billing_error`, `invalid_request`, `server_error`, `max_output_tokens`, `unknown` etc., sem recusa. Por isso o mesmo detector está no `Stop` também, e a decisão sai do transcript, não do payload. Se nenhum dos dois disparar, o fallback não roda (e nada o simula); a alternativa seria um wrapper externo que vigie o transcript.
- O `Stop` não traz o erro nem o prompt; o `StopFailure` ignora a saída do hook. Por isso a recuperação do prompt vem do transcript e a nova sessão é um processo externo.
- Não há como "continuar" a sessão bloqueada com outro modelo: a sessão Sonnet é nova e sem o histórico, de propósito (o histórico é o que foi barrado). Trabalho já feito pelo Opus só chega a ela via `git status`/`git diff`.
- O `completed` do validador é uma heurística (mudanças + testes), não uma prova de que a tarefa foi atendida; tarefas só de leitura saem `partial`. Os testes não são comparados com um baseline: um teste que já falhava antes marca `partial`.
- Fora de repositório git as alterações não são verificáveis (`partial`, `not_a_git_repo`). Só há validação de testes para projetos com `scripts.test` no `package.json`.
- A sessão original fica parada no erro enquanto o Sonnet trabalha no mesmo diretório; evite editar o projeto nesse intervalo.

### Exemplo de log

`~/.claude/audit/fallback/2026-12.jsonl`, um JSON por linha (aqui quebrado para leitura):

```json
{"ts":"2026-12-16T14:50:37.978Z","fallback_id":"d6181438-…","original_session_id":"49f7902f-…",
 "original_model":"claude-opus-5-5","error_type":"reasoning_extraction","trigger":"StopFailure:transcript",
 "cwd":"C:/…/projeto","event":"started","fallback_model":"sonnet","prompts_recovered":3,"prompt_chars":1480,"redactions":1}
{"ts":"2026-12-16T14:53:02.114Z","fallback_id":"d6181438-…","original_session_id":"49f7902f-…",
 "original_model":"claude-opus-5-5","error_type":"reasoning_extraction","trigger":"StopFailure:transcript",
 "event":"finished","fallback_model":"sonnet","duration_ms":144136,"status":"completed",
 "reason":"changes_and_tests_passed","sonnet_exit_code":0,"sonnet_session_id":"…","sonnet_cost_usd":0.41,
 "files":{"created":["src/novo.ts"],"modified":["src/a.ts"],"deleted":[]},
 "diff_stat":" src/a.ts | 12 ++--\n …","tests":{"status":"passed","command":"npm test","exit":0}}
{"ts":"…","event":"skipped","status":"skipped","reason":"duplicate: já houve fallback para esta sessão", …}
```

Eventos: `started`, `finished` (com `status` e `reason`) e `skipped` (duplicado ou tarefa não recuperável). Todo texto passa pelo filtro de segredos antes de ser gravado.

## Levar para outro computador

O instalador põe regras, hooks e skills no lugar; o **`/exportar [destino]`** leva o resto para uma pasta `claude-export-AAAA-MM-DD/`:

- tudo de `~/.claude/audit/`, `rules/`, `CLAUDE.md`, `settings.json`, `keybindings.json`;
- memória e conversas de `~/.claude/projects/` e o banco do claude-mem (`~/.claude-mem/`);
- hooks, skills e agents seus que não são deste pacote nem do GSD;
- a config de cada projeto em `<projeto>/.claude/` que não está no git;
- a lista de plugins, marketplaces e servidores MCP (sem segredos) para reinstalar.

Não leva o login (`.credentials.json`) nem caches. O pacote traz conversas e logs: trate-o como dado pessoal.

No computador novo: instale o Claude Code, faça login e peça ao Claude para restaurar a pasta ("salva isso", ou `/exportar importar <pasta>` com este pacote instalado). O `LEIAME.md` do pacote orienta o Claude e o `restaurar.mjs` faz a cópia sem depender de nada instalado: troca a home antiga pela nova nos arquivos de texto, no `audit/projetos.json` e nos nomes das pastas de `projects/`, faz backup do que já existia e lista as pendências (projetos em outro lugar, que se corrigem com `--mapear <origem>=<novo>`, programas ausentes, comandos de plugins e MCP).

## Plugins recomendados

O instalador oferece instalar cada um; para fazer à mão:

```bash
# GSD — fluxo de fases (discuss → plan → execute → verify) com commits atômicos
npx get-shit-done-cc@latest --claude --global

# claude-mem — memória persistente entre sessões (precisa do Bun; sem ele os hooks falham
# com "Executable not found in $PATH: claude-mem". O instalador instala o Bun se faltar)
npm install -g bun
claude plugin marketplace add thedotmack/claude-mem
claude plugin install claude-mem@thedotmack
npx claude-mem install

# context-mode — mantém saídas grandes fora da janela de contexto
claude plugin marketplace add mksglu/context-mode
claude plugin install context-mode@context-mode
```

## Desenvolvimento

```bash
npm install && npm test
node dist/cli.js --dir /tmp/teste-claude
```

Textos instalados ficam em `assets/`; o instalador em `src/cli.ts`; os hooks em `src/hooks/`; os testes de ponta a ponta em `src/test/`, rodados pelo GitHub Actions em Linux, macOS e Windows.
