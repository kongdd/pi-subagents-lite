#set document(title: "AI 军团｜子任务调度、成员通信与用户干预")
#let ink = rgb("163641")
#let teal = rgb("006d68")
#let muted = rgb("4a626e")
#let rule = rgb("ccdbdf")
#let tint = rgb("edf6f5")
#let ochre = rgb("925000")
#set page(
  paper: "a4", margin: (x: 20mm, top: 22mm, bottom: 21mm),
  header: [
    #set text(size: 9pt, fill: muted)
    #text(fill: teal, weight: "bold", tracking: 0.7pt)[AI LEGION]
    #h(5pt) AI 军团 #h(1fr) 子任务调度、成员通信与用户干预　/　技术审阅稿
    #v(4pt)
    #line(length: 100%, stroke: 0.5pt + rule)
  ],
  footer: [
    #set text(size: 9pt, fill: muted)
    #line(length: 100%, stroke: 0.5pt + rule)
    #v(3pt)
    Herdr-GitUI　×　pi-subagents-lite #h(1fr) #context counter(page).display("1 / 1", both: true)
  ],
)
#set text(lang: "zh", font: ("Helvetica Neue", "PingFang SC"), size: 11pt, fill: ink)
#set par(leading: 0.73em, spacing: 1em, justify: true)
#set table(stroke: (x: none, y: 0.5pt + rule), align: left + horizon, inset: (x: 6pt, y: 8pt))
#show raw: set text(font: ("Menlo", "PingFang SC"), size: 9.1pt)
#show heading.where(level: 1): set text(size: 20pt)
#show heading.where(level: 2): set text(size: 13.5pt, fill: teal)
#show heading: set block(above: 17pt, below: 9pt)
#let head(..cells) = table.header(..cells.pos().map(c => table.cell(fill: tint, strong(c))))
#let note(body) = text(size: 9.2pt, fill: muted, body)
#let lead(body) = block(width: 100%, fill: tint, inset: 11pt, radius: 4pt, stroke: (left: 2pt + teal), body)
#let planned(body) = text(fill: ochre, weight: "bold", body)

= 子任务管理：已实现什么，还缺什么
#lead[
  *主 Pi 可以派工、干预和接收求助。* 普通 SDK 叶子任务可打断或暂停；同一编队内可定向传递信息。普通 SDK worker、scout 默认自动匹配；检查点空闲 15 分钟后脱水并按需恢复。
]

== 现有基础与缺口　#note[按函数和命令查阅，见第 5 页。]
#table(
  columns: (18%, 40%, 42%),
  head[模块][当前可用][尚缺能力],
  [*派工与并发*], [单项、并行、串行、临时编队。同一主 Pi 下的批次共享并发上限，超额排队。], [跨项目的常驻编制；任务依赖、写入冲突、费用和时限的统一检查。],
  [*成员协作*], [直属委派、同组定向通信、向主 Pi 求助。各成员独立回报结果。], [跨任务交接、责任移交和跨会话回执。详见第 2 页。],
  [*讨论室*], [主持人与专家公开发言、点名、引用、质疑。可暂停、恢复、请求总结。], [将讨论结论转成须经批准的执行任务，并追踪成果。当前席位没有工具。],
  [*用户干预*], [追加、打断、暂停、继续、取消、换模和额度耗尽后续跑。], [打断请求跨连接去重、实机响应时间与远端验收。详见第 3、4 页。],
  [*会话复用*], [SDK 结束即释放会话；复用时在新会话中载入旧对话。可复用检查点空闲 15 分钟后存入 SQLite。], [真实 Pi 重启后的端到端验证。详见第 6 页。],
  [*任务信息*], [角色模板、临时成员名、任务树、上下文用量和最近回复。], [长期履历和验收评分不在本轮范围。],
  [*交付与恢复*], [同一主会话可在扩展重载后继续跟踪任务。GitUI 可定位所属机器上的 SDK 任务。], [重启后恢复项目记录、远端重发去重、成果版本验收和跨任务授权。],
)

== 现有会话能保留多久？
SDK 子任务与主 Pi 共享进程，结束后释放会话。任务号仅在当前主会话有效；可复用的检查点若已写入 SQLite，可在同一项目的新主会话中按需读取。用 `subagent_status` 清除后台作业会一并删除关联检查点。

== 建设顺序
*先验证干预边界。* 对同一主会话的两项任务分别测试打断与暂停。确认只控制目标任务，等待旧操作结束，不重复写入。再验证远端断线和重连。

*再验证检查点恢复。* 核对默认匹配、强制新开、空闲脱水和跨会话恢复；确认不同项目与角色不会误用上下文。长期履历和验收评分不在本轮。

#note[范围：两端本地工作区，含未提交改动。离线测试不代替图形界面和远端时延的实机验收。]

#pagebreak()
= 成员通信：谁能把什么发给谁
#lead[
  *通信按编队关系授权。* 直属上下级和同一负责人的成员可以定向发信。普通并行任务即使属于同一批次，也不能直接互发消息。
]

== 今天可用的四条路径
#table(
  columns: (24%, 37%, 39%),
  head[路径][能传递什么][不能据此推断什么],
  [*负责人 ⇄ 直属成员* #linebreak() `team`], [负责人按名派工，每名直属成员只能调用一次。成员可另发消息。], [不能越级派工或查看对方的完整历史。回报主 Pi 不等于全队广播。],
  [*上一步 → 下一步* #linebreak() `chain`], [下一步可用 `{previous}` 引入上一步输出。前序失败或未完成时，后续步骤跳过。], [这是顺序传值，不是实时消息，也没有自动核验成果版本。],
  [*并行成员 → 主 Pi* #linebreak() `tasks`], [后台成员逐项回报。空闲时唤醒主 Pi，忙时在安全点接收。], [仅同批派工不授予通信权限，不共享会话。],
  [*发言者 → 全室* #linebreak() `discussion`], [主持人和 2–12 位专家按序交流。`@2` 指定回应者，`#7` 引用第 7 条公开发言。], [点名不是私聊。发言不触发工具，不把其他席位的私有历史交给发言者。],
)

== 任务内定向问答：`subagent_sendMessage`
*例：* 两名成员同属一位负责人。甲用 `target: "乙"` 询问单位，乙按来信的 `from` 回复，用 `replyTo` 引用原消息的 `id`。只发证据，不传完整会话。

#table(
  columns: (20%, 1fr),
  [*寻址与权限*], [主模型按任务号发送。编队内按成员名或任务 ID 发送；后台成员可向 `@master` 求助。角色显式列出工具时，须允许该工具。],
  [*投递与回执*], [同一 `requestId` 和原参数可查回执，不重复投递。区分排队、送达、错过和过期；转交主 Pi 只表示已转发。],
  [*防止互等*], [异步投递，不等答复。消息最长 8 KiB，排队上限 120 秒。成员消息是资料，不是用户指令，不得据此自动执行。],
)

*实现位置：* `task-mail.ts` 核验收发关系，`sdk-worker.ts` 在轮次边界独立标记来源。接收者退出后不自动唤醒。

*验收：* A 问 B，B 引用原问题答复，C 不可见。重复发送不重复入队；B 已退出时明确回报失败，不自动唤醒；同名的另一组成员不得收到消息。

#note[核对入口：Pi 端 `src/team.ts`、`src/discussion.ts`、`src/view/child-notifications.ts`；GitUI 端 `mods/gitui/views/legion.js`、`mods/gitui/discussion/discussion.js`。]

#pagebreak()
= 用户干预：现在怎样改方向或停下来
#lead[
  *先判断是否允许当前操作完成。* 可以等就追加指令；需立即纠偏就打断本轮；稍后再做就暂停；不再需要就取消。任何操作都不撤销已有写入。
]

== 追加指令：只给目标成员，不必等主模型转述
*GitUI*　打开 SDK 成员的「实时对话」。Enter 追加指令；「打断并发送」优先切换计划。暂停和继续见页底。关闭详情不停止任务。

*Pi 命令行*　在所属主 Pi 用 `/tasks` 查编号。编号仅在当前主会话内有效。

#table(
  columns: (43%, 1fr),
  head[可直接使用的命令][效果及边界],
  [`/tasks 3`], [查看第 3 项的状态、轮次及上下文或用量。],
  [`/tasks 3 只检查单位，不再写文件`], [运行中：排到下一轮。等待中：尚不能接收。已结束：有可用 SDK 检查点时会启动续接任务。],
  [`/killagents`], [列出当前主会话可取消的 SDK 任务，不执行取消。],
  [`/killagents 3 5`], [确认后请求取消指定项。提交时任一编号无效或已结束，整组不执行。],
  [`/killagents all`], [按本次请求选定活跃 SDK 任务，含排队项。保留历史，不终止主 Pi 或其他后端。],
)

*勿混用编号。* `/killagents` 按任务号取消，`subagent_status` 按作业 ID 取消整组。

== 套餐额度耗尽，怎样保留进度？
后台 SDK 任务识别到额度耗尽时最多等 120 秒，不自动换模。先选仍有可用额度、获准接收任务上下文的模型，再用 `/taskmodel 2 5 provider/model` 或 `subagent_changeModel` 指定。登记和凭据校验不代表有额度；下次请求在原会话换模。

== 看到「已排队」后还要等什么？
*已排队* 表示指令进入收件箱。普通 SDK 在本轮生成和工具调用结束后取信；*已送达* 表示指令已进入会话，不等于模型已遵从。若任务先结束，则显示 *未送达*。请用下一条回复或工具记录核对行为。

GitUI 每 2.5 秒刷新状态，发送不等刷新。JSON 按轮次交付；Native 只确认已发送。

== 现在必须停：先核对影响范围
- *普通任务*：在详情点「取消任务」并确认。取消负责人会连带下属，停止串行步骤会影响后续步骤。等任务结束，再核查已写文件和外部操作，必要时另派新任务。
- *讨论室*：公开发言可点名；只想提示某席位时用 `/tasks N 指令`，等其下次发言。暂停和总结在发言边界生效。取消任一席位会结束整场讨论。

#note[核对入口：Pi 端 `src/view/tasks-view.ts`、`src/sdk/sdk-worker.ts`；GitUI 端 `mods/gitui/tasks/sdk-task.js`、`mods/gitui/discussion/discussion-client.js`。]

#pagebreak()
= 紧急干预：先打断，再按新指令继续
#lead[
  *普通 SDK 叶子任务支持打断、暂停和继续。* 负责人、讨论席位和等待额度的任务不开放这三项操作。旧版主会话须重开。
]

== 四种操作不能混用
#table(
  columns: (24%, 35%, 41%),
  head[用户意图][本轮怎么办][随后怎么办],
  [*追加*　`steer`], [不打断本轮生成和工具。], [排到下一轮，送达不表示已遵从。],
  [*打断*　`interrupt`], [立即请求中止本轮，等待旧工具退出。], [同一会话优先处理新指令。先前未送达的追加指令和消息作废。],
  [*暂停*　`pause`], [到安全边界才暂停。], [`continue` 接续原会话；暂停保留名额，不计入无进展时间。],
  [*取消*　`cancel`], [结束目标任务及下属。], [释放资源，不自动续跑。],
)

== 只中断一轮，不终止整个任务
*1　核对目标。* 两端共用核心入口。GitUI 校验机器、主会话与任务 ID。打断过程中拒绝重复请求；不支持的操作直接报错。

*2　停止旧工作。* 中止的是当前轮，不是任务本身。若工具拒绝停止，保持 `interrupting`，不并发启动新的写入者。已经产生的外部效果须另行核查。

*3　切入新指令。* 等旧轮退出后，在原会话送入新指令。任务取消优先。`pausing` 仍在等安全点，`paused` 才表示已暂停。

*两端接口。* `task-flow.ts` 管理单轮状态。主模型工具与 GitUI 共用 `tasks-view.ts`。超时先查状态，不自动重发打断。

== 验收：把响应速度和操作安全分开测
#table(
  columns: (25%, 1fr),
  [*长时间生成*], [用可控的阻塞模型验证：不等待自然结束就收到中止信号，新指令只进入一次。记录从点击到核心接收、发出中止、旧轮退出、新指令送达的分段耗时。],
  [*长工具与写入*], [工具 A 正在写文件，B 尚未开始。拒绝停止的 A 必须显示等待；B 不启动。确认 A 退出后再继续，原写入不重复，其他成员照常运行。],
  [*竞态与失联*], [测试重复点击、目标刚结束、取消与打断并发。跨连接去重及远端时延仍须实机验证。]
)

#note[建议指标（非实测）：本机核心收到请求至发出中止信号，P95 不超过 100 毫秒。远端传输、工具退出、下一轮首字分别统计，不承诺工具能在固定时限内停止。]

#pagebreak()
= 子代理管理函数与命令速查

#lead[*主模型工具共十个。* 先用 `subagent_model({})` 查询活跃 SDK 任务号。按任务号干预用 `target`，批量取消可用 `"2 5"`。斜杠命令由用户输入。]

#let done = text(fill: teal, weight: "bold")[已完成]
#let missing = strong[未实现]
#set text(size: 10pt)
#set par(leading: 0.55em, justify: false)
#show raw: set text(size: 8.4pt)
#set table(inset: (x: 4pt, y: 4pt))
#table(
  columns: (18%, 31%, 14%, 1fr),
  head([管理操作], [主模型工具或参数], [状态], [用户入口与适用范围]),
  [单项、批量派工], [`subagent`：`agent` / `tasks`], done, [可设并发数，超出空闲名额时排队。],
  [串行交接], [`subagent`：`chain`], done, [用 `{previous}` 传入上一步输出。],
  [临时编队], [`subagent`：`team`], done, [负责人对每名直属成员可派工一次。],
  [组织讨论], [`subagent`：`discussion`], done, [GitUI 可暂停、恢复、要求总结。讨论席位不能执行工具。],
  [查进度和结果], [`subagent_status` #linebreak() `id`、`taskIndex`、`offset`], done, [`/tasks` 列任务，`/tasks N` 查详情。GitUI 可看最近回复和工具记录。],
  [取消后台作业], [`subagent_status` #linebreak() `id`、`cancel: true`], done, [取消整个作业，可能涉及多个同级任务。],
  [清理结束记录], [`subagent_status` #linebreak() `clear: true`，可指定 `id`], done, [不清理运行中作业。清理时同时移除关联检查点。],
  [续接已结束任务], [`subagent`：`resume`、`task`], done, [需有效恢复凭据。SDK 也可用 `/tasks N 新任务`。],
  [批量换模], [`subagent_changeModel` #linebreak() `target`、`model`], done, [`/taskmodel` 按编号、原模型或全部选择。普通 SDK 任务下次请求生效。],
  [额度耗尽续跑], [`subagent_changeModel`], done, [后台 SDK 识别到额度耗尽后最多等 120 秒，须指定获准的新模型。],
  [按任务号取消], [`subagent_cancel`], done, [普通 SDK 任务；取消负责人会连带下属。],
  [追加指令], [`subagent_steer`], done, [`/tasks N 指令` 或实时对话，不打断工具。],
  [暂停和继续], [`subagent_pause` #linebreak() `subagent_continue`], done, [普通 SDK 叶子任务，保持原会话。不同于 `resume` 续接已结束任务。],
  [无进展干预], [`supervise`（内部）], done, [静默 5 分钟告警，安全时换人一次。],
  [紧急打断], [`subagent_interrupt`], done, [旧轮退出后处理新指令，限 SDK 叶子。],
  [定向通信与求助], [`subagent_sendMessage`], done, [按编队关系发信，后台可向主 Pi 求助。],
  [按序选人], [`selectMember`（内部）], done, [按共同文件路径和符号数选人，支持自动筛选或指定候选。],
  [检查点脱水与恢复], [SQLite], done, [空闲 15 分钟脱水，跨会话按需恢复。详见第 6 页。],
  [验收与恢复], [—], missing, [成果版本验收、归档和主进程重启后的任务恢复。],
)

#note[`N` 是主会话内的任务号，`id` 是后台作业编号，`taskIndex` 是从 0 开始的结果序号，三者不能互换。]

#note[*模型取值。* 新派工依次取项目设置、全局设置、角色模板、主 Pi 模型。`/subagents` 改项目默认值，加 `global` 改全局默认值，不影响在途任务。指定 `resume` 沿用原模型；按候选复用只载入旧对话，模型仍按新派工配置选。]

#note[*Native。* 空闲子终端的 `/release` 将派工权交还主 Pi，不关闭终端。]

#pagebreak()
#set text(size: 11pt)
#set par(leading: 0.7em, justify: true)
#set table(inset: (x: 6pt, y: 7pt))
= 派工、复用与新招募

#lead[*“复用”是让新会话继承旧对话，不是唤醒旧任务。* 普通 SDK 派工总会新建独立会话；新招募不载入旧对话。暂停后的 `subagent_continue` 才是恢复原会话。]

== 两个计时器，不能混用
#table(
  columns: (31%, 1fr),
  head([成员状态], [计时起点与处理方式]),
  [*执行中，5 分钟无进展*], [后台 SDK 通知主 Pi。可安全重试时等旧会话退出，再换新会话一次。已写入、执行命令或收到追加指令时只告警。排队、等额度和等下属不算失联。],
  [*完成后，空闲未满 15 分钟*], [普通检查点在内存保留，可直接复用。],
  [*连续空闲满 15 分钟*], [符合条件的检查点脱水到 SQLite；写入失败时保留在内存。],
  [*跨会话按需恢复*], [同一项目可读取已落盘的检查点，但不会恢复整个旧作业。],
)

== 主 Pi 如何选择
#table(
  columns: (30%, 1fr),
  head([`subagent` 参数], [结果]),
  [`reuse: "auto"`], [在候选中自动匹配。普通 SDK `worker`、`scout` 省略参数时走此路径，独立复核不默认匹配。],
  [`reuse: ["id1", "id2"]`], [只在给定 `resumeId` 中选。与自动匹配一样，无可用候选就新开。],
  [`resume: "id1"`], [另传 `task`，不传 `agent`、`cwd`；只续接指定任务，凭据失效就报错。],
  [`reuse: false`], [跳过匹配，强制新招募。适用于必须不继承旧对话的独立复核。],
)

候选须为同目录、同角色配置、尚可复用的已完成检查点。按共同文件路径和代码符号数排序：自动模式至少匹配一项，同分取最新；名单允许零匹配，同分按名单顺序。匹配不按模型强弱或历史质量评分；编队与讨论不使用候选匹配。

#note[单项派工把 `reuse` 与 `agent`、`task` 一起传；批量和串行逐项设置。结果中的 `reusedFrom` 表示按候选复用的来源，`resumeId` 是供后续续接的凭据，不是任务号。]

#note[*验证范围*　默认匹配与强制新开已通过调度测试；跨会话恢复、项目隔离和原子领取已通过成员池及存储层测试，真实 Pi 重启仍待端到端验证。]
