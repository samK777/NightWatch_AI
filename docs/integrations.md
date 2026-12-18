# Integrations: the documentation each call rests on

Every external flag, API and field the crew uses is quoted here with its source. Nothing is used that
is not documented here or in the installed package's own type declarations.

## Tirion headless (Fixer, E6)

Source: https://www.tirioncode.com/docs/automation/ (read 2026-12-18)

> `--prompt` runs one prompt without opening an interactive session, and exits when the work is done.

> | `--cd` | Runs as if started in another folder |
> | `--access` | Chooses the run's Access level |
> | `--timeout` | Caps the run in seconds; near the deadline, the agent is told to wrap up |

> In CI, refuse every such request, and the run exits with 1:
> `tirion --prompt "run the tests and fix what fails" --prompt-permission-mode fail-on-ask`

> | 0 | The run completed |
> | 1 | It stopped short or failed, such as on a provider error |
> | 75 | The provider connection was lost; running it again is safe |
> | 130 / 143 | A signal cancelled the run; `--timeout` running out also exits 143 |

> `--format result-json` prints one JSON object when the run ends […] The object carries the answer in
> `final_text`, how the run ended in `outcome`, its `session_id`, and its cost in `usage`.

Source: `tirion --help` (tirion 0.5.0):

> `-p, --prompt <PROMPT>` […] Use `--prompt -` to read UTF-8 or BOM-marked UTF-16 stdin.

> `--mode <MODE>` Start session mode: ask, plan, build, orchestrate, or freehand

> `-q, --quiet` Print only warnings and errors on stderr during a `--prompt` run.

How the crew uses it (`src/fixer.ts`): `tirion --prompt - --cd <worktree> --mode build --access workspace
--prompt-permission-mode fail-on-ask --format result-json --quiet --timeout <s>`. Exit 75 is retried with
capped exponential backoff. Tokens and cost come from `usage.turn.input_tokens`, `usage.turn.output_tokens`
and `usage.turn.estimated_usd_micros`, fields seen in a real probe run on 2026-12-18 (exit 0, `final_text: "ok"`).

## Omega: supervise CLI subagents (recipe 52)

Source: https://github.com/future-agi/omega/tree/main/examples/cookbook/52-supervise-cli-subagents (read 2026-12-18)

> A `SubagentProfile` names the command, its arguments, extra env and a `timeoutMs`, which defaults to 120,000 ms.

> `CommandSubagentRunner.run` writes the task to the child's stdin unless you pass `stdin` separately.
> It maps the outcome to `succeeded` (exit 0), `failed`, `timed_out` or `cancelled`, and returns bounded
> stdout and stderr previews as evidence.

> The sandbox decides what the child can see. Unless you set `inheritEnv: true`, which passes your whole
> environment through, API keys included, the child gets only `PATH`, `HOME`, the temp-directory variables
> and a few platform variables, plus the profile's `env`.

> To supervise a real agent CLI, change the profile's `command` and `args`.

Source: `@future-agi/omega-core@1.5.0`, `dist/types.d.ts` (`SandboxPolicy`):

> `secretEnv?: string[]` — Names of host variables copied into every command, even when `inheritEnv` is `false`.

How the crew uses it: `createShellSubagentProfile({ runtime: "code-agent", command: "tirion", args })`,
run by `new CommandSubagentRunner().run({ task, profile, sandbox })` with
`new LocalSandbox({ mode: "local", root: worktree, inheritEnv: false, secretEnv })`.
