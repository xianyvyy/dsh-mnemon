# dsh-memory：自持 fork（不再跟随上游）

这个仓库是 `omdsh-dev/dsh-mnemon` 的**整仓自持副本**。从这一刻起，它归你维护：加什么功能、删什么模块、改成什么作用域模型，都由你决定，不需要再对上游的路线图负责。

## 1. 谱系（记清楚，以后排查用）

| 项 | 值 |
|---|---|
| 产品名 | **忆痕 · Engram**（中文品牌来自 `D:\记忆模块开发\dsh-memory`；计划的包名前缀 `engram-*`，见 §5） |
| 上游 | `https://github.com/omdsh-dev/dsh-mnemon` |
| 分叉点 commit | `09f3e4f815a36970c978b92b43390d34011bec10` |
| 分叉时版本 | `0.5.66`（根 `package.json`） |
| 分叉基线 tag | `fork-base-0.5.66` |
| 克隆时间 | 2026-12-12 |
| 历史 | 2,354 个 commit，106 个上游版本 tag 全部保留 |
| 体量 | 工作树 37 MB ＋ `.git` 312 MB |

上游版本 tag 保留了：以后想对比「官方 0.5.50 时这段逻辑长什么样」，`git show v0.5.50:plugins/dsh-mnemon-source-runtime/src/git-branch.ts` 就能看，不需要联网。

## 2. 与上游的关系：已断开，但没烧桥

```bash
git remote -v          # 只剩 upstream（fetch only 用途）
git status -sb         # main，无 tracking
```

- **没有 `origin`**：这里就是源头，不需要往任何地方推送。
- **`main` 不再跟踪任何远端分支**：`git pull` 不会悄悄把上游代码拉进来。
- **`upstream` remote 还在，但只是「只读参考」**：只有你显式 `git fetch upstream` 才会动它。

三条日常命令：

```bash
# 1) 我到底改了什么（相对分叉点）
git diff fork-base-0.5.66 --stat

# 2) 上游后来做了啥（可选，一年不开也行）
git fetch upstream --tags && git log HEAD..upstream/main --oneline

# 3) 只抄上游某一个修复（不合并、不 rebase）
git cherry-pick <sha>
#   或只拿某个文件
git checkout upstream/main -- plugins/dsh-mnemon-source-runtime/src/git-branch.ts
```

> 抄单个修复时记得把 `git log --oneline` 里那条 commit 号记到下面 §8 的「已抄清单」，否则半年后没人知道这行代码是别人写的。

## 3. 构建与自测

环境要求：Node `>=20`（本机 v24.11.1 已验证）、pnpm 10、DSH `>=0.2.0-rc.2`。

```bash
pnpm install --frozen-lockfile     # 首次约数分钟，allowBuilds 里有 6 个原生依赖要编译
pnpm build                         # tsdown + 类型声明 + bundle 声明链接
pnpm test                          # 全 workspace 测试
pnpm typecheck                     # 类型检查
pnpm verify                        # 全量门禁：docs + build + 各包 test + headless + package（最慢，改完大功能再跑）
```

单包迭代（改 Source/Strategy 时最常用）：

```bash
pnpm --filter dsh-mnemon-source-runtime build
pnpm --filter dsh-mnemon-source-runtime test
```

**本机实测（2026-12-12，Node v24.11.1 / pnpm 10.33.0 / Windows）**

| 步骤 | 结果 |
|---|---|
| `pnpm install --frozen-lockfile` | ✅ 21.7 s（含 6 个原生依赖编译） |
| `pnpm build` | ✅ 根包 `lib/` 13 个 ESM 文件 1.13 MB + client 1.33 MB，声明文件链接正常 |
| `pnpm typecheck` | ✅ 无告警 |
| `pnpm --filter dsh-mnemon-source-runtime test` | ⚠️ 106 通过 / 1 跳过 / **1 失败** |

那个失败是**环境限制，不是代码缺陷**：`tests/controller.spec.ts:768`（issue 336，防符号链接穿越）用 `symlinkSync` 造测试夹具，Windows 普通用户创建符号链接会 `EPERM`。两种解决办法：以管理员运行、或打开「开发者模式」后再跑；不修它也不影响功能，只是这条回归在你这台机器上测不到。真要把这条也测上，可以考虑在该用例里对无符号链接权限的环境做 skip（上游因为 CI 跑 Linux 没遇到这个问题）。

> **搬过仓库的话，必须重跑一次 `pnpm install --frozen-lockfile`。** pnpm 的 `node_modules/*` 是指向虚拟店的**绝对**符号链接，`node_modules/.modules.yaml` 里还记着绝对的 `virtualStoreDir`；目录一搬全部失效，
> 构建会报 `Cannot find module ...\node_modules\tsdown\dist\run.mjs`。2026-12-12 从 `D:\dsh-memory` 迁到 `D:\Engram\dsh-engram` 时踩过：重装（6.5 s）后 `pnpm build` 立刻恢复。
> 若重装时提示 `The modules directories will be removed and reinstalled from scratch. Proceed?`，那是交互确认，非交互环境用 `--config.confirmModulesPurge=false` 或先删 `node_modules`。

## 4. 装到本机 DSH 用起来

**先读这条，否则一定踩坑**：这个仓库的包名仍然是 `dsh-mnemon` / `dsh-mnemon-*`，**和官方插件同名**。同一个 profile 里装两份同名 Entry 会导致设置保存失败（上游文档明确警告过「duplicate Mnemon entries prevent Settings from saving」）。

所以二选一：

**A. 用一个专用 profile（推荐，零改名）**

```bash
pnpm build
pnpm pack                                   # 产出 dsh-mnemon-0.5.66.tgz
# dsh plugin 只是把参数转发给 profile 目录里的 pnpm（已实测 `dsh plugin --help` 确认），
# 所以本地路径和 tarball 都能装：
dsh plugin --profile own add <tgz 绝对路径> --save-exact
dsh plugin --profile own add D:\Engram\dsh-engram --save-exact     # 目录形式 = link，改完 rebuild 即生效
```

目录形式是 pnpm 的 `link:`，**改代码后只需 `pnpm build`，不用重装**——日常迭代走这个；要分发给别的机器再用 `pnpm pack` 的 tarball。

之后所有会话用 `own` profile（`npx @deepseek-ai/dsh web --profile own`）。官方版留在 `web` profile 里，两套互不打架，还能并排比对行为。

**B. 彻底改名（要发布、要长期自持时做）** —— 见 §5，改完再装进日常 profile。

## 5. 改名清单（把「别人的插件」变成「你的插件」）

别一次全改。按顺序做，每步都能构建、能测：

**第一步：包名（只改 `name` 字段，不动 import 路径）**

```bash
# 找出所有需要改的地方
grep -rn '"name": "dsh-mnemon' --include=package.json .
grep -rn '"dsh-mnemon' --include=package.json .
grep -rn 'dsh-mnemon' cordis.patch.yml
```

顺序：18 个 `plugins/*/package.json` → 根 `package.json` → 依赖它们的 `peerDependencies` → `cordis.patch.yml` 的 entry id。

**第二步：可见身份**（插件页显示名、locale 文案、`memoryPlugin.packageName` / `typeId`）。注意 `typeId` 一改，**已存的记忆数据就找不到自己的 Source 了**——要么别改 `typeId`，要么同时写迁移。

**第三步：文档与默认路径**。存储根目录若带产品名（如 `~/.mnemon`），改名会让老数据"消失"，迁移成本最高，最后做。

## 6. 往里加功能的四个位置

按改动从小到大（也是上一轮方案里的分层）：

| 加什么 | 改哪里 | 影响面 |
|---|---|---|
| 新的记忆来源（比如"任务族笔记"） | `plugins/` 下新建一个 Source 包，或改现有 Source | 局部，可单独构建/测试 |
| 新的注入策略（顺序、预算、按任务族选源） | 新建/改 `plugins/dsh-mnemon-strategy-*` 的纯 `compose` | 局部，但决定上下文长相 |
| 给已有 Strategy 加一个槽位贡献 | `defineMemoryStrategyExtension` | 最小，随开关启停 |
| 改常驻层的投影谓词（分支 → 任务族） | `plugins/dsh-mnemon-source-runtime/src/git-branch.ts` + `controller.ts` + `contracts.ts` | **牵动 38 个文件与契约测试**，现在这是你自己的代码，改起来没有 rebase 压力 |

动手前先看两份文档：`docs/en/development/architecture.md`（三层模型）、`docs/en/development/extensions.md`（Source 生命周期 / Strategy 纯函数契约）。外部包最小样例在 `scripts/fixtures/plugin-consumer/`。

## 7. 数据与备份（自持后的责任）

- **在 Mnemon Pack 备份 / Git 同步范围内**：官方 Runtime（`runtime/memories.json` + Markdown 投影）、Documents、Memory Spaces。
- **不在范围内**：你自己新写的 Source、第三方 Provider 的数据与凭据、`skills` 的进化记录（上游文档写明排除）。
- 结论：**你加的任何新 Source 都要自己设计备份**，别以为 ZIP 备份能带走它。

## 8. 维护约定（建议照做）

- 每个改动一个分支：`git switch -c feat/task-family-scope`。
- 提交前跑 `pnpm typecheck && pnpm --filter <改动包> test`。
- 已经抄过的上游修复记在这里，避免重复劳动：

| 日期 | 来自 | commit | 内容 |
|---|---|---|---|
| 2026-12-12 | — | — | （尚无） |

## 9. 法务

MIT。`LICENSE` 与 `THIRD_PARTY_NOTICES.md` **必须保留**；派生代码可以闭源、可以商用，但保留原版权声明与许可文本。若对外分发，README 里注明「based on omdsh-dev/dsh-mnemon (MIT), fork at v0.5.66」。

## 10. 回滚与瘦身

```bash
git reset --hard fork-base-0.5.66     # 回到分叉点，丢弃所有本地改动
git checkout -- .                     # 只丢工作区改动
```

`.git` 有 312 MB（完整历史 + 106 个 tag）。想瘦身：`git gc --aggressive --prune=now`；若确定永不看历史，`git checkout --orphan own && git commit` 造一个干净起点——但那就丢掉 `fork-base-0.5.66` 这个对比基线，不建议。
