# GapMiner 研隙 · 研究生 AI 文献缺口挖掘助手

> 六阶段课程项目：需求收敛 → 产品构想 → 竞品分析 → PRD → 交互原型 → MVP  
> 目标：从一批文献出发，得到「带原文证据的研究缺口 → 研究问题 → 题目建议」，每条结论都能回到 PDF 原页核对。

**仓库**：<https://github.com/wangchongpeng/gapminer>

![交互原型（演示数据）](05-原型/截图/02-结果页.png)

> 上图为交互原型，使用演示数据：不解析真实 PDF、不调用 API。真实 MVP 在 `06-MVP/`，会解析 PDF、调用 DeepSeek，并用 canvas 渲染 PDF 原页。

## 在线演示（GitHub Pages）

- 地址：<https://wangchongpeng.github.io/gapminer/>（需在仓库 Settings → Pages 启用 `main` / `docs`）
- 内容：交互原型（演示数据，不解析真实 PDF、不调用 API）
- 真实 MVP 需本地运行；GitHub Pages 不能运行 Node 服务

## 1. 这个项目是什么

研隙 GapMiner 是一个**本地优先**的网页版 AI 工具，面向硕士研究生开题 / 小论文阶段的文献调研：

- 导入 1–30 篇文本型 PDF；
- 浏览器本地按页解析，原文件不上传；
- 三阶段调用用户自己配置的 DeepSeek（OpenAI 兼容）接口：
  1. 逐篇 / 逐块抽取画像与候选缺口；
  2. 跨文献综合、缺口去重与矛盾识别；
  3. 由最终缺口生成研究问题与题目建议；
- 每条缺口 / 问题 / 题目附 `paper_id + page + quote` 证据；
- 点击证据打开 PDF 原页（canvas）并高亮引文；未定位的证据显式标记；
- 导出 Markdown + JSON。

## 2. 快速体验 MVP

环境：Node.js 22 LTS+（在 Node 24 上测试）；Chrome / Edge / Safari 最近两个大版本；无需 `npm install`。

### 离线 Mock 模式（不调用真实 API，推荐先走流程）

```bash
cd 06-MVP
MOCK_LLM=1 node server.js
```

打开 <http://127.0.0.1:8787>。Mock 返回确定性 fixture，用于验证流程、Schema、证据定位、canvas 与导出，**不是真实分析结果**。

### 真实 API 模式

```bash
cd 06-MVP
node server.js
```

打开 <http://127.0.0.1:8787> → 右上角「设置」：

- API 地址：`https://api.deepseek.com`
- 模型：`deepseek-chat`（或你的账号可用模型）
- API Key：你的 DeepSeek Key

保存后导入 1–30 篇文本型 PDF，点「开始分析」。

> Key 只保存在浏览器 localStorage，并随请求头发送给本机服务；服务端只在内存中使用，不写日志、不落盘。

## 3. 仓库结构

```text
gapminer/
├── README.md                    # 本文件：项目总览
├── CLAUDE.md                    # 项目工作纪律（决策留痕/版本管理/三权分立/不准加戏）
├── dialog.md                    # 决策台账（只追加）
├── CHANGELOG.md                 # 文件版本对照与变更记录
├── 01-需求确认清单.md
├── 02-产品形态说明书.md
├── 03-竞品分析报告.md
├── 04-PRD.md
├── versions/                    # 各阶段历史快照
├── tests/
│   └── report.md                # 纪律模板中的测试报告占位（MVP 测试见 06-MVP/tests）
├── 05-原型/
│   ├── index.html               # 单文件交互原型（不解析/不调用 API）
│   ├── 试用脚本.md
│   ├── 试用记录.md
│   └── 截图/
├── 06-MVP/
│   ├── README.md                # MVP 详细运行说明
│   ├── server.js                # 本地服务 + DeepSeek 代理 + Mock + 安全基线
│   ├── public/                  # 前端、lib、pdf.js vendor
│   ├── tests/                   # 19 个单元/集成用例
│   ├── 开发计划.md
│   ├── 测试报告.md
│   └── 验收报告.md
└── 过程证据/
    ├── README.md
    ├── 01-用户提示词全文.md
    ├── 02-关键对话时间线.md
    ├── 03-阶段产出与验收索引.md
    ├── 04-PRD-独立评审记录.md
    ├── 05-原型试用与MVP三权分立记录.md
    ├── dialog-决策台账快照.md
    └── CHANGELOG-版本快照.md
```

## 4. 六阶段交付

| 阶段 | 交付物 | 版本 | 状态 |
|---|---|---|---|
| 一 需求收敛 | [01-需求确认清单.md](01-需求确认清单.md) | v0.2 | 2 轮访谈完成；8 项用户决策 |
| 二 产品构想 | [02-产品形态说明书.md](02-产品形态说明书.md) | v0.3 | 比较 4 种形态；用户选定方案 C 本地 Web 应用 |
| 三 竞品分析 | [03-竞品分析报告.md](03-竞品分析报告.md) | v0.2 | 22 个详细竞品 + 8 个补充；来源 S1–S38；待用户核对 C-01~C-06 |
| 四 PRD | [04-PRD.md](04-PRD.md) | v0.2 | 独立评审 6 blocker 已关闭；待用户评审 |
| 五 交互原型 | [05-原型/index.html](05-原型/index.html) | v0.1 | 内部走查通过；同学试用待组织 |
| 六 开发 MVP | [06-MVP/](06-MVP/) | v0.1 | Mock 主流程通过；真实 Stage 1 + Schema repair 通过；完整 DoD 未达 |

## 5. 当前状态与限制（请如实阅读）

- **MVP 可运行**：`MOCK_LLM=1` 下 3 篇真实 PDF 跑通完整路线；6 缺口 / 3 问题 / 3 题目；证据定位 28/30（93%）；canvas 原页、文本高亮、Markdown 导出可用；19/19 自动化测试通过。
- **真实 API 仅验证 Stage 1**：DeepSeek Stage 1 返回合法 JSON；首次 5 条短引文被 Schema 拒绝，repair 后 0 错误；完整真实三阶段未跑。
- **未达到完整 DoD**：10 篇 Release 语料、30 篇压力、Safari/Edge 矩阵、完整异常/安全矩阵、目标用户试用、P1 持久化等未完成。详见 [06-MVP/测试报告.md](06-MVP/测试报告.md) 与 [06-MVP/验收报告.md](06-MVP/验收报告.md)。
- **三权分立未完全满足**：独立 Dev agent 被本会话环境安全策略中止；独立 Test/Accept 未运行；用户选择由主会话在部分产物上收尾。详见 [过程证据/05-原型试用与MVP三权分立记录.md](过程证据/05-原型试用与MVP三权分立记录.md)。
- **原型不是真实分析**：`05-原型/` 只显示文件清单、不解析正文、不调用 API；截图是演示数据。
- **GitHub Pages 不适用**：本项目是本地 Node 服务 + 用户自配 API Key，GitHub Pages 只能托管静态文件，无法运行 `server.js`。请在本地运行；若要公网部署，需要 Render / Railway 等支持 Node 服务的平台，并自行处理 Key 与隐私。

## 6. 过程证据

- [过程证据/README.md](过程证据/README.md)：证据索引与阅读顺序
- [过程证据/01-用户提示词全文.md](过程证据/01-用户提示词全文.md)：六阶段用户提示词与选择
- [过程证据/02-关键对话时间线.md](过程证据/02-关键对话时间线.md)：关键事件与决策
- [过程证据/04-PRD-独立评审记录.md](过程证据/04-PRD-独立评审记录.md)：PRD 评审问题清单与处置
- [dialog.md](dialog.md) / [CHANGELOG.md](CHANGELOG.md)：决策台账与版本记录

## 7. 隐私与安全

- 仓库**不包含** `.claude/settings.json`、API Key、`.env`、浏览器会话或未发表论文正文。
- 已扫描：完整项目内真实 DeepSeek Key 出现 0 次。
- 上传副本已将本机绝对路径替换为 `<project-root>`；不含 `.claude/`、`.env` 或未发表论文正文。
- 服务默认只绑定 `127.0.0.1`；session token、Host/Origin 校验、路径穿越/SSRF 防护、CSP、请求体上限、默认零请求日志。
- 不要把 Key 写进代码、README、导出文件或提交到仓库；不要把本工具直接暴露到公网。
- 文献在浏览器本地解析，只有必要文本块发送到你配置的 LLM；原文件不上传。

## 8. 复现测试

```bash
cd 06-MVP
node --test tests/*.test.mjs     # 19/19
```

真实 API 测试不要把 Key 写入文件；用设置页或环境变量临时传入。

## 9. 说明

本项目为研究生 AI 协作开发实践课程作业，采用纯文件版本管理（`versions/` + `CHANGELOG.md`），未使用 git 作为版本管理；本 GitHub 仓库仅用于交付与展示。
