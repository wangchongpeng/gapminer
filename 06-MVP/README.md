# 研隙 GapMiner · MVP v0.1

本地优先的 AI 文献缺口挖掘工具。导入一批文本型 PDF，浏览器本地按页解析，三阶段调用你配置的 DeepSeek（OpenAI 兼容）接口：

> 输入文献 → 抽取证据 → 找到研究缺口 → 给出带证据的研究问题与题目建议

每条缺口 / 问题 / 题目都附原文证据，点击可打开 PDF 原页（canvas）并高亮引文；未定位的证据会显式标记，不隐藏。

## 1. 快速开始

### 环境

- Node.js **22 LTS+**（本项目在 Node 24 上测试）
- Chrome / Edge / Safari 最近两个大版本
- 不需要 `npm install`；没有 npm 运行时依赖

### 离线 Mock 模式（不调用真实 API，推荐先用这个走流程）

```bash
cd 06-MVP
MOCK_LLM=1 node server.js
```

浏览器打开：<http://127.0.0.1:8787>

Mock 模式会返回确定性的三阶段 fixture，用于验证流程、Schema、证据定位、canvas 与导出；**不是真实文献分析结果**。

### 真实 API 模式

```bash
cd 06-MVP
node server.js
```

1. 打开 <http://127.0.0.1:8787>
2. 点右上角「设置」
3. 填写：
   - API 地址：`https://api.deepseek.com`
   - 模型：`deepseek-chat`（或你的账号可用模型）
   - API Key：你的 DeepSeek Key
4. 点「测试连接」，成功后保存
5. 导入 1–30 篇文本型 PDF，点「开始分析」

Key 只保存在浏览器 localStorage，并随请求头发送给本机服务；服务端只在内存中使用，不写日志、不落盘。

### npm 脚本（可选）

```bash
npm run mock    # 等价 MOCK_LLM=1 node server.js
npm start       # 真实 API 模式
npm test        # node --test tests/*.test.mjs
```

## 2. 功能

- **PDF 导入与解析**：pdf.js 本地解析，按页保留文本、页码、字符数；扫描版 / 加密 / 损坏 / 超限有提示。
- **三阶段分析**：
  1. Stage 1：逐篇 / 逐块抽取画像与候选缺口；
  2. Stage 2：跨文献综合、缺口去重与矛盾识别；
  3. Stage 3：由最终缺口生成研究问题与题目建议。
- **证据定位**：`paper_id + page + quote`；支持跨页、断词、重复引文、截断区；状态为「引文可定位 / 未定位 / 过短 / 未发送」。
- **证据查看器**：canvas 渲染 PDF 原页 + 文本面板高亮；定位 ≠ 支持结论。
- **结果页**：文献画像、缺口、研究问题、题目建议；置信度、定位率、调用次数、Token；三层互跳；筛选/排序；候选题目。
- **导出**：Markdown + JSON；未定位证据二次确认；可仅导出已定位证据；不含 API Key。
- **异常与恢复**：401/402/404/429/5xx/超时/JSON 失败/加密 PDF/端口占用等；取消、继续、失败项重试、部分成功。
- **本地优先**：服务只绑定 `127.0.0.1`；session token、Host/Origin 校验、路径穿越与 SSRF 防护、CSP、请求体上限；默认零请求日志。

## 3. 数据流与隐私

```text
PDF 文件 → 浏览器 pdf.js 解析（原文件不上传）
        → 必要文本块 → 本机 Node 服务（仅内存转发）
        → 你配置的 LLM API（默认 DeepSeek）
```

- PDF 原文、解析文本、结果只在本机内存；可选本地保存（P1）由用户控制。
- 服务端不记录请求体、文献内容、API Key；`--verbose` 只记录方法 / 路径 / 状态 / 耗时，默认关闭。
- 无遥测、无第三方分析脚本、不加载 CDN。
- 不要把本工具部署到公网；不要把他人的 Key 写进代码或分享给他人。

## 4. 目录

```text
06-MVP/
├── server.js              # 本地服务 + API 代理 + Mock
├── package.json
├── README.md
├── 开发计划.md
├── 测试报告.md
├── 验收报告.md
├── public/
│   ├── index.html
│   ├── styles.css
│   ├── app.js             # 三阶段编排 / 渲染 / 定位 / 导出
│   ├── package.json       # 让 Node 测试按 ESM 读取 public/lib
│   ├── lib/
│   │   ├── prompt.js      # 三阶段提示词
│   │   ├── schema.js      # Schema v2 校验 / 修复
│   │   ├── verify.js      # 证据定位
│   │   ├── merge.js       # 合并去重
│   │   └── export.js      # Markdown / JSON 导出
│   └── vendor/            # pdf.js 5.4.149 + LICENSE
└── tests/
    ├── unit.test.mjs      # 19 个单元/集成用例
    └── server.test.mjs    # 本地服务集成测试
```

## 5. 配置

| 环境变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8787` | 本地端口 |
| `MOCK_LLM` | 未设置 | `1` 时 `/api/analyze` 返回确定性 fixture，不调用真实 API |
| `--verbose` | 关闭 | 只记录请求元数据；不记录请求体 / Key / 文献内容 |

## 6. 测试

```bash
cd 06-MVP
node --test tests/*.test.mjs
```

当前结果：**19/19 通过**（2026-11-29）。测试报告见 `测试报告.md`。

## 7. 已知限制（MVP v0.1）

- 仅支持文本型 PDF；扫描版 / 图片型不支持 OCR；加密 PDF 需先解密。
- 真实 API 的三阶段调用耗时与费用取决于文献量、模型与网络；建议先用 3 篇小批量验证。
- 本次完成的是 P0 主路线；P1（持久化、重复检测、价格预估等）可能部分实现或未完成，详见 `验收报告.md`。
- 本次未完成完整的 10 篇 Release 语料、30 篇压力、Safari/Edge 矩阵、提示注入与全部错误码测试；详见测试报告的覆盖表。
- **三权分立限制**：独立 Dev/Test/Accept agent 被当前会话的环境安全策略中止；本 MVP 由主会话在 Dev 部分产物上完成并自测，Test/Accept 报告为自测性质，不构成独立验收。最终验收权归用户。

## 8. 常见问题

- **页面空白 / 一直载入**：确认 `node server.js` 仍在运行；打开的是 `http://127.0.0.1:8787`，不是 `file://`。
- **8787 被占用**：`PORT=8788 node server.js`，并打开对应端口。
- **401 / 403**：检查 Key、模型名与 API 地址；本地服务还会校验 session token，刷新页面后重试。
- **429 / 402**：额度或频率限制；稍后重试或检查账户余额。
- **PDF 解析失败**：确认是文本型 PDF；扫描版需要 OCR，加密 PDF 需要密码。
- **证据未定位**：定位只证明引文能在原文找到，不等于结论成立；请打开原页核对上下文。
- **pdf.js 缺失**：确认 `public/vendor/pdf.min.mjs` 与 `pdf.worker.min.mjs` 存在；服务启动时会尝试从 `/tmp/pdfjs` 复制，仓库交付版已包含。

## 9. 交付状态

- MVP v0.1：可运行，Mock 主流程完整通过；真实 API Stage 1 + Schema 修复通过。
- 独立 Test / Accept 未运行；完整 DoD 仍有未覆盖项。详见 `测试报告.md` 与 `验收报告.md`。
- 最终验收需用户按 `04-PRD.md` 组织目标用户试用与课程评审。
