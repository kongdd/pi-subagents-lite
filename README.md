# pi-subagents-lite

The main agent plans, delegates, and verifies. The built-in roles are `leader`, `scout`, `worker`, and `reviewer`. User definitions in `~/.pi/agent/agents` (or `$PI_CODING_AGENT_DIR/agents`) override defaults with the same name. Descriptions refresh at session start; existing user files are never modified.

When the `subagent` tool is active, the extension adds a rule to Pi’s default system prompt: delegate simple tasks to `worker` and complex tasks to `leader` with an explicit `team`. The main agent verifies the results and honors requests not to delegate. No `AGENTS.md` changes are needed.

Use `/subagents on|off` to enable or disable subagent tools and their prompt rules; the default `local` scope writes `<cwd>/.pi/subagents.json`, and `/subagents global on|off` writes the user-wide default in `~/.pi/agent/subagents.json` (or `$PI_CODING_AGENT_DIR/subagents.json`). Local overrides global; both default to enabled. The Pi footer status shows `subagents on` or `subagents off`; Herdr-GitUI shows the same state in its Legion bar. Existing tasks are not stopped; use `/tasks` to view or steer them and `/killagents` to cancel them. Resuming a task requires subagents enabled. Herdr-GitUI hides Swarm creation while delegation is off and preserves the draft. The SDK also rejects stale draft requests.

### SDK teams

For the current implementation and acceptance tests, see the [Swarm implementation plan](PLAN.md).

Use `leader` to split work among subagents, verify their results, and return one answer. It can inspect files but delegates edits and test runs. Like any manager, it can only delegate to members assigned via `team` on a new SDK task (also valid on each `tasks` item or `chain` step). The roster grants permission; it does not launch anyone until the manager calls its local `subagent` tool.

```json
{
  "agent": "leader",
  "task": "Delegate the analysis to hydro. Have hydro ask units to verify the units, then send the analysis to review.",
  "team": [
    { "agent": "worker", "name": "hydro" },
    { "agent": "scout", "name": "units", "parent": "hydro" },
    { "agent": "reviewer", "name": "review" }
  ]
}
```

- Names are local to this task. `name` defaults to the role and `parent` to the leader. Give repeated roles distinct names. The entire roster (1–32 members) is checked for missing roles, duplicate names, cycles and project approval before starting.
- Only a manager can call an idle direct report; a finished member may be assigned again. Calls are synchronous by default. For independent work, `subagent({agent: "member-name", task: "...", background: true})` returns `{taskId}`; `subagent({wait: taskId})` blocks once to retrieve it. Retrieve every background delivery before finishing: uncollected deliveries fail the manager's completion. A busy member is rejected immediately. A role with an explicit tool list must allow `subagent` to manage others. Each call starts a fresh child context; related rework may receive a bounded prior delivery, but independent review does not. A completed delivery is not an acceptance decision. Only the reply goes back to the caller; there are no team resume handles or implicit delegation rights on resume.
- Within a session a continued member keeps its stable identity, while every dispatch receives a separate task ID and number. Earlier tasks remain readable, but cannot control the new task. Names and cross-session pool checkpoints do not establish identity.
- Managers hold their session slots while waiting. A batch's `concurrency` limits its top-level tasks only; delegated members use spare session slots, so a full batch does not block explicit teams while `maxConcurrency` has room. At the session ceiling, delegation immediately reports an error instead of queuing behind its caller.
- `/tasks` shows `#child ← #parent`. `subagent_status` exposes the leader's `taskId` and a flat list of `delegations` with `id`, `parentId`, name, role and status. IDs are assigned at runtime, never inferred from names.

### Dynamic SDK membership

The `team` roster authorizes roles; it does not pre-create a fixed staff. Template delegations and `request(role)` reuse a compatible idle member from the shared pool first, preferring matching task references and verified work; a new member is created only when none is free. A reused template seat takes the template's local name while keeping its member identity, verified summaries and module references; private history and checkpoints are cleared. A manager uses `subagent({action: "list", role?, task?})`, `{action: "request", role}` to reuse or create, or `{action: "request", memberId}` to claim. Dispatch with `{memberId, task, context: "resume" | "summary" | "fresh", background?}`; retrieve background work with `{wait: taskId}`, verify with `{action: "verify", memberId, taskId: latestTaskId, summary}`, and release with `{action: "release", memberId}`.

The master uses `subagent_members({})` or `{memberId, expectedManagerId, managerId}` to compare and transfer idle members; manager IDs are task IDs and the shared pool is `null`. Managers with reports cannot transfer. Old deliveries remain read-only. A verified summary is not a same-team checkpoint: cross-team moves clear private task history and checkpoints, while bounded module references and verified summaries remain. Independent review and `fresh` do not inherit history; unknown acceptance is not a score. An explicit `summary` dispatch requires at least one file shared with the verified delivery source; missing or conflicting references are rejected. Independent review uses `fresh`. The published `gitui.children.members` supplements the task list with actual pool members, including those without a visible task, up to 128 members; `membersTruncated` marks an incomplete roster. Seats remain stable within the session, and members without a task have no task actions. A real publisher-to-GitUI roster test covers transfer, assignment, release and truncation. Automated tests do not establish GUI, real-model, or active-team process-restart recovery.

### Live discussions

Ask Pi to convene a panel, for example: “召集四位水文学家和一位主持人，讨论今年这场洪水的预报偏差。” Pi chooses complementary perspectives and calls `subagent` once. String roles are shorthand; named roles can set independent profiles:

```json
{
  "discussion": {
    "topic": "这场洪水的预报为何偏离实测？分别分析洪峰流量、峰现时间和洪量。没有实测资料时只列待验证的假设。",
    "participants": [
      "降雨预报与雷达估雨专家",
      { "name": "李雨", "role": "土壤湿度与产流专家", "avatar": "soil", "instructions": "先给出可证伪的产流假设" },
      { "name": "陈河", "role": "河道汇流与水动力专家", "avatar": "river", "model": "", "thinkingLevel": "high" },
      "水库调度与水文观测专家"
    ],
    "rounds": 2
  }
}
```

Provide 2–12 roles, **not** the moderator. Each seat has `{name, role, avatar, model, thinkingLevel, systemPrompt, instructions}`. Avatar choices are `chair,rain,soil,river,dam,researcher,analyst,reviewer`; empty `model` or `thinkingLevel` inherits the worker setting. The SDK opens one isolated, tool-free session per seat plus a moderator. No agent files are created. All seats must fit the currently free slots. Supply observations in `topic`; participants cannot fetch data themselves.

The moderator opens each round and refocuses the debate. Each expert speaks once per round (1–5 rounds, default 2). A leading `@N` invites an expert who has not spoken this round; otherwise the next seat takes the floor. Public messages have stable ids and optional references: speakers may use `#id` to quote a message, `@seat` to address a seat, and `[同意]/[质疑]/[回应]/[补充]/[总结]` to declare a kind. A directed speech or a user question to a seat that already spoke queues a bounded interjection (at most two per round); replies remain visible to the whole room. Every speaker sees all new public messages, not other sessions' private histories. The moderator closes with a synthesis, disagreements and verification steps.

The room state is `running`, `paused`, `completed`, `aborted`, or `failed`. The live scene is exposed through the SDK child controls (`room`, `seat`, `avatar`, `discussion`) and the socket commands `room {after?}`, `role {seat,patch}`, `say {text,to?,replyTo?,kind?}`, and `moderate {command}`. `room` returns messages after the given id in pages of 100 with a `more` flag. `role` accepts only the whitelisted profile fields; edits apply to that seat's next speech, while invalid values or unsupported fields return an error. `say` adds a public user message (`from: -1`), optionally directed or quoting another message. `moderate` pauses, resumes, or asks the moderator to finish at the next speech boundary; `finish` produces the moderator summary instead of more rounds. Ended rooms reject writes. Settings last only for the room's lifetime; they are not permanent templates. Messages never execute commands, and controls are bound to one room.

Each moderator speech raises a TUI notification; expert speeches stay in the transcript. Use `/tasks` to find seat numbers and `/tasks N text` to steer a speaker before their next turn. The job summary includes `latest`; `subagent_status` with the job ID and `offset: 0` returns the paginated record including `transcript`. Cancelling a seat ends the whole discussion. Discussion sessions are not resumable, and `maxTurns` does not apply to seats.

### Worker backends

New jobs use `backend: "sdk"` by default, including background work in Herdr. Each child runs in an independent `createAgentSession()` in the parent Node process. Sessions share the model runtime but keep separate messages, tools and cancellation. The parent keeps its usual extensions. The SDK does not automatically load the user's extension set, MCP servers or another subagent dispatcher. A failed SDK call returns an error without launching a CLI worker.

- Omit `backend` for normal use. For example, `{"agent":"scout","task":"Find the parser"}`.
- Use `"native"` for an interactive Pi child terminal in a Herdr TUI background dispatch. To isolate a worker in a separate headless process use `"json"`.
- Omit `backend` on resume. A continuation uses the original backend.

The only concurrency setting is `maxConcurrency` in the user's `subagents.json`. Start Pi normally. Each master reads its ceiling at startup and shares it across foreground and background calls. A project cannot override it. The default and maximum are 128. A malformed file or invalid limit restricts execution to one worker until corrected.

The master decides how many tasks to delegate and how many to run together. An SDK batch accepts up to 128 tasks. Independent tasks use available slots by default. The master can set `concurrency` on a parallel SDK call to run fewer at once, for example when a provider throttles requests. Excess tasks queue. Chains stay sequential. Native and JSON workers share an additional 16-process limit.

The default `user` scope includes built-in and user agents. `both` also includes the nearest project's `.pi/agents`, overriding same-name user and built-in agents; `project` includes only project agents. Project agents are opt-in and require confirmation by default unless Pi trusts their project directory. Without a UI, untrusted project agents are rejected unless `confirmProjectAgents: false` explicitly bypasses confirmation.

Omit `tools` in agent frontmatter to inherit Pi defaults. Use `tools: []` to disable tools, or specify tool names as a list or comma-separated string. Invalid values fail dispatch for that agent only.

All roles run without a turn limit by default. Set `maxTurns` in role frontmatter to a positive integer for a hard turn budget on SDK and JSON workers. For both backends, five consecutive identical tool-call batches alert the master once per streak without stopping the worker. One turn is one model response plus its tool calls. A final answer on the last turn is completed. If more work remains at the limit, the SDK session continues once with a new turn budget. A JSON worker needs a saved session for this continuation. If the continuation also reaches the limit or cannot start, the result is `partial`; use `resume` to continue if available. When a chain stops, unstarted steps are marked `skipped`; the same applies to work canceled before launch. `aborted` means an already started worker was interrupted. This is a turn limit, not a token or wall-time limit.

Ordinary SDK `worker` and `scout` dispatches automatically look for a matching checkpoint when `reuse` is omitted. Set `reuse: false` to force a fresh session. Teams, discussions, and recognized independent reviews are excluded from default matching.

For explicit automatic matching, pass `{ "agent": "worker", "task": "Verify src/menu.js", "reuse": "auto" }`: the most shared file paths and code symbols win, newest checkpoint first on ties. No overlap starts fresh. This restores full history; set `reuse: false` for independent review.

For a related SDK follow-up with an explicit shortlist, use `{ "agent": "worker", "task": "Verify the fix", "reuse": ["<preferred resumeId>", "<alternative resumeId>"] }`. List only approved histories of the same work, best verified quality first. Completion alone is not acceptance. Among unused completed ordinary SDK checkpoints matching the directory and agent configuration, the task sharing the most distinct filenames and camelCase or snake_case symbols wins. List order breaks ties, including zero matches. The winner supplies the full history (`reusedFrom`); otherwise a fresh worker starts. Set `reuse` per parallel task or chain step. Set `reuse: false` for new work that must not inherit history. Use `resume` when a fresh worker would be wrong.

To continue a completed or partial **SDK or JSON child**, pass `{ "resume": "<resumeId>", "task": "Verify the proposed change", "background": true }` to `subagent`. Foreground results include the ID; for background work inspect the job or subtask with `subagent_status`. The job ID is not a resume ID. Each continuation starts from the saved Pi transcript (including tool results), retains the original role, working directory and model, and receives a fresh turn budget. It does not automatically restart a stopped chain. Where persistent storage is available, unused completed ordinary SDK checkpoints are archived to private SQLite storage after 15 minutes idle. Another parent session in the same scope can claim an archived checkpoint once. Running tasks marked Dead and canceled tasks are not archived. Job and task IDs remain session-local. At most 128 resident checkpoints / 16 MiB are retained; results report `resumeUnavailable: "too_large"` for oversized transcripts and `"expired"` after checkpoint eviction, rather than offering a stale ID. A frozen result page referencing an evicted checkpoint must be restarted at offset zero. JSON worker session files live in private temporary directories and are removed on normal exit.

### Control individual SDK tasks

Use `subagent_model({})` for active task numbers and states. Numbers belong to the current master session; they are not job IDs or zero-based result indices. Restart Pi after upgrading the extension.

| Master tool | Behavior |
| --- | --- |
| `subagent_cancel({target: "2 5"})` | Validate the whole selection, then cancel these ordinary SDK tasks and their descendants. Includes queued work. |
| `subagent_steer({target: 2, text})` | Queue an instruction without interrupting a running tool. |
| `subagent_interrupt({target: 2, text})` | Ask the current run to stop, wait for tools to exit, then redirect the same session. Undelivered earlier notes are discarded; existing effects are not rolled back. |
| `subagent_pause({target: 2})` | Request a pause. Only `paused`, not `pausing`, confirms the safe boundary. The session keeps its slot; the watchdog excludes paused time. |
| `subagent_continue({target: 2})` | Resume in place or withdraw a pending pause. This is not checkpoint resume. |
| `subagent_sendMessage({target: 2, text, requestId})` | Send data, not an instruction. Repeat with the same request ID and arguments to check delivery without requeuing. |

Interrupt, pause and continue apply to active SDK leaves only, not managers, discussion seats or quota waits. Cancellation wins over interruption. An interrupt in progress rejects a second one; check the task state before retrying a lost request. GitUI exposes these controls through the SDK task socket.

A team member may use `subagent_sendMessage` with a direct manager, report or sibling's name or task ID. Separate parallel jobs are never peers. Background workers can address `@master` for help. A role with an explicit tool list must allow `subagent_sendMessage` to send. The runtime supplies the sender ID; `replyTo` must refer to an incoming message from the recipient. Data is delivered asynchronously at a turn boundary, marked as untrusted, never as user instructions. A receipt reports queued, delivered, missed, expired, or forwarded to the master, not whether work was done. Queued mail expires in 120 seconds. Limit: 8 KiB per message; 64 notes or 64 KiB per task inbox including instructions.

### Switch active SDK workers

Use the master tool `subagent_model({})` to list task numbers, current and queued models. For example, `subagent_changeModel({target: "old/model", model: "backup/model"})` switches only tasks using the depleted model. The old `subagent_model({target, model})` form remains supported. The following commands run directly in the master Pi without calling its model:

```text
/taskmodel                              List eligible tasks and model state.
/taskmodel old/model backup/model       Select by exact current provider/model.
/taskmodel 2 5 backup/model             Select by task numbers, including nested workers.
/taskmodel all backup/model             Select all active and queued SDK workers.
```

Replace the examples with exact registered model references. Credentials are checked before queuing; a successful request is not a quota guarantee. The next provider request uses the new model in the same session. In-flight generations and tools finish normally; a task that finishes without another request does not restart. A checkpoint created after the switch retains the new model. A switch does not change the master, role defaults, future dispatches, discussion seats, Native or JSON workers. Only select authorized providers: the new provider receives the task context, including previous tool results.

On a recognized quota error a background SDK worker holds its slot for up to 120 seconds and notifies the master. Changing its model continues the same task; timeout reports the error, and cancellation releases the slot. A transient 429 alone does not trigger this pause. No provider is selected automatically. Start a fresh Pi session when upgrading from a dispatcher that does not support live switching.

### Role defaults

See the [model commands cheat sheet](docs/model-cheat-sheet.md) for AI tool calls and their TUI equivalents.

Use `/subagents` to select a role, then its model and thinking level. Finish or cancel each edit to return to the role list. Press Esc there to save all completed edits and exit. The default `local` scope saves to `<cwd>/.pi/subagents.json`; `/subagents global` edits user defaults. Local overrides global. Reset removes only the selected override. Changes apply to new tasks. Subagent enabling uses the same scopes: `/subagents on|off` (default local) and `/subagents global on|off`; the stored field is `enabled`.

Set per-agent models and thinking levels in `~/.pi/agent/subagents.json` (or `$PI_CODING_AGENT_DIR/subagents.json`):

```json
{
  "enabled": true,
  "maxConcurrency": 128,
  "models": { "scout": "provider/model-id" },
  "thinkingLevels": { "scout": "low", "worker": "medium", "reviewer": "high" }
}
```

Without a thinking override, roles inheriting the main model also inherit its thinking level. Roles with their own model use its `:level` suffix or Pi defaults. An explicit thinking level takes precedence over the suffix.

The central setting overrides the chosen agent's frontmatter model; otherwise its frontmatter model applies, then the main session model is inherited. Built-in defaults specify no model. Missing or malformed configuration is ignored; an unrecognized model name is passed to Pi and may cause the agent run to fail.

TUI and RPC dispatch single, parallel, chain, and resumed jobs in the background by default. After any required confirmation, the master receives a job ID immediately and stays available. Set `background: false` to wait. Background dispatch requires a UI-capable session: TUI and RPC support it, while print and JSON modes reject it; use foreground execution there. Each background child reports its conclusion or failure reason immediately, without waiting for siblings or its manager. Reports in the same event-loop turn are combined. An idle master is woken; a busy master receives the report as steering at the next safe boundary. Jobs are session-local: switching sessions or shutting down requests cancellation and clears the list, including in RPC mode.

Background SDK workers report five minutes without model or tool progress. Queued tasks, quota waits, active delegation and discussion seats are excluded. A replayable task gets one fresh session after the old session exits, within the same slot and task number. A second stall stops the retry. After a potentially mutating tool (including bash), steering, or delegation, the master must check the task before intervening; the watchdog only alerts. Cancellation prevents replacement.

Start a fresh Pi process to pick up a new concurrency ceiling or upgrade a dispatcher with retained jobs. Reloading preserves those jobs and their previous scheduler.

Pi's `/reload` keeps running and queued background workers in the same process and session. Job IDs, checkpoints, task numbers, history and open status snapshots still work after reload. Pending completion notices and instruction receipts are delivered by the new extension instance. Pi requires the main agent to be idle to reload. If the extension does not reattach within 30 seconds, remaining work is canceled and its state is discarded. A process restart does not restart running work. Same-session SQLite retains bounded terminal task summaries separately from the latest reusable member checkpoint, not a full snapshot of every conversation. Older task rows are read-only; only an available current checkpoint can be continued. Reload retains the live runtime and is not equivalent to restart. P0 integration coverage uses an offline fauxProvider with the real SDK, GitUI modules and socket, including hot reload and two independent processes; it is not a manual GUI test or a live-model integration test. Continued foreground tasks retain bounded delivery summaries, while ordinary foreground tasks remain hidden until continued. Claimed checkpoints remain available for retry after failure or cancellation, but cannot be replayed after success; approval rejection and exceptions do not consume them. The latest full runs passed 344 SDK tests and 226 GitUI tests. `bun run typecheck` checks the project TypeScript files in strict mode with the locked toolchain.

`/tasks` operates directly in the UI; it does not call the main model.

```text
/tasks                             List numbered children, status, last action and elapsed time.
/tasks 2                           Show #2's turns and context usage or token counts.
/tasks 2 Keep the API unchanged.   Steer #2 or give its idle native worker a new task.
/killagents                        Preview running and queued SDK tasks. No cancellation.
/killagents 2 5                    Confirm cancellation of SDK tasks #2 and #5.
/killagents all                    Confirm cancellation of all currently active SDK tasks.
```

`/killagents` uses the same cancellation requests as Herdr, not process signals. An invalid or inactive number rejects the entire selection. Tasks started as new entries during confirmation are not selected. Canceling a manager includes descendants, canceling a discussion seat ends the room, and stopping a chain skips dependent steps. Native and JSON workers, finished results and checkpoints are left alone.

Numbers identify individual children, including parallel tasks and chain steps. They are not reused within a session. The list includes active foreground tasks, idle native workers after a foreground resume, and retained background jobs; usage covers completed model responses in this run. SDK and JSON instructions are delivered in submission order at the next turn boundary, without undoing current tools. The UI distinguishes queued, delivered, and ended before delivery. Undelivered JSON instructions carry over to the automatic replacement; each run accepts up to 64 notes / 64 KiB. Native steering uses Pi's steer queue: the UI confirms transmission, not delivery. For the latest task of an idle native worker, `/tasks N text` starts a new numbered job in the same terminal. Use `/tasks N text` to continue a completed SDK task from a retained checkpoint. Finished JSON tasks require `resume`.

Use `subagent_status` with `{}` to list jobs, `{ "id": "..." }` to inspect progress and results, or `{ "id": "...", "cancel": true }` to request cancellation. The default list shows up to 16 active jobs (newest dispatch first), then the 5 most recent completions. Use `offset: 0` for the full history. Look up a group by ID for per-child progress; request full results explicitly with `offset: 0`. To page one subtask, pass `{ "id": "...", "taskIndex": 0, "offset": 0 }`, where `taskIndex` is the zero-based position in `results`. Concatenate each response's `chunk`, passing its `snapshot` token and `nextOffset` until null, then parse the concatenated string as JSON. The snapshot freezes the selected status even while jobs change. Only the selected subtask is serialized. Omit `taskIndex` to page the entire job, or omit both `id` and `taskIndex` to page the job list. Offsets are UTF-8 byte positions. Clearing a job expires its job and subtask snapshots; list snapshots are unaffected. Single-page responses are not retained. After the final page, only that page is retained for retry; earlier offsets are no longer available. Snapshots expire when the session ends, not on `/reload`. The cache evicts the oldest snapshots to stay within 32 entries and 8 MiB total. Restart an expired snapshot at `offset: 0`. A single snapshot over 8 MiB is rejected; request a narrower scope or a summary.

Use `{ "id": "...", "clear": true }` to remove one finished job, or `{ "clear": true }` to remove all finished jobs; running jobs are never removed. `clear` and `cancel` cannot be combined with pagination or subtask selection. Finished job history is bounded to 128 jobs and 16 MiB of serialized details and output. Completion notices identify automatically evicted results; an oversized result is not retained. Running jobs are never evicted. Clearing or evicting jobs releases in-memory results, not checkpoints already persisted for the Pi session. Automatic eviction leaves a saved SDK member available in `/tasks`; its conversation is read only when requested. Each JSON worker retains the first 64 KiB of stderr with a truncation notice. Malformed JSON events or a successful exit without an assistant message fail that worker, not its siblings. The session queue also survives reload.

### Native Pi workers in Herdr

A background dispatch with `backend: "native"` in a Herdr Pi TUI launches a separate Pi terminal per child. Native workers do not accept a hard turn budget. A resume uses the original transport. The master waits for the worker handshake before sending the task, and never resends it after a disconnect. Reconnect can restore progress or return the saved result; if the worker does not confirm within five seconds, the job stops tracking it and leaves the terminal alone. Cancellation is a request, not an automatic kill. A failed handshake, missing result, or ownership mismatch can leave a terminal for manual inspection.

Finishing a job leaves its worker idle. Use `/tasks N text` or pass the completion notice's `resumeId` as `{ "resume": "<id>", "task": "..." }` to run another task with the same role, directory and delegated history. Unlike a JSON checkpoint, this ID identifies a live session, not a snapshot. Only one task runs there at a time. Clearing a job does not kill its worker. Close unwanted workers from the Herdr sidebar. Closing a GitUI attachment tab just detaches the viewer.

Typing in the child takes it over and aborts any delegated task. Use `/release` when idle to allow delegation again. The next task starts a fresh context so manual conversation stays private. The master forgets a worker on exit or after five seconds disconnected. Native Pi sessions are not deleted; use Pi's session picker in the child's working directory. The bridge returns turn counts, cost, optional context usage and result text (bounded by a 64 KiB frame), not a transcript. Each worker caches the last 16 receipts and rejects older numbered requests without executing them again.

### SDK tasks in Herdr-GitUI

The sidebar lists SDK tasks under the master. Click a task to inspect its status and latest answer, refresh, copy its `/tasks N` command or confirm cancellation. Cancellation stops the selected task and its descendants, not its manager or siblings. Cancelling a discussion seat ends the room. Native rows retain terminal attachment. The SDK controller uses a private per-session Unix socket. The controller CLI and Node must be available on the machine that owns the terminal. In a remote workspace install the same package at `~/.pi/agent/apps/pi-subagents-lite` on that machine.

The SDK control socket's `status` response includes the effective model, the latest 256 tool calls (name, turn and outcome only), and 48 public chat previews (up to 3 KiB each). It does not return thinking blocks, tool inputs or tool results. Use `steer` with `{"text":"..."}` (up to 8 KiB) only when `canSteer` is true. The reply acknowledges queuing; subsequent snapshots report `queued`, `delivered` or `missed` on the instruction. Current actions are not interrupted. A timeout is not proof of rejection: check the chat before retrying.

Only a Herdr TUI master publishes `gitui.children`, a coalesced JSON label on its terminal:

```json
{"session":"<hex>","children":[{"n":2,"agent":"scout","status":"running","task":"Find files","action":"Running","turns":1,"elapsed":"3s","terminal":"t42","contextPercent":42}]}
```

The label carries up to 128 SDK entries with `backend: "sdk"` and a per-task `id`, plus up to 32 other rows. Delegated tasks also have a `parentId` and a display name (`member`) in the same session. Running and queued tasks take priority over recent outcomes. Only the master publishes labels. Only the latest job of each live native worker has `terminal`. `contextPercent` is optional. Retained results remain available via `/tasks` and `subagent_status`. The `terminal` field opens the actual Herdr child. Use the job ID and zero-based `taskIndex`, not the status address `terminal:t42`, with `subagent_status`. The label exposes short task/action previews, not transcripts or tool arguments. It is cleared when no rows remain or on master shutdown, and briefly unpublished during `/reload`.

Install with `pi install <package-path>`. Disable any separately installed subagent extension before loading this package. For the default legacy entry, add `"-extensions/subagent/index.ts"` to the `extensions` array in `~/.pi/agent/settings.json`. Settings are deliberately ignored by the outer Git repository, so configure them locally.

Run tests from this package directory with `bun install && bun test`; installation provides the peer dependencies needed by the tests. Tests are grouped under `test/{dispatch,control,team,members,reorg,runtime}` with shared fixtures in `test/support`.

For an offline before/after size comparison of the tool schemas, dispatch, status, and completion, run `bun measurement/measure.ts` (token estimates, not provider usage).

`src/index.ts` and `src/agents/agents.ts` are adapted from the subagent example in [pi coding-agent 1.7.0](https://github.com/earendil-works/pi/tree/v1.7.0/packages/coding-agent/examples/extensions/subagent), under the MIT license in `LICENSE`.


P2 reorganization is decided by the master at phase end or on request, not by a fixed score, headcount or idle threshold. Leaders retain or release members as needed; `end` returns them to the pool. Use `subagent_members({action:'preview'})` followed by `{action:'archive'|'recall',previewId,memberIds}`; confirmation rechecks each identity and reports kept, archived, skipped and recalled counts. GitUI exposes the same workflow for the commander and members. Incomplete or truncated snapshots cannot be confirmed; old snapshots retain local hiding only. A session started before this feature was available must use a fresh Pi runtime. Foreground checkpoint migration and archival commit together; a failed commit leaves the original checkpoint available for retry.
