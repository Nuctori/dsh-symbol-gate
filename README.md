# dsh-symbol-gate

回合结束前的代码门禁。Git 工作区优先审计**本轮净文件变化**，Git 看不见的路径（被 `.gitignore` 排除、仓库之外、采集失败）回退到 `edit` / `write` 入参。它默认每轮最多调用一次只读 LLM 审计，发现 blocker/major 时提醒主 agent。每条 finding 必须引用它看到的改动行（`evidence`）；宿主据此校正行号，定位不到就降级。无需额外 npm 依赖；C# 改动另有可选的 Roslyn 侧车（需单独构建，见下）。

## 它是什么，不是什么

它是**反例检测器**，不是类型检查器。它不可能证明代码正确，只找出能从 diff 文本直接指认、并能被当前上下文支持的风险。C# 改动可以附带 Roslyn 语义上下文作为辅助理解，但上下文本身不是 evidence，也不能证明代码正确。任何“不确定”的推断都会被丢弃。

## 机制

```
agent/pre-step（首步）→ 读取 Git 工作区文件基线
agent/turn-stopping
  ↓ Git 基线与收尾文件内容比较，对变化文件运行 git diff --no-index -U3
  ↓ 无可用基线、目录改变、失败或超预算 → 整轮回退 edit/write 入参
  ↓ Git 看不见的路径（被忽略、仓库之外）→ 只对这些路径补 edit/write 入参
  ↓ 判官拿到带文件行号与 hunk 上下文的改动；超预算先丢上下文
  ↓ C# 改动且 Roslyn 侧车可用 → 附上完整类型/成员源码、文件头、编译诊断与符号解析（辅助数据，不是 evidence）
  ↓ 一次只读模型流（tools 为空，不执行、不写文件）
  ↓ findings 归一化 → blocker/major 才注入
  ↓ evidence 引文在改动行中找不到 → 降级 minor；命中则重锚行号
  ↓ agent.inject(findings) + agent.steer(提示)
```

关键约束：

- **Git 优先，但不是唯一来源**：对 Git 快照覆盖的路径，工作树净变化是权威——回合前已有且本轮未变的不算改动，写了又还原的不重报。Git 覆盖不到的路径（被 `.gitignore` 排除、仓库之外、采集失败/超预算）保留 `edit`/`write` 入参，不再因为“净变化为空”就被静默跳过。
- **只审代码**：按源文件类型过滤（包括 Lua、SQL、Shell、前端和常见构建脚本）。Markdown、纯文本、JSON/YAML、媒体和未知类型不进入审计；混合修改只送代码。纯讨论和只读工具不调用模型。首步仍采集本地 Git 基线，以便发现 Shell 改动。C# 改动还会触发 Roslyn 侧车；F# 不在支持范围。
- **实际改动**：Git 可见路径只看净变化，包含删除。工具兜底跳过等值替换；带 callId 的 edit/write 必须有成功结果。旧日志没有 callId 时只能按入参判断，Git 不可用时无法证明磁盘净变化，也无法恢复仅由 Shell 写入的内容。
- **可定位**：Git 改动按 `+新文件行号` / `-旧文件行号` 渲染，并带 `contextLines` 行上下文和 `@@` hunk 边界。工具兜底保持 old→new 顺序；`write` 是整文件，从第 1 行编号，`edit` 的入参没有位置，`line` 记为 -1。C# 侧车源码块也按当前文件行号编号，与 diff 的 `+` 行一致。上下文行和辅助上下文只帮助理解，不能作为 finding 的 evidence。预算紧张时先丢上下文，再按原规则回退。
- **去重**：同一活跃会话缓存最近 128 份已完成审计的 SHA-256 指纹，不存源码。按文件路径排序，保留同文件的编辑顺序、Git 块位置、行号和上下文（同一改动换了上下文就是新的审计输入）；模型超时或无结果不计入跨轮缓存。新会话、插件重载后重新计算。
- **返工有界**：默认每个回合最多一次自动返工。提高上限后，仅当上一次要求返工且差异变化时才允许再次审计。设为 0 仅报告，不发送修复指令。
- **只读**：判定者是一次 `tools: []` 的模型流，无工具、不执行、不写文件。
- **失败即放行**：模型缺失、超时、未完成、输出非法 → 全部 pass，绝不打断收尾。
- **minor 不拦**：只有 blocker/major 触发注入。

## C# 语义上下文（Roslyn sidecar）

`tools/CSharpContext/` 是一个常驻的 .NET JSON-lines 进程，使用 Roslyn Workspaces 加载真实 C# 项目。只在改动含 C# 文件且侧车可用时启动；没有构建产物、`dotnet` 不存在、项目加载失败、超时、进程崩溃或输出非法时一律返回空上下文，审计退回只有 diff 的路径（fail-open）。**只支持 C#；F# 不解析也不支持。**

### 构建与发现

需要 .NET 10 SDK：

```sh
npm run build:csharp     # dotnet publish -> tools/CSharpContext/dist
```

Node 按顺序发现 `tools/CSharpContext/dist/CSharpContext.dll` / `.exe`、`bin/Release/net10.0/...`、`bin/Debug/net10.0/...`；也可用 `csharp.analyzerPath` 指向 dll/exe（相对路径按插件根目录解析），`csharp.dotnetPath` 指定运行 dll 的宿主（默认 PATH 上的 `dotnet`）。未构建不会影响普通审计；trace 里会出现 `C# analyzer not found`。

### 项目与上下文

- 按 Unity `.asmdef` 名称映射到生成的 csproj；没有生成项目时按文件是否由 csproj 显式 `<Compile Include>` 判断；Unity 默认取 `Assembly-CSharp*.csproj`，其余取最近的 csproj。工作区在进程内缓存（默认 60 秒），请求时刷新磁盘内容，并把不在项目中的新文件临时加入（`added` 标记）。
- 返回文件头（using/namespace）、变更行所在成员、包含类型（通常是完整类型源码；单段超过 `maxSourceChars` 时回退为类型轮廓 + 成员源码）、仅限当前文件/受影响成员范围的 Roslyn error/warning 诊断、变更行标识符的符号解析；可选引用（默认关闭；只覆盖已加载的项目，可能较慢）。
- 侧车输出按文件渲染为带文件行号的块，行号与 diff 的 `+` 行一致；`maxContextChars` 独立限制这部分提示大小，超出时先截断源码块。工具兜底 `edit` 没有行号时，只有新增文本在当前文件中**唯一**匹配才推断行范围并明确标注；新增文本缺失或匹配不唯一时跳过该文件的上下文。
- 判官仍只能引用 diff 的 `+`/`-` 行作为 evidence；C# 侧车的源码、编译器诊断和符号表本身不是 evidence，不参与 evidence 命中校验。

冷启动 Unity 项目可能需要约 10 秒；默认 `csharp.timeoutMs` 为 25 秒。C# 分析在判官调用之前运行，因此一次回合的总等待时间可能高于单个审稿超时；可用 `csharp.enabled: false` 完全关闭。

## 验证器（falsifier）

判官只拿到改动片段（含少量上下文），却会对它**没看见**的东西下结论；验证器只干一件事：**用同一份证据反驳判官**。它从不新增发现，也从不删除发现。

| 层 | 依据 | 覆盖 | 能驳什么 |
|---|---|---|---|
| T0（已实现，零依赖） | 判官拿到的同一份改动 | 全部语言 | 指向本轮未改动路径的发现；`evidence` 引文不在改动行（含引用上下文或编造）；称某绑定「未被使用」却在本轮改动里出现 ≥2 次的发现 |
| T0.5（已实现） | tree-sitter 语法树 | 全部语言 | 同文件内的声明/引用；注释与字符串里的同名不再算引用 |
| T0.7（已实现） | 本轮 Git 快照里的导入边 | 有 import 语句的语言 | 别处 `import`/`require`/`from … import` 了同一模块的同一符号（存在性证据，零依赖） |
| T1（未实现） | TypeScript LanguageService | JS/TS | 别名/重导出/`paths` 下的同名消歧（身份，而非发现） |
| T2（未实现，opt-in） | 用户配置的 LSP | 对应语言 | 同上，跨语言 |

T0 同时是**证据契约**：每条 finding 必须带 `evidence`，即从它看到的 `+` / `-` 行中逐字复制的 1–2 行代码。宿主用引文在同一份改动行中定位：

- **命中**：把 `line` 重锚到引文所在行（没有文件行号则 -1），并把 `evidence` 归一为原始代码行；severity 不变。
- **引文存在但找不到**：视为与它拿到的证据矛盾 → 降级 minor 并附原因，不删除 finding。
- **引文缺失**：弃权，不降级。模型没按格式输出，不能成为吞掉真 blocker 的理由。

引文只从 `+` / `-` 行取；引用上下文行会被判为“找不到”。C# 侧车的源码、诊断和符号表不参与这项校验。

三条不变量，对所有层都成立：

- **只降级**：blocker/major → minor，修法原样保留并标注降级理由；绝不删除发现。漏掉真 blocker 不可挽回，多留一条 minor 只是噪音。
- **不确定就弃权**：只有对该声明**完备**的证据才允许反驳。查不到 ≠ 没有。
- **验证器坏了也不能丢发现**：provider 抛错、超时、索引缺失 → 原样放行。

关闭方式：`falsify: false`（含 evidence 校验）。

跨文件那一层（T0.7）**零依赖**：它不建图，只在**本轮 Git 快照**里搜「导入边」——同一行同时出现模块路径与该符号的 `import` / `require` / `from … import`。存在性证据只需要命中一次，所以不需要完备的引用分析；**搜不到即弃权**，不会因为“没找到”就降级。它认身份（同一模块 + 同一符号），不认同名。

T0.5 需要 `web-tree-sitter` + `tree-sitter-wasms`（约 54 MB，全部语法，随包分发）。两者都是可选能力：语法缺失、扩展名不认识、解析失败、parser 尚未初始化，一律返回「判不了」并退回 T0，**门禁不会因为验证器缺失而少报**。要瘦身就换成只 vendor `js/ts/tsx/py/go` 的构建，`lib/syntax.js` 不用动。

两个问题分开裁决：**同一文件**由 `sameFile` 层（语法树）负责，它判过就不再交给文本计数；**跨文件**由导入边层负责，永远单独问一遍。

## checklist（可配置关注点，默认全选）

| 维度 | 检查 |
|---|---|
| binding | 新增标识符是否有定义；引用是否指错符号；遮蔽是否误用 |
| linearity | 资源是否恰好释放一次；异常/提前返回路径是否泄漏；是否重复释放 |
| effect | Promise 是否 await；catch 是否吞错；finally 是否覆盖异常；错误类型是否丢失 |
| assertion | 强制转换或忽略诊断是否掩盖不成立的假设 |
| exhaustiveness | 联合类型、枚举、协议消息或状态分支是否覆盖全部构造子 |
| ordering | 校验是否先于副作用；部分失败是否留下半更新状态 |
| contract | API、输入前置条件、返回后置条件、nullability 和错误契约是否被破坏 |
| state | 状态机、不变量、重复调用、重入和部分完成是否留下非法状态 |
| concurrency | 并发、取消、超时、锁、队列和回调是否有竞态/死锁/重复完成 |
| lifecycle | 创建、订阅、注册的对象是否正确释放、退订和关闭 |
| compatibility | 公开 API、配置、协议、持久化和序列化格式是否破坏兼容 |
| security | 外部输入、权限、路径、密钥、注入和敏感日志是否越过信任边界 |
| bounds | 重试、循环、递归、批量、缓存、并发和输入大小是否有可观察上界 |
| observability | 错误、状态、指标和日志是否与真实结果一致、可诊断 |
| determinism | 时间、随机数、并发顺序和环境依赖是否造成不稳定或不可复现副作用 |

提示词要求每条发现都能从改动中指出触发条件和可观察后果；缺少上下文不当作缺陷。每条还必须带 `evidence` 引文，`line` 指向引文首行的文件行号（没有行号则 -1）。同根因、同修法合并，按严重度排序后最多报告 5 条。

### 关注点配置

`rules` 接收规则 ID 数组，**省略时默认启用全部内置关注点**。未知 ID 会忽略；空数组表示不启用任何关注点。旧配置仍可使用 `style: false`，仅在未提供 `rules` 时排除 `style`；新配置建议只使用 `rules`。

```yaml
rules:
  - binding
  - contract
  - state
  - concurrency
  - security
```

所有内置规则都要求 finding 仍然引用 diff 的 `+`/`-` 行；Roslyn 类型源码、符号、诊断、引用和项目加载信息只用于理解，不会放宽 evidence 契约。规则越多不代表能证明更多：上下文不足时必须弃权。

### style 维度

只收类型论里可判定的四条，**severity 固定 `minor`，永远不翻转裁决、不触发 steer**（宿主在归一化时强制 clamp，不依赖判官听话）：

| 规则 | 依据 | 检查 |
|---|---|---|
| 未使用绑定 | 仿射性：用了零次就是浪费 | 新增变量/参数/导入未被使用 |
| 总函数优先 | 类型即命题，`throw` / `null` 放弃了定义域的一部分 | 可预期输入下抛异常或返回 null |
| 抽象不泄漏 | 存在类型 | 返回内部可变引用、暴露实现类型 |
| 单一表示 | 同构唯一性 | 同一概念出现两种可派生的表示 |

明确**禁止**评价命名、注释、格式、函数长度、嵌套层级、抽象层级——这些不是类型论可判定的，收进来只会变成口味警察。

有 style 项时它单独成段附在注入末尾；只有 style、没有 blocker/major 时**完全不注入**。

## 安装

desktop profile 由 Electron 独占，CLI 会拒绝；web 可以直接装：

```sh
dsh plugin --profile web add D:\projects\dsh-symbol-gate
```

desktop 走桌面端插件管理，或手工改 profile 后 `pnpm install`（见同系列的 DEPLOY 写法）。

装完重启宿主。如需启用 C# 语义上下文，在插件安装目录运行 `npm run build:csharp`（需要 .NET 10 SDK），或提前把构建好的 `tools/CSharpContext/dist` 放到插件根目录下。

## 配置

```yaml
- insert:
    - id: symbol-gate
      name: 'dsh-symbol-gate'
      config:
        maxFindings: 5
        maxFileChars: 4000
        contextLines: 3
        steer: true
        maxFixRounds: 1
        csharp:
          enabled: true
          timeoutMs: 25000
          maxContextChars: 24000
```

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `timeoutMs` | `15000` | 审计超时，超时按 pass（内部上限 45s） |
| `maxFileChars` | `4000` | 单个改动的字符预算（added+removed；Git 上下文计入，超预算时先丢上下文） |
| `maxTotalChars` | `20000` | 整轮改动的字符预算（含保留的上下文） |
| `contextLines` | `3` | Git diff 的上下文行数（0–5） |
| `gitTimeoutMs` | `2000` | Git 基线和收尾采集各自的时间预算（毫秒） |
| `gitMaxBytes` | `8388608` | 单次 Git 文件快照的内容字节上限；超限回退工具采集 |
| `maxFindings` | `5` | 保留的 findings 上限 |
| `mutationTools` | `['edit','write']` | 视为代码改动的工具名 |
| `maxFixRounds` | `1` | 每回合自动返工上限，0 仅提示，最大 3；非法值回退到 1 |
| `steer` | `true` | 有问题时是否 steer 主 agent 先修 |
| `falsify` | `true` | 用判官自己的证据反驳它（含 evidence 引文校验；只降级，不删除） |
| `rules` | 全部内置规则 | 启用的关注点 ID 数组；省略时默认全选，空数组关闭全部关注点 |
| `style` | `true`（兼容别名） | 仅在未设置 `rules` 时，`false` 表示排除 `style`；新配置请使用 `rules` |
| `csharp.enabled` | `true` | 是否为 C# 改动附上 Roslyn 语义上下文 |
| `csharp.analyzerPath` | `''` | 显式 dll/exe 路径；空则自动发现 `tools/CSharpContext` 下的发布/构建产物，相对路径按插件根目录解析 |
| `csharp.dotnetPath` | `''` | 运行 dll 的 dotnet 宿主；空则用 PATH 上的 `dotnet` |
| `csharp.timeoutMs` | `25000` | C# 分析超时（100–120000 ms）；超时杀掉侧车并按无上下文继续，下次重新拉起 |
| `csharp.maxContextChars` | `24000` | C# 上下文块占用提示词的最大字符数（4000–200000） |
| `csharp.maxFiles` | `8` | 每次分析最多发送的 C# 文件数（1–32）；其余在提示中标注未分析 |
| `csharp.maxSourceChars` | `16000` | 单个成员/类型源码块的最大字符数（500–200000）；超出时改为轮廓 + 成员源码 |
| `csharp.maxDiagnostics` | `20` | 送给判官的诊断条数上限（0–200；0 关闭） |
| `csharp.maxSymbols` | `30` | 符号解析条数上限（0–100；0 关闭） |
| `csharp.maxReferences` | `40` | 引用搜索条数上限（0–500；仅在 `includeReferences` 为 true 时使用） |
| `csharp.includeReferences` | `false` | 是否让 Roslyn 搜索已加载项目中的引用（可能明显变慢） |
| `csharp.cacheTtlMs` | `60000` | 侧车工作区缓存有效期（0–3600000 ms）；`0` 表示每次重新加载 |
| `csharp.maxProjects` | `4` | 单次请求最多并行分析的项目数（1–16） |

## 测试

```sh
node --test                                  # 全部回归
node --test test/git-turn.test.js            # 真实 Git + 文件系统的回合 E2E
node --test test/csharp-context.test.js      # C# 侧车客户端/格式化/提示契约（使用假进程，不要求 .NET）
npm run build:csharp                         # 需要真实 Roslyn 侧车时先构建
```

CI（`.github/workflows/ci.yml`）在 ubuntu 与 windows 上跑 `node --test`；C# 侧车测试使用假进程，不要求安装 .NET。

用例覆盖：提示词契约、diff 提取（edit/write/多文件/跨轮隔离/非法参数）、带文件行号与上下文的提示渲染、预算截断（added+removed）、语言识别、提示组装、findings 归一化与限量、style 强制 minor、evidence 命中/缺失/定位失败与行号重锚、severity 裁决、只读请求、每 turn 一次、风格维度开关与分段、各类失败降级、C# diff 行范围/删除锚点/唯一匹配推断/侧车 fail-open 与上下文预算，以及 Git 采集的六条口径：净变化、写了又还原不重报、被忽略文件、仓库外绝对路径、两者混合不重复、非仓库/超预算回退。

## 限制

- 它不是类型检查器，不能证明正确性，只报可指认的反例。非 C# 改动只有 diff 片段加少量 Git 上下文；C# 改动可附 Roslyn 语义上下文（完整类型/成员源码、诊断、符号），但上下文不是 evidence，也会受项目加载失败、引用缺失、`maxSourceChars` / `maxContextChars` 截断影响。
- C# 侧车只支持 C#，不支持 F#；需要 .NET 10 SDK 和 `npm run build:csharp`。没有构建产物、`dotnet` 不可用或侧车失败时自动退回仅有 diff 的审计。
- 工具兜底的 `edit` 没有文件行号，只能以 evidence 引文定位；C# 侧车在无行号时只在新增文本唯一匹配当前位置时推断，否则不给该文件的上下文。Git 行号来自 hunk。Git 基线只看回合开始时的工作目录及其子目录、且只含未被忽略的文件；这些盲区路径改由 `edit`/`write` 入参补齐，因此不会漏，但同一条改动在 Git 与入参都可见时以 Git 为准。子模块内容、纯文件权限变化、回合中并发编辑的归因仍不在范围内。
- 已发生的改动拦不住：门禁只能在下一步之前告知并让模型自己修。
- 与 `dsh-drift-gate` 若同时启用，两者都在 `turn-stopping` 注入，会看到两条独立提示。
