# Session logs and lessons (every project)

Every task that changes files or diagnoses something leaves a log for human review. Reviewed mistakes become lessons that load in future sessions.

## Logs

- **Where:** `~/.claude/audit/<project>/logs/AAAA-MM-DD-<slug>.md`, a central folder outside the repositories. `<project>` is the name of the folder the session started in (`_home` for the home folder); `~/.claude/audit/projetos.json` maps each name to its path, and a second project with the same name becomes `<parent>-<name>`. The SessionStart hook states the exact folder for the current project: use that path, don't guess the name. Copy the structure from `~/.claude/templates/session-log.md`. One task = one file; a later session on the same task updates that file and adds its own `session:` line.
- **Who writes it:** a Sonnet agent, not you. To create or update a log, launch the `audit-logger` agent (Agent tool, `subagent_type: "audit-logger"`) with the log's full path, the session id, the template path and the facts to record, section by section, in your own words with their sources, numbers and `file:line`. The agent only writes; the content is your responsibility. This rule is the user's standing request to spawn it. Write the log yourself only if the agent isn't available or fails, and say so in the log.
- **Session id:** put `session: <id>` in the frontmatter. If you don't know the id, write the log anyway: the Stop hook tells you the id to add.
- **When:** during the task, not only at the end. Hypotheses go in when they appear, discarded ones included. Decisions go in with their source. Record honestly where you were wrong or corrected.
- **Review field:** leave `revisao: pendente`; only a human changes it.
- **Before starting a task,** read the logs in that project's `~/.claude/audit/<project>/logs/` whose slug matches the feature. Don't read the whole folder.
- A Stop hook blocks the end of a turn when the session edited files in the project and no log carries its session id. It doesn't see edits made through Bash, so the rule above still applies to them. A project opts out with an empty file at `<project>/.claude/audit-off` (this file stays in the project). Logs in the old place, `<project>/.claude/logs/`, are no longer read by the hooks or `/relatorio`.

## Lessons

- Lessons are rules born from reviewed mistakes. They live in two places:
  - `~/.claude/rules/licoes.md` — applies to every project;
  - `<project>/.claude/rules/licoes.md` — applies to that project only.
- Only a human adds lessons, through `/revisar-logs`. Don't edit these files on your own; propose the lesson in the log's "Correções" section.
- Auto memory holds project *state* (pending decisions, ongoing investigations). Lessons hold *behavior* rules that came from errors.
