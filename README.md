# dsh-symbol-gate

回合结束前的代码门禁。Git 工作区优先审计**本轮净文件变化**，Git 看不见的路径（被 `.gitignore` 排除、仓库之外、采集失败）回退到 `edit` / `write` 入参。它用**一次**只读 LLM 调用审计，发现 blocker/major 时提醒主 agent。无需额外 npm 依赖。

## 它是什么，不是什么

它是**反例检测器**，不是类型检查器。没有类型信息，它不可能证明代码正确；它只找出能从 diff 文本直接指认的、类型论上不可辩护的写法。任何“不确定”的推断都会被丢弃。

## 机制

```
agent/pre-step（首步）→ 读取 Git 工作区文件基线
agent/turn-stopping
  ↓ Git 基线与收尾文件内容比较，对变化文件运行 git diff --no-index
  ↓ 无可用基线、目录改变、失败或超预算 → 整轮回退 edit/write 入参
  ↓ Git 看不见的路径（被忽略、仓库之外）→ 只对这些路径补 edit/write 入参
  ↓ 审计输入受单文件和全轮字符预算限制
  ↓ 一次只读模型流（tools 为空，不执行、不写文件）
  ↓ findings 归一化 → blocker/major 才注入
  ↓ agent.inject(findings) + agent.steer(提示)
```

关键约束：

- **Git 优先，但不是唯一来源**：对 Git 快照覆盖的路径，工作树净变化是权威——回合前已有且本轮未变的不算改动，写了又还原的不重报。Git 覆盖不到的路径（被 `.gitignore` 排除、仓库之外、采集失败/超预算）保留 `edit`/`write` 入参，不再因为“净变化为空”就被静默跳过。
- **一次调用**：整轮聚合后只审一次，按 `turn/start` 的 seq 记账，重复触发不再审。
- **只读**：判定者是一次 `tools: []` 的模型流，无工具、不执行、不写文件。
- **失败即放行**：模型缺失、超时、未完成、输出非法 → 全部 pass，绝不打断收尾。
- **minor 不拦**：只有 blocker/major 触发注入。

## 验证器（falsifier）

判官只拿到 diff，却会对它**没看见**的东西下结论；验证器只干一件事：**用同一份证据反驳判官**。它从不新增发现，也从不删除发现。

| 层 | 依据 | 覆盖 | 能驳什么 |
|---|---|---|---|
| T0（已实现，零依赖） | 判官拿到的同一份 diff | 全部语言 | 指向本轮未改动路径的发现；称某绑定「未被使用」却在本轮改动里出现 ≥2 次的发现 |
| T0.5（已实现） | tree-sitter 语法树 | 全部语言 | 同文件内的声明/引用；注释与字符串里的同名不再算引用 |
| T0.7（已实现） | 本轮 Git 快照里的导入边 | 有 import 语句的语言 | 别处 `import`/`require`/`from … import` 了同一模块的同一符号（存在性证据，零依赖） |
| T1（未实现） | TypeScript LanguageService | JS/TS | 别名/重导出/`paths` 下的同名消歧（身份，而非发现） |
| T2（未实现，opt-in） | 用户配置的 LSP | 对应语言 | 同上，跨语言 |

三条不变量，对所有层都成立：

- **只降级**：blocker/major → minor，修法原样保留并标注降级理由；绝不删除发现。漏掉真 blocker 不可挽回，多留一条 minor 只是噪音。
- **不确定就弃权**：只有对该声明**完备**的证据才允许反驳。查不到 ≠ 没有。
- **验证器坏了也不能丢发现**：provider 抛错、超时、索引缺失 → 原样放行。

关闭方式：`falsify: false`。

跨文件那一层（T0.7）**零依赖**：它不建图，只在**本轮 Git 快照**里搜「导入边」——同一行同时出现模块路径与该符号的 `import` / `require` / `from … import`。存在性证据只需要命中一次，所以不需要完备的引用分析；**搜不到即弃权**，不会因为“没找到”就降级。它认身份（同一模块 + 同一符号），不认同名。

T0.5 需要 `web-tree-sitter` + `tree-sitter-wasms`（约 54 MB，全部语法，随包分发）。两者都是可选能力：语法缺失、扩展名不认识、解析失败、parser 尚未初始化，一律返回「判不了」并退回 T0，**门禁不会因为验证器缺失而少报**。要瘦身就换成只 vendor `js/ts/tsx/py/go` 的构建，`lib/syntax.js` 不用动。

两个问题分开裁决：**同一文件**由 `sameFile` 层（语法树）负责，它判过就不再交给文本计数；**跨文件**由导入边层负责，永远单独问一遍。

## checklist（判定者的固定清单）

| 维度 | 检查 |
|---|---|
| binding | 新增标识符是否有定义；引用是否指错符号；遮蔽是否误用 |
| linearity | 资源是否恰好释放一次；异常/提前返回路径是否泄漏；是否重复释放 |
| effect | Promise 是否 await；catch 是否吞错；finally 是否覆盖异常；错误类型是否丢失 |
| assertion | `as any` / `as unknown` / `!` / `@ts-ignore` 是否掩盖不成立的假设 |
| exhaustiveness | 联合类型的 switch/match 是否覆盖全部构造子 |
| ordering | 校验是否先于副作用；部分失败是否留下半更新状态 |

提示词要求每条发现都能从改动中指出触发条件和可观察后果；缺少上下文不当作缺陷。同根因、同修法合并，按严重度排序后最多报告 5 条。

### 风格维度（`style: true` 才启用）

只收类型论里可判定的四条，**severity 固定 `minor`，永远不翻转裁决、不触发 steer**：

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

装完重启宿主。

## 配置

```yaml
- insert:
    - id: symbol-gate
      name: 'dsh-symbol-gate'
      config:
        maxFindings: 5
        maxFileChars: 4000
        steer: true
```

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `timeoutMs` | `15000` | 审计超时，超时按 pass（内部上限 45s） |
| `maxFileChars` | `4000` | 单个改动的字符预算 |
| `maxTotalChars` | `20000` | 整轮改动的字符预算 |
| `gitTimeoutMs` | `2000` | Git 基线和收尾采集各自的时间预算（毫秒） |
| `gitMaxBytes` | `8388608` | 单次 Git 文件快照的内容字节上限；超限回退工具采集 |
| `maxFindings` | `5` | 保留的 findings 上限 |
| `mutationTools` | `['edit','write']` | 视为代码改动的工具名 |
| `steer` | `true` | 有问题时是否 steer 主 agent 先修 |
| `falsify` | `true` | 用判官自己的证据反驳它（只降级，不删除） |
| `style` | `false` | 是否附加四条形式化风格检查（固定 minor，不阻塞） |

## 测试

```sh
node --test                                  # 全部回归
node --test test/git-turn.test.js            # 真实 Git + 文件系统的回合 E2E
```

CI（`.github/workflows/ci.yml`）在 ubuntu 与 windows 上跑上面两步。

用例覆盖：提示词契约、diff 提取（edit/write/多文件/跨轮隔离/非法参数）、预算截断、语言识别、提示组装、findings 归一化与限量、severity 裁决、只读请求、每 turn 一次、风格维度开关与分段、各类失败降级，以及 Git 采集的六条口径：净变化、写了又还原不重报、被忽略文件、仓库外绝对路径、两者混合不重复、非仓库/超预算回退。

## 限制

- 没有类型信息，无法证明正确性；只报可指认的反例。
- 只有 diff 片段，跨文件的符号解析不在范围内。Git 基线只看回合开始时的工作目录及其子目录、且只含未被忽略的文件；这些盲区路径改由 `edit`/`write` 入参补齐，因此不会漏，但同一条改动在 Git 与入参都可见时以 Git 为准。子模块内容、纯文件权限变化、回合中并发编辑的归因仍不在范围内。
- 已发生的改动拦不住：门禁只能在下一步之前告知并让模型自己修。
- 与 `dsh-drift-gate` 若同时启用，两者都在 `turn-stopping` 注入，会看到两条独立提示。
