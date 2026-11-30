# 原型试用与 MVP 三权分立记录

> 记录阶段五内部走查、阶段六独立 agent 执行情况与最终收尾方式。
> 关键结论：**Stage 5 内部走查通过，同学试用待用户组织；Stage 6 独立 Dev/Test/Accept 未完成，三权分立未完全满足。**

## 1. 阶段五：交互原型与试用

### 1.1 交付

- `05-原型/index.html`：单文件 HTML，不解析 PDF 正文、不调用真实 API；支持选择自备 PDF 只显示清单；模拟三阶段；证据抽屉；三层跳转；候选；Markdown/JSON 导出。
- `05-原型/试用脚本.md`：9 个日常任务、观察点、10 题量表、开放问题、证据信任小测、问题记录表、主持人注意事项。
- `05-原型/试用记录.md`：内部走查 W-01~W-14；I-01~I-05；同学试用空白模板。
- `05-原型/截图/`：导入页、结果页、证据抽屉。

### 1.2 内部走查结果（2026-11-29）

- 环境：macOS 13.5.2；Chrome 140.0.7339.133 headless + CDP；5 篇示例文献。
- 主流程：5 篇 / 6 缺口 / 4 问题 / 3 题目；定位 16/17（94%）。
- 交互：证据抽屉打开 + `<mark>` 高亮；三层跳转；候选；导出弹窗；错误重试；取消续跑；自备 3 个真实 PDF 选择。
- 质量：0 死按钮、0 未捕获异常。
- 修复：I-01/I-02 短引文导致定位率仅 23% → 改为完整引文，复测 94%；I-03 原型需 ≥3 篇、I-04 刷新不保留（P1）已记录为原型限制。

### 1.3 同学试用状态

- **未进行**。`05-原型/试用记录.md` 的同学试用部分保持空白，未虚构。
- 下一步：用户按试用脚本组织 1–2 名硕士同学；填写原话、卡点、量表、证据信任小测；按 S1/S2 问题修订 v0.2。

## 2. 阶段六：三权分立执行情况

### 2.1 计划

- `06-MVP/开发计划.md` v0.1：独立 Dev 实现 → Test 独立测试 → Accept 只读验收；主会话只做协调、记录与最终验收报告。
- 角色：Dev 写实现；Test 写 `tests/` 与 `测试报告.md`；Accept 只读给 PASS/FAIL；用户终裁。

### 2.2 实际发生

1. 独立 Dev agent 已派发，读取开发计划、PRD、原型并开始实现；留下了 `server.js`、`public/app.js`、`public/lib/*`、`styles.css` 等部分产物。
2. 会话环境返回系统通知（摘要）：

   > Auto mode is unavailable: its safety check does not run for this session, so this agent was stopped before it finished. Nobody interrupted it; whatever it returned is partial. Starting it again will stop the same way. Finish what you can without it, then tell the user what is blocked.

3. Dev agent 被停止；没有独立的 Test/Accept 执行。
4. 主会话向用户说明阻塞原因，并给出三个选项。
5. 用户回复 **`1`**：由主会话继续完成 MVP，并在报告中明确标注三权分立未完全满足。
6. 主会话在 Dev 部分产物上完成修复与收尾，并编写 README、测试报告、验收报告。

### 2.3 主会话代做内容（如实记录）

| 工作 | 性质 | 证据 |
|---|---|---|
| 修复 D-01 `server.js` POST 挂起（`req.on('close')`） | 代码修复 | `06-MVP/测试报告.md` §6 |
| 修复 D-02 `verify.js` U+2028/U+2029 正则语法 | 代码修复 | 同上 |
| 修复 D-03 `schema.js` validateFinal/contextIds Set/数组 | 代码修复 | 同上 |
| 补齐 pdf.js 5.4.149 vendor | 依赖补齐 | `public/vendor/` |
| 编写 19 个单元/集成测试 | 测试 | `tests/unit.test.mjs`、`tests/server.test.mjs`；19/19 |
| 浏览器 Mock E2E（3 篇真实 PDF） | 测试 | 6 缺口/3 问题/3 题目；28/30 定位；canvas+导出；0 死按钮、0 Console error |
| 真实 DeepSeek Stage 1 + Schema repair | 测试 | HTTP 200；首次 5 条短引文；repair 后 0 错误 |
| README / 测试报告 / 验收报告 | 文档 | `06-MVP/README.md`、`测试报告.md`、`验收报告.md` |

### 2.4 三权分立判定

| 角色 | 计划 | 实际 | 判定 |
|---|---|---|---|
| Dev | 独立 agent | 被环境中止；主会话在部分产物上完成 | 未满足 |
| Test | 独立 agent | 未运行；主会话自测 | 未满足 |
| Accept | 只读 agent | 未运行；主会话自评 | 未满足 |
| 用户终裁 | 用户 | 待进行 | 待完成 |

**结论：三权分立未完全满足。** `06-MVP/验收报告.md` 是暂定自评，不是独立验收结论。

### 2.5 仍未完成的 DoD

- 10 篇 Release 真实语料；30 篇压力。
- 完整真实三阶段（当前真实 API 仅 Stage 1 + repair）。
- 1–2 名硕士目标用户试用。
- E-01~E-24 逐项、提示注入、路径穿越/SSRF、Safari/Edge、取消/部分成功、P1 持久化。
- 独立 Test/Accept 复测。

## 3. 对评审的建议

1. 若课程只要求「可运行 MVP + 过程证据」：当前交付可演示完整路线（Mock）+ 真实 Stage 1；仍需按 `06-MVP/验收报告.md` 补测后再最终验收。
2. 若课程严格要求三权分立：需在独立 agent 可运行的环境中重新执行 Dev → Test → Accept；当前环境的安全策略会中止同类 agent。
3. 同学试用与目标用户反馈是阶段五/六的硬性材料，必须由用户组织，不能由 AI 代替或补写。

## 4. GitHub 交付与验证

- 仓库：<https://github.com/wangchongpeng/gapminer>
- 认证：SSH ed25519；`ssh -T git@github.com` 返回 `Hi wangchongpeng! You've successfully authenticated`
- 首次推送：`c8b6796`（50 files，15455 insertions）；远端 main SHA 与本地一致
- 克隆验证：全新目录 clone 成功；50 个 tracked 文件；README 与六阶段目录齐全
- 二次推送：台账/过程证据更新后再次推送（见 `dialog.md` / `CHANGELOG.md`）
- 偏差：任务书建议独立 `github-setup-test` 测试仓库；本次直接用已有 `gapminer` 做真实推送/克隆验证，未创建/删除测试仓库；`gh` 未安装，但 SSH 已满足认证要求

## 5. GitHub Pages 静态演示

- `docs/index.html`：落地页，说明项目、原型演示与 Pages 限制
- `docs/prototype.html`：交互原型副本（演示数据，不解析/不调用）
- `docs/assets/result.png`：结果页截图
- Pages 启用：仓库 Settings → Pages → Deploy from a branch → `main` / `docs` → Save（网页操作，必须由用户完成）
- 已启用并验证：<https://wangchongpeng.github.io/gapminer/>（落地页/原型页/截图均 HTTP 200，2026-11-30）
- 说明：GitHub Pages 不能运行 `06-MVP/server.js` 与 API 代理；在线页只是原型演示
