# Integrations: the documentation each call rests on

Every external flag, API and field the crew uses is quoted here with its source. Nothing is used that
is not documented here or in the installed package's own type declarations.

## SonarCloud credential preflight

[GET api/authentication/validate](https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiauthentication/api_authentication_validate):

> Check credentials. Returns true for anonymous user.

Check that a token exists before calling. A positive result does **not** prove Execute Analysis permission.
The scanner's result, not an organization membership list, decides whether an audit can proceed.

## Tirion headless (Fixer, E6)

Source: bundled Tirion docs, `docs/external/getting-started/install.md`, “Change the provider or model after installing” (chunk `819cba01c4daee54`):

> For one launch, pass `--build-provider-profile` (saved profiles only) and
> `--build-base-model`, or set `TIRION_BUILD_PROVIDER_PROFILE` (built-in
> names too) and `TIRION_BUILD_BASE_MODEL`.

The Astra runs used `chatgpt` and `gpt-6.3-astra` respectively. Pass both variable names via
`--secret-env TIRION_BUILD_PROVIDER_PROFILE --secret-env TIRION_BUILD_BASE_MODEL` to `scripts/e2e.ts`
so Omega forwards the selection without inheriting the whole environment. Profile names are local.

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

## Omega: crash-safe workflow (recipe 39)

Source: https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow (read 2026-12-18)

> With no `edges`, `defineWorkflow` connects the steps in order, so each step runs in its own superstep.

> A tool step's output is the tool result, `{ id, name, ok, content }` […] A template that is the whole
> string keeps the value's type […] A template inside a longer string becomes text.

> A tool step fails when its tool throws or returns `ok: false`, unless the step sets `failOnError: false`.

> After every superstep the runner takes an `after_superstep` checkpoint and passes it to `onEvent` as a
> `workflow.checkpointed` event. It awaits the handler before it schedules the next superstep. So a saver
> that writes synchronously, like this one, is write-through.

> Writing a temporary file and renaming it means a kill during a write leaves the previous checkpoint whole.

> If the saver throws, the run fails at that checkpoint, and nothing after it runs.

> `resume` first checks that every step and edge the checkpoint names exists in the workflow you pass. Then
> it restores the step outputs and records from `checkpoint.state`, and starts at the checkpoint's `nextNodeIds`.

> The step that was running when the process died runs again on resume, because a checkpoint is taken only
> between supersteps.

> Without one [a durable tool journal], the tool step that was running when the process died runs again on resume.

Source: `@future-agi/omega-core@1.5.0` type declarations:

- `framework.d.ts`: `defineWorkflow(options: DefineWorkflowOptions): OmegaWorkflow` (`.workflow` is the
  `AgentWorkflow`); `inputStep(id?, options?)`; `toolStep(id: string, toolLike: ToolName | ToolDefinition,
  options?: OmegaToolWorkflowStepOptions)` with `arguments?: JsonObject`, `retry?`, `failOnError?`;
  `outputStep(id?, options?)` with `inputFrom?: string`; `tool(definition: OmegaToolDefinitionInput)`.
- `tools.d.ts`: `new ToolRegistry(options?)`, `register(tool: ToolDefinition): this`.
- `models.d.ts`: `new ProviderRegistry()`.
- `runtime.d.ts`: `new OmegaRuntime(options?: OmegaRuntimeOptions)` with `tools?: ToolRegistry`, `providers?: ProviderRegistry`.
- `workflow.d.ts`: `new AgentWorkflowRunner(options?: AgentWorkflowRunnerOptions)` with `runtime`, `agents`,
  `onEvent` ("Awaited for each event") and `journal?: RuntimeJournalOptions | false` ("With none, tool nodes
  re-run on resume"); `run(workflow: AgentWorkflow, input: AgentWorkflowRunInput)`; `resume(workflow:
  AgentWorkflow, input: AgentWorkflowRunInput, options: AgentWorkflowResumeOptions)` with `checkpoint:
  AgentWorkflowCheckpoint`; `AgentWorkflowCheckpoint` has `phase: "after_superstep" | "waiting" | "failed" |
  "finished"`, `superstep`, `completedNodeIds`, `nextNodeIds`, `state: JsonObject`; `AgentWorkflowStreamEvent`
  has `kind`, `workflowRunId`, `checkpoint?`, `step?` and `path?` (`[]` for the runner's own events).

How the crew uses it (`src/remediation.ts`): `input -> validate -> fix -> test -> guard -> final`, each
working step a tool step whose argument is the previous step's whole `content` (`"{{nodes.fix.content}}"`),
so the handoff so far travels in the checkpoint. The saver writes `{workflowRunId, checkpoint}` to
`<stateDir>/<finding>.checkpoint.json` (temp file, fsync, rename) and logs it to `runs/<run_id>.jsonl`.
`resumeRemediation` calls `runner.resume(workflow, { input: checkpoint.state.input }, { checkpoint })`.
The runner is built with `journal: false` on purpose: the in-flight step must re-run on resume (the Fixer
always starts again on a clean branch), and a process-wide journal would refuse to re-run it. So the
`OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` warning the recipe mentions is not printed.

## SonarQube Cloud Web API (the Hunter)

`src/hunter.ts` uses only the two calls below. Quotes were read on 2026-12-20.

Source: https://docs.sonarsource.com/sonarqube-cloud/appendices/web-api, "Authenticating to the Web API":

> To authenticate to the Web API, use the bearer authentication scheme. With this scheme, a SonarQube Cloud token is used:
> […] The token is provided through the `Authorization: Bearer <myToken>` header.

Same page, "Sending an API request" (host) and "Taking into account the API rate limiting":

> | EU | `sonarcloud.io` | `api.sonarcloud.io` |

> Your API calls will fail with a 429 status code when the rate limit has been reached. If this happens, wait a few
> minutes before retrying the operation.

Source: https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiissues/api_issues_search (`GET /api/issues/search`):

> Search for issues. Requires the 'Browse' permission on the specified project(s).

> componentKeys array of strings — Comma-separated list of component keys. Retrieve issues associated to a specific
> list of components (and all its descendants). A component can be a project, directory or file.

> types array of strings deprecated — Comma-separated list of types. Items Enum: "CODE_SMELL" "BUG" "VULNERABILITY"

> resolved string — To match resolved or unresolved issues. Enum: "true" "false" "yes" "no"

> organization string — Organization key

> p integer — 1-based page number. Default: 1

> ps integer, <= 500 — Page size. Must be greater than 0 and less or equal than 500. Default: 50

> severities array of strings deprecated — Comma-separated list of severities. Items Enum: "INFO" "MINOR" "MAJOR" "CRITICAL" "BLOCKER"

> Response […] `{ "paging" : { "pageIndex" : 1 , "pageSize" : 100 , "total" : 1 } , "issues" : [ { … } ] , … }`

Source: https://api-docs.sonarsource.com/content/cloud/v1/openapi/apihotspots/api_hotspots_search (`GET /api/hotspots/search`):

> Search for Security Hotpots.

> projectKey string — Key of the project or application. This parameter is required unless hotspots is provided.

> status string — If 'projectKey' is provided, only Security Hotspots with the specified status are returned.
> Enum: "TO_REVIEW" "REVIEWED"

> p integer — 1-based page number. Default: 1

> ps integer — Page size. Must be greater than 0. Default: 100

> Response […] `{ "paging" : { "pageIndex" : 1 , "pageSize" : 100 , "total" : 3 } , "hotspots" : [ … ] , "components" : [ … ] }`

Field names in the items (`key`, `rule`/`ruleKey`, `type`, `severity`, `component`, `line`, `textRange`, `status`,
`message`, `effort`, `securityCategory`, `vulnerabilityProbability`) are from the documented response examples,
`GET https://sonarcloud.io/api/webservices/response_example?controller=api/issues&action=search` and
`...?controller=api/hotspots&action=search` (endpoint listed at
https://api-docs.sonarsource.com/content/cloud/v1/openapi/apiwebservices/api_webservices_response_example). The issue
example shows `"effort": "2h1min"` and `"textRange": { "startLine": 2, "endLine": 2, … }`; the hotspot example shows
`"vulnerabilityProbability": "LOW"`, `"securityCategory": "others"`, `"status": "TO_REVIEW"` and `"ruleKey"`.

How the Hunter uses them:

* `GET api/issues/search?componentKeys=<key>&types=VULNERABILITY&resolved=false&ps=500&p=<n>[&organization=<org>]`
* `GET api/hotspots/search?projectKey=<key>&status=TO_REVIEW&ps=100&p=<n>` (no maximum page size is documented, so the
  documented default is used)
* Pages until `paging.total` items have arrived (or a page is empty); a stop at 100 pages is our own guard, not an API limit.
* `types` and `severities` are marked deprecated in the reference but still documented; the hotspots endpoint page is
  marked deprecated too. Both answered on 2026-12-20 (evidence/hunter-live.txt).
* Retries on 429 follow the rate-limit note above (backoff, capped); 5xx and network errors are our own transient
  policy, not a documented API rule.
