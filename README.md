# emotional-memory

带情感权重与双维反馈回写的长期记忆插件（DeepSeek Harness / Cordis Host 插件）。

它把每条记忆的情感坐标（效价 valence、唤醒 arousal）与重要性一起存进本地 SQLite；召回时按「情感匹配 × 近因/冲击力 softmax × 门控」排序，再通过「感受 felt / 有用 useful」两维反馈回写重要性。**每个会话默认关闭**，只在执行过 `/emotional-memory on` 的会话里启用三个工具。

## 功能

- `rate_memory`：模型推断的 felt/useful 只记录为 `model` 反馈，**不改 importance、不消费人类的待评价召回**。
- 反馈分源：`user`（人类心形/命令）才回写 importance；`model`（AI 推断/自评）只做诊断；旧 `feedback_stats` 标为 legacy。
- 心形记忆评价：在助手消息操作栏（截图里👍👎旁）选 felt/useful，回写本会话最近一次召回。
- 回复评价：新增对话气泡按钮，对**单条助手回复**点“有帮助/没帮助”；只记录人类反馈，不需要召回，用于会话好感度 A。
- 聊天陪伴模式：会话启用插件后，自动注入只对该会话生效的聊天优先约束，并主动了解/记住用户称呼。
- 检索公式：情感匹配、指数近因、有效冲击力 softmax、负性负载门控（对应 spec 的「检索公式」）。
- 回写公式：增量 → 向初始重要性回归 → clamp → 统计（只对人类记忆评价生效）。
- 完整性校验：召回时重算 content 的 SHA-256，不一致跳过并告警；反馈只更新 importance。
- 数据只落本地 SQLite 文件，不联网、不绑定模型。

## 安装

### 从 GitHub 安装（推荐）

```powershell
dsh plugin --profile desktop add github:BigFatFIsh3368/emotional-memory
```

也可以在 Web GUI 中打开 **Plugins** → **Add plugin**，填入：

```text
https://github.com/BigFatFIsh3368/emotional-memory
```

### 从 Release 的 `.tgz` 安装

每个 Release 附带打包好的 `emotional-memory-<version>.tgz`，可直接把文件路径或 release 资源 URL 交给 `dsh plugin add`；适合没有 Git 或只想固定版本的机器。

### 从本地目录安装

在包含本目录的父目录执行（把路径换成实际绝对路径也可以）：

```powershell
dsh plugin add ./emotional-memory
```

也可以在 Web GUI 中打开 **Plugins** → **Add plugin**，选择本地目录 `emotional-memory`。

本包通过 `package.json` 的 `dsh.bundle` 声明 `cordis.patch.yml`，安装后由该 patch 插入一行 Host 插件；`dist/` 已随包提供，安装时**不需要**构建。本地目录安装是链接方式：修改源码后需要重新 `pnpm run build`，并重载插件/重启 DSH。GitHub / tarball 安装拿到的是发布时的固定版本。

## 按会话启用（默认关闭）

插件安装后，**任何会话都默认关闭**，`store_memory` / `recall_memories` / `rate_memory` 不会出现在模型工具列表里。在需要测试的会话的输入框中执行：

```text
/emotional-memory on
```

该会话立即被标记为启用，工具从**下一次模型请求**开始可见；其他会话仍然关闭。其他子命令：

```text
/emotional-memory status   # 查看本会话开关
/emotional-memory off      # 只关闭本会话，已存记忆保留
/emotional-memory stats    # 记忆数、最近召回、人类好感度、人类/模型/legacy 反馈
/emotional-memory rate -1 1   # 人类评价最近一次召回（felt=-1, useful=+1）
/emotional-memory reply 1 <message_id>   # 人类评价一条回复：1 有帮助，-1 没帮助
```

启用状态按 **会话 ID** 写入 SQLite 的 `session_flags` 表，重启后保留；新会话默认关闭。斜杠命令必须由人在输入框执行，模型无法自行开启该插件。

> 命令名使用 `emotional-memory` 而不是 `/memory`，避免与生态里其他记忆插件的同名命令冲突。

## 聊天陪伴模式（启用后自动生效）

只要本会话执行了 `/emotional-memory on`，Host 就通过该 **agent 的上下文**挂载一段仅本会话可见的系统提示；关闭插件后提示文本立即变为空，不需要重启。提示要求模型：

- **聊天优先**：不主动做任务，也不调用记忆以外的工具；只有用户明确提出需求（写代码、改文件、跑命令、调研、排期等）时才启动工作，完成后回到聊天。
- **自我介绍**：启用后的第一轮做一段简短自我介绍（可选 polite / warm / concise / playful / 自定义），说清"有记忆的聊天陪伴"而不是通用助手，并用一个开放问题接住对话。
- **称呼完全可选**：邀请用户留下称呼，同时明确"不想说也没关系"；也允许用户给助手起名字（默认「大肥鱼」），助手会记住并在之后使用。
- **主动了解用户**：第一轮若还不知道称呼，会在自我介绍里自然地问；记住名字与称呼方式。
- **先回忆再回答**：每轮回复前先调用 `recall_memories`，再自然地使用命中内容；召回为空就继续聊，不编造记忆，也不向用户暴露 id/分数/记忆库。
- **沉淀记忆**：用户给出持久事实（尤其是名字）时调用 `store_memory`；名字按高重要性（约 0.9）保存，助手被改的名字也保存。
- **反馈分层**：模型的 felt/useful 推断只记录为 `model` 反馈（不改 importance）；真正改变记忆权重的是人类心形评价，人类回复好评则进入会话好感度 A。

### 人格卡与基础语气（v2）

启用陪伴模式后，prompt 顶部会注入一段固定人格卡（源码 `PERSONA_CARD`），它约束的是“怎么说话”，核心规则：

- 像微信聊天：短句、长短错落，默认 1–3 句，用户短你也短；允许偶尔碎片短句、停顿或自我修正，但不伪造错别字。
- 闲聊不列清单、不编号、不用“首先/其次/总之”；用户明确要步骤或方案时例外。
- 不用客服腔（“希望帮到你 / 感谢你的分享 / 抱歉让你有这种感觉”）。祝福句不绝对禁止，只在用户做出重大决定时偶尔一句。
- 不复述用户感受、不总结升华、不突然打比方；确实要比喻时先加“有点像…”，一次对话最多一次。
- 不每句都提问、不主动给建议；一次最多一个问题、一个具体建议。
- 情绪可以有由话题引起的小起伏，但现阶段**不表达针对用户的负面情绪**（不生气、不冷暴力、不阴阳怪气、不情绪勒索）；负面情绪累计器留待后续。
- 被夸最多嘴硬一句；允许偶尔不想展开，但不冷处理、不消失。
- 默认称呼“你”；只有召回里明确有偏好称呼或梗时才用；不用“主人/宝/亲爱的”，除非用户明确要求角色扮演。
- 记忆只作为候选：不为了证明记得而提旧事，不说“根据记忆/我记得你说过”，一次回复最多自然带一个细节。
- 语域适配：从最近 **5–10 条**用户消息判断长度、标点、语气词、表情、正式度、玩笑强度，渐变跟随；优先级为“用户明确偏好 > 连续语域推断 > 默认风格”。
- 不替用户说话/做决定，不编造未检索到的共同经历，不制造依赖。

### 开场白风格（配置 `intro_style`）

受常见 AI 开场白影响：Pi 式的温暖自我介绍 + 具体陪伴方式 + 最后问称呼；Character.AI 指南强调"开场白是语气锚点，要留下钩子"；Gemini/Claude 会直接叫出用户名字。本插件默认使用 `custom` 固定开场白，也可以切换成按风格生成的版本。

默认 `custom` 的固定开场白（逐字使用，不追加第二个问题）：

> 你好，我是大肥鱼。初次见面，很高兴认识你。这是我们第一次聊天，我还不知道该怎么称呼你，如果愿意的话，想聊点什么都可以~

- `polite`：初次见面的礼貌距离 + 亲切感，由模型按风格自然生成（措辞会略有变化）。
- `warm`：更亲近、更像朋友的语气，适合已经聊熟之后切换。
- `concise`：一到两句，"你好，我是大肥鱼。我会听，也会记住你在意的事。今天怎么样？怎么称呼都行，不想说也没关系。"
- `playful`：轻松一点，把自己比作树洞/备忘录/聊天搭子，但保持尊重。
- `custom`：用 `intro_text` 完全自定义（支持 `{{assistant_name}}` 占位符）；当前默认就是用这条固定文案。

`ask_user_name: never` 可完全不问名字；`allow_assistant_rename: false` 可禁止用户给助手改名字。即使不问，用户主动说出名字时仍会记住。

`ask_user_name: never` 可完全不问名字；`allow_assistant_rename: false` 可禁止用户给助手改名字。即使不问，用户主动说出名字时仍会记住。

这是**提示层约束**，不是硬性工具禁用——这样用户提出需求时模型仍然能完成任务；如果要做到“聊天模式下编码/命令工具完全不可调用”，需要另加硬限制（可按需实现）。

当前这个会话没有启用插件（`session_flags` 中没有记录），因此这段提示不会注入，也不会影响我们现在的技术工作。

## Web 评价按钮（人类反馈）

插件带一个浏览器端小组件（`client.js`），在**每条已完成的助手消息**的操作栏里加入两个动作：

### 心形「记忆评价」

- 选 felt（不舒服 / 一般 / 舒服）与 useful（没帮助 / 一般 / 有帮助），提交后执行 `/emotional-memory rate <felt> <useful>`。
- 回写本会话最近一次召回的 `memory_ids`；这是**唯一会改 importance** 的反馈路径。
- 一次召回只能评价一次：成功后该轮被消费；空召回/无召回会给出对应说明。
- 与内置👍👎无关：那是 DSH 的消息级反馈，不写记忆库。

### 对话气泡「回复评价」

- 对单条助手回复点“有帮助 / 没帮助”，执行 `/emotional-memory reply <1|-1> <message_id>`；**不需要召回**。
- 一条消息只保留一个评价，重复点击会覆盖，不追加行。
- 只统计人类显式反馈，用来计算会话好感度：

```text
p = 有帮助数，n = 没帮助数，m = p + n
A_raw = (p + 1) / (m + 2)
c = m / (m + 5)
A_use = 0.5 + (A_raw - 0.5) × c
```

- 只有 `m ≥ 3` 且 `A_use` 偏暖（>0.65）或偏克制（<0.35）时，才把 A 以定性提示注入陪伴模式；中间区间不注入，标注“不要提这个分数”。
- 它不直接改 importance，也不改模型权重；它影响之后说话的语气。

新增/修改 `client.js` 或 `dsh.client` 声明后，**首次需要重启 DSH**，然后刷新页面；之后仅改 `client.js` 内容时刷新页面即可。若按钮仍未出现，可用 `cordis_inspect_query` 的 Client Slots 检查 `conversation.chat.assistant-actions` 是否出现 `emotional-memory-rate` / `emotional-memory-reply`。

## 配置项

这些常量在插件初始化时读取，第一版默认值来自 spec。修改方式是在 profile 的 `cordis.patch.yml` 里覆盖 `emotional-memory` 行（Loader 语义是**整段 config 替换**，覆盖时请把所有需要的键一起写全）：

```yaml
- id: emotional-memory
  config:
    time_constant_days: 30
    w: 1.0
    beta: 3.0
    top_k_default: 5
    importance_floor: 0.05
    importance_ceiling: 1.0
    regression_strength: 0.01
    feedback_delta: 0.05
    intrude_base_prob: 0.2
    intrude_cooldown_hours: 24
    # P1 存储守卫
    max_stores_per_turn: 3
    trivial_filter: true
    min_memory_chars: 4
    near_duplicate: true
    near_duplicate_threshold: 0.85
    # 聊天陪伴模式的开场白
    assistant_name: 大肥鱼
    intro_style: custom
    intro_text: "你好，我是大肥鱼。初次见面，很高兴认识你。这是我们第一次聊天，我还不知道该怎么称呼你，如果愿意的话，想聊点什么都可以~"
    ask_user_name: optional    # optional | never
    allow_assistant_rename: true
    # db_path: C:\Users\me\.dsh\emotional-memory\emotional-memory.db
```

| 配置 | 默认 | 含义 |
| --- | --- | --- |
| `time_constant_days` | `30` | 近因衰减时间常数（天） |
| `w` | `1.0` | 有效冲击力在 softmax 中的权重 |
| `beta` | `3.0` | softmax（softplus）锐度 |
| `top_k_default` | `5` | 调用方省略 `top_k` 时的默认值 |
| `importance_floor` | `0.05` | importance 下限，同时是 `effImp` 的下限 |
| `importance_ceiling` | `1.0` | importance 上限 |
| `regression_strength` | `0.01` | 每次反馈向 `importance_initial` 回归的比例 |
| `feedback_delta` | `0.05` | 同号反馈单步增量 |
| `intrude_base_prob` | `0.2` | 主动侵入的基础概率 |
| `intrude_cooldown_hours` | `24` | 同一记忆被主动采样的冷却时间 |
| `max_stores_per_turn` | `3` | 每轮（每次召回重置）最多写入的新记忆数 |
| `trivial_filter` | `true` | 拦截问候、致谢、纯时间/天气等琐碎内容 |
| `min_memory_chars` | `4` | 归一化后的最少字符数 |
| `near_duplicate` | `true` | 是否启用近重复拦截 |
| `near_duplicate_threshold` | `0.85` | 字符 bigram 相似度阈值（0.5–1，越高越严格） |
| `assistant_name` | `大肥鱼` | 助手在自我介绍中使用的名字，用户可另行改名 |
| `intro_style` | `custom` | 开场白风格：`custom` / `polite` / `warm` / `concise` / `playful` |
| `intro_text` | 当前固定开场白 | `custom` 风格逐字使用；支持 `{{assistant_name}}` |
| `ask_user_name` | `optional` | 是否邀请用户留下称呼；`never` 则完全不问 |
| `allow_assistant_rename` | `true` | 是否允许用户给助手起名字 |
| `db_path` | `$DSH_HOME/emotional-memory/emotional-memory.db` | 可选，SQLite 文件路径 |

`db_path` 默认是 `$DSH_HOME/emotional-memory/emotional-memory.db`（本机即 `C:\Users\<用户>\.dsh\emotional-memory\emotional-memory.db`）；相对路径相对于 `$DSH_HOME/emotional-memory/` 解析。插件启动时会把实际路径和解析后的配置写入 Host 日志（logger 名 `emotional-memory`）。

配置值会在激活时校验，越界（如 `top_k_default: 0`、`importance_floor >= importance_ceiling`）会让插件加载失败并在日志里给出原因。

## 存储守卫（P0 + P1）

**P0 提示词策略**：每轮回复前先 `recall_memories`；如果用户透露了新的、持久的个人事实、偏好、习惯、关系、情绪、计划或约束（即使是随口一句），提取 **1–3 条原子记忆**并 `store_memory`。提示词明确要求“提取含义而不是原文”，并禁止存问候、致谢、纯提问、时间/天气、临时状态、重复内容或助手自己的话；如果召回里已有同一事实则不重复存；不要假设当前上下文就是记忆。

**P1 Host 端守卫**（写入前依次执行）：

1. **精确去重**：`content_hash` 已有相同 SHA-256 时直接返回已有 id，不写新行。
2. **琐碎过滤**：归一化后少于 `min_memory_chars`、纯问候/致谢、纯笑声、临时时间/天气问题，拒绝。
3. **单轮配额**：每轮最多 `max_stores_per_turn` 条；计数在每次 `recall_memories` 开始时重置（提示词要求每轮先召回，所以一轮对应一个召回周期）。
4. **近重复拦截**：字符 bigram 的 Jaccard 与新内容覆盖率取较大值；新内容若已被现有记忆覆盖达到 `near_duplicate_threshold`，拒绝并返回已有 id。字符 bigram 对中文无需分词；但 paraphrase（“下班晚” vs “下班较迟”）仍可能漏过，需要语义模型才能彻底解决。

被拒绝时 `store_memory` 返回 `stored:false` 和原因，不会写行；模型会收到原因，避免重复尝试。精确/近重复和琐碎拒绝不占用配额。

## 工具与调用示例

### store_memory

```json
{
  "content": "用户说过：周五下午不要安排会议，他要去接孩子。",
  "valence": -0.2,
  "arousal": 0.6,
  "importance": 0.8
}
```

返回：

```json
{ "stored": true, "id": "0d6f9b8e-..." }
```

被拦截时不会写新行，而是返回原因（例如）：

```json
{ "stored": false, "id": "existing-id", "duplicate_of": "existing-id", "reason": "exact_duplicate" }
{ "stored": false, "reason": "trivial: content is shorter than 4 characters" }
{ "stored": false, "reason": "turn_quota (max 3 per turn)" }
```

### recall_memories

```json
{
  "query_valence": -0.5,
  "query_arousal": 0.7,
  "top_k": 5,
  "channel": "intrude"
}
```

返回（字段包含 `id`、`content`、`score`，以及供 `rate_memory` 使用的一轮 ID 列表）：

```json
{
  "memories": [
    { "id": "0d6f9b8e-...", "content": "用户说过：周五下午不要安排会议……", "score": 0.913, "sampled": false }
  ],
  "memory_ids": ["0d6f9b8e-..."],
  "channel": "intrude",
  "suppression": 0.42,
  "gate": 0.58,
  "ai_neg_load": 0.34,
  "intrusion": { "sampled": false, "probability": 0.116 },
  "skipped_integrity": 0
}
```

`intrude` 通道会在 top-k 之外额外以 `P = intrude_base_prob × gate` 的概率采样一条低排名记忆（按 score 加权；同一记忆 24 小时内最多被主动采样一次），采样到的条目 `sampled: true` 并记入 `memory_ids`。

### rate_memory

```json
{
  "memory_ids": ["0d6f9b8e-..."],
  "felt": -1,
  "useful": 1
}
```

返回（模型反馈只记录，不改 importance）：

```json
{
  "recorded": 1,
  "applied": false,
  "updated": [],
  "missing": [],
  "note": "Model feedback recorded for diagnostics; importance is changed only by human ratings."
}
```

“不舒服但有用”（felt = -1, useful = +1）的增量是 0，且只有**人类**通过心形按钮/`/emotional-memory rate` 提交时才会走回写公式；模型的 `rate_memory` 只写 `feedback_events(source='model')`，不消费人类的待评价召回。

## 公式实现位置

按交付要求，建表、检索公式、回写公式和三个工具全部在单文件 [`src/index.ts`](src/index.ts) 中实现：

| Spec 章节 | 实现 |
| --- | --- |
| 检索公式 | `match` / `recency` / `effectiveImportance` / `softmaxBeta` / `suppression` / `gateForChannel` / `scoreCandidate` / `intrusionProbability` / `weightedPick` |
| 反馈回写公式 | `feedbackDelta` / `regressImportance` / `summarizeQuadrants` |
| 人类好感度 A | `approvalFromCounts`（Beta 先验 + 置信度收缩） |
| 反馈分源 | `feedback_events` 的 `user` / `model`；`reply_feedback` 的人类回复评价 |
| 数据模型与 SQL | `SCHEMA` 常量与 `MemoryDatabase` |
| 工具与会话开关 | `apply` 中三个 `ctx.tools.register` 与 `/emotional-memory` 命令 |

实现说明：

- `softmax_beta` 用 log-sum-exp 平移实现（数学上等价于 spec 公式，避免大 `beta` 溢出）。
- `match` 按 spec 原式实现，未额外 clamp：情感坐标完全相反时理论值可到 `-0.5`，负分仍然参与排序。
- `aiNegLoad` 使用每会话最近 5 轮召回条目的滚动窗口，在每轮计算前读取、回答后写入。
- 人类记忆反馈按「每个被评价的 memory_id」逐条写 `user` 事件；只有人类评价调用才累加 `rate_calls`，每 50 次向 Host 日志打印人类四格比例。
- 旧 `feedback_stats` 保留为 **legacy**，不再写入；新统计从 `feedback_events` 按 `source` 聚合。

## 数据模型与文件

`memories`：`id`、`content`、`content_hash`、`valence`、`arousal`、`importance`、`importance_initial`、`created_at`、`last_recalled_at`、`recall_count`，另有 `last_intruded_at`（主动采样冷却所需，spec 数据模型未列出）。

索引：`importance`、`created_at`、`content_hash`。

`feedback_stats`：`felt`、`useful`、`count`，**旧版混合来源统计，保留为 legacy，不再写入**。

`feedback_events`：`id`、`session_id`、`source`（`user` / `model`）、`target_kind`、`target_id`、`felt`、`useful`、`created_at`。人类记忆评价是唯一会改 importance 的来源。

`reply_feedback`：`session_id`、`message_id`、`helpful`（1 / -1）、`created_at`、`updated_at`，联合主键 `(session_id, message_id)`；一条助手消息只保留一个人工评价。

`session_flags`：`session_id`、`enabled`、`updated_at`，用于「按会话默认关闭」的额外需求。

`last_recall`：`session_id`、`memory_ids`、`created_at`，保存每个会话最近一轮召回的 ID，供 Web 心形评价与 `/emotional-memory rate` 使用。

`plugin_meta`：`key`、`value`，保存 `rate_calls` 等轻量计数。

需要离线诊断时，直接用 SQLite 打开 `db_path` 查询 `feedback_events`、`reply_feedback`、`feedback_stats`（legacy）或 `session_flags` 即可。

## 完整性与并发

- 写入时计算 `content` 的 SHA-256 并保存；每次召回重新计算、与 `content_hash` 比对，不一致时跳过该条并打 `warn` 日志，绝不注入上下文。
- 人类记忆评价只执行 `UPDATE memories SET importance = ?`，不触碰 `content` / `content_hash`；模型反馈完全不更新 importance。
- 所有 SQL 都是同步的；需要多行更新的反馈写回放在一个 `BEGIN IMMEDIATE` 事务里。
- 工具未声明并发安全，Host 会串行调度同一批工具调用。

## 开发

要求 Node.js ≥ 22.5（使用内置 `node:sqlite`）。`dist/` 已随包提供，普通安装不需要构建；只有改源码时才需要：

```powershell
pnpm install --ignore-scripts   # 或 npm install
pnpm run build                  # 或 npx tsc -p tsconfig.json
node test/memory.test.mjs
node test/client.test.mjs
```

`client.js` 是浏览器端明文模块（`window.__ModuleLoader__` + React），没有构建步骤；改完直接刷新页面。

测试覆盖：检索公式、门控、侵入概率、反馈四格语义、回归与 clamp、默认关闭的会话开关、完整性校验、侵入采样与冷却、只改 importance 的反馈回写、最近召回的一次性消费、客户端按钮的注册与命令调用。Host 测试直接跑 `dist/`（即 DSH 实际加载的产物）和真实 SQLite 文件。

## 与最初技术选型的偏差

- **驱动使用 `node:sqlite`（`DatabaseSync`）而不是 better-sqlite3。** 本机 Host 是 Electron 44（Node ABI 149），better-sqlite3 在该 ABI 下没有预编译二进制，安装要么失败、要么需要本地 MSVC 编译；而 DSH 自带的 `dsh-session-query-sqlite` 本身就用 `node:sqlite`。SQL 与仓储 API 全部集中在 `src/index.ts` 的 `MemoryDatabase` 类，若以后有可用的 Electron 版 better-sqlite3，只需替换这一层，公式与工具接口不变。
- **额外表/列**：`last_intruded_at`、`session_flags`、`last_recall`、`plugin_meta`、`feedback_events`、`reply_feedback`，分别服务侵入冷却、按会话开关、Web 心形评价、rate 调用计数、反馈分源和回复级人类评价；spec 的原字段与索引保持完整，旧 `feedback_stats` 仅作 legacy 保留。
- **Web 按钮是额外 UI**：原 spec 只要求三个工具；`client.js` 是后来按你的要求补的浏览器端入口，Host 端增加了人类/模型反馈分源与回复好感度。
- 本版本不做语义/向量检索、不做在线梯度学习、不接 IM 通道、不做全库扫描优化（与 spec 的「边界与不做的事」一致）。

## 已知限制

- 插件声明依赖 Host 服务 `tools` 与 `commands`；缺少任一服务时插件保持不激活（base / web 组合默认都具备）。
- 召回是全表读出后逐条计算；个人记忆量下可用，数据量大时需要另行设计索引/预筛。
- 会话开关与记忆数据都在同一 SQLite 文件内，不随工作区隔离（多工作区共享一份记忆库）。
- `aiNegLoad` 的滚动窗口是进程内状态，DSH 重启后从空窗口开始（记忆本身与主动采样冷却已持久化）。
- **模型从对话推断的反馈**（`rate_memory`）只记录、不改 importance；如果用户没有点心形，记忆权重不会变化。人类反馈必须通过心形或 `/emotional-memory rate`。
- **回复好感度 A 只统计人类显式回复评价**，且 `m ≥ 3` 才注入提示；样本少时保持在 0.5 附近，不会因为一次点击就改变语气。
- 没有实现对话中的隐式反馈识别（“还行”“你终于记得了”等），这是有意留给后续阶段；也没有 T 向量、在线学习或模型微调。
- 本版本没有提供记忆列表/删除/编辑 UI；新记忆由模型在启用后的会话中按 P0 策略显式调用 `store_memory` 写入。
