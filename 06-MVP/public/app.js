/**
 * 研隙 GapMiner 前端编排
 * - PDF.js 本地解析（不把 PDF 上传到服务端）
 * - 三阶段真实 API 调用（前端并发 3 / 2 / 2）
 * - Schema v2 校验、一次修复重试
 * - 证据定位 / canvas 原页 / 文本高亮 / 导出 / 可选本地持久化
 */

import {
  buildStage1Input, stage1Messages,
  buildStage2Input, stage2Messages,
  buildStage3Input, stage3Messages,
  buildRepairMessages
} from './lib/prompt.js';
import {
  APP_VERSION, PROMPT_VERSION, SCHEMA_VERSION,
  extractJson, validateStage, sanitizeFinal, GAP_TYPES
} from './lib/schema.js';
import {
  verifyResult, isLocatedStatus, statusLabel, EVIDENCE_STATUS
} from './lib/verify.js';
import {
  mergeStage1, mergeGaps, mergeStage3, buildManifestPapers, buildRelations
} from './lib/merge.js';
import {
  buildExportJson, buildExportMarkdown, exportFilename,
  gapTypeLabel, confidenceLabel, basisLabel, safeBaseUrlInfo
} from './lib/export.js';

const TOKEN = (document.querySelector('meta[name="gapminer-token"]')?.content || '').trim();
const SETTINGS_KEY = 'gapminer.settings.v1';
const FILE_LIMIT = 30;
const FILE_SIZE_LIMIT = 20 * 1024 * 1024;
const BATCH_SIZE_LIMIT = 100 * 1024 * 1024;
const BATCH_CHAR_LIMIT = 300000;
const PAPER_CHAR_LIMIT = 60000;
const STAGE_INPUT_CHAR_LIMIT = 20000;
const STAGE2_BATCH_BUDGET = 18800;
const STAGE3_BATCH_BUDGET = 18800;
const PIPELINE_DEADLINE_MS = 900000;
const CALL_TIMEOUT_MS = 130000;
const STAGE_MAX_TOKENS = { stage1: 2048, stage2: 3072, stage3: 3072 };
const STAGE_CONCURRENCY = { stage1: 3, stage2: 2, stage3: 2 };
const RETRYABLE_CODES = new Set(['E-09', 'E-10', 'E-18', 'E-19', 'E-21']);

const ERROR_TEXT = {
  'E-01': '请先选择至少 1 篇 PDF',
  'E-02': '仅支持 PDF；请转换格式',
  'E-03': '单批最多 30 篇，请分批',
  'E-04': '文件过大；请压缩或分批',
  'E-05': '未检测到可提取文本；请使用文本型 PDF 或先 OCR',
  'E-06': '文本超过单批上限；请移除或分批',
  'E-07': '请先在设置中填写 API Key',
  'E-08': 'Key 无效或无权限；请检查 Key 与模型',
  'E-09': '请求过多或额度不足；请稍后重试',
  'E-10': '请求超过 120 秒；请检查网络或换模型',
  'E-11': '模型返回不是有效 JSON；已自动重试',
  'E-12': '结果不符合 Schema v2；已修复一次，仍需检查',
  'E-13': '未发现足够证据的缺口；建议补充文献或调整主题',
  'E-14': '请求被模型拒绝；请减少本批文本或检查模型',
  'E-15': '输出被截断；请缩小本阶段输出或分批',
  'E-16': '账户余额不足；请充值或换 Key',
  'E-17': '模型或地址不存在；请检查设置',
  'E-18': '模型服务暂时不可用；请稍后重试',
  'E-19': '模型未返回有效内容；请重试或换模型',
  'E-20': 'PDF 无法解析；请解密或换文件',
  'E-21': '无法连接模型服务；请检查网络/代理/证书',
  'E-22': '端口被占用；请用 PORT=8788 node server.js',
  'E-23': '浏览器存储不可用；本次不保存，分析可继续',
  'E-24': '同名文件；已自动加序号，请确认是否重复'
};

const TYPE_LABELS = Object.freeze({
  method: '方法缺口',
  population: '对象/人群缺口',
  mechanism: '机制缺口',
  measurement: '测量缺口',
  context: '情境缺口',
  contradiction: '矛盾/不一致'
});

const BASIS_LABELS = Object.freeze({ quote: '原文', inference: '推断', not_mentioned: '未提及' });
const CONF_LABELS = Object.freeze({ high: '高置信', medium: '中置信', low: '低置信' });
const GAP_TYPE_ORDER = new Map(GAP_TYPES.map((t, i) => [t, i]));

const DEFAULT_SETTINGS = Object.freeze({
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  key: '',
  inputPrice: '',
  outputPrice: '',
  saveRuns: true
});

const state = {
  booted: false,
  view: 'import',
  tokenOk: Boolean(TOKEN && TOKEN !== '__GAPMINER_TOKEN__'),
  health: null,
  healthError: null,
  mockMode: false,
  pdfjsPromise: null,
  pdfjsError: null,
  files: [],
  nextFileSeq: 1,
  nextPaperSeq: 1,
  topic: '',
  settings: { ...DEFAULT_SETTINGS },
  issues: [],
  parseQueueRunning: false,
  analysis: null,
  results: null,
  resultPages: new Map(),
  evidenceMap: null,
  relations: null,
  pdfDocs: new Map(),
  resultManifest: [],
  activeTab: 'gaps',
  filters: { type: 'all', confidence: 'all', paper: 'all', sort: 'confidence', unlocated: false },
  candidates: new Set(),
  drawer: { eid: null, page: null, matchIndex: 0, renderToken: 0, pdfTask: null, lastFocus: null },
  modal: null,
  modalResolve: null,
  pendingStart: false,
  pendingExport: null,
  restoreCandidate: null,
  storageUnavailable: false,
  lastSavedAt: null,
  busy: false
};

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

function $(sel, root = document) { return root.querySelector(sel); }
function $$(sel, root = document) { return Array.from(root.querySelectorAll(sel)); }
function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}
function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}
function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function fmtNumber(n) {
  return (Number(n) || 0).toLocaleString('zh-CN');
}
function fmtTime(ms) {
  const s = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  return m + 'm ' + (s % 60) + 's';
}
function nowTime() {
  return new Date().toLocaleTimeString('zh-CN', { hour12: false });
}
function confRank(c) { return c === 'high' ? 3 : c === 'medium' ? 2 : 1; }
function confLabel(c) { return CONF_LABELS[c] || '未知置信'; }
function typeLabel(t) { return TYPE_LABELS[t] || t || '未知类型'; }
function basisBadge(basis) {
  return `<span class="badge ${esc(basis)}">${esc(BASIS_LABELS[basis] || basis)}</span>`;
}
function isAbortError(err) {
  return err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
}
function abortError() {
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}
function isLocated(ev) { return isLocatedStatus(ev && ev.status); }
function statusMeta(status) {
  switch (status) {
    case EVIDENCE_STATUS.LOCATED: return { cls: 'ok', short: '可定位', label: '引文可定位' };
    case EVIDENCE_STATUS.CROSS_PAGE: return { cls: 'ok', short: '跨页可定位', label: '引文跨页可定位' };
    case EVIDENCE_STATUS.TOO_SHORT: return { cls: 'warn', short: '过短', label: '引文过短，不计入定位' };
    case EVIDENCE_STATUS.NOT_IN_SENT_TEXT: return { cls: 'warn', short: '页不存在', label: '页码不存在或该页未提供' };
    case EVIDENCE_STATUS.NOT_GROUNDED: return { cls: 'danger', short: '未发送', label: '引文落在未发送/截断区间' };
    default: return { cls: 'danger', short: '未定位', label: '未在原文定位' };
  }
}
function truncateText(text, n) {
  const s = String(text == null ? '' : text);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
function uid(prefix = 'R') {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return prefix + Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}
function addUnique(list, value) {
  if (!list.includes(value)) list.push(value);
}
function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(abortError()); return; }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}
function parseJsonOrNull(raw) {
  try { return JSON.parse(raw); } catch (e) { return null; }
}
function sha256Hex(buffer) {
  return crypto.subtle.digest('SHA-256', buffer).then(digest =>
    Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('')
  );
}
function estimateTokens(chars) {
  // 粗略：中文字符占比未知时混合估算。PRD 公式为 zh*0.8 + en/4。
  const n = Number(chars) || 0;
  return Math.round(n * 0.42);
}
function detectLanguage(papers) {
  const sample = (papers || []).map(p => (p.pages || []).map(pg => pg.text).join(' ')).join(' ').slice(0, 20000);
  const cjk = (sample.match(/[㐀-鿿]/g) || []).length;
  const latin = (sample.match(/[A-Za-z]/g) || []).length;
  if (cjk && latin > cjk * 0.6) return 'mixed';
  if (cjk) return 'zh';
  return 'en';
}
function sanitizeTitle(raw, fallback) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!t) return fallback;
  return t.length > 240 ? t.slice(0, 240) : t;
}

class AppError extends Error {
  constructor(code, message, extra = {}) {
    super(message || ERROR_TEXT[code] || '请求失败');
    this.name = 'AppError';
    this.code = code;
    this.details = Array.isArray(extra.details) ? extra.details : [];
    this.retryAfter = extra.retryAfter || null;
    this.upstreamStatus = extra.upstreamStatus || null;
    this.fatal = Boolean(extra.fatal);
  }
}

function normalizeError(err, fallbackCode = 'E-21') {
  if (err instanceof AppError) return err;
  if (isAbortError(err)) return abortError();
  const code = err && err.code && /^E-\d\d$/.test(err.code) ? err.code : fallbackCode;
  const message = (err && err.message) || ERROR_TEXT[code] || '请求失败';
  return new AppError(code, message, {
    details: Array.isArray(err && err.details) ? err.details : [],
    upstreamStatus: err && err.upstreamStatus,
    retryAfter: err && err.retryAfter
  });
}

function addIssue(code, message, level = 'error') {
  const text = message || ERROR_TEXT[code] || '';
  if (state.issues.some(x => x.code === code && x.message === text)) return;
  state.issues.push({ code, message: text, level, at: Date.now() });
  if (state.issues.length > 12) state.issues.shift();
  toast(`${code} · ${text}`, level === 'warn' ? 'warn' : 'err');
}

function toast(message, type = '') {
  const root = $('#toast-root');
  if (!root) return;
  const div = document.createElement('div');
  div.className = 'toast ' + type;
  div.textContent = String(message);
  root.appendChild(div);
  requestAnimationFrame(() => div.classList.add('show'));
  setTimeout(() => {
    div.classList.remove('show');
    setTimeout(() => div.remove(), 240);
  }, 3200);
}

/* ------------------------------------------------------------------ */
/* 设置 / 本地存储                                                     */
/* ------------------------------------------------------------------ */

function normalizeBaseUrlInput(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function settingsConfigured() {
  return state.mockMode || Boolean(String(state.settings.key || '').trim());
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== 'object') return;
    state.settings = {
      ...DEFAULT_SETTINGS,
      baseUrl: typeof saved.baseUrl === 'string' && saved.baseUrl.trim() ? saved.baseUrl.trim() : DEFAULT_SETTINGS.baseUrl,
      model: typeof saved.model === 'string' && saved.model.trim() ? saved.model.trim() : DEFAULT_SETTINGS.model,
      key: typeof saved.key === 'string' ? saved.key : '',
      inputPrice: saved.inputPrice == null ? '' : String(saved.inputPrice),
      outputPrice: saved.outputPrice == null ? '' : String(saved.outputPrice),
      saveRuns: saved.saveRuns !== false
    };
  } catch (e) {
    state.storageUnavailable = true;
  }
}

function persistSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      baseUrl: state.settings.baseUrl,
      model: state.settings.model,
      key: state.settings.key,
      inputPrice: state.settings.inputPrice,
      outputPrice: state.settings.outputPrice,
      saveRuns: state.settings.saveRuns
    }));
    return true;
  } catch (e) {
    state.storageUnavailable = true;
    toast('E-23 · 浏览器存储不可用；设置仅保留在本次页面内', 'warn');
    return false;
  }
}

function priceEstimate(estTokens) {
  const inPrice = Number(state.settings.inputPrice);
  const outPrice = Number(state.settings.outputPrice);
  if (!Number.isFinite(inPrice) || !Number.isFinite(outPrice) || (inPrice <= 0 && outPrice <= 0)) return null;
  const prompt = Number(estTokens) || 0;
  const completion = Math.round(prompt * 0.18);
  const cost = (prompt / 1e6) * Math.max(0, inPrice) + (completion / 1e6) * Math.max(0, outPrice);
  return { prompt, completion, cost };
}

/* ------------------------------------------------------------------ */
/* IndexedDB（只保留最近一次结果；不保存 PDF bytes / API Key）          */
/* ------------------------------------------------------------------ */

const DB_NAME = 'gapminer';
const DB_STORE = 'runs';

function openDb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) { reject(new Error('IndexedDB unavailable')); return; }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE, { keyPath: 'run_id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB blocked'));
  });
}

async function saveRunRecord(record) {
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      const store = tx.objectStore(DB_STORE);
      store.clear();
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted'));
    });
  } finally {
    db.close();
  }
}

async function loadLatestRunRecord() {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readonly');
      const store = tx.objectStore(DB_STORE);
      const req = store.getAll();
      req.onsuccess = () => {
        const items = Array.isArray(req.result) ? req.result : [];
        items.sort((a, b) => String(b.generated_at || '').localeCompare(String(a.generated_at || '')));
        resolve(items[0] || null);
      };
      req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
    });
  } finally {
    db.close();
  }
}

async function clearRunRecords() {
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(DB_STORE, 'readwrite');
      tx.objectStore(DB_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB clear failed'));
    });
  } finally {
    db.close();
  }
}

function resultsPagesObject() {
  const out = {};
  for (const [paperId, pages] of state.resultPages.entries()) {
    out[paperId] = pages;
  }
  return out;
}

async function persistCurrentRun() {
  if (!state.results || !state.settings.saveRuns) return;
  const record = {
    run_id: state.results.run_id,
    generated_at: state.results.generated_at || new Date().toISOString(),
    app_version: APP_VERSION,
    result: state.results,
    pages: resultsPagesObject(),
    manifest: state.resultManifest || [],
    candidates: Array.from(state.candidates),
    settings_snapshot: {
      baseUrl: state.settings.baseUrl,
      model: state.settings.model,
      inputPrice: state.settings.inputPrice,
      outputPrice: state.settings.outputPrice
    }
  };
  try {
    await saveRunRecord(record);
    state.lastSavedAt = new Date().toISOString();
  } catch (e) {
    if (!state.storageUnavailable) {
      state.storageUnavailable = true;
      toast('E-23 · 浏览器存储不可用；本次结果不会被保存，分析仍可继续', 'warn');
    }
  }
}

/* ------------------------------------------------------------------ */
/* 本地 API 调用                                                       */
/* ------------------------------------------------------------------ */

function apiHeaders(extra = {}) {
  return {
    'x-gapminer-token': TOKEN,
    ...extra
  };
}

async function fetchHealth() {
  const res = await fetch('/api/health', {
    method: 'GET',
    headers: apiHeaders(),
    cache: 'no-store',
    credentials: 'same-origin'
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) {}
  if (!res.ok) {
    const message = data && data.message ? data.message : `本地服务响应异常（HTTP ${res.status}）`;
    throw new AppError(data && data.error_code === 'LOCAL_AUTH' ? 'LOCAL_AUTH' : 'E-21', message);
  }
  if (!data || !data.ok) throw new AppError('E-21', '本地服务健康检查失败');
  return data;
}

async function callAnalyzeApi(a, { stage, messages, maxTokens }) {
  const controller = new AbortController();
  let timedOut = false;
  const onMainAbort = () => controller.abort();
  if (a.controller && a.controller.signal) a.controller.signal.addEventListener('abort', onMainAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, CALL_TIMEOUT_MS);
  a.actualCalls = (a.actualCalls || 0) + 1;
  const body = {
    baseUrl: state.settings.baseUrl,
    model: state.settings.model,
    apiKey: state.settings.key,
    stage,
    call_index: a.actualCalls,
    total_calls: a.plannedCalls || 0,
    messages,
    temperature: 0,
    max_tokens: maxTokens,
    response_format: { type: 'json_object' },
    timeout_ms: 120000
  };
  try {
    const res = await fetch('/api/analyze', {
      method: 'POST',
      headers: apiHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      signal: controller.signal,
      credentials: 'same-origin',
      cache: 'no-store'
    });
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) {}
    if (!res.ok) {
      const code = data && data.error_code ? data.error_code : 'E-21';
      throw new AppError(code, (data && data.message) || `本地服务响应异常（HTTP ${res.status}）`, {
        upstreamStatus: data && data.upstream_status
      });
    }
    if (!data || !data.ok) {
      throw new AppError(
        (data && data.error_code) || 'E-19',
        (data && data.message) || '模型调用失败',
        {
          upstreamStatus: data && data.upstream_status,
          retryAfter: data && data.retry_after,
          details: data && data.details
        }
      );
    }
    if (typeof data.content !== 'string' || !data.content.trim()) {
      throw new AppError('E-19', ERROR_TEXT['E-19']);
    }
    if (data.usage && typeof data.usage === 'object') {
      a.usage.prompt_tokens += Number(data.usage.prompt_tokens) || 0;
      a.usage.completion_tokens += Number(data.usage.completion_tokens) || 0;
      a.usage.total_tokens += Number(data.usage.total_tokens) || 0;
    }
    if (data.mock) state.mockMode = true;
    return { content: data.content, finish_reason: data.finish_reason || 'stop', usage: data.usage || null };
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (a.cancelRequested && a.controller && a.controller.signal.aborted) throw abortError();
    if (timedOut) throw new AppError('E-10', ERROR_TEXT['E-10']);
    if (a.controller && a.controller.signal.aborted) throw abortError();
    if (isAbortError(err) || controller.signal.aborted) throw abortError();
    throw new AppError('E-21', '无法连接本地服务；请确认 node server.js 仍在运行');
  } finally {
    clearTimeout(timer);
    if (a.controller && a.controller.signal) a.controller.signal.removeEventListener('abort', onMainAbort);
  }
}

function messagesForStage(stage, input) {
  if (stage === 'stage1') return stage1Messages(input);
  if (stage === 'stage2') return stage2Messages(input);
  if (stage === 'stage3') return stage3Messages(input);
  throw new AppError('E-14', '未知分析阶段');
}

async function callStageWithRepair(a, task) {
  const maxTokens = STAGE_MAX_TOKENS[task.stage] || 3072;
  const messages = messagesForStage(task.stage, task.input);
  const first = await callAnalyzeApi(a, { stage: task.stage, messages, maxTokens });
  let parsed = null;
  let parseFailure = null;
  try {
    parsed = extractJson(first.content);
  } catch (e) {
    parseFailure = e;
  }
  if (!parseFailure) {
    const errors = validateStage(task.stage, parsed, task.context || {});
    if (!errors.length) return { data: parsed };
    return repairOnce(a, task, first.content, errors, 'E-12');
  }
  // JSON 解析失败：允许一次精简修复重试。
  return repairOnce(a, task, first.content, [parseFailure.message || 'JSON 解析失败'], 'E-11');
}

async function repairOnce(a, task, invalidContent, errors, initialCode) {
  pushLog(a, 'warn', `${task.stage} 输出未通过校验，自动修复一次`);
  const repairMessages = buildRepairMessages({
    stage: task.stage,
    errors,
    invalidOutput: (() => {
      try { return extractJson(invalidContent); } catch (e) { return String(invalidContent || '').slice(0, 50000); }
    })(),
    originalInput: task.input
  });
  const repaired = await callAnalyzeApi(a, {
    stage: task.stage,
    messages: repairMessages,
    maxTokens: STAGE_MAX_TOKENS[task.stage] || 3072
  });
  let parsed = null;
  try {
    parsed = extractJson(repaired.content);
  } catch (e) {
    throw new AppError('E-11', `模型修复后仍不是有效 JSON：${truncateText(e.message || '', 100)}`, {
      details: errors.slice(0, 8)
    });
  }
  const secondErrors = validateStage(task.stage, parsed, task.context || {});
  if (secondErrors.length) {
    throw new AppError('E-12', ERROR_TEXT['E-12'], { details: secondErrors.slice(0, 12) });
  }
  return { data: parsed };
}

async function executeTaskWithRetry(a, task) {
  let attempt = 0;
  for (;;) {
    try {
      return await callStageWithRepair(a, task);
    } catch (err) {
      if (isAbortError(err)) throw err;
      const appErr = normalizeError(err, 'E-21');
      if (attempt < 1 && RETRYABLE_CODES.has(appErr.code)) {
        attempt++;
        const wait = Math.min(5000, Number(appErr.retryAfter || 0) * 1000 || 1000);
        pushLog(a, 'warn', `${task.label} 遇到 ${appErr.code}，1 次重试`);
        await abortableDelay(wait, a.controller.signal);
        continue;
      }
      throw appErr;
    }
  }
}

function pushLog(a, kind, text) {
  if (!a) return;
  a.logs.push({ kind, text: String(text || ''), time: nowTime() });
  if (a.logs.length > 30) a.logs.shift();
}

/* ------------------------------------------------------------------ */
/* PDF 解析                                                            */
/* ------------------------------------------------------------------ */

async function loadPdfjs() {
  if (state.pdfjsError) throw state.pdfjsError;
  if (!state.pdfjsPromise) {
    state.pdfjsPromise = import('./vendor/pdf.min.mjs').then(mod => {
      if (!mod || !mod.getDocument || !mod.GlobalWorkerOptions) {
        throw new Error('PDF.js 模块格式不正确');
      }
      mod.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.min.mjs', import.meta.url).href;
      return mod;
    }).catch(err => {
      state.pdfjsError = new AppError(
        'E-20',
        'PDF.js 本地资源不可用。请确认 public/vendor/pdf.min.mjs 与 pdf.worker.min.mjs 存在，并重启服务。'
      );
      throw state.pdfjsError;
    });
  }
  return state.pdfjsPromise;
}

function pdfPasswordError(err) {
  if (!err) return false;
  if (err.name === 'PasswordException') return true;
  // PDF.js: 1 = NEED_PASSWORD, 2 = INCORRECT_PASSWORD
  return err.code === 1 || err.code === 2;
}

async function openPdfDocument(buffer, filename) {
  const pdfjs = await loadPdfjs();
  let passwordAttempts = 0;
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: true,
    disableAutoFetch: true,
    disableStream: true,
    onPassword: (callback) => {
      passwordAttempts++;
      askPassword(filename, passwordAttempts).then(pw => {
        if (pw == null) callback(null);
        else callback(pw);
      }).catch(() => callback(null));
    }
  });
  try {
    const doc = await loadingTask.promise;
    return { doc, loadingTask };
  } catch (err) {
    try { await loadingTask.destroy(); } catch (e) {}
    throw err;
  }
}

function reconstructPage(items, viewportWidth) {
  const cleaned = (Array.isArray(items) ? items : [])
    .filter(item => item && typeof item.str === 'string' && item.str.length)
    .map(item => {
      const tr = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
      return {
        str: item.str,
        x: Number(tr[4]) || 0,
        y: Number(tr[5]) || 0,
        width: Number(item.width) || 0,
        height: Math.abs(Number(tr[3]) || Number(tr[0]) || 10),
        hasEOL: Boolean(item.hasEOL)
      };
    });
  if (!cleaned.length) return { text: '', complex: false };

  // 先按 y 聚合成视觉行，再在行内按 x 排序。
  const sortedByY = cleaned.slice().sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const lines = [];
  for (const item of sortedByY) {
    const tolerance = Math.max(2, Math.min(7, item.height * 0.45));
    let line = lines.length ? lines[lines.length - 1] : null;
    if (!line || Math.abs(line.y - item.y) > tolerance) {
      line = { y: item.y, items: [] };
      lines.push(line);
    }
    line.items.push(item);
  }
  for (const line of lines) line.items.sort((a, b) => a.x - b.x);

  const lineTexts = [];
  for (const line of lines) {
    let text = '';
    let prev = null;
    for (const item of line.items) {
      if (prev) {
        const gap = item.x - (prev.x + prev.width);
        const noLeadingSpace = text.endsWith(' ') || /^\s/.test(item.str);
        const bothCjk = /[㐀-鿿]$/.test(text) && /^[㐀-鿿]/.test(item.str);
        let prevCh = text.slice(-1);
        let nextCh = item.str.slice(0, 1);
        const shouldSpace = !noLeadingSpace && !bothCjk && gap > Math.max(1.2, Math.min(10, item.height * 0.22)) &&
          /[\p{L}\p{N}]/u.test(prevCh) && /[\p{L}\p{N}]/u.test(nextCh);
        if (shouldSpace && !text.endsWith(' ')) text += ' ';
      }
      text += item.str;
      if (item.hasEOL && !text.endsWith('\n')) text += '\n';
      prev = item;
    }
    lineTexts.push(text);
  }

  let text = lineTexts.join('\n')
    .replace(/­/g, '')
    .replace(/([A-Za-z])-[ \t]*\n[ \t]*([a-z])/g, '$1$2')
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  // 双栏/复杂版面检测：同一视觉行同时出现明显左右两簇文本。
  let complex = false;
  if (viewportWidth && cleaned.length >= 12) {
    let rowsWithBoth = 0;
    const rowBuckets = new Map();
    for (const item of cleaned) {
      const key = Math.round(item.y / 3);
      if (!rowBuckets.has(key)) rowBuckets.set(key, { left: 0, right: 0 });
      const bucket = rowBuckets.get(key);
      if (item.x < viewportWidth * 0.44) bucket.left++;
      else if (item.x > viewportWidth * 0.52) bucket.right++;
    }
    for (const bucket of rowBuckets.values()) if (bucket.left > 0 && bucket.right > 0) rowsWithBoth++;
    complex = rowsWithBoth >= 4;
  }
  return { text, complex };
}

function aggregateRanges(pages) {
  const nums = Array.from(new Set(pages.map(p => Number(p.page)).filter(n => Number.isInteger(n)))).sort((a, b) => a - b);
  const ranges = [];
  for (const n of nums) {
    const last = ranges[ranges.length - 1];
    if (last && n === last.page_end + 1) last.page_end = n;
    else ranges.push({ page_start: n, page_end: n });
  }
  return ranges;
}

function preparePaperBudget(rec) {
  const pages = Array.isArray(rec.pages) ? rec.pages : [];
  const sentPages = [];
  const truncated = new Set();
  let remaining = PAPER_CHAR_LIMIT;
  for (const pg of pages) {
    if (remaining <= 0) { truncated.add(pg.page); continue; }
    const text = String(pg.text == null ? '' : pg.text);
    if (!text.length) {
      if (!sentPages.length && remaining > 0) sentPages.push({ page: pg.page, text: '' });
      continue;
    }
    if (text.length <= remaining) {
      sentPages.push({ page: pg.page, text });
      remaining -= text.length;
    } else if (!sentPages.length) {
      // 极端长页：只能保留发送上限内的连续前缀；全文仍用于定位。
      sentPages.push({ page: pg.page, text: text.slice(0, remaining) });
      truncated.add(pg.page);
      remaining = 0;
    } else {
      truncated.add(pg.page);
      remaining = 0;
    }
  }
  // 强制纳入且整篇没有文本：给模型一个明确的空页输入，避免崩溃。
  if (!sentPages.length && rec.include && pages.length) {
    sentPages.push({ page: pages[0].page || 1, text: '' });
  }
  const truncatedPages = Array.from(truncated).sort((a, b) => a - b);
  const sentRanges = aggregateRanges(sentPages.filter(pg => Number.isInteger(pg.page)));
  rec.sentPages = sentPages;
  rec.sentChars = sentPages.reduce((sum, pg) => sum + String(pg.text || '').length, 0);
  rec.truncatedPages = truncatedPages;
  rec.sentRanges = sentRanges;
  rec.wasTruncated = truncatedPages.length > 0;
  rec.sentPagesNums = sentPages.map(pg => pg.page);
}

async function parsePdfRecord(rec) {
  if (rec.status === 'parsing') return;
  if (rec.status === 'done' && rec.pdfDoc) return;
  rec.status = 'parsing';
  rec.progress = 0;
  rec.parseError = null;
  rec.pages = [];
  rec.textShort = false;
  rec.layoutComplex = false;
  rec.sha256 = rec.sha256 || '';
  rec.paperId = rec.paperId || ('P' + state.nextPaperSeq++);
  if (state.view === 'import') render();
  try {
    const buffer = await rec.file.arrayBuffer();
    rec.sha256 = await sha256Hex(buffer);
    // P1 重复检测：完整文件 SHA-256。
    const duplicate = state.files.find(other => other !== rec && other.sha256 && other.sha256 === rec.sha256 &&
      (other.status === 'done' || other.status === 'parsing'));
    if (duplicate) {
      rec.duplicate = true;
      rec.duplicateOf = duplicate.paperId;
      rec.include = false;
      toast(`E-24 · 检测到重复文件：${truncateText(rec.name, 34)}`, 'warn');
    }
    const { doc, loadingTask } = await openPdfDocument(buffer, rec.name);
    if (rec.removed) {
      try { await doc.destroy(); } catch (e) {}
      return;
    }
    if (!doc.numPages || doc.numPages < 1) {
      try { await doc.destroy(); } catch (e) {}
      throw new AppError('E-20', 'PDF 为 0 页或无法读取');
    }
    let metadataTitle = '';
    try {
      const meta = await doc.getMetadata();
      metadataTitle = meta && meta.info && meta.info.Title ? String(meta.info.Title) : '';
    } catch (e) {}
    rec.pdfDoc = doc;
    rec.pdfLoadingTask = loadingTask;
    rec.pageCount = doc.numPages;
    rec.titleLocal = sanitizeTitle(metadataTitle, rec.name.replace(/\.pdf$/i, ''));
    const pages = [];
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      if (rec.removed) break;
      const page = await doc.getPage(pageNo);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
      const rebuilt = reconstructPage(content.items, viewport.width);
      pages.push({ page: pageNo, text: rebuilt.text });
      if (rebuilt.complex) rec.layoutComplex = true;
      try { page.cleanup(); } catch (e) {}
      rec.progress = pageNo / doc.numPages;
      if (pageNo % 5 === 0 && state.view === 'import') {
        render();
        await delay(0);
      }
    }
    if (rec.removed) return;
    rec.pages = pages;
    rec.charCount = pages.reduce((sum, pg) => sum + pg.text.length, 0);
    rec.status = 'done';
    const avg = rec.pageCount ? rec.charCount / rec.pageCount : 0;
    rec.textShort = rec.charCount < 200 || avg < 20;
    if (rec.textShort) {
      rec.include = false;
      rec.warnings = rec.warnings || [];
      addUnique(rec.warnings, 'E-05');
    }
    if (rec.layoutComplex) {
      rec.warnings = rec.warnings || [];
      addUnique(rec.warnings, 'LAYOUT');
    }
    if (rec.duplicate) rec.include = false;
    // 默认只纳入文本型 PDF；用户可勾选强制纳入。
    const prior = rec.hadManualInclude;
    if (prior === true) rec.include = true;
    if (prior === false) rec.include = false;
    if (rec.textShort && prior !== true) rec.include = false;
    preparePaperBudget(rec);
    rec.progress = 1;
  } catch (err) {
    rec.status = 'error';
    rec.pages = [];
    rec.include = false;
    const isPw = pdfPasswordError(err);
    const appErr = normalizeError(err, 'E-20');
    let message;
    if (isAbortError(err)) message = 'PDF 解析被中断';
    else if (isPw) message = 'PDF 已加密或密码错误；请重试并输入正确密码，或换用未加密文件。';
    else if (err instanceof AppError) message = err.message;
    else message = 'PDF 无法解析：文件可能损坏、加密或不是文本型 PDF。' + (appErr.message && !/^[A-Za-z]/.test(appErr.message) ? ' ' + appErr.message : '');
    rec.parseError = { code: 'E-20', message };
  } finally {
    rec.parsingDone = true;
    if (state.view === 'import') render();
  }
}

async function processParseQueue() {
  if (state.parseQueueRunning) return;
  state.parseQueueRunning = true;
  try {
    for (;;) {
      const rec = state.files.find(f => f.status === 'pending' && !f.removed);
      if (!rec) break;
      await parsePdfRecord(rec);
    }
  } finally {
    state.parseQueueRunning = false;
    if (state.view === 'import') render();
  }
}

function addFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  let existingBytes = state.files.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
  let added = false;
  for (const file of files) {
    if (state.files.length >= FILE_LIMIT) {
      addIssue('E-03', '单批最多 30 篇，已忽略多余文件');
      break;
    }
    const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
    if (!isPdf) { addIssue('E-02', `已忽略非 PDF：${file.name}`); continue; }
    if (file.size > FILE_SIZE_LIMIT) { addIssue('E-04', `文件超过 20MB：${file.name}`); continue; }
    if (existingBytes + file.size > BATCH_SIZE_LIMIT) {
      addIssue('E-04', '整批文件超过 100MB；请移除或分批');
      break;
    }
    const nameCollision = state.files.some(f => f.name === file.name);
    if (nameCollision) addIssue('E-24', `同名文件已自动加序号：${file.name}`, 'warn');
    const rec = {
      fid: 'F' + state.nextFileSeq++,
      file,
      name: file.name,
      size: file.size,
      status: 'pending',
      progress: 0,
      paperId: '',
      pages: [],
      pageCount: 0,
      charCount: 0,
      sha256: '',
      titleLocal: file.name.replace(/\.pdf$/i, ''),
      include: true,
      duplicate: false,
      nameCollision,
      textShort: false,
      layoutComplex: false,
      warnings: [],
      parseError: null,
      pdfDoc: null,
      pdfLoadingTask: null,
      sentPages: [],
      sentChars: 0,
      truncatedPages: [],
      sentRanges: [],
      wasTruncated: false,
      hadManualInclude: undefined,
      removed: false
    };
    state.files.push(rec);
    existingBytes += file.size;
    added = true;
  }
  if (added) {
    // 新文件默认纳入，只有解析后确认扫描版/重复文件才排除。
    render();
    void processParseQueue();
  } else if (state.view === 'import') {
    render();
  }
}

function removeFile(fid) {
  const idx = state.files.findIndex(f => f.fid === fid);
  if (idx < 0) return;
  const rec = state.files[idx];
  if (rec.status === 'parsing') { toast('解析中的文件暂不能移除，请稍候', 'warn'); return; }
  rec.removed = true;
  if (rec.pdfDoc) { try { rec.pdfDoc.destroy(); } catch (e) {} }
  if (rec.pdfLoadingTask) { try { rec.pdfLoadingTask.destroy(); } catch (e) {} }
  state.files.splice(idx, 1);
  render();
}

function retryFile(fid) {
  const rec = state.files.find(f => f.fid === fid);
  if (!rec) return;
  if (rec.pdfDoc) { try { rec.pdfDoc.destroy(); } catch (e) {} }
  rec.pdfDoc = null;
  rec.pdfLoadingTask = null;
  rec.status = 'pending';
  rec.parseError = null;
  rec.progress = 0;
  rec.include = true;
  render();
  void processParseQueue();
}

function setFileInclude(fid, include) {
  const rec = state.files.find(f => f.fid === fid);
  if (!rec || rec.status !== 'done') return;
  rec.include = Boolean(include);
  rec.hadManualInclude = rec.include;
  if (rec.include && rec.textShort) toast('已强制纳入文本过短的文献；分析可能得不到证据', 'warn');
  if (rec.include && rec.duplicate) toast('已保留重复文件；会与第一个文件一起分析', 'warn');
  render();
}

function includedReadyFiles() {
  return state.files.filter(f => f.status === 'done' && f.include && !f.removed);
}

function paperSnapshot(rec) {
  preparePaperBudget(rec);
  return {
    id: rec.paperId,
    file: rec.name,
    title_local: rec.titleLocal || rec.name.replace(/\.pdf$/i, ''),
    pages: rec.pages.map(pg => ({ page: pg.page, text: pg.text })),
    sentPages: rec.sentPages.map(pg => ({ page: pg.page, text: pg.text })),
    sentChars: rec.sentChars,
    sentCharsTotal: rec.sentChars,
    truncatedPages: rec.truncatedPages.slice(),
    sentRanges: rec.sentRanges.map(r => ({ ...r })),
    wasTruncated: rec.wasTruncated,
    charCount: rec.charCount,
    pageCount: rec.pageCount,
    sha256: rec.sha256,
    layoutComplex: rec.layoutComplex,
    recordFid: rec.fid,
    pdfDoc: rec.pdfDoc,
    pdfLoadingTask: rec.pdfLoadingTask
  };
}

function manifestEntry(paper) {
  return {
    paper_id: paper.id,
    file: paper.file,
    size: state.files.find(f => f.paperId === paper.id)?.size || 0,
    sha256: paper.sha256,
    page_count: paper.pageCount,
    char_count: paper.charCount,
    title_local: paper.title_local,
    parser_version: 'pdfjs-5.4.149',
    was_truncated: Boolean(paper.wasTruncated),
    truncated_pages: paper.truncatedPages.slice(),
    sent_ranges: paper.sentRanges.map(r => ({ ...r })),
    sent_chars: paper.sentChars,
    layout_complex: Boolean(paper.layoutComplex)
  };
}

function pageCountsFor(papers) {
  const out = {};
  for (const p of papers) out[p.id] = p.pageCount;
  return out;
}

/* ------------------------------------------------------------------ */
/* 分析计划与执行                                                      */
/* ------------------------------------------------------------------ */

function chunkPagesForStage1(pages, limit = STAGE_INPUT_CHAR_LIMIT) {
  const clean = (Array.isArray(pages) ? pages : [])
    .filter(pg => pg && Number.isInteger(Number(pg.page)))
    .map(pg => ({ page: Number(pg.page), text: String(pg.text || '') }));
  if (!clean.length) return [[{ page: 1, text: '' }]];
  const chunks = [];
  let current = [];
  let currentChars = 0;
  const flush = () => {
    if (current.length) chunks.push(current);
    current = [];
    currentChars = 0;
  };
  for (const pg of clean) {
    const text = pg.text;
    if (text.length > limit) {
      flush();
      for (let at = 0; at < text.length; at += limit) {
        chunks.push([{ page: pg.page, text: text.slice(at, at + limit) }]);
      }
      continue;
    }
    if (currentChars + text.length > limit && current.length) flush();
    current.push({ page: pg.page, text });
    currentChars += text.length;
  }
  flush();
  return chunks.length ? chunks : [[{ page: 1, text: '' }]];
}

function makeTaskBase(stage, index, label, input, context) {
  return {
    key: `${stage}:${index}`,
    stage,
    index,
    label,
    input,
    context,
    status: 'pending',
    data: null,
    error: null,
    attempts: 0,
    usage: null
  };
}

function createStage1Plan(activePapers, topic) {
  const tasks = [];
  const corpusSize = activePapers.length;
  for (const paper of activePapers) {
    const chunks = chunkPagesForStage1(paper.sentPages.length ? paper.sentPages : [{ page: 1, text: '' }]);
    chunks.forEach((pages, ci) => {
      const input = buildStage1Input({
        paper: {
          id: paper.id,
          file: paper.file,
          title_local: paper.title_local,
          corpus_size: corpusSize
        },
        pages,
        topic
      });
      const context = {
        paperIds: [paper.id],
        pageCounts: { [paper.id]: paper.pageCount }
      };
      tasks.push(makeTaskBase(
        'stage1', tasks.length,
        `Stage 1 · ${paper.id} · 分块 ${ci + 1}/${chunks.length}`,
        input, context
      ));
      tasks[tasks.length - 1].paperId = paper.id;
      tasks[tasks.length - 1].chunkIndex = ci;
    });
  }
  return tasks;
}

function compactProfile(profile, includeEvidence = true) {
  const out = {};
  for (const key of ['research_problem', 'method', 'data', 'findings', 'limitations']) {
    const f = profile && profile[key];
    if (!f) {
      out[key] = { value: key === 'findings' || key === 'limitations' ? ['未提及'] : '未提及', basis: 'not_mentioned', evidence: [] };
      continue;
    }
    const copy = { value: f.value, basis: f.basis };
    if (includeEvidence && Array.isArray(f.evidence) && f.evidence.length) copy.evidence = f.evidence.slice(0, 1);
    else copy.evidence = [];
    out[key] = copy;
  }
  return out;
}

function createStage2Plan(a) {
  const profilePapers = a.stage1.profilePapers || [];
  const allCandidates = a.stage1.candidates || [];
  const activeById = new Map(a.activePapers.map(p => [p.id, p]));
  const pageCounts = pageCountsFor(a.activePapers);
  const papers = profilePapers
    .filter(p => activeById.has(p.id))
    .map(p => {
      const local = activeById.get(p.id);
      return {
        id: p.id,
        file: local.file,
        title_local: local.title_local,
        profile: compactProfile(p.profile, true),
        title_inferred: p.title_inferred
      };
    });
  if (!papers.length) return [];
  const groups = [];
  let index = 0;
  while (index < papers.length) {
    let count = Math.min(8, papers.length - index);
    let group = papers.slice(index, index + count);
    let groupIds = new Set(group.map(p => p.id));
    let candidates = allCandidates.filter(g => (g.evidence || []).some(ev => groupIds.has(String(ev.paper_id))));
    let input = buildStage2Input({ papers: group, candidateGaps: candidates, topic: state.topic, corpusSize: a.activePapers.length });
    // 保证单批输入大致 ≤20k：先压缩论文数，极端情况下丢弃超额候选缺口（不截断引文）。
    while (JSON.stringify(input).length > STAGE2_BATCH_BUDGET && group.length > 1) {
      group = group.slice(0, Math.max(1, Math.floor(group.length / 2)));
      groupIds = new Set(group.map(p => p.id));
      candidates = candidates.filter(g => (g.evidence || []).some(ev => groupIds.has(String(ev.paper_id))));
      input = buildStage2Input({ papers: group, candidateGaps: candidates, topic: state.topic, corpusSize: a.activePapers.length });
    }
    if (JSON.stringify(input).length > STAGE2_BATCH_BUDGET) {
      const kept = [];
      for (const g of candidates) {
        const trial = buildStage2Input({ papers: group, candidateGaps: [...kept, g], topic: state.topic, corpusSize: a.activePapers.length });
        if (JSON.stringify(trial).length <= STAGE2_BATCH_BUDGET) kept.push(g);
      }
      candidates = kept;
      input = buildStage2Input({ papers: group, candidateGaps: candidates, topic: state.topic, corpusSize: a.activePapers.length });
      if (JSON.stringify(input).length > STAGE2_BATCH_BUDGET) {
        group = group.map(p => ({ ...p, profile: compactProfile(p.profile, false) }));
        input = buildStage2Input({ papers: group, candidateGaps: candidates, topic: state.topic, corpusSize: a.activePapers.length });
      }
    }
    groups.push({ papers: group, candidates, input });
    index += group.length;
  }
  return groups.map((group, i) => {
    const ids = group.papers.map(p => p.id);
    const task = makeTaskBase(
      'stage2', i,
      `Stage 2 · 跨文献综合 · 第 ${i + 1}/${groups.length} 批`,
      group.input,
      { paperIds: ids, pageCounts }
    );
    task.batchIndex = i;
    return task;
  });
}

function createStage3Plan(a) {
  const gaps = a.stage2.gaps || [];
  if (!gaps.length) return [];
  const groups = [];
  let current = [];
  for (const gap of gaps) {
    const trial = [...current, gap];
    const input = buildStage3Input({ gaps: trial, topic: state.topic, paperCount: a.activePapers.length });
    if (current.length && JSON.stringify(input).length > STAGE3_BATCH_BUDGET) {
      groups.push(current);
      current = [gap];
    } else {
      current = trial;
    }
  }
  if (current.length) groups.push(current);
  const pageCounts = pageCountsFor(a.activePapers);
  return groups.map((group, i) => {
    const input = buildStage3Input({ gaps: group, topic: state.topic, paperCount: a.activePapers.length });
    const task = makeTaskBase(
      'stage3', i,
      `Stage 3 · 研究问题与题目 · 第 ${i + 1}/${groups.length} 批`,
      input,
      { paperIds: a.activePapers.map(p => p.id), pageCounts, gapIds: group.map(g => g.id) }
    );
    task.batchIndex = i;
    task.gapIds = group.map(g => g.id);
    return task;
  });
}

async function runStageTasks(a, stageKey, tasks, concurrency) {
  for (const t of tasks) {
    if (t.status === 'running') t.status = 'pending';
  }
  let cursor = 0;
  let finishedWorkers = 0;
  const workerCount = Math.max(1, Math.min(concurrency, tasks.length || 1));
  const workers = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push((async () => {
      for (;;) {
        if (a.controller.signal.aborted) return;
        const idx = tasks.findIndex((t, i) => i >= cursor && t.status === 'pending');
        // 找到全局最早的 pending 任务；cursor 只作快速游标。
        let pick = idx;
        if (pick < 0) pick = tasks.findIndex(t => t.status === 'pending');
        if (pick < 0) return;
        cursor = pick + 1;
        const task = tasks[pick];
        task.status = 'running';
        task.startedAt = Date.now();
        a.current = { stage: stageKey, label: task.label };
        if (state.view === 'analyzing') render();
        try {
          const out = await executeTaskWithRetry(a, task);
          task.data = out.data;
          task.status = 'done';
          task.error = null;
          task.finishedAt = Date.now();
          pushLog(a, 'ok', `${task.label} 完成 · ${fmtTime(task.finishedAt - task.startedAt)}`);
        } catch (err) {
          if (isAbortError(err) || a.controller.signal.aborted) {
            task.status = 'pending';
            return;
          }
          const appErr = normalizeError(err, 'E-19');
          task.status = 'failed';
          task.error = {
            code: appErr.code,
            message: appErr.message,
            details: appErr.details || [],
            upstreamStatus: appErr.upstreamStatus || null
          };
          task.finishedAt = Date.now();
          a.stageErrors.push({
            stage: stageKey,
            task: task.label,
            code: appErr.code,
            message: appErr.message,
            details: appErr.details || []
          });
          if (a.stageErrors.length > 40) a.stageErrors.shift();
          pushLog(a, 'err', `${task.label} 失败 · ${appErr.code} ${truncateText(appErr.message, 90)}`);
        } finally {
          if (task.status !== 'running') a.current = null;
          if (state.view === 'analyzing') render();
        }
      }
    })().finally(() => { finishedWorkers++; }));
  }
  await Promise.all(workers);
  if (a.controller.signal.aborted) throw abortError();
}

function stageFailureCode(errors, fallback = 'E-13') {
  const codes = (errors || []).map(e => e.code).filter(Boolean);
  const fatal = codes.find(c => ['E-07', 'E-08', 'E-09', 'E-10', 'E-14', 'E-15', 'E-16', 'E-17', 'E-18', 'E-21', 'LOCAL_AUTH'].includes(c));
  return fatal || codes[0] || fallback;
}

async function runStage1(a) {
  const st = a.stage1;
  if (!st.tasks.length) throw new AppError('E-13', '没有可分析的文献');
  if (!st.tasks.some(t => t.status === 'done')) {
    // 若没有任何成功任务，先确保失败项可重试。
    for (const t of st.tasks) if (t.status === 'failed') { t.status = 'pending'; t.error = null; }
  }
  pushLog(a, 'info', 'Stage 1 开始：逐篇/逐块抽取画像与候选缺口');
  a.current = { stage: 'stage1', label: 'Stage 1 · 并发抽取（上限 3）' };
  if (state.view === 'analyzing') render();
  await runStageTasks(a, 'stage1', st.tasks, STAGE_CONCURRENCY.stage1);
  const successes = st.tasks.filter(t => t.status === 'done' && t.data);
  if (!successes.length) {
    const code = stageFailureCode(a.stageErrors.filter(e => e.stage === 'stage1'), 'E-13');
    throw new AppError(code, `所有文献的 Stage 1 抽取均失败；请检查设置/网络。${ERROR_TEXT[code] || ''}`, {
      details: a.stageErrors.filter(e => e.stage === 'stage1').slice(-5).map(e => `${e.code}: ${e.message}`)
    });
  }
  const merged = mergeStage1(successes.map(t => ({ paperId: t.paperId, data: t.data })), {
    paperIds: a.activePapers.map(p => p.id),
    corpusSize: a.activePapers.length
  });
  if (!merged.papers.length) {
    throw new AppError('E-13', 'Stage 1 未产出可用文献画像，无法生成缺口');
  }
  st.profilePapers = merged.papers;
  st.candidates = merged.candidateGaps;
  st.complete = true;
  st.successPapers = new Set(merged.papers.map(p => p.id));
  st.failedTasks = st.tasks.filter(t => t.status === 'failed').length;
  a.coverage.processedPapers = st.successPapers.size;
  pushLog(a, merged.candidateGaps.length ? 'ok' : 'warn',
    `Stage 1 完成：${st.successPapers.size}/${a.activePapers.length} 篇画像，${merged.candidateGaps.length} 条候选缺口`);
  if (!a.stage2.tasks.length) a.stage2.tasks = createStage2Plan(a);
  a.plannedCalls = a.stage1.tasks.length + a.stage2.tasks.length + Math.max(1, a.stage3.tasks.length || estimateStage3Count(a));
}

function estimateStage3Count(a) {
  return Math.max(1, Math.ceil(((a.stage2.gaps || []).length) / 3));
}

async function runStage2(a) {
  const st = a.stage2;
  if (!st.tasks.length) st.tasks = createStage2Plan(a);
  if (!st.tasks.length) throw new AppError('E-13', '没有可用于跨文献综合的画像');
  if (!st.tasks.some(t => t.status === 'done')) {
    for (const t of st.tasks) if (t.status === 'failed') { t.status = 'pending'; t.error = null; }
  }
  pushLog(a, 'info', 'Stage 2 开始：跨文献综合与缺口去重');
  a.current = { stage: 'stage2', label: 'Stage 2 · 分批综合（并发上限 2）' };
  if (state.view === 'analyzing') render();
  await runStageTasks(a, 'stage2', st.tasks, STAGE_CONCURRENCY.stage2);
  const successes = st.tasks.filter(t => t.status === 'done' && t.data);
  const allGapLists = successes.map(t => Array.isArray(t.data.gaps) ? t.data.gaps : []);
  let gaps = mergeGaps(allGapLists, { corpusSize: a.activePapers.length });
  if (!gaps.length && a.stage1.candidates.length) {
    gaps = mergeGaps([a.stage1.candidates], { corpusSize: a.activePapers.length });
    st.usedCandidateFallback = true;
    pushLog(a, 'warn', 'Stage 2 未产出新缺口，使用 Stage 1 候选缺口作为兜底');
  }
  if (!gaps.length) {
    const code = successes.length ? 'E-13' : stageFailureCode(a.stageErrors.filter(e => e.stage === 'stage2'), 'E-13');
    throw new AppError(code, successes.length ? 'Stage 2 未发现带证据的缺口；建议补充文献或调整主题' : 'Stage 2 所有批次均失败；请重试或检查网络', {
      details: a.stageErrors.filter(e => e.stage === 'stage2').slice(-5).map(e => `${e.code}: ${e.message}`)
    });
  }
  st.gaps = gaps;
  st.complete = true;
  st.failedTasks = st.tasks.filter(t => t.status === 'failed').length;
  if (!a.stage3.tasks.length) a.stage3.tasks = createStage3Plan(a);
  a.plannedCalls = a.stage1.tasks.length + a.stage2.tasks.length + a.stage3.tasks.length;
  pushLog(a, 'ok', `Stage 2 完成：合并后 ${gaps.length} 条缺口`);
}

function uniqueStage3Output(data, batchIndex) {
  const copy = cloneJson(data);
  const prefix = `B${batchIndex + 1}_`;
  const qMap = new Map();
  copy.questions = (copy.questions || []).map((q, i) => {
    const old = String(q.id);
    const next = prefix + (i + 1);
    qMap.set(old, next);
    return { ...q, id: next };
  });
  copy.topics = (copy.topics || []).map((t, i) => ({
    ...t,
    id: prefix + 'T' + (i + 1),
    question_ids: (t.question_ids || []).map(id => qMap.get(String(id)) || String(id))
  }));
  return copy;
}

async function runStage3(a) {
  const st = a.stage3;
  if (!st.tasks.length) st.tasks = createStage3Plan(a);
  if (!st.tasks.length) {
    st.questions = [];
    st.topics = [];
    st.complete = true;
    pushLog(a, 'warn', '没有缺口可生成研究问题/题目');
    return;
  }
  if (!st.tasks.some(t => t.status === 'done')) {
    for (const t of st.tasks) if (t.status === 'failed') { t.status = 'pending'; t.error = null; }
  }
  pushLog(a, 'info', 'Stage 3 开始：生成研究问题与题目建议');
  a.current = { stage: 'stage3', label: 'Stage 3 · 生成问题与题目（并发上限 2）' };
  if (state.view === 'analyzing') render();
  await runStageTasks(a, 'stage3', st.tasks, STAGE_CONCURRENCY.stage3);
  const successes = st.tasks.filter(t => t.status === 'done' && t.data);
  const transformed = successes.map(t => uniqueStage3Output(t.data, t.batchIndex));
  const merged = mergeStage3(transformed, new Set((st.gaps || []).map(g => g.id)));
  st.questions = merged.questions;
  st.topics = merged.topics;
  st.complete = true;
  st.failedTasks = st.tasks.filter(t => t.status === 'failed').length;
  if (!successes.length) {
    pushLog(a, 'warn', 'Stage 3 所有批次失败：保留缺口结果，可在结果页重试失败项');
  } else {
    pushLog(a, 'ok', `Stage 3 完成：${st.questions.length} 个问题、${st.topics.length} 个题目`);
  }
}

async function finalizeAnalysis(a) {
  const profileMap = new Map((a.stage1.profilePapers || []).map(p => [p.id, p.profile]));
  const inferred = new Map((a.stage1.profilePapers || []).map(p => [p.id, p.title_inferred || '']));
  const papers = buildManifestPapers(a.manifest, profileMap, Object.fromEntries(inferred));
  const meta = {
    schema_version: SCHEMA_VERSION,
    app_version: APP_VERSION,
    prompt_version: PROMPT_VERSION,
    analysis_mode: 'map_reduce',
    paper_count: papers.length,
    language: detectLanguage(a.activePapers),
    truncated: a.activePapers.some(p => p.wasTruncated)
  };
  const draft = {
    meta,
    papers,
    gaps: cloneJson(a.stage2.gaps || []),
    questions: cloneJson(a.stage3.questions || []),
    topics: cloneJson(a.stage3.topics || [])
  };
  const sanitized = sanitizeFinal(draft, a.manifest, {});
  if (!sanitized.data.gaps.length) {
    const code = 'E-13';
    throw new AppError(code, '最终结果中没有可通过证据校验的缺口；请补充文献、调整主题或重试失败项', {
      details: sanitized.warnings.slice(0, 6)
    });
  }
  const paperContexts = a.activePapers.map(p => ({
    id: p.id,
    pages: p.pages,
    sent_ranges: p.sentRanges,
    truncated_pages: p.truncatedPages,
    sent_pages: p.pages.map(pg => pg.page).filter(n => !p.truncatedPages.includes(n)),
    page_count: p.pageCount
  }));
  const verified = verifyResult(sanitized.data, paperContexts, {});
  const result = verified.result;
  result.run_id = a.runId;
  result.generated_at = new Date().toISOString();
  result.model = state.settings.model;
  result.base_url = safeBaseUrlInfo(state.settings.baseUrl);
  result.analysis_mode = 'map_reduce';
  result.calls = a.actualCalls;
  result.usage = { ...a.usage };
  result.elapsed_ms = (a.elapsedMs || 0) + (a.currentRunStart ? Date.now() - a.currentRunStart : 0);
  result.coverage = { ...a.coverage };
  result.stage_errors = a.stageErrors.slice(-20).map(e => ({
    stage: e.stage,
    task: e.task,
    code: e.code,
    message: truncateText(e.message, 240)
  }));
  result.warnings = [];
  for (const w of sanitized.warnings) addUnique(result.warnings, w);
  const failedTasks = a.stageErrors.length;
  if (failedTasks) addUnique(result.warnings, `W-04 部分调用失败（${failedTasks} 次）；结果可能不完整，可重试失败项。`);
  if (a.activePapers.some(p => p.wasTruncated)) addUnique(result.warnings, 'W-03 部分文献按单篇 60k 字符上限截断；未发送区间的证据不计入定位。');
  if (verified.stats.total && verified.stats.rate < 80) addUnique(result.warnings, `W-02 证据定位率 ${verified.stats.rate}% 低于 80%；请重点核对未定位证据。`);
  if (verified.stats.notLocated > 0) addUnique(result.warnings, `W-01 存在 ${verified.stats.notLocated} 条未定位证据；不得直接引用。`);
  if (a.coverage.processedPapers < a.activePapers.length) addUnique(result.warnings, `W-04 文献覆盖 ${a.coverage.processedPapers}/${a.activePapers.length} 篇。`);
  result.verification = verified.stats;
  result.evidenceMap = verified.evidenceById;
  result.meta = {
    ...result.meta,
    schema_version: SCHEMA_VERSION,
    app_version: APP_VERSION,
    prompt_version: PROMPT_VERSION,
    analysis_mode: 'map_reduce',
    paper_count: papers.length,
    language: meta.language,
    truncated: meta.truncated
  };
  result.schema_warnings = [];
  // 最终展示仍做一次 Schema 自检，但不因单条短引文丢弃整次分析。
  try {
    const finalErrors = [];
    for (const p of result.papers) {
      if (!p.profile) finalErrors.push(`${p.id}.profile 缺失`);
    }
    if (result.questions.length && !result.gaps.length) finalErrors.push('questions 引用了不存在的 gaps');
    result.schema_warnings = finalErrors.slice(0, 10);
  } catch (e) {}

  a.elapsedMs = result.elapsed_ms;
  a.currentRunStart = null;
  a.status = 'done';
  a.completedAt = Date.now();
  state.results = result;
  state.evidenceMap = result.evidenceMap;
  state.resultPages = new Map(a.activePapers.map(p => [p.id, p.pages]));
  state.pdfDocs = new Map();
  for (const p of a.activePapers) {
    if (p.pdfDoc) state.pdfDocs.set(p.id, { doc: p.pdfDoc, loadingTask: p.pdfLoadingTask });
  }
  state.resultManifest = a.manifest.map(m => ({ ...m }));
  state.relations = buildRelations(result.gaps, result.questions, result.topics);
  state.view = 'results';
  state.activeTab = result.gaps.length ? 'gaps' : 'papers';
  state.filters = { type: 'all', confidence: 'all', paper: 'all', sort: 'confidence', unlocated: false };
  state.drawer = { eid: null, page: null, matchIndex: 0, renderToken: 0, pdfTask: null, lastFocus: null };
  pushLog(a, 'ok', '分析完成；证据定位完成');
  render();
  void persistCurrentRun();
  if (state.issues.some(i => i.code === 'E-23')) return;
}

async function runPipeline(a) {
  if (!a || a.status === 'running' || a.status === 'cancelling') return;
  a.status = 'running';
  a.error = null;
  a.cancelRequested = false;
  a.deadlineHit = false;
  a.controller = new AbortController();
  a.currentRunStart = Date.now();
  a.current = null;
  state.view = 'analyzing';
  clearAnalysisElapsedTimer();
  startAnalysisElapsedTimer(a);
  clearTimeout(a.deadlineTimer);
  a.deadlineTimer = setTimeout(() => {
    if (a.status !== 'running' && a.status !== 'cancelling') return;
    a.deadlineHit = true;
    pushLog(a, 'err', 'E-10 整批分析超过 900 秒，已中止在途请求');
    a.controller.abort();
  }, PIPELINE_DEADLINE_MS);
  pushLog(a, 'info', a.controller ? '分析管线启动' : '');
  render();
  try {
    if (!a.stage1.complete) await runStage1(a);
    if (!a.stage1.complete) throw abortError();
    if (!a.stage2.complete) await runStage2(a);
    if (!a.stage2.complete) throw abortError();
    if (!a.stage3.complete) await runStage3(a);
    if (a.controller.signal.aborted) {
      if (a.deadlineHit) throw new AppError('E-10', '整批分析超过 900 秒，已中止；可重试失败项');
      throw abortError();
    }
    await finalizeAnalysis(a);
  } catch (err) {
    if (a.status === 'done') return;
    if (isAbortError(err)) {
      if (a.deadlineHit) {
        a.status = 'error';
        a.error = {
          code: 'E-10',
          message: '整批分析超过 900 秒，已中止；可重试失败项或返回导入。',
          details: a.stageErrors.slice(-5).map(e => `${e.code}: ${e.message}`)
        };
      } else {
        a.status = 'cancelled';
        a.current = null;
        pushLog(a, 'warn', '分析已取消；已完成阶段已保留');
      }
    } else {
      const appErr = normalizeError(err, 'E-19');
      a.status = 'error';
      a.error = {
        code: appErr.code,
        message: appErr.message,
        details: appErr.details || []
      };
      pushLog(a, 'err', `${appErr.code} ${truncateText(appErr.message, 120)}`);
    }
  } finally {
    clearTimeout(a.deadlineTimer);
    a.deadlineTimer = null;
    clearAnalysisElapsedTimer();
    const now = Date.now();
    if (a.currentRunStart) a.elapsedMs = (a.elapsedMs || 0) + (now - a.currentRunStart);
    a.currentRunStart = null;
    a.current = null;
    a.controller = null;
    render();
  }
}

async function startAnalysis({ preserveExisting = false } = {}) {
  if (state.view === 'analyzing') return;
  if (!state.booted) { addIssue('E-01', '页面尚未初始化完成，请稍候'); return; }
  if (state.healthError) {
    addIssue('E-21', state.healthError);
    return;
  }
  if (!state.files.length) {
    addIssue('E-01', ERROR_TEXT['E-01']);
    render();
    return;
  }
  if (state.files.some(f => f.status === 'pending' || f.status === 'parsing')) {
    addIssue('E-01', '仍有文件在解析，请等待解析完成后再开始');
    return;
  }
  const ready = includedReadyFiles();
  if (!ready.length) {
    if (state.files.some(f => f.textShort)) addIssue('E-05', '没有纳入可分析文献；扫描版/文本过短的文件可手动强制纳入，或移除后补充文本型 PDF');
    else addIssue('E-01', '请先选择并解析至少 1 篇 PDF');
    render();
    return;
  }
  const totalFilesSize = state.files.reduce((sum, f) => sum + f.size, 0);
  if (totalFilesSize > BATCH_SIZE_LIMIT) {
    addIssue('E-04', '整批文件超过 100MB；请移除或分批');
    return;
  }
  const totalSentChars = ready.reduce((sum, rec) => sum + (Number(rec.sentChars) || 0), 0);
  if (totalSentChars > BATCH_CHAR_LIMIT) {
    addIssue('E-06', `整批发送文本约 ${fmtNumber(totalSentChars)} 字符，超过 300,000 上限；请移除文献或分批`);
    render();
    return;
  }
  if (state.topic.length > 200) {
    addIssue('E-14', '研究主题最多 200 字符');
    return;
  }
  if (!settingsConfigured()) {
    state.pendingStart = true;
    addIssue('E-07', ERROR_TEXT['E-07']);
    openSettings();
    return;
  }
  // 新的分析默认覆盖未完成分析；导入页会提供继续入口。
  if (!preserveExisting && state.analysis && state.analysis.status !== 'done' &&
      (state.analysis.stage1.tasks || []).some(t => t.status === 'done')) {
    // 用户明确点击开始，则视为新建；不弹无意义确认，但日志中保留旧分析仅到本次会话结束。
  }
  const activePapers = ready.map(paperSnapshot);
  // 再次核对：极端长页/并发修改后仍不能突破整批上限。
  activePapers.forEach(p => {
    const rec = state.files.find(f => f.paperId === p.id);
    if (rec) {
      p.sentPages = rec.sentPages.map(pg => ({ ...pg }));
      p.sentChars = rec.sentChars;
      p.truncatedPages = rec.truncatedPages.slice();
      p.sentRanges = rec.sentRanges.map(r => ({ ...r }));
      p.wasTruncated = rec.wasTruncated;
      p.pageCount = rec.pageCount;
      p.pages = rec.pages.map(pg => ({ ...pg }));
      p.pdfDoc = rec.pdfDoc;
      p.pdfLoadingTask = rec.pdfLoadingTask;
    }
  });
  const activeTokenTotal = activePapers.reduce((sum, p) => sum + p.sentChars, 0);
  if (activeTokenTotal > BATCH_CHAR_LIMIT) {
    addIssue('E-06', ERROR_TEXT['E-06']);
    return;
  }
  const manifest = activePapers.map(manifestEntry);
  state.candidates = new Set();
  state.issues = state.issues.filter(i => !['E-01', 'E-05', 'E-06', 'E-07'].includes(i.code));
  const runId = uid('R');
  const a = {
    runId,
    createdAt: Date.now(),
    status: 'idle',
    activePapers,
    manifest,
    topic: state.topic,
    stage1: { tasks: [], complete: false, profilePapers: [], candidates: [], failedTasks: 0 },
    stage2: { tasks: [], complete: false, gaps: [], failedTasks: 0, usedCandidateFallback: false },
    stage3: { tasks: [], complete: false, questions: [], topics: [], failedTasks: 0 },
    stageErrors: [],
    logs: [],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    actualCalls: 0,
    plannedCalls: 0,
    coverage: {
      requested: activePapers.length,
      processedPapers: 0,
      failedPapers: [],
      stage1Planned: 0,
      stage2Batches: 0,
      stage3Batches: 0
    },
    elapsedMs: 0,
    currentRunStart: null,
    controller: null,
    cancelRequested: false,
    deadlineHit: false,
    error: null,
    current: null
  };
  a.stage1.tasks = createStage1Plan(activePapers, state.topic);
  a.coverage.stage1Planned = a.stage1.tasks.length;
  a.plannedCalls = a.stage1.tasks.length;
  state.analysis = a;
  state.results = null;
  state.evidenceMap = null;
  state.relations = null;
  state.resultPages = new Map(activePapers.map(p => [p.id, p.pages]));
  state.resultManifest = manifest.map(m => ({ ...m }));
  state.pdfDocs = new Map();
  for (const p of activePapers) if (p.pdfDoc) state.pdfDocs.set(p.id, { doc: p.pdfDoc, loadingTask: p.pdfLoadingTask });
  state.view = 'analyzing';
  state.activeTab = 'gaps';
  render();
  await runPipeline(a);
}

function recFromPaper(paper) {
  return state.files.find(f => f.paperId === paper.id) || { include: true, pages: paper.pages, sentPages: paper.sentPages };
}

function cancelAnalysis() {
  const a = state.analysis;
  if (!a || a.status !== 'running') return;
  a.cancelRequested = true;
  a.status = 'cancelling';
  pushLog(a, 'warn', '正在取消：中止在途请求，保留已完成阶段');
  if (a.controller) a.controller.abort();
  render();
  toast('已请求取消；已解析文件与已完成阶段会保留', 'warn');
}

function resumeAnalysis() {
  const a = state.analysis;
  if (!a || a.status === 'running' || a.status === 'cancelling') return;
  if (!a.activePapers || !a.activePapers.length) { addIssue('E-13', '没有可继续的分析'); return; }
  state.view = 'analyzing';
  a.error = null;
  render();
  void runPipeline(a);
}

function resetStageForRetry(a, stageKey) {
  const st = a[stageKey];
  st.complete = false;
  st.failedTasks = 0;
  let hasFailed = false;
  for (const t of st.tasks || []) {
    if (t.status === 'failed') {
      t.status = 'pending';
      t.error = null;
      t.data = null;
      hasFailed = true;
    }
  }
  if (!hasFailed && (st.tasks || []).length && !(st.tasks || []).some(t => t.status === 'pending' || t.status === 'running')) {
    // 没有失败项但该阶段未完成（例如零缺口/零问题）：重跑整个阶段。
    for (const t of st.tasks) {
      t.status = 'pending';
      t.error = null;
      t.data = null;
    }
  }
  if (stageKey === 'stage1') {
    st.profilePapers = [];
    st.candidates = [];
    a.stage2 = { tasks: [], complete: false, gaps: [], failedTasks: 0, usedCandidateFallback: false };
    a.stage3 = { tasks: [], complete: false, questions: [], topics: [], failedTasks: 0 };
  } else if (stageKey === 'stage2') {
    st.gaps = [];
    a.stage3 = { tasks: [], complete: false, questions: [], topics: [], failedTasks: 0 };
  } else if (stageKey === 'stage3') {
    st.questions = [];
    st.topics = [];
  }
  // 清除目标阶段及下游错误，保留上游错误提示。
  a.stageErrors = a.stageErrors.filter(e => {
    if (stageKey === 'stage1') return !['stage1', 'stage2', 'stage3'].includes(e.stage);
    if (stageKey === 'stage2') return !['stage2', 'stage3'].includes(e.stage);
    return e.stage !== 'stage3';
  });
}

function retryFailedAnalysis() {
  const a = state.analysis;
  if (!a || a.status === 'running' || a.status === 'cancelling') return;
  let stageKey = null;
  if ((a.stage1.tasks || []).some(t => t.status === 'failed') || !a.stage1.complete) stageKey = 'stage1';
  else if ((a.stage2.tasks || []).some(t => t.status === 'failed') || !a.stage2.complete) stageKey = 'stage2';
  else if ((a.stage3.tasks || []).some(t => t.status === 'failed') || !a.stage3.complete) stageKey = 'stage3';
  if (!stageKey) {
    toast('当前没有需要重试的失败项；可返回导入调整文献或主题', 'warn');
    return;
  }
  state.candidates = new Set();
  resetStageForRetry(a, stageKey);
  a.status = 'idle';
  a.error = null;
  a.cancelRequested = false;
  state.view = 'analyzing';
  render();
  void runPipeline(a);
}

function discardAnalysis() {
  const a = state.analysis;
  if (a && a.controller) {
    try { a.controller.abort(); } catch (e) {}
  }
  if (a) {
    for (const p of a.activePapers || []) {
      // 不销毁仍被导入列表使用的 PDF 文档；由文件列表统一持有。
    }
  }
  state.analysis = null;
  state.results = null;
  state.evidenceMap = null;
  state.relations = null;
  state.view = 'import';
  clearAnalysisElapsedTimer();
  render();
}

/* ------------------------------------------------------------------ */
/* 分析计时 / 状态辅助                                                 */
/* ------------------------------------------------------------------ */

let elapsedTimer = null;

function startAnalysisElapsedTimer(a) {
  clearAnalysisElapsedTimer();
  elapsedTimer = setInterval(() => {
    if (!a || state.view !== 'analyzing') return;
    const total = (a.elapsedMs || 0) + (a.currentRunStart ? Date.now() - a.currentRunStart : 0);
    const el = document.querySelector('[data-elapsed]');
    if (el) el.textContent = fmtTime(total);
  }, 500);
}

function clearAnalysisElapsedTimer() {
  if (elapsedTimer) {
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function analysisElapsed(a) {
  if (!a) return 0;
  return (a.elapsedMs || 0) + (a.currentRunStart ? Date.now() - a.currentRunStart : 0);
}

function taskStats(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  return {
    total: list.length,
    done: list.filter(t => t.status === 'done').length,
    failed: list.filter(t => t.status === 'failed').length,
    running: list.filter(t => t.status === 'running').length,
    pending: list.filter(t => t.status === 'pending').length
  };
}

function stagePercent(stageKey, a) {
  const st = a[stageKey];
  if (st.complete) return 100;
  if (!st.tasks || !st.tasks.length) return 0;
  const s = taskStats(st.tasks);
  return Math.round(((s.done + s.failed) / s.total) * 100);
}

function overallProgress(a) {
  if (!a) return 0;
  if (a.status === 'done' || a.status === 'error' || a.status === 'cancelled') {
    if (a.status === 'done') return 100;
  }
  const p1 = stagePercent('stage1', a);
  const p2 = a.stage2.tasks.length ? stagePercent('stage2', a) : 0;
  const p3 = a.stage3.tasks.length ? stagePercent('stage3', a) : 0;
  if (a.stage1.complete && !a.stage2.complete) return 33 + Math.round(p2 / 3);
  if (a.stage2.complete && !a.stage3.complete) return 66 + Math.round(p3 / 3);
  return Math.round((p1 + p2 + p3) / 3);
}

function stageTitle(stageKey) {
  return stageKey === 'stage1' ? 'Stage 1 · 逐篇抽取'
    : stageKey === 'stage2' ? 'Stage 2 · 跨文献综合'
      : 'Stage 3 · 生成问题与题目';
}

/* ------------------------------------------------------------------ */
/* 通用渲染                                                            */
/* ------------------------------------------------------------------ */

function render() {
  if (!state.booted) return;
  captureOpenModalFields();
  renderSteps();
  renderApp();
  renderDrawer();
  renderModal();
}

function renderSteps() {
  const active = state.view === 'results' ? 3 : state.view === 'analyzing' ? 2 : 1;
  $$('.step').forEach(el => {
    const n = Number(el.dataset.step);
    el.classList.toggle('active', n === active);
    el.classList.toggle('done', n < active);
  });
}

function renderApp() {
  const app = $('#app');
  if (!app) return;
  if (state.view === 'import') app.innerHTML = renderImport();
  else if (state.view === 'analyzing') app.innerHTML = renderAnalyzing();
  else app.innerHTML = renderResults();
}

function renderIssues() {
  if (!state.issues.length) return '';
  return `<div class="alert-list" aria-label="导入提示">${state.issues.map(i => `
    <div class="alert-item ${i.level === 'warn' ? 'warn' : ''}">
      <span class="alert-code">${esc(i.code)}</span>
      <span>${esc(i.message)}</span>
    </div>`).join('')}
    <div style="text-align:right"><button type="button" class="btn small ghost" data-action="clear-issues">清除提示</button></div>
  </div>`;
}

function fileStatusPill(rec) {
  if (rec.status === 'pending') return '<span class="pill">等待解析</span>';
  if (rec.status === 'parsing') return `<span class="pill"><span class="dot"></span>解析中 ${Math.round((rec.progress || 0) * 100)}%</span>`;
  if (rec.status === 'error') return `<span class="pill danger">E-20 解析失败</span>`;
  if (rec.textShort) return '<span class="pill warn">文本过短 / 疑似扫描</span>';
  if (rec.duplicate) return '<span class="pill warn">重复文件</span>';
  return '<span class="pill ok"><span class="dot"></span>已解析</span>';
}

function renderFileRow(rec) {
  const warnings = [];
  if (rec.duplicate) warnings.push(`重复：与 ${esc(rec.duplicateOf || '已有文件')} 相同 SHA-256`);
  if (rec.nameCollision) warnings.push('同名文件，已分配独立 paper_id');
  if (rec.textShort) warnings.push('E-05 文本过短或为空，默认不纳入；可强制纳入');
  if (rec.layoutComplex) warnings.push('复杂版面：引文定位可能偏移');
  if (rec.wasTruncated) warnings.push(`W-03 单篇超过 60k 字符，${rec.truncatedPages.length} 页未发送`);
  if (rec.parseError) warnings.push(`${rec.parseError.code || 'E-20'} ${rec.parseError.message}`);
  const canInclude = rec.status === 'done';
  const title = rec.titleLocal && rec.titleLocal !== rec.name ? ` · 标题：${esc(rec.titleLocal)}` : '';
  return `<div class="file-row ${rec.duplicate ? 'duplicate' : ''} ${rec.status === 'error' ? 'error' : ''} ${rec.status === 'done' && !rec.include ? 'excluded' : ''}">
    <div class="file-ico">PDF</div>
    <div class="file-meta">
      <div class="file-name" title="${esc(rec.name)}">${esc(rec.name)}</div>
      <div class="file-sub">${esc(rec.paperId || '待分配 ID')} · ${fmtSize(rec.size)}${rec.pageCount ? ` · ${rec.pageCount} 页 · ${fmtNumber(rec.charCount)} 字符` : ''}${title}</div>
      ${rec.status === 'parsing' ? `<div class="progress-inline"><i style="width:${Math.round((rec.progress || 0) * 100)}%"></i></div>` : ''}
      ${warnings.length ? `<div class="file-sub" style="color:#92400e">${warnings.join(' · ')}</div>` : ''}
      ${rec.status === 'done' ? `<label class="check" style="margin-top:6px"><input type="checkbox" data-include-id="${esc(rec.fid)}" ${rec.include ? 'checked' : ''}> ${rec.textShort ? '强制纳入分析' : '纳入分析'}${rec.duplicate ? '（手动保留重复）' : ''}</label>` : ''}
    </div>
    <div class="file-actions">
      ${fileStatusPill(rec)}
      ${rec.status === 'error' ? `<button type="button" class="btn small" data-action="retry-file" data-fid="${esc(rec.fid)}">重试图解析</button>` : ''}
      <button type="button" class="btn small ghost" data-action="remove-file" data-fid="${esc(rec.fid)}" ${rec.status === 'parsing' ? 'disabled title="解析中暂不能移除"' : ''}>移除</button>
    </div>
  </div>`;
}

function estimateCallPlan(ready) {
  let stage1 = 0;
  for (const rec of ready) {
    const pages = rec.sentPages && rec.sentPages.length ? rec.sentPages : [{ page: 1, text: '' }];
    stage1 += chunkPagesForStage1(pages).length;
  }
  const stage2 = ready.length ? Math.max(1, Math.ceil(ready.length / 8)) : 0;
  const stage3 = ready.length ? 1 : 0;
  return { stage1, stage2, stage3, total: stage1 + stage2 + stage3 };
}

function renderImport() {
  const ready = includedReadyFiles();
  const parsing = state.files.some(f => f.status === 'pending' || f.status === 'parsing');
  const totalSentChars = ready.reduce((sum, f) => sum + (Number(f.sentChars) || 0), 0);
  const callPlan = estimateCallPlan(ready);
  const estTokens = estimateTokens(totalSentChars);
  const price = priceEstimate(estTokens);
  const overCharLimit = totalSentChars > BATCH_CHAR_LIMIT;
  const totalBytes = state.files.reduce((sum, f) => sum + f.size, 0);
  const configured = settingsConfigured();
  const activeAnalysis = state.analysis && ['cancelled', 'error'].includes(state.analysis.status);
  const hasCurrentResults = Boolean(state.results);
  const canRetry = canRetryAnalysis(state.analysis);
  const restore = state.restoreCandidate;
  const fileRows = state.files.length
    ? state.files.map(renderFileRow).join('')
    : '<div class="empty">还没有文献。拖入文本型 PDF，或点击上方区域选择文件。</div>';
  const statusPill = state.healthError
    ? '<span class="pill danger"><span class="dot"></span>本地服务连接异常</span>'
    : state.mockMode
      ? '<span class="pill demo"><span class="dot"></span>离线 Mock 模式</span>'
      : configured
        ? '<span class="pill ok"><span class="dot"></span>API 已配置</span>'
        : '<span class="pill warn"><span class="dot"></span>未配置 API</span>';

  return `<section class="import-hero">
    <div class="hero-copy">
      <div class="eyebrow">文献缺口挖掘 · MVP</div>
      <h1>把一批文献，变成可核查的选题线索</h1>
      <p>导入 1–30 篇文本型 PDF。浏览器本地按页解析，三阶段调用你自己配置的 LLM：逐篇抽取证据 → 跨文献综合缺口 → 生成研究问题与题目建议。每条结论都能回到 PDF 原页核对引文。</p>
    </div>
    <div class="card hero-stat">
      <div>
        ${statusPill}
        <div class="big" style="margin-top:12px">${state.files.length} 篇</div>
        <div class="micro">已解析并纳入 ${ready.length} 篇 · ${fmtNumber(totalSentChars)} 字符将发送</div>
      </div>
      <div class="micro">PDF 在本机解析，原文件不会上传；分析时仅将必要文本发送到你在设置中填写的 LLM 地址。默认不写服务端日志、不落盘文献内容。</div>
    </div>
  </section>

  ${state.healthError ? `<div class="danger-box"><b>无法连接本地分析服务。</b> ${esc(state.healthError)}<div style="margin-top:8px"><button class="btn small" type="button" data-action="reload-page">刷新页面重试</button></div></div>` : ''}
  ${!state.tokenOk ? `<div class="danger-box"><b>本地会话凭证缺失。</b> 请通过 <code>http://127.0.0.1:8787</code> 打开页面，不要直接双击 HTML 文件。</div>` : ''}
  ${state.health && state.health.pdfjs_ready === false ? `<div class="warn-box"><b>PDF.js 本地资源未就绪。</b> 请确认 <code>public/vendor/pdf.min.mjs</code> 与 <code>public/vendor/pdf.worker.min.mjs</code> 存在后重启服务；详见 README。</div>` : ''}
  ${activeAnalysis ? `<div class="resume-banner"><div><b>有一段${state.analysis.status === 'cancelled' ? '已取消' : '出错'}的分析。</b> <span class="micro">已完成阶段与已解析文件会保留；可继续或丢弃。</span></div><div class="links"><button type="button" class="btn small" data-action="view-analysis">查看进度</button>${canRetry ? '<button type="button" class="btn small primary" data-action="retry-failed">重试失败项</button>' : '<button type="button" class="btn small primary" data-action="resume-analysis">继续分析</button>'}<button type="button" class="btn small ghost" data-action="discard-analysis">丢弃</button></div></div>` : ''}
  ${hasCurrentResults ? `<div class="restore-banner"><div><b>当前会话已有分析结果。</b> <span class="micro">文件清单仍保留；可回到结果继续查看或导出。</span></div><div class="links"><button type="button" class="btn small primary" data-action="view-results">查看结果</button></div></div>` : ''}
  ${restore ? `<div class="restore-banner"><div><b>发现本机保存的上次结果。</b> <span class="micro">保存于 ${esc(new Date(restore.generated_at || Date.now()).toLocaleString('zh-CN'))} · ${Number(restore.result && restore.result.gaps && restore.result.gaps.length || 0)} 条缺口。恢复不包含 PDF 文件与 Key，查看原页需重选文件。</span></div><div class="links"><button type="button" class="btn small primary" data-action="restore-run">恢复结果</button><button type="button" class="btn small ghost" data-action="ignore-restore">忽略</button></div></div>` : ''}
  ${renderIssues()}

  <div class="import-grid">
    <section class="card panel">
      <h3>1. 导入文献</h3>
      <div class="dropzone" id="dropzone" data-action="pick-files" role="button" tabindex="0" aria-label="选择或拖入 PDF 文件">
        <input type="file" id="file-input" multiple accept=".pdf,application/pdf" hidden>
        <div class="dz-icon">PDF</div>
        <div>
          <div class="dz-title">拖拽 PDF 到这里，或点击选择</div>
          <div class="micro">1–30 篇 · 单文件 ≤20MB · 整批 ≤100MB · 仅文本型 PDF（不支持 OCR）</div>
        </div>
      </div>
      <div class="demo-row">
        <span class="pill">按页重建文本</span>
        <span class="pill">SHA-256 重复检测</span>
        <span class="pill">加密 / 损坏提示</span>
      </div>
      <div class="file-list">${fileRows}</div>
      <div class="hr"></div>
      <div class="micro">同名文件会自动分配不同 <code>paper_id</code>；完全相同 SHA-256 的文件默认排除后加入者，可在文件行手动保留。整批超过 100MB 或单文件超过 20MB 会被拒绝。</div>
    </section>

    <aside class="card side">
      <h3>2. 开始分析</h3>
      <div class="field">
        <label for="topic-input">研究主题（可选，最多 200 字）</label>
        <input id="topic-input" maxlength="200" placeholder="例如：多模态推荐系统的冷启动" value="${esc(state.topic)}">
        <div class="hint">主题只用于聚焦；缺口仍只能相对本批文献陈述。</div>
      </div>
      <div class="budget" aria-label="字符与调用预算">
        <div class="budget-row"><span>已纳入文献</span><b>${ready.length} / ${state.files.length} 篇</b></div>
        <div class="budget-row"><span>发送文本</span><b>${fmtNumber(totalSentChars)} / 300,000 字符</b></div>
        <div class="budget-row"><span>估算 token</span><b>约 ${fmtNumber(estTokens)}（±30%）</b></div>
        <div class="budget-row"><span>预计调用</span><b>约 ${callPlan.total} 次</b></div>
        <div class="budget-row"><span>阶段拆分</span><b>S1 ${callPlan.stage1} · S2 ${callPlan.stage2} · S3 ${callPlan.stage3}</b></div>
        ${price ? `<div class="budget-row"><span>价格估算</span><b>约 ${price.cost.toFixed(3)}（按自填单价）</b></div>` : ''}
        <div class="budget-row"><span>数据边界</span><b>本地解析 · 仅必要文本发往 LLM</b></div>
      </div>
      ${overCharLimit ? `<div class="danger-box"><b>E-06 整批超过 300,000 字符。</b> 请移除部分文献或分批分析；MVP 不静默截断整批。</div>` : ''}
      ${!configured && !state.mockMode ? `<div class="warn-box"><b>尚未配置 API Key。</b> 点击开始会打开设置；Key 只保存在本机 localStorage，并随请求头发送给本地服务。</div>` : ''}
      ${state.mockMode ? `<div class="info-box"><b>离线 Mock 模式已启用。</b> 服务端会返回确定性的三阶段 fixture，不调用真实 API；无需填写 Key。</div>` : ''}
      <button type="button" class="btn primary" style="width:100%;justify-content:center" data-action="start-analysis" ${parsing ? 'disabled title="仍有文件在解析"' : ''}>${parsing ? '文件解析中…' : '开始分析'}</button>
      <p class="micro" style="margin-top:10px">开始前请核对文献与主题。分析可取消，可保留已完成阶段，可重试失败项；未定位证据会显式标出。</p>
      <label class="check" style="margin-top:8px"><input type="checkbox" id="save-runs-toggle" ${state.settings.saveRuns ? 'checked' : ''}> 在本机保存最近一次结果（不含 PDF 与 Key）</label>
      <div class="hr"></div>
      <div class="micro"><b>模型与地址</b><br>${esc(state.settings.baseUrl)}<br>${esc(state.settings.model)} <button type="button" class="btn small ghost" data-action="open-settings">修改设置</button></div>
      <div class="hr"></div>
      <div class="micro"><b>隐私</b><br>文献在本机解析；分析时仅将必要文本发送到你填写的 LLM 地址；服务端不保存请求体、不记录文献内容或 Key；不做遥测。</div>
      <div class="micro" style="margin-top:10px">当前文件总大小 ${fmtSize(totalBytes)}；MVP 不支持 OCR、在线检索、多用户或 Word 导出。</div>
    </aside>
  </div>`;
}

/* ------------------------------------------------------------------ */
/* 分析进度渲染                                                        */
/* ------------------------------------------------------------------ */

function renderStageRow(a, stageKey, num, name) {
  const st = a[stageKey];
  const stats = taskStats(st.tasks);
  const active = a.current && a.current.stage === stageKey && (a.status === 'running' || a.status === 'cancelling');
  const complete = Boolean(st.complete);
  const cls = complete ? 'done' : active ? 'active' : (stats.failed && stats.total && stats.done + stats.failed === stats.total ? 'error' : '');
  const total = stats.total;
  const pct = complete ? 100 : total ? Math.round(((stats.done + stats.failed) / total) * 100) : 0;
  let detail;
  if (!st.tasks.length) {
    detail = stageKey === 'stage1' ? '等待文献' : `等待 Stage ${stageKey === 'stage2' ? 1 : 2}`;
  } else {
    detail = `${stats.done}/${total} 完成${stats.failed ? ` · ${stats.failed} 失败` : ''}${active ? ' · 进行中' : ''}`;
    if (stageKey === 'stage2' && st.usedCandidateFallback) detail += ' · 使用候选兜底';
  }
  return `<div class="stage ${cls}">
    <div class="num">${complete ? '✓' : num}</div>
    <div><h4>Stage ${num} · ${esc(name)}</h4><p>${esc(detail)}</p></div>
    <div class="mini-bar" aria-hidden="true"><i style="width:${pct}%"></i></div>
  </div>`;
}

function canRetryAnalysis(a) {
  if (!a) return false;
  if (a.status === 'running' || a.status === 'cancelling') return false;
  if ((a.stage1.tasks || []).some(t => t.status === 'failed') || !a.stage1.complete) return true;
  if ((a.stage2.tasks || []).some(t => t.status === 'failed') || !a.stage2.complete) return true;
  if ((a.stage3.tasks || []).some(t => t.status === 'failed') || !a.stage3.complete) return true;
  return false;
}

function authErrorCode(code) {
  return ['E-07', 'E-08', 'E-16', 'E-17', 'LOCAL_AUTH'].includes(code);
}

function renderAnalyzing() {
  const a = state.analysis;
  if (!a) return renderImport();
  const total = a.plannedCalls || a.stage1.tasks.length || 1;
  const elapsed = analysisElapsed(a);
  const pct = overallProgress(a);
  const finished = (a.actualCalls || 0);
  const cov = a.coverage || {};
  const statusTitle = a.status === 'cancelled' ? '分析已取消'
    : a.status === 'error' ? '分析中断'
      : a.status === 'done' ? '分析完成'
        : a.status === 'cancelling' ? '正在取消…'
          : '正在分析';
  const statusSub = a.status === 'cancelled'
    ? '已保留解析文件与已完成阶段；继续分析不会重复已完成调用。'
    : a.status === 'error'
      ? '已保留已完成阶段；可重试失败项或返回导入调整。'
      : a.status === 'cancelling'
        ? '正在中止在途请求；完成后可继续。'
        : '三阶段管线：逐篇抽取 → 跨文献综合 → 问题与题目。请求内容只在内存中转发。';
  const stageRows = [
    renderStageRow(a, 'stage1', 1, '逐篇抽取画像与候选缺口'),
    renderStageRow(a, 'stage2', 2, '跨文献综合与缺口去重'),
    renderStageRow(a, 'stage3', 3, '生成研究问题与题目建议')
  ].join('');
  const logs = a.logs.length
    ? a.logs.slice(-14).map(l => `<div class="${esc(l.kind)}">[${esc(l.time)}] ${esc(l.text)}</div>`).join('')
    : '<div>等待开始…</div>';
  const current = a.current ? `<div class="micro" style="margin-top:8px">当前：${esc(a.current.label)}</div>` : '';
  let actions = '';
  if (a.status === 'running' || a.status === 'cancelling') {
    actions = `<button type="button" class="btn danger" data-action="cancel-analysis" ${a.status === 'cancelling' ? 'disabled' : ''}>${a.status === 'cancelling' ? '正在取消…' : '取消分析'}</button>`;
  } else if (a.status === 'cancelled') {
    actions = `<button type="button" class="btn primary" data-action="resume-analysis">继续分析</button>
      <button type="button" class="btn" data-action="back-import">返回导入</button>
      <button type="button" class="btn ghost" data-action="discard-analysis">丢弃本次分析</button>`;
  } else if (a.status === 'error') {
    actions = `${canRetryAnalysis(a) ? '<button type="button" class="btn primary" data-action="retry-failed">重试失败项</button>' : ''}
      ${authErrorCode(a.error && a.error.code) ? '<button type="button" class="btn" data-action="open-settings">打开设置</button>' : ''}
      ${a.error && a.error.code === 'LOCAL_AUTH' ? '<button type="button" class="btn" data-action="reload-page">刷新页面</button>' : ''}
      <button type="button" class="btn" data-action="back-import">返回导入</button>
      <button type="button" class="btn ghost" data-action="discard-analysis">丢弃本次分析</button>`;
  } else if (a.status === 'done') {
    actions = `<button type="button" class="btn primary" data-action="view-results">查看结果</button>`;
  }
  const errorPanel = a.status === 'error' && a.error ? `<div class="error-panel">
      <b>${esc(a.error.code)} · ${esc(a.error.message)}</b>
      ${a.error.details && a.error.details.length ? `<ul>${a.error.details.map(d => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}
      <div class="micro" style="margin-top:8px">${esc(a.error.code === 'E-13' ? '建议调整主题或补充文献；已有阶段结果仍保留。' : '请检查设置、网络与模型额度后重试。任何已完成阶段都不会重跑。')}</div>
    </div>` : '';
  const cancelledPanel = a.status === 'cancelled' ? `<div class="warn-box"><b>已取消。</b> 已解析文件、已完成的 Stage 结果已保留。继续分析会从尚未完成的调用接着跑。</div>` : '';
  return `<div class="analyzing-wrap">
    <section class="card">
      <div class="analyze-head">
        <div>
          <div class="eyebrow">Stage 1 → 2 → 3</div>
          <h1>${esc(statusTitle)}</h1>
          <div class="muted" style="font-size:12px">${esc(statusSub)}</div>
        </div>
        <div style="text-align:right">
          <div class="pill ${state.mockMode ? 'demo' : ''}">${state.mockMode ? '离线 Mock' : esc(state.settings.model)}</div>
          <div class="micro" style="margin-top:8px">已用 <b data-elapsed>${fmtTime(elapsed)}</b> · 覆盖 ${cov.processedPapers || 0}/${cov.requested || a.activePapers.length} 篇</div>
        </div>
      </div>
      <div style="padding:0 24px 24px">
        <div class="progress-shell"><div class="progress-bar" style="width:${pct}%"></div></div>
        <div class="micro" style="margin-top:8px">${finished} / 约 ${total} 次调用 · ${pct}%${current ? '' : ''}</div>
        ${current}
        <div class="stage-list">${stageRows}</div>
        <div class="analysis-side">
          <div class="analysis-metric"><div class="k">已完成调用</div><div class="v">${a.actualCalls || 0}</div></div>
          <div class="analysis-metric"><div class="k">Token 用量</div><div class="v">${fmtNumber(a.usage && a.usage.total_tokens)}</div></div>
          <div class="analysis-metric"><div class="k">失败项</div><div class="v">${(a.stageErrors || []).length}</div></div>
        </div>
        <div class="log" aria-live="polite">${logs}</div>
        ${cancelledPanel}
        ${errorPanel}
        <div class="analyze-actions">${actions}</div>
        <div class="micro" style="margin-top:12px">单次请求超时 120 秒、整批 900 秒；429/5xx 服务端最多重试 2 次。取消会中止在途上游请求。</div>
      </div>
    </section>
  </div>`;
}

/* ------------------------------------------------------------------ */
/* 结果渲染                                                            */
/* ------------------------------------------------------------------ */

function resultPaperById(id) {
  if (!state.results) return null;
  return (state.results.papers || []).find(p => String(p.id) === String(id)) || null;
}

function evidenceOf(item) {
  return Array.isArray(item && item.evidence) ? item.evidence : [];
}

function hasUnlocated(item) {
  return evidenceOf(item).some(ev => !isLocated(ev));
}

function evidenceMatchesPaper(item, paperId) {
  if (!paperId || paperId === 'all') return true;
  return evidenceOf(item).some(ev => String(ev.paper_id) === String(paperId));
}

function gapQuestionIds(gap) {
  if (!state.relations) return [];
  return state.relations.gapToQuestions.get(gap.id) || [];
}

function gapTopicIds(gap) {
  if (!state.relations) return [];
  return state.relations.gapToTopics.get(gap.id) || [];
}

function questionTopicIds(q) {
  if (!state.relations) return [];
  return state.relations.questionToTopics.get(q.id) || [];
}

function activeFilterCount() {
  let n = 0;
  if (state.filters.type !== 'all') n++;
  if (state.filters.confidence !== 'all') n++;
  if (state.filters.paper !== 'all') n++;
  if (state.filters.unlocated) n++;
  return n;
}

function filteredGaps() {
  let list = (state.results?.gaps || []).slice();
  if (state.filters.type !== 'all') list = list.filter(g => g.type === state.filters.type);
  if (state.filters.confidence !== 'all') list = list.filter(g => g.confidence === state.filters.confidence);
  if (state.filters.paper !== 'all') list = list.filter(g => evidenceMatchesPaper(g, state.filters.paper));
  if (state.filters.unlocated) list = list.filter(hasUnlocated);
  if (state.filters.sort === 'evidence') list.sort((a, b) => evidenceOf(b).length - evidenceOf(a).length);
  else if (state.filters.sort === 'type') list.sort((a, b) => (GAP_TYPE_ORDER.get(a.type) ?? 99) - (GAP_TYPE_ORDER.get(b.type) ?? 99));
  else list.sort((a, b) => confRank(b.confidence) - confRank(a.confidence));
  return list;
}

function filteredQuestions() {
  let list = (state.results?.questions || []).slice();
  if (state.filters.confidence !== 'all') list = list.filter(q => q.confidence === state.filters.confidence);
  if (state.filters.paper !== 'all') list = list.filter(q => evidenceMatchesPaper(q, state.filters.paper));
  if (state.filters.unlocated) list = list.filter(hasUnlocated);
  if (state.filters.sort === 'evidence') list.sort((a, b) => evidenceOf(b).length - evidenceOf(a).length);
  else list.sort((a, b) => confRank(b.confidence) - confRank(a.confidence));
  return list;
}

function filteredTopics() {
  let list = (state.results?.topics || []).slice();
  if (state.filters.confidence !== 'all') list = list.filter(t => t.confidence === state.filters.confidence);
  if (state.filters.paper !== 'all') list = list.filter(t => evidenceMatchesPaper(t, state.filters.paper));
  if (state.filters.unlocated) list = list.filter(hasUnlocated);
  if (state.filters.sort === 'evidence') list.sort((a, b) => evidenceOf(b).length - evidenceOf(a).length);
  else list.sort((a, b) => confRank(b.confidence) - confRank(a.confidence));
  return list;
}

function evidenceChip(ev) {
  const meta = statusMeta(ev && ev.status);
  const pageEnd = ev && ev.page_end && Number(ev.page_end) !== Number(ev.page) ? '–' + ev.page_end : '';
  return `<button type="button" class="ev-chip ${meta.cls}" data-action="open-evidence" data-eid="${esc(ev && ev.eid)}" title="${esc(truncateText(ev && ev.quote, 220))}">
    <span class="dot"></span>${esc(ev && ev.paper_id)} · p.${esc(ev && ev.page)}${esc(pageEnd)} <span class="ev-status">${esc(meta.short)}</span>
  </button>`;
}

function renderEvidenceRow(list) {
  const evs = Array.isArray(list) ? list : [];
  if (!evs.length) return '<div class="evidence-row"><span class="ev-label">证据</span><span class="micro">无</span></div>';
  return `<div class="evidence-row"><span class="ev-label">证据</span>${evs.map(evidenceChip).join('')}</div>`;
}

function renderPapers() {
  const papers = state.results.papers || [];
  if (!papers.length) return emptyState('没有文献画像', '可能所有文献抽取失败。可返回导入并重试。', 'back-import', '返回导入');
  const fields = [
    ['research_problem', '研究问题'],
    ['method', '方法'],
    ['data', '数据'],
    ['findings', '主要发现'],
    ['limitations', '局限']
  ];
  return `<div class="result-list">${papers.map(p => {
    const profile = p.profile || {};
    const rows = fields.map(([key, label]) => {
      const f = profile[key] || { value: '未提及', basis: 'not_mentioned', evidence: [] };
      const value = Array.isArray(f.value)
        ? `<ul>${f.value.map(v => `<li>${esc(v)}</li>`).join('')}</ul>`
        : esc(f.value);
      return `<div class="profile-field">
        <div class="flabel">${esc(label)} ${basisBadge(f.basis)}</div>
        <div class="fvalue">${value}${renderEvidenceRow(f.evidence)}</div>
      </div>`;
    }).join('');
    return `<article class="result-card" data-id="${esc(p.id)}">
      <div class="card-top">
        <div>
          <h3 class="card-title">${esc(p.title_local || p.file)}</h3>
          <div class="card-sub">${esc(p.id)} · ${esc(p.file)} · ${p.page_count} 页 · ${fmtNumber(p.char_count)} 字符${p.was_truncated ? ' · 有截断' : ''}${p.title_inferred && p.title_inferred !== p.title_local ? ' · 模型推断标题：' + esc(truncateText(p.title_inferred, 80)) : ''}</div>
        </div>
        <div class="badges"><span class="badge neutral">本地解析画像</span></div>
      </div>
      <div class="profile-grid">${rows}</div>
    </article>`;
  }).join('')}</div>`;
}

function renderGaps() {
  const list = filteredGaps();
  if (!list.length) {
    if (activeFilterCount()) return emptyState('没有符合筛选的缺口', '清除筛选以查看全部缺口。', 'reset-filters', '清除筛选');
    return emptyState('尚未生成缺口', '可能结果被证据校验剔除，或本批文献不足以支持跨文献缺口。可返回导入补充文献或调整主题。', 'back-import', '返回导入');
  }
  return `<div class="result-list">${list.map(g => {
    const qids = gapQuestionIds(g);
    const tids = gapTopicIds(g);
    return `<article class="result-card" data-id="${esc(g.id)}">
      <div class="card-top">
        <div>
          <h3 class="card-title">${esc(g.statement)}</h3>
          <div class="card-sub">${esc(g.id)} · ${esc(typeLabel(g.type))} · ${g.scope === 'authors_stated' ? '作者自述未来工作/局限' : '本批 ' + esc(g.corpus_size) + ' 篇中未见'} · 共 ${evidenceOf(g).length} 条证据</div>
        </div>
        <div class="badges">
          <span class="badge ${esc(g.confidence)}">${esc(confLabel(g.confidence))}</span>
          <span class="badge type">${esc(typeLabel(g.type))}</span>
          <span class="badge scope">${g.scope === 'authors_stated' ? '作者自述' : '本批语料'}</span>
        </div>
      </div>
      <div class="card-body"><strong>为何是缺口：</strong>${esc(g.why_gap)}</div>
      ${renderEvidenceRow(g.evidence)}
      <div class="meta-line">置信理由：${esc(g.confidence_reason)}。定位 ≠ 支持结论；请人工核对。</div>
      <div class="card-footer">
        <div class="links">
          <button type="button" class="link-btn" data-action="goto" data-tab="questions" data-focus="${qids[0] ? esc(qids[0]) : ''}" ${qids.length ? '' : 'disabled title="尚未生成相关研究问题"'}>相关研究问题 ${qids.length}</button>
          <button type="button" class="link-btn" data-action="goto" data-tab="topics" data-focus="${tids[0] ? esc(tids[0]) : ''}" ${tids.length ? '' : 'disabled title="尚未生成相关题目"'}>相关题目 ${tids.length}</button>
        </div>
        <span class="relation">${qids.length ? '缺口 → 问题 / 题目' : '尚未生成问题'}</span>
      </div>
    </article>`;
  }).join('')}</div>`;
}

function renderQuestions() {
  const list = filteredQuestions();
  if (!list.length) {
    if (activeFilterCount()) return emptyState('没有符合筛选的研究问题', '清除筛选以查看全部问题。', 'reset-filters', '清除筛选');
    const retry = canRetryAnalysis(state.analysis);
    return `<div class="empty-state"><h3>尚未生成研究问题</h3><p>Stage 3 可能失败或未产出有效关联。缺口结果仍保留，可重试或返回调整。</p><div class="links" style="justify-content:center">${retry ? '<button type="button" class="btn" data-action="retry-failed">重试失败项</button>' : ''}<button type="button" class="btn" data-action="goto" data-tab="gaps">查看缺口</button></div></div>`;
  }
  return `<div class="result-list">${list.map(q => {
    const tids = questionTopicIds(q);
    const gapCount = (q.gap_ids || []).length;
    return `<article class="result-card" data-id="${esc(q.id)}">
      <div class="card-top">
        <div>
          <h3 class="card-title">${esc(q.question)}</h3>
          <div class="card-sub">${esc(q.id)} · 关联缺口 ${esc((q.gap_ids || []).join('、'))}</div>
        </div>
        <div class="badges"><span class="badge ${esc(q.confidence)}">${esc(confLabel(q.confidence))}</span></div>
      </div>
      <div class="card-body"><strong>可检验假设：</strong>${esc(q.hypothesis || '未提及')}</div>
      ${renderEvidenceRow(q.evidence)}
      <div class="meta-line">置信理由：${esc(q.confidence_reason)}</div>
      <div class="card-footer">
        <div class="links">
          <button type="button" class="link-btn" data-action="goto" data-tab="gaps" data-focus="${q.gap_ids && q.gap_ids[0] ? esc(q.gap_ids[0]) : ''}" ${gapCount ? '' : 'disabled'}>对应缺口 ${esc((q.gap_ids || []).join('、'))}</button>
          <button type="button" class="link-btn" data-action="goto" data-tab="topics" data-focus="${tids[0] ? esc(tids[0]) : ''}" ${tids.length ? '' : 'disabled title="尚未生成题目"'}>衍生题目 ${tids.length}</button>
        </div>
        <span class="relation">问题 → 缺口 / 题目</span>
      </div>
    </article>`;
  }).join('')}</div>`;
}

function renderTopics() {
  const list = filteredTopics();
  if (!list.length) {
    if (activeFilterCount()) return emptyState('没有符合筛选的题目建议', '清除筛选以查看全部题目。', 'reset-filters', '清除筛选');
    const retry = canRetryAnalysis(state.analysis);
    return `<div class="empty-state"><h3>尚未生成题目建议</h3><p>Stage 3 可能失败或未产出有效关联。缺口与问题结果仍保留。</p><div class="links" style="justify-content:center">${retry ? '<button type="button" class="btn" data-action="retry-failed">重试失败项</button>' : ''}<button type="button" class="btn" data-action="goto" data-tab="questions">查看研究问题</button></div></div>`;
  }
  return `<div class="result-list">${list.map(t => {
    const picked = state.candidates.has(t.id);
    return `<article class="result-card" data-id="${esc(t.id)}">
      <div class="card-top">
        <div>
          <h3 class="card-title">${esc(t.title)}</h3>
          <div class="card-sub">${esc(t.id)} · 关联研究问题 ${esc((t.question_ids || []).join('、'))}</div>
        </div>
        <div class="badges">
          <span class="badge ${esc(t.confidence)}">${esc(confLabel(t.confidence))}</span>
          <button type="button" class="btn small ${picked ? 'primary' : ''}" data-action="toggle-candidate" data-id="${esc(t.id)}" aria-pressed="${picked}">${picked ? '已加入候选' : '加入候选'}</button>
        </div>
      </div>
      <div class="card-body"><strong>理由：</strong>${esc(t.rationale)}</div>
      <div class="card-body"><strong>创新点（相对本批文献）：</strong>${esc(t.innovation)}</div>
      <div class="profile-grid">
        <div class="profile-field"><div class="flabel">数据可行性</div><div class="fvalue">${esc(t.feasibility && t.feasibility.data)}</div></div>
        <div class="profile-field"><div class="flabel">方法可行性</div><div class="fvalue">${esc(t.feasibility && t.feasibility.method)}</div></div>
      </div>
      <div class="card-body"><strong>风险：</strong>${esc(t.risks)}</div>
      ${renderEvidenceRow(t.evidence)}
      <div class="meta-line">置信理由：${esc(t.confidence_reason)}</div>
      <div class="card-footer">
        <div class="links">
          <button type="button" class="link-btn" data-action="goto" data-tab="questions" data-focus="${t.question_ids && t.question_ids[0] ? esc(t.question_ids[0]) : ''}" ${(t.question_ids || []).length ? '' : 'disabled'}>对应研究问题 ${esc((t.question_ids || []).join('、'))}</button>
        </div>
        <span class="relation">${picked ? '已加入候选，导出会保留' : 'P1：可加入本地候选'}</span>
      </div>
    </article>`;
  }).join('')}</div>`;
}

function renderFilterBar(total, shown) {
  if (state.activeTab === 'papers') {
    return `<div class="filter-bar"><span class="toolbar-note">文献画像共 ${total} 篇；点击证据可打开 PDF 原页。</span><span class="grow"></span><span class="toolbar-note">显示 ${shown} / ${total}</span></div>`;
  }
  const isGaps = state.activeTab === 'gaps';
  const papers = state.results.papers || [];
  return `<div class="filter-bar">
    ${isGaps ? `<label>类型<select data-filter="type">
      <option value="all" ${state.filters.type === 'all' ? 'selected' : ''}>全部</option>
      ${GAP_TYPES.map(t => `<option value="${t}" ${state.filters.type === t ? 'selected' : ''}>${esc(typeLabel(t))}</option>`).join('')}
    </select></label>` : ''}
    <label>置信度<select data-filter="confidence">
      <option value="all" ${state.filters.confidence === 'all' ? 'selected' : ''}>全部</option>
      <option value="high" ${state.filters.confidence === 'high' ? 'selected' : ''}>高</option>
      <option value="medium" ${state.filters.confidence === 'medium' ? 'selected' : ''}>中</option>
      <option value="low" ${state.filters.confidence === 'low' ? 'selected' : ''}>低</option>
    </select></label>
    <label>文献<select data-filter="paper">
      <option value="all" ${state.filters.paper === 'all' ? 'selected' : ''}>全部</option>
      ${papers.map(p => `<option value="${esc(p.id)}" ${state.filters.paper === p.id ? 'selected' : ''}>${esc(p.id)} · ${esc(truncateText(p.title_local, 24))}</option>`).join('')}
    </select></label>
    <label>排序<select data-filter="sort">
      <option value="confidence" ${state.filters.sort === 'confidence' ? 'selected' : ''}>置信度</option>
      <option value="evidence" ${state.filters.sort === 'evidence' ? 'selected' : ''}>证据数</option>
      ${isGaps ? `<option value="type" ${state.filters.sort === 'type' ? 'selected' : ''}>类型</option>` : ''}
    </select></label>
    <label class="check"><input type="checkbox" data-filter="unlocated" ${state.filters.unlocated ? 'checked' : ''}> 仅看含未定位证据</label>
    <span class="grow"></span>
    <span class="toolbar-note">显示 ${shown} / ${total}</span>
    <button type="button" class="btn small ghost" data-action="reset-filters" ${activeFilterCount() ? '' : 'disabled'}>重置筛选</button>
  </div>`;
}

function emptyState(title, text, action, label) {
  return `<div class="empty-state"><h3>${esc(title)}</h3><p>${esc(text)}</p><button type="button" class="btn" data-action="${esc(action)}">${esc(label)}</button></div>`;
}

function renderResults() {
  const r = state.results;
  if (!r) return renderImport();
  const v = r.verification || { total: 0, located: 0, not_found: 0, too_short: 0, not_in_sent_text: 0, not_grounded: 0, rate: 0 };
  const confCounts = { high: 0, medium: 0, low: 0 };
  (r.gaps || []).forEach(g => { confCounts[g.confidence] = (confCounts[g.confidence] || 0) + 1; });
  const maxConf = Math.max(1, confCounts.high, confCounts.medium, confCounts.low);
  const tabDefs = [
    ['papers', '文献画像', (r.papers || []).length],
    ['gaps', '缺口', (r.gaps || []).length],
    ['questions', '研究问题', (r.questions || []).length],
    ['topics', '题目建议', (r.topics || []).length]
  ];
  const tabs = tabDefs.map(([key, label, count]) => `<button type="button" role="tab" aria-selected="${state.activeTab === key}" class="tab ${state.activeTab === key ? 'active' : ''}" data-action="set-tab" data-tab="${key}">${label}<span class="count">${count}</span></button>`).join('');
  let body = '';
  let total = 0;
  let shown = 0;
  if (state.activeTab === 'papers') {
    total = (r.papers || []).length;
    shown = total;
    body = renderPapers();
  } else if (state.activeTab === 'gaps') {
    total = (r.gaps || []).length;
    const list = filteredGaps();
    shown = list.length;
    body = renderGaps();
  } else if (state.activeTab === 'questions') {
    total = (r.questions || []).length;
    shown = filteredQuestions().length;
    body = renderQuestions();
  } else {
    total = (r.topics || []).length;
    shown = filteredTopics().length;
    body = renderTopics();
  }
  const failedCount = (r.coverage && r.coverage.failedPapers ? r.coverage.failedPapers.length : 0);
  const coverageBad = failedCount > 0 || (r.stage_errors && r.stage_errors.length);
  const canRetry = Boolean(state.analysis && canRetryAnalysis(state.analysis));
  const warnings = Array.from(new Set([...(r.warnings || []), ...(r.schema_warnings || [])])).filter(Boolean);
  const missingPdf = (r.papers || []).filter(p => !state.pdfDocs.get(p.id)).length;
  const noQuestions = !(r.questions || []).length;
  const noTopics = !(r.topics || []).length;
  const runLabel = r.run_id || 'run';
  return `<section class="results">
    <div class="card results-head">
      <div>
        <div class="eyebrow">分析结果 · Schema v${esc(SCHEMA_VERSION)}</div>
        <h1>可核查的研究缺口与选题线索</h1>
        <div class="muted" style="font-size:12px">${esc(r.model || state.settings.model)} · ${esc(runLabel)} · ${fmtTime(r.elapsed_ms || 0)} · ${r.calls || 0} 次调用${r.usage && r.usage.total_tokens ? ' · ' + fmtNumber(r.usage.total_tokens) + ' tokens' : ''}</div>
      </div>
      <div class="result-actions">
        <button type="button" class="btn small" data-action="copy-summary">复制摘要</button>
        <button type="button" class="btn small" data-action="export-md">导出 Markdown</button>
        <button type="button" class="btn small" data-action="export-json">导出 JSON</button>
        <button type="button" class="btn small primary" data-action="new-analysis">新建分析</button>
      </div>
    </div>

    ${state.restoredRun ? `<div class="restore-banner"><div><b>这是恢复的本机结果。</b> <span class="micro">PDF 原文件不在浏览器存储中；文本面板可用，查看 canvas 原页需重选文件并按 SHA-256 匹配。</span></div><div class="links"><button type="button" class="btn small" data-action="reselect-pdf">重选原文件</button></div></div>` : ''}
    ${!state.restoredRun && missingPdf > 0 ? `<div class="restore-banner"><div><b>${missingPdf} 篇文献的 PDF 原页未链接。</b> <span class="micro">文本面板与证据定位仍可用；重选原文件后恢复 canvas。</span></div><div class="links"><button type="button" class="btn small" data-action="reselect-pdf">重选原文件</button></div></div>` : ''}
    ${coverageBad ? `<div class="coverage-warning"><div><b>W-04 覆盖率不完整。</b> 文献 ${r.coverage?.processedPapers || 0}/${r.coverage?.requested || (r.papers || []).length} 篇；部分调用失败。结果仍保留，建议重试失败项。${canRetry ? '' : '可返回导入调整后重跑。'}</div><div class="links">${canRetry ? '<button type="button" class="btn small" data-action="retry-failed">重试失败项</button>' : ''}<button type="button" class="btn small" data-action="back-import">返回导入</button></div></div>` : ''}
    ${warnings.length ? `<div class="warn-box"><b>提示</b><ul class="warning-list">${warnings.map(w => `<li>${esc(w)}</li>`).join('')}</ul></div>` : ''}

    <div class="stat-grid">
      <div class="card stat"><div class="k">文献</div><div class="v">${(r.papers || []).length}</div><div class="s">纳入分析</div></div>
      <div class="card stat"><div class="k">缺口</div><div class="v">${(r.gaps || []).length}</div><div class="s">覆盖 ${new Set((r.gaps || []).map(g => g.type)).size} 类</div></div>
      <div class="card stat"><div class="k">研究问题</div><div class="v">${(r.questions || []).length}</div><div class="s">${noQuestions ? '待重试/调整' : '由缺口生成'}</div></div>
      <div class="card stat"><div class="k">题目建议</div><div class="v">${(r.topics || []).length}</div><div class="s">${noTopics ? '待重试/调整' : '带可行性提示'}</div></div>
      <div class="card stat"><div class="k">证据定位率</div><div class="v">${v.rate || 0}%</div><div class="s">${v.located || 0}/${v.total || 0} 条可定位（含跨页）</div></div>
      <div class="card stat"><div class="k">调用 / 耗时</div><div class="v">${r.calls || 0}</div><div class="s">${fmtTime(r.elapsed_ms || 0)}</div></div>
    </div>

    <div class="summary-grid">
      <div class="card summary-card">
        <h3>缺口置信度分布</h3>
        ${['high', 'medium', 'low'].map(k => `<div class="dist-row">
          <span>${esc(confLabel(k))}</span>
          <div class="dist-bar"><i style="width:${Math.round((confCounts[k] || 0) / maxConf * 100)}%;background:${k === 'high' ? '#10b981' : k === 'medium' ? '#f59e0b' : '#94a3b8'}"></i></div>
          <b>${confCounts[k] || 0}</b>
        </div>`).join('')}
        <div class="micro" style="margin-top:10px">高 = ≥2 篇直接证据且一致；中 = 1 篇直接 + 跨论文模式或 ≥2 篇缺席；低 = 单一缺席或推断。缺口仅相对本批 ${r.gaps && r.gaps[0] ? esc(r.gaps[0].corpus_size) : (r.papers || []).length} 篇。</div>
        ${usageText(r)}
      </div>
      <div class="card summary-card">
        <h3>证据定位</h3>
        <div class="verify-line"><span>可定位 / 总证据</span><b>${v.located || 0} / ${v.total || 0}</b></div>
        <div class="verify-bar"><i style="width:${v.rate || 0}%"></i></div>
        <div class="micro">未定位 ${v.not_found || 0} · 过短 ${v.too_short || 0} · 未发送/截断 ${(v.not_in_sent_text || 0) + (v.not_grounded || 0)}。</div>
        <div class="micro" style="margin-top:6px"><b>可定位 ≠ 支持结论。</b> 请打开原页核对上下文与结论。</div>
        <div class="links" style="margin-top:10px">
          ${(v.total || 0) - (v.located || 0) > 0 ? '<button type="button" class="btn small" data-action="show-unlocated">查看未定位证据</button>' : '<span class="pill ok"><span class="dot"></span>全部证据可定位</span>'}
        </div>
      </div>
    </div>

    <div class="result-tabs" role="tablist">${tabs}</div>
    ${renderFilterBar(total, shown)}
    ${body}
  </section>`;
}

function usageText(r) {
  const u = r.usage || {};
  const bits = [];
  if (u.total_tokens) bits.push(`Token：${fmtNumber(u.prompt_tokens)} 输入 / ${fmtNumber(u.completion_tokens)} 输出 / ${fmtNumber(u.total_tokens)} 合计`);
  if (state.candidates.size) bits.push(`候选题目：${state.candidates.size}`);
  const price = priceEstimate(u.prompt_tokens || 0);
  if (price && u.total_tokens) bits.push(`按自填单价约 ${price.cost.toFixed(3)}`);
  if (state.lastSavedAt) bits.push(`已保存于本机 ${new Date(state.lastSavedAt).toLocaleTimeString('zh-CN', { hour12: false })}`);
  return bits.length ? `<div class="micro" style="margin-top:10px">${bits.map(esc).join(' · ')}</div>` : '';
}

/* ------------------------------------------------------------------ */
/* 证据抽屉                                                            */
/* ------------------------------------------------------------------ */

function currentDrawerEvidence() {
  if (!state.drawer.eid) return null;
  return (state.evidenceMap && state.evidenceMap[state.drawer.eid]) || null;
}

function pageByNumber(pages, pageNo) {
  return (Array.isArray(pages) ? pages : []).find(p => Number(p.page) === Number(pageNo)) || null;
}

function pageCountOfResultPaper(paper) {
  return Number(paper && (paper.page_count || paper.pageCount)) || 0;
}

function pageHtmlWithHighlight(text, ev, pageNo, matchIndex) {
  const raw = String(text || '');
  const matches = Array.isArray(ev && ev.matches) ? ev.matches : [];
  const match = matches[Math.max(0, Math.min(matchIndex, matches.length - 1))];
  const spans = (match && match.page_spans ? match.page_spans : [])
    .filter(s => Number(s.page) === Number(pageNo))
    .map(s => ({ start: Math.max(0, Number(s.start)), end: Math.min(raw.length, Number(s.end)) }))
    .filter(s => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start)
    .sort((a, b) => a.start - b.start);
  if (!spans.length) return esc(raw).replace(/\n/g, '<br>');
  let cursor = 0;
  let html = '';
  let markIndex = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    html += esc(raw.slice(cursor, span.start)).replace(/\n/g, '<br>');
    html += `<mark class="active" ${markIndex === 0 ? 'id="evidence-mark-first"' : ''}>${esc(raw.slice(span.start, span.end)).replace(/\n/g, '<br>')}</mark>`;
    cursor = span.end;
    markIndex++;
  }
  html += esc(raw.slice(cursor)).replace(/\n/g, '<br>');
  return html;
}

function highlightForPage(ev, pageNo) {
  const matches = Array.isArray(ev && ev.matches) ? ev.matches : [];
  for (const m of matches) {
    if ((m.page_spans || []).some(s => Number(s.page) === Number(pageNo))) return true;
  }
  return false;
}

function renderDrawer() {
  const root = $('#drawer-root');
  if (!root) return;
  cancelDrawerPdfTask();
  const ev = currentDrawerEvidence();
  if (!ev || !state.results) {
    root.className = 'drawer-root';
    root.innerHTML = '';
    return;
  }
  const paper = resultPaperById(ev.paper_id);
  if (!paper) {
    root.className = 'drawer-root';
    root.innerHTML = '';
    return;
  }
  state.drawer.renderToken = (state.drawer.renderToken || 0) + 1;
  const token = state.drawer.renderToken;
  const page = Number(state.drawer.page) || Number(ev.page) || 1;
  const pageCount = pageCountOfResultPaper(paper);
  const pages = state.resultPages.get(String(paper.id)) || [];
  const pageObj = pageByNumber(pages, page);
  const meta = statusMeta(ev.status);
  const matches = Array.isArray(ev.matches) ? ev.matches : [];
  const matchIndex = matches.length ? Math.min(Math.max(0, state.drawer.matchIndex || 0), matches.length - 1) : 0;
  const pdfEntry = state.pdfDocs.get(String(paper.id));
  const hasPdf = Boolean(pdfEntry && pdfEntry.doc);
  const pageEndLabel = ev.page_end && Number(ev.page_end) !== Number(ev.page) ? '–' + ev.page_end : '';
  const highlightHere = highlightForPage(ev, page);
  const pageHtml = pageObj
    ? pageHtmlWithHighlight(pageObj.text, ev, page, matchIndex)
    : '<div class="empty">本机未保存该页文本。</div>';
  const matchNav = matches.length > 1
    ? `<div class="match-nav"><span>匹配 ${matches.length} 处 · 第 ${matchIndex + 1} 处</span><button type="button" class="btn small ghost" data-action="match-prev" aria-label="上一处匹配">上</button><button type="button" class="btn small ghost" data-action="match-next" aria-label="下一处匹配">下</button></div>`
    : (matches.length === 1 ? '<span class="pill">1 处匹配，默认高亮第一处</span>' : '');
  const locationWarn = isLocated(ev)
    ? ''
    : `<div class="warn-box"><b>${esc(meta.label)}。</b> 该引文未能可靠定位。可能是模型改写了原文、页码错误，或落在未发送/截断区间。请人工核对；定位失败不会隐藏本条证据。</div>`;
  const pdfPane = hasPdf
    ? `<div class="pdf-pane">
        <div class="pdf-pane-head"><span>PDF 原页 · 第 ${page} 页</span><span class="micro">canvas 渲染</span></div>
        <div class="pdf-canvas-wrap" id="pdf-canvas-wrap">
          <div class="pdf-placeholder" id="pdf-render-status">正在渲染 PDF 原页…</div>
          <canvas id="pdf-canvas" style="display:none" aria-label="论文 ${esc(paper.id)} 第 ${page} 页原页"></canvas>
        </div>
      </div>`
    : `<div class="pdf-pane">
        <div class="pdf-pane-head"><span>PDF 原页 · 第 ${page} 页</span><span class="micro">未链接</span></div>
        <div class="pdf-canvas-wrap">
          <div class="pdf-placeholder"><b>PDF 原页未链接。</b><br>${state.restoredRun || !state.pdfDocs.size ? '恢复的结果不包含 PDF 文件。重选原文件（按 SHA-256 匹配）后可恢复 canvas；文本面板仍可用于核对。' : '当前会话已释放 PDF 文档，可重选原文件恢复。'}<br><button type="button" class="btn small" data-action="reselect-pdf" style="margin-top:10px">重选原文件</button></div>
        </div>
      </div>`;
  root.className = 'drawer-root open';
  root.innerHTML = `
    <div class="drawer-backdrop" data-action="close-drawer"></div>
    <aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
      <div class="drawer-head">
        <div>
          <h3 id="drawer-title">${esc(paper.title_local || paper.file)}</h3>
          <div class="card-sub">${esc(paper.id)} · ${esc(paper.file)} · 第 ${page}${esc(pageEndLabel)} / ${pageCount || '?'} 页</div>
          <div class="badges" style="margin-top:8px">
            <span class="badge ${meta.cls}">${esc(meta.label)}</span>
            ${ev.page_end && Number(ev.page_end) !== Number(ev.page) ? '<span class="badge scope">跨页证据</span>' : ''}
            <span class="badge neutral">定位 ≠ 支持结论</span>
          </div>
        </div>
        <div class="links">
          ${matchNav}
          <button type="button" class="modal-close" data-action="close-drawer" aria-label="关闭证据抽屉">×</button>
        </div>
      </div>
      <div class="drawer-body">
        <div class="quote-box"><b>证据引文 · ${esc(ev.paper_id)} 第 ${ev.page}${esc(pageEndLabel)} 页</b>${esc(ev.quote)}</div>
        ${locationWarn}
        <div class="evidence-layout">
          ${pdfPane}
          <div class="text-pane">
            <div class="text-pane-head"><span>文本面板 · 第 ${page} 页</span><span class="micro">${highlightHere ? '黄色为匹配引文' : '本页无匹配高亮'}</span></div>
            <div class="paper-sheet" id="evidence-text-panel">
              <div class="page-block"><div class="page-label">第 ${page} 页</div><p>${pageHtml}</p></div>
            </div>
          </div>
        </div>
        <div class="drawer-note">中文/英文引文均按 NFKC、空白折叠、断词与跨页规则定位；重复引文默认显示第一处匹配，可切换。页码为 PDF 物理页，不承诺与印刷页码一致。定位 ≠ 支持结论，请结合上下文与全文判断。</div>
      </div>
      <div class="drawer-foot">
        <div class="links">
          <button type="button" class="btn small" data-action="drawer-page" data-page="${page - 1}" ${page > 1 ? '' : 'disabled'}>上一页</button>
          <button type="button" class="btn small" data-action="drawer-page" data-page="${page + 1}" ${page < pageCount ? '' : 'disabled'}>下一页</button>
          ${!hasPdf ? '<button type="button" class="btn small" data-action="reselect-pdf">重选原文件</button>' : ''}
        </div>
        <button type="button" class="btn small" data-action="close-drawer">关闭</button>
      </div>
    </aside>`;
  // 高亮滚动到视野内（仅影响抽屉内部滚动）。
  requestAnimationFrame(() => {
    const mark = document.getElementById('evidence-mark-first');
    if (mark && mark.scrollIntoView) mark.scrollIntoView({ block: 'center', inline: 'nearest' });
  });
  if (hasPdf) {
    requestAnimationFrame(() => { void drawPdfCanvas(paper.id, page, token); });
  }
}

function cancelDrawerPdfTask() {
  if (state.drawer.pdfTask) {
    try { state.drawer.pdfTask.cancel(); } catch (e) {}
    state.drawer.pdfTask = null;
  }
}

async function drawPdfCanvas(paperId, pageNo, token) {
  if (token !== state.drawer.renderToken) return;
  const entry = state.pdfDocs.get(String(paperId));
  const canvas = document.getElementById('pdf-canvas');
  const status = document.getElementById('pdf-render-status');
  if (!entry || !entry.doc || !canvas) return;
  try {
    const page = await entry.doc.getPage(Number(pageNo));
    if (token !== state.drawer.renderToken) return;
    const baseViewport = page.getViewport({ scale: 1 });
    const wrap = document.getElementById('pdf-canvas-wrap');
    const available = Math.max(260, (wrap ? wrap.clientWidth : 660) - 24);
    const scale = Math.min(2.4, Math.max(0.35, available / baseViewport.width));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const viewport = page.getViewport({ scale: scale * dpr });
    const context = canvas.getContext('2d', { alpha: false });
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = Math.floor(viewport.width / dpr) + 'px';
    canvas.style.height = Math.floor(viewport.height / dpr) + 'px';
    const renderTask = page.render({ canvasContext: context, viewport });
    state.drawer.pdfTask = renderTask;
    await renderTask.promise;
    state.drawer.pdfTask = null;
    if (token !== state.drawer.renderToken) return;
    canvas.style.display = 'block';
    if (status) status.remove();
  } catch (err) {
    if (token !== state.drawer.renderToken) return;
    state.drawer.pdfTask = null;
    if (err && /cancel/i.test(String(err.name || err.message || ''))) return;
    const wrap = document.getElementById('pdf-canvas-wrap');
    if (wrap) {
      const msg = document.createElement('div');
      msg.className = 'pdf-placeholder';
      msg.innerHTML = `<b>PDF 原页渲染失败。</b><br>${esc(err && err.message ? err.message : '无法渲染该页')}<br><button type="button" class="btn small" data-action="reselect-pdf" style="margin-top:10px">重选原文件</button>`;
      wrap.replaceChildren(msg);
    }
  }
}

function openEvidence(eid) {
  const ev = state.evidenceMap && state.evidenceMap[eid];
  if (!ev) { toast('证据已失效，请重新分析或恢复结果', 'warn'); return; }
  state.drawer.lastFocus = document.activeElement;
  state.drawer.eid = eid;
  state.drawer.page = Number(ev.page) || 1;
  state.drawer.matchIndex = 0;
  state.drawer.canvasError = null;
  renderDrawer();
  requestAnimationFrame(() => {
    const closeBtn = document.querySelector('.drawer-root.open [data-action="close-drawer"].modal-close');
    if (closeBtn) closeBtn.focus();
  });
}

function closeDrawer() {
  state.drawer.renderToken = (state.drawer.renderToken || 0) + 1;
  cancelDrawerPdfTask();
  const root = $('#drawer-root');
  if (root) {
    root.className = 'drawer-root';
    root.innerHTML = '';
  }
  state.drawer.eid = null;
  state.drawer.page = null;
  state.drawer.matchIndex = 0;
  const last = state.drawer.lastFocus;
  state.drawer.lastFocus = null;
  if (last && last.isConnected) {
    try { last.focus(); } catch (e) {}
  }
}

function drawerGoPage(page) {
  const ev = currentDrawerEvidence();
  if (!ev) return;
  const paper = resultPaperById(ev.paper_id);
  const count = pageCountOfResultPaper(paper);
  if (!Number.isInteger(page) || page < 1 || (count && page > count)) return;
  state.drawer.page = page;
  renderDrawer();
}

function cycleMatch(delta) {
  const ev = currentDrawerEvidence();
  if (!ev || !Array.isArray(ev.matches) || !ev.matches.length) return;
  const next = (state.drawer.matchIndex + delta + ev.matches.length) % ev.matches.length;
  state.drawer.matchIndex = next;
  const match = ev.matches[next];
  if (match && Number.isInteger(Number(match.page))) state.drawer.page = Number(match.page);
  renderDrawer();
}

/* ------------------------------------------------------------------ */
/* 弹窗                                                                */
/* ------------------------------------------------------------------ */

function captureOpenModalFields() {
  const m = state.modal;
  if (!m) return;
  if (m.type === 'settings') {
    const fields = $$('#modal-root [data-setting]');
    if (fields.length) {
      const draft = { ...(m.draft || {}) };
      for (const field of fields) {
        const key = field.dataset.setting;
        draft[key] = field.type === 'checkbox' ? field.checked : field.value;
      }
      m.draft = draft;
      const tr = document.getElementById('test-result');
      if (tr) m.testResult = { cls: tr.className, text: tr.textContent || '' };
    }
  } else if (m.type === 'password') {
    const input = document.getElementById('password-input');
    if (input) m.password = input.value;
  }
}

function scheduleOverlayFocus(selector) {
  setTimeout(() => {
    const el = selector ? document.querySelector(selector) : null;
    if (el && el.focus) el.focus();
  }, 20);
}

function restoreModalFocus() {
  const last = state.modalReturnFocus;
  state.modalReturnFocus = null;
  if (last && last.isConnected) {
    try { last.focus(); } catch (e) {}
  }
}

function openSettings() {
  state.modalReturnFocus = state.modalReturnFocus || document.activeElement;
  state.modal = {
    type: 'settings',
    draft: { ...state.settings },
    testResult: {
      cls: 'test-result',
      text: state.mockMode
        ? '离线 Mock 模式下不会调用真实 API；可保存设置并直接分析。'
        : '保存前可测试连接；测试会发送一次 max_tokens=8、temperature=0 的真实 completion。'
    }
  };
  renderModal();
  scheduleOverlayFocus('#set-base-url');
}

function openGuide() {
  state.modalReturnFocus = state.modalReturnFocus || document.activeElement;
  state.modal = { type: 'guide' };
  renderModal();
  scheduleOverlayFocus('[data-action="close-modal"].modal-close');
}

function openClearConfirm() {
  state.modalReturnFocus = state.modalReturnFocus || document.activeElement;
  state.modal = { type: 'clear-confirm' };
  renderModal();
  scheduleOverlayFocus('[data-action="close-modal"].modal-close');
}

function openNewAnalysisConfirm() {
  state.modalReturnFocus = state.modalReturnFocus || document.activeElement;
  state.modal = { type: 'new-analysis' };
  renderModal();
  scheduleOverlayFocus('[data-action="close-modal"].modal-close');
}

function openExportWarning(format) {
  state.pendingExportFormat = format;
  state.modalReturnFocus = state.modalReturnFocus || document.activeElement;
  state.modal = { type: 'export-warning' };
  renderModal();
  scheduleOverlayFocus('[data-action="export-located"]');
}

function askPassword(filename, attempt) {
  state.modalReturnFocus = state.modalReturnFocus || document.activeElement;
  state.modal = {
    type: 'password',
    filename,
    attempt,
    password: '',
    error: attempt > 1 ? '密码不正确或 PDF 仍未解锁，请重试；取消则放弃该文件。' : ''
  };
  return new Promise(resolve => {
    state.modalResolve = resolve;
    renderModal();
    scheduleOverlayFocus('#password-input');
  });
}

function closeModal() {
  const m = state.modal;
  if (!m) return;
  if (m.type === 'settings') state.pendingStart = false;
  if (m.type === 'export-warning') state.pendingExportFormat = null;
  const passwordResolver = m.type === 'password' ? state.modalResolve : null;
  state.modalResolve = null;
  state.modal = null;
  renderModal();
  if (passwordResolver) {
    passwordResolver(null);
    return;
  }
  restoreModalFocus();
}

function submitPassword() {
  const m = state.modal;
  if (!m || m.type !== 'password') return;
  const input = document.getElementById('password-input');
  const value = input ? input.value : (m.password || '');
  if (!value) {
    m.error = '请输入 PDF 密码；取消则放弃解析该文件。';
    renderModal();
    scheduleOverlayFocus('#password-input');
    return;
  }
  const resolve = state.modalResolve;
  state.modalResolve = null;
  state.modal = null;
  renderModal();
  if (resolve) resolve(value);
}

function testResultMarkup() {
  const m = state.modal;
  const tr = m && m.testResult ? m.testResult : { cls: 'test-result', text: '' };
  const cls = tr.cls || 'test-result';
  return `<div id="test-result" class="${esc(cls)}" role="status">${esc(tr.text || '')}</div>`;
}

function settingsFormMarkup(draft) {
  return `<div class="settings-grid">
    <div class="field">
      <label for="set-base-url">API 地址</label>
      <input id="set-base-url" data-setting="baseUrl" value="${esc(draft.baseUrl)}" placeholder="https://api.deepseek.com" autocomplete="url">
      <div class="hint">只允许 https 公网，或 http(s)://localhost / 127.0.0.1。末尾 / 会自动去除；服务端会做 SSRF 校验。</div>
    </div>
    <div class="field">
      <label for="set-model">模型</label>
      <input id="set-model" data-setting="model" value="${esc(draft.model)}" placeholder="deepseek-chat" autocomplete="off">
      <div class="hint">MVP 仅验收 deepseek-chat；其他 OpenAI 兼容模型标为实验性。</div>
    </div>
    <div class="field">
      <label for="set-key">API Key</label>
      <div class="input-row">
        <input id="set-key" data-setting="key" type="password" value="${esc(draft.key || '')}" placeholder="${state.mockMode ? '离线 Mock 模式可不填' : '粘贴你的 DeepSeek API Key'}" autocomplete="new-password" spellcheck="false">
        <button type="button" class="btn small" data-action="toggle-key-vis" aria-label="显示或隐藏 API Key">显示</button>
      </div>
      <div class="hint">Key 保存在本机 localStorage，并随请求头交给本地 Node 服务；不会写入导出，也不会由服务端记录。</div>
    </div>
    <div class="field">
      <label>单价（可选，每百万 token）</label>
      <div class="input-row">
        <input id="set-price-in" data-setting="inputPrice" value="${esc(draft.inputPrice || '')}" inputmode="decimal" placeholder="输入单价">
        <input id="set-price-out" data-setting="outputPrice" value="${esc(draft.outputPrice || '')}" inputmode="decimal" placeholder="输出单价">
      </div>
      <div class="hint">仅用于本地费用估算；以模型官网价格为准。不会发送到 API。</div>
    </div>
    <label class="check"><input type="checkbox" id="set-save-runs" data-setting="saveRuns" ${draft.saveRuns ? 'checked' : ''}> 在本机保存最近一次结果（不含 PDF bytes 与 API Key）</label>
    ${testResultMarkup()}
    <div class="info-box"><b>数据流：</b>PDF 在浏览器内解析；本地 Node 服务只做同源代理和校验；分析时把必要文本发送到你填写的 LLM 地址。服务端不落盘请求体、不记录文献内容/Key，默认无请求日志。</div>
  </div>`;
}

function guideMarkup() {
  return `<div>
    <p>研隙 GapMiner 是本地优先的文献缺口挖掘工具。主路线是「输入文献 → 抽取证据 → 找到缺口 → 给出带证据的题目建议」。</p>
    <ul class="proto-list">
      <li><b>1. 导入：</b>选择 1–30 篇文本型 PDF。浏览器使用本地 PDF.js 5.4.149 按页重建文本；扫描版、加密、损坏 PDF 会提示，不支持 OCR。</li>
      <li><b>2. 分析：</b>前端调用本地服务代理你的 LLM。Stage 1 逐篇/逐块抽取画像与候选缺口；Stage 2 跨文献综合去重；Stage 3 生成研究问题与题目建议。单次输入 ≤20k 字符，并发 3/2/2。</li>
      <li><b>3. 核对：</b>每条结果附证据。点击证据打开 canvas 渲染的 PDF 原页和文本面板高亮。定位状态包括可定位、跨页可定位、未定位、过短、未发送/截断。</li>
      <li><b>4. 导出：</b>Markdown / JSON 含定位状态、版本、模型与 usage，不含 API Key。存在未定位证据时会二次确认。</li>
      <li><b>隐私：</b>PDF 和完整原文不上传服务器；分析时仅将必要文本发送到你填写的 LLM。服务端不写日志、不落盘。浏览器可选保存文本结果，不保存 PDF 和 Key。</li>
      <li><b>Mock：</b>以 <code>MOCK_LLM=1 node server.js</code> 启动时，不调用真实 API，返回确定性的三阶段 fixture，供流程测试。</li>
    </ul>
    <div class="warn-box"><b>边界：</b>缺口只相对本批文献成立；「可定位」不等于「支持结论」。AI 输出必须人工核对，未定位引文不得直接引用。</div>
  </div>`;
}

function renderModal() {
  const root = $('#modal-root');
  if (!root) return;
  const m = state.modal;
  if (!m) {
    root.className = 'modal-root';
    root.innerHTML = '';
    return;
  }
  let title = '提示';
  let body = '';
  let actions = '';
  if (m.type === 'settings') {
    title = '设置';
    const draft = m.draft || state.settings;
    body = settingsFormMarkup(draft);
    actions = `<button type="button" class="btn" data-action="test-connection">测试连接</button>
      <button type="button" class="btn danger" data-action="confirm-clear">清除数据</button>
      <button type="button" class="btn ghost" data-action="close-modal">取消</button>
      <button type="button" class="btn primary" data-action="save-settings">保存设置</button>`;
  } else if (m.type === 'guide') {
    title = '使用说明与数据边界';
    body = guideMarkup();
    actions = '<button type="button" class="btn primary" data-action="close-modal">知道了</button>';
  } else if (m.type === 'clear-confirm') {
    title = '清除本机数据？';
    body = `<p>将清除本机保存的设置（含 API Key）、最近一次结果、候选题目、文件清单与分析状态。PDF 原文件不会被删除。</p><div class="danger-box">此操作不可撤销。若正在解析或分析，会中止当前页面会话中的数据处理。</div>`;
    actions = '<button type="button" class="btn" data-action="close-modal">取消</button><button type="button" class="btn danger" data-action="do-clear">确认清除</button>';
  } else if (m.type === 'new-analysis') {
    title = '新建分析？';
    body = '<p>将清空当前结果、证据定位与候选题目，返回导入页；已选择的 PDF 文件清单会保留。</p><div class="info-box">原文件始终只在浏览器内存中；不包含 PDF 的恢复结果需要重选文件才能查看原页。</div>';
    actions = '<button type="button" class="btn" data-action="close-modal">取消</button><button type="button" class="btn primary" data-action="do-new-analysis">确认新建</button>';
  } else if (m.type === 'export-warning') {
    const v = (state.results && state.results.verification) || { total: 0, located: 0 };
    const unlocated = Math.max(0, (v.total || 0) - (v.located || 0));
    title = '仍有未定位证据';
    body = `<p>共 <b>${unlocated}</b> 条证据未能在原页可靠定位（总证据 ${v.total || 0}，可定位 ${v.located || 0}）。</p><div class="warn-box">未定位不代表一定错误，但不应直接引用。导出会显式保留未定位标记；也可以仅导出已定位证据。</div>`;
    actions = `<button type="button" class="btn" data-action="close-modal">取消</button>
      <button type="button" class="btn" data-action="export-located" ${(v.located || 0) > 0 ? '' : 'disabled title="没有已定位证据"'}>仅导出已定位证据</button>
      <button type="button" class="btn primary" data-action="export-all">仍导出全部</button>`;
  } else if (m.type === 'password') {
    title = '加密 PDF';
    body = `<p>文件 <b>${esc(m.filename || '')}</b> 需要密码。密码只在本页面内存中使用，不会上传或保存。</p>
      <div class="field"><label for="password-input">PDF 密码</label><input id="password-input" class="password-input" type="password" autocomplete="off" value="${esc(m.password || '')}" placeholder="输入 PDF 打开密码"></div>
      ${m.error ? `<div class="danger-box">${esc(m.error)}</div>` : '<div class="micro">第 ' + Number(m.attempt || 1) + ' 次尝试；取消则该文件标记为 E-20。</div>'}`;
    actions = '<button type="button" class="btn" data-action="password-cancel">取消</button><button type="button" class="btn primary" data-action="password-submit">解锁</button>';
  } else {
    title = '提示';
    body = '<p>未知弹窗。</p>';
    actions = '<button type="button" class="btn" data-action="close-modal">关闭</button>';
  }
  root.className = 'modal-root open';
  root.innerHTML = `
    <div class="modal-backdrop" data-action="close-modal"></div>
    <div class="modal-panel ${m.type === 'settings' ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head"><h3>${esc(title)}</h3><button type="button" class="modal-close" data-action="close-modal" aria-label="关闭弹窗">×</button></div>
      <div class="modal-body">${body}</div>
      <div class="modal-actions">${actions}</div>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* 设置、导出、恢复                                                    */
/* ------------------------------------------------------------------ */

function readSettingsDraft() {
  const draft = state.modal && state.modal.draft ? { ...state.modal.draft } : {};
  const get = id => {
    const el = document.getElementById(id);
    return el ? el.value : undefined;
  };
  return {
    baseUrl: normalizeBaseUrlInput(get('set-base-url') ?? draft.baseUrl),
    model: String(get('set-model') ?? draft.model ?? '').trim(),
    key: String(get('set-key') ?? draft.key ?? '').trim(),
    inputPrice: String(get('set-price-in') ?? draft.inputPrice ?? '').trim(),
    outputPrice: String(get('set-price-out') ?? draft.outputPrice ?? '').trim(),
    saveRuns: (() => {
      const el = document.getElementById('set-save-runs');
      return el ? el.checked : Boolean(draft.saveRuns);
    })()
  };
}

function validateSettingsDraft(draft) {
  if (!draft.baseUrl) return new AppError('E-14', '请填写 API 地址');
  try {
    const u = new URL(draft.baseUrl);
    if (!['http:', 'https:'].includes(u.protocol)) return new AppError('E-14', 'API 地址只支持 http/https');
  } catch (e) {
    return new AppError('E-14', 'API 地址格式不合法');
  }
  if (!draft.model) return new AppError('E-14', '请填写模型名');
  if (draft.model.length > 200) return new AppError('E-14', '模型名过长');
  if (!state.mockMode && !draft.key) return new AppError('E-07', ERROR_TEXT['E-07']);
  for (const [name, val] of [['输入单价', draft.inputPrice], ['输出单价', draft.outputPrice]]) {
    if (val !== '' && (!Number.isFinite(Number(val)) || Number(val) < 0)) {
      return new AppError('E-14', name + '必须是非负数字或留空');
    }
  }
  return null;
}

function setTestResult(cls, text) {
  if (!state.modal || state.modal.type !== 'settings') return;
  state.modal.testResult = { cls: cls || 'test-result', text: String(text || '') };
  const el = document.getElementById('test-result');
  if (el) {
    el.className = state.modal.testResult.cls;
    el.textContent = state.modal.testResult.text;
  }
}

async function testConnection() {
  if (!state.modal || state.modal.type !== 'settings') return;
  if (state.mockMode) {
    setTestResult('test-result ok', '离线 Mock 模式：/api/analyze 返回确定性 fixture，不会调用真实 API。保存设置后即可离线分析。');
    return;
  }
  const draft = readSettingsDraft();
  const err = validateSettingsDraft(draft);
  if (err) { setTestResult('test-result err', `${err.code} · ${err.message}`); return; }
  const button = document.querySelector('[data-action="test-connection"]');
  if (button) button.disabled = true;
  setTestResult('test-result', '连接测试中…（10 秒超时）');
  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    let res;
    try {
      res = await fetch('/api/test', {
        method: 'POST',
        headers: apiHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ baseUrl: draft.baseUrl, model: draft.model, apiKey: draft.key }),
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
    const raw = await res.text();
    let data = null;
    try { data = JSON.parse(raw); } catch (e) {}
    if (!data) throw new AppError('E-21', `本地服务响应异常（HTTP ${res.status}）`);
    if (!data.ok) {
      throw new AppError(data.error_code || 'E-21', data.message || '连接失败', {
        upstreamStatus: data.upstream_status
      });
    }
    setTestResult('test-result ok', `连接成功：HTTP ${data.upstream_status || data.status || 200} · ${data.latency_ms || (Date.now() - started)}ms · 模型 ${data.model || draft.model}。可保存设置。`);
  } catch (e) {
    const appErr = isAbortError(e) ? new AppError('E-10', '连接测试超时（10 或 15 秒），请检查网络/端点') : normalizeError(e, 'E-21');
    setTestResult('test-result err', `${appErr.code} · ${appErr.message}`);
  } finally {
    if (button && state.modal && state.modal.type === 'settings') button.disabled = false;
  }
}

function saveSettingsFromModal() {
  if (!state.modal || state.modal.type !== 'settings') return;
  const draft = readSettingsDraft();
  const err = validateSettingsDraft(draft);
  if (err) { setTestResult('test-result err', `${err.code} · ${err.message}`); return; }
  const shouldStart = state.pendingStart;
  state.settings = {
    ...state.settings,
    ...draft,
    baseUrl: draft.baseUrl,
    model: draft.model,
    key: draft.key,
    inputPrice: draft.inputPrice,
    outputPrice: draft.outputPrice,
    saveRuns: draft.saveRuns
  };
  persistSettings();
  state.pendingStart = false;
  closeModal();
  render();
  toast('设置已保存到本机（Key 仅在 localStorage）', 'ok');
  if (shouldStart) void startAnalysis();
}

function downloadText(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function executeExport(format, onlyLocated) {
  if (!state.results) return;
  try {
    if (format === 'json') {
      const payload = buildExportJson(state.results, {
        onlyLocated,
        model: state.results.model || state.settings.model,
        baseUrl: state.results.base_url || state.settings.baseUrl,
        candidates: Array.from(state.candidates)
      });
      const name = exportFilename(state.results, 'json');
      downloadText(name, JSON.stringify(payload, null, 2), 'application/json;charset=utf-8');
      toast('已导出 ' + name, 'ok');
    } else {
      const markdown = buildExportMarkdown(state.results, {
        onlyLocated,
        model: state.results.model || state.settings.model,
        baseUrl: state.results.base_url || state.settings.baseUrl,
        candidates: Array.from(state.candidates)
      });
      const name = exportFilename(state.results, 'md');
      downloadText(name, markdown, 'text/markdown;charset=utf-8');
      toast('已导出 ' + name, 'ok');
    }
  } catch (e) {
    toast('导出失败：' + (e.message || '未知错误'), 'err');
  }
  state.pendingExportFormat = null;
  if (state.modal) closeModal();
}

function openExport(format) {
  if (!state.results) return;
  const v = state.results.verification || { total: 0, located: 0 };
  if ((v.total || 0) > (v.located || 0)) {
    openExportWarning(format);
  } else {
    executeExport(format, false);
  }
}

function toggleCandidate(id) {
  if (!state.results) return;
  if (state.candidates.has(id)) state.candidates.delete(id);
  else state.candidates.add(id);
  toast(state.candidates.has(id) ? '已加入候选题目' : '已移出候选题目', 'ok');
  render();
  void persistCurrentRun();
}

function copyTextFallback(text) {
  return new Promise((resolve, reject) => {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      if (ok) resolve();
      else reject(new Error('copy failed'));
    } catch (e) { reject(e); }
  });
}

async function copySummary() {
  if (!state.results) return;
  const v = state.results.verification || {};
  const gaps = filteredGaps().slice(0, 3);
  const lines = [
    '研隙 GapMiner 摘要',
    `文献：${state.results.papers.length} 篇；缺口 ${state.results.gaps.length}；问题 ${state.results.questions.length}；题目 ${state.results.topics.length}`,
    `证据定位：${v.located || 0}/${v.total || 0}（${v.rate || 0}%）；可定位不等于支持结论`,
    state.candidates.size ? `候选题目：${Array.from(state.candidates).join('、')}` : '候选题目：无',
    '',
    '当前筛选的高相关缺口：',
    ...(gaps.length ? gaps.map(g => `- ${g.id} [${typeLabel(g.type)}/${confLabel(g.confidence)}] ${g.statement}`) : ['- 无'])
  ];
  const text = lines.join('\n');
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
    else await copyTextFallback(text);
    toast('摘要已复制', 'ok');
  } catch (e) {
    try { await copyTextFallback(text); toast('摘要已复制', 'ok'); }
    catch (e2) { toast('复制失败，请手动选择文本', 'err'); }
  }
}

function gotoItem(tab, focusId) {
  if (!['papers', 'gaps', 'questions', 'topics'].includes(tab)) return;
  state.activeTab = tab;
  state.filters = { type: 'all', confidence: 'all', paper: 'all', sort: 'confidence', unlocated: false };
  state.view = 'results';
  render();
  if (!focusId) return;
  requestAnimationFrame(() => {
    const target = Array.from(document.querySelectorAll('[data-id]')).find(el => el.dataset.id === String(focusId));
    if (target) {
      target.classList.add('flash');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => target.classList.remove('flash'), 1700);
    }
  });
}

async function reselectResultPdf() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.pdf,application/pdf';
  input.multiple = true;
  input.style.display = 'none';
  document.body.appendChild(input);
  input.addEventListener('change', async () => {
    const files = Array.from(input.files || []);
    input.remove();
    if (!files.length) return;
    const manifest = state.resultManifest || [];
    if (!manifest.length) {
      toast('缺少原文件的 SHA-256 记录，无法按哈希匹配；请重新导入并分析', 'err');
      return;
    }
    let restored = 0;
    let failed = 0;
    for (const file of files) {
      try {
        const buffer = await file.arrayBuffer();
        const hash = await sha256Hex(buffer);
        const matches = manifest.filter(m => m.sha256 && m.sha256 === hash && state.pdfDocs.get(String(m.paper_id)) == null);
        if (!matches.length) continue;
        const { doc, loadingTask } = await openPdfDocument(buffer, file.name);
        for (const m of matches) {
          state.pdfDocs.set(String(m.paper_id), { doc, loadingTask });
          restored++;
        }
      } catch (e) {
        failed++;
      }
    }
    if (restored) {
      toast(`已按 SHA-256 恢复 ${restored} 篇 PDF 原页`, 'ok');
      if (state.drawer.eid) renderDrawer();
      else render();
    } else {
      toast(failed ? 'PDF.js 无法渲染所选文件；请检查加密/损坏或本地 PDF.js 资源' : '未找到 SHA-256 匹配的论文原文件', 'err');
    }
  }, { once: true });
  input.click();
}

function restoreSavedRun() {
  const saved = state.restoreCandidate;
  if (!saved || !saved.result) { toast('没有可恢复的结果', 'warn'); return; }
  const r = saved.result;
  state.results = r;
  state.evidenceMap = r.evidenceMap || {};
  state.resultPages = new Map();
  for (const [paperId, pages] of Object.entries(saved.pages || {})) {
    state.resultPages.set(String(paperId), Array.isArray(pages) ? pages : []);
  }
  state.resultManifest = Array.isArray(saved.manifest) ? saved.manifest : [];
  state.candidates = new Set(Array.isArray(saved.candidates) ? saved.candidates : []);
  state.pdfDocs = new Map();
  state.relations = buildRelations(r.gaps || [], r.questions || [], r.topics || []);
  state.analysis = null;
  state.view = 'results';
  state.activeTab = 'gaps';
  state.filters = { type: 'all', confidence: 'all', paper: 'all', sort: 'confidence', unlocated: false };
  state.restoreCandidate = null;
  state.restoredRun = true;
  state.lastSavedAt = saved.generated_at || null;
  state.drawer = { eid: null, page: null, matchIndex: 0, renderToken: 0, pdfTask: null, lastFocus: null };
  render();
  toast('已恢复上次结果；PDF 原页需重选原文件', 'ok');
}

function ignoreRestore() {
  state.restoreCandidate = null;
  render();
}

async function clearAllData() {
  for (const rec of state.files) {
    rec.removed = true;
    try { if (rec.pdfDoc) rec.pdfDoc.destroy(); } catch (e) {}
    try { if (rec.pdfLoadingTask) rec.pdfLoadingTask.destroy(); } catch (e) {}
  }
  for (const entry of state.pdfDocs.values()) {
    try { if (entry.doc) entry.doc.destroy(); } catch (e) {}
    try { if (entry.loadingTask) entry.loadingTask.destroy(); } catch (e) {}
  }
  if (state.analysis && state.analysis.controller) {
    try { state.analysis.controller.abort(); } catch (e) {}
  }
  try { localStorage.removeItem(SETTINGS_KEY); } catch (e) { state.storageUnavailable = true; }
  try { await clearRunRecords(); } catch (e) {}
  clearAnalysisElapsedTimer();
  state.files = [];
  state.nextFileSeq = 1;
  state.nextPaperSeq = 1;
  state.topic = '';
  state.settings = { ...DEFAULT_SETTINGS };
  state.issues = [];
  state.analysis = null;
  state.results = null;
  state.evidenceMap = null;
  state.relations = null;
  state.resultPages = new Map();
  state.pdfDocs = new Map();
  state.resultManifest = [];
  state.candidates = new Set();
  state.activeTab = 'gaps';
  state.filters = { type: 'all', confidence: 'all', paper: 'all', sort: 'confidence', unlocated: false };
  state.restoreCandidate = null;
  state.restoredRun = false;
  state.lastSavedAt = null;
  state.drawer = { eid: null, page: null, matchIndex: 0, renderToken: 0, pdfTask: null, lastFocus: null };
  state.view = 'import';
  state.pendingStart = false;
  state.pendingExportFormat = null;
  state.modal = null;
  state.modalResolve = null;
  closeDrawer();
  renderModal();
  render();
  toast('已清除本机保存的数据与设置', 'ok');
}

function startNewAnalysis() {
  if (!state.results && !state.analysis) {
    state.view = 'import';
    render();
    return;
  }
  if (state.analysis && state.analysis.controller) {
    try { state.analysis.controller.abort(); } catch (e) {}
  }
  state.analysis = null;
  state.results = null;
  state.evidenceMap = null;
  state.relations = null;
  state.resultPages = new Map();
  state.pdfDocs = new Map();
  state.resultManifest = [];
  state.candidates = new Set();
  state.restoredRun = false;
  state.lastSavedAt = null;
  state.activeTab = 'gaps';
  state.filters = { type: 'all', confidence: 'all', paper: 'all', sort: 'confidence', unlocated: false };
  closeDrawer();
  state.modal = null;
  state.view = 'import';
  renderModal();
  render();
  toast('已新建分析；文件清单保留', '');
}

/* ------------------------------------------------------------------ */
/* 事件                                                                */
/* ------------------------------------------------------------------ */

function trapFocus(event) {
  const root = document.querySelector('.modal-root.open') || document.querySelector('.drawer-root.open');
  if (!root) return;
  const focusables = Array.from(root.querySelectorAll('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'))
    .filter(el => el.offsetParent !== null || el === document.activeElement);
  if (!focusables.length) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  if (event.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (document.activeElement === last || !root.contains(document.activeElement))) {
    event.preventDefault();
    first.focus();
  }
}

function bindEvents() {
  document.addEventListener('click', event => {
    const el = event.target.closest('[data-action]');
    if (!el) return;
    const action = el.dataset.action;
    switch (action) {
      case 'pick-files': {
        const input = document.getElementById('file-input');
        if (input) input.click();
        break;
      }
      case 'remove-file': removeFile(el.dataset.fid); break;
      case 'retry-file': retryFile(el.dataset.fid); break;
      case 'start-analysis': void startAnalysis(); break;
      case 'cancel-analysis': cancelAnalysis(); break;
      case 'resume-analysis': resumeAnalysis(); break;
      case 'retry-failed': retryFailedAnalysis(); break;
      case 'back-import':
        state.view = 'import';
        render();
        break;
      case 'view-analysis':
        if (state.analysis) { state.view = 'analyzing'; render(); }
        break;
      case 'view-results':
        if (state.results) { state.view = 'results'; render(); }
        else if (state.analysis && state.analysis.status === 'done') { state.view = 'results'; render(); }
        break;
      case 'discard-analysis': discardAnalysis(); break;
      case 'open-settings': openSettings(); break;
      case 'open-guide': openGuide(); break;
      case 'close-modal': closeModal(); break;
      case 'save-settings': saveSettingsFromModal(); break;
      case 'test-connection': void testConnection(); break;
      case 'toggle-key-vis': {
        const field = document.getElementById('set-key');
        if (field) {
          const show = field.type === 'password';
          field.type = show ? 'text' : 'password';
          el.textContent = show ? '隐藏' : '显示';
          field.focus();
        }
        break;
      }
      case 'confirm-clear': openClearConfirm(); break;
      case 'do-clear': void clearAllData(); break;
      case 'new-analysis': openNewAnalysisConfirm(); break;
      case 'do-new-analysis': startNewAnalysis(); break;
      case 'restore-run': restoreSavedRun(); break;
      case 'ignore-restore': ignoreRestore(); break;
      case 'clear-issues': state.issues = []; render(); break;
      case 'set-tab':
        state.activeTab = el.dataset.tab || 'gaps';
        if (state.activeTab !== 'gaps') state.filters.type = 'all';
        render();
        break;
      case 'reset-filters':
        state.filters = { type: 'all', confidence: 'all', paper: 'all', sort: 'confidence', unlocated: false };
        render();
        break;
      case 'show-unlocated':
        state.activeTab = 'gaps';
        state.filters = { type: 'all', confidence: 'all', paper: 'all', sort: 'confidence', unlocated: true };
        render();
        toast('已筛选含未定位证据的缺口', 'warn');
        break;
      case 'open-evidence': openEvidence(el.dataset.eid); break;
      case 'close-drawer': closeDrawer(); break;
      case 'drawer-page': {
        const page = Number(el.dataset.page);
        if (Number.isInteger(page)) drawerGoPage(page);
        break;
      }
      case 'match-prev': cycleMatch(-1); break;
      case 'match-next': cycleMatch(1); break;
      case 'reselect-pdf': void reselectResultPdf(); break;
      case 'goto': gotoItem(el.dataset.tab, el.dataset.focus); break;
      case 'toggle-candidate': toggleCandidate(el.dataset.id); break;
      case 'copy-summary': void copySummary(); break;
      case 'export-md': openExport('md'); break;
      case 'export-json': openExport('json'); break;
      case 'export-all': executeExport(state.pendingExportFormat || 'md', false); break;
      case 'export-located': executeExport(state.pendingExportFormat || 'md', true); break;
      case 'password-submit': submitPassword(); break;
      case 'password-cancel': closeModal(); break;
      case 'reload-page': window.location.reload(); break;
      default: break;
    }
  });

  document.addEventListener('change', event => {
    const t = event.target;
    if (t.id === 'file-input') {
      addFiles(t.files);
      t.value = '';
      return;
    }
    if (t.matches && t.matches('[data-include-id]')) {
      setFileInclude(t.dataset.includeId, t.checked);
      return;
    }
    if (t.matches && t.matches('[data-filter]')) {
      const key = t.dataset.filter;
      state.filters[key] = t.type === 'checkbox' ? t.checked : t.value;
      if (key === 'type' && state.activeTab !== 'gaps') state.filters.type = 'all';
      render();
      return;
    }
    if (t.id === 'save-runs-toggle') {
      state.settings.saveRuns = t.checked;
      persistSettings();
      if (t.checked && state.results) void persistCurrentRun();
    }
  });

  document.addEventListener('input', event => {
    const t = event.target;
    if (t.id === 'topic-input') {
      state.topic = t.value;
      return;
    }
    if (state.modal && state.modal.type === 'settings' && t.dataset && t.dataset.setting) {
      state.modal.draft = { ...(state.modal.draft || {}), [t.dataset.setting]: t.type === 'checkbox' ? t.checked : t.value };
      return;
    }
    if (state.modal && state.modal.type === 'password' && t.id === 'password-input') {
      state.modal.password = t.value;
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      if (state.modal) { closeModal(); return; }
      if (state.drawer.eid) { closeDrawer(); return; }
    }
    if (event.key === 'Tab') trapFocus(event);
    if (event.key === 'Enter' && event.target && event.target.id === 'password-input') {
      event.preventDefault();
      submitPassword();
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && event.target && event.target.id === 'dropzone') {
      event.preventDefault();
      const input = document.getElementById('file-input');
      if (input) input.click();
    }
  });

  document.addEventListener('dragover', event => {
    const dz = event.target.closest && event.target.closest('#dropzone');
    if (!dz) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    dz.classList.add('dragover');
  });
  document.addEventListener('dragleave', event => {
    const dz = event.target.closest && event.target.closest('#dropzone');
    if (dz) dz.classList.remove('dragover');
  });
  document.addEventListener('drop', event => {
    const dz = event.target.closest && event.target.closest('#dropzone');
    if (!dz) {
      if (event.dataTransfer && Array.from(event.dataTransfer.types || []).includes('Files')) event.preventDefault();
      return;
    }
    event.preventDefault();
    dz.classList.remove('dragover');
    addFiles(event.dataTransfer.files);
  });
}

/* ------------------------------------------------------------------ */
/* 启动                                                                */
/* ------------------------------------------------------------------ */

async function boot() {
  loadSettings();
  bindEvents();
  state.booted = true;
  render();
  try {
    const health = await fetchHealth();
    state.health = health;
    state.mockMode = Boolean(health.mock_llm);
    state.healthError = null;
  } catch (e) {
    state.healthError = e.message || '无法连接本地服务';
  }
  render();
  try {
    const saved = await loadLatestRunRecord();
    if (saved && saved.result) {
      state.restoreCandidate = saved;
      render();
    }
  } catch (e) {
    // P1：IndexedDB 不可用时不阻塞主流程。
  }
}

boot();

