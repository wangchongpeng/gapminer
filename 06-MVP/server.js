#!/usr/bin/env node
'use strict';

/**
 * 研隙 GapMiner 本地服务
 * - 只绑定 127.0.0.1（PORT 可改）
 * - 静态托管 public/；/api/health、/api/test、/api/analyze
 * - session token / Host / Origin / 路径白名单 / SSRF / 体积 / 超时 / abort
 * - 默认零请求日志；不落盘分析内容，不记录文献内容或 API Key
 * - MOCK_LLM=1 时 /api/analyze 返回确定性三阶段 fixture
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const dns = require('node:dns').promises;
const net = require('node:net');
const { URL } = require('node:url');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const VENDOR_DIR = path.join(PUBLIC_DIR, 'vendor');
const APP_VERSION = '0.1.0';
const SCHEMA_VERSION = '2.0';
const PROMPT_VERSION = 'p1';
const MOCK_LLM = process.env.MOCK_LLM === '1';
const VERBOSE = process.argv.includes('--verbose');
const PORT = (() => {
  const n = Number(process.env.PORT || 8787);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 8787;
})();
const HOST = '127.0.0.1';
const SESSION_TOKEN = crypto.randomBytes(32).toString('hex');
const REQUEST_LIMIT = 1024 * 1024;
const RESPONSE_LIMIT = 10 * 1024 * 1024;
const ANALYSIS_TIMEOUT_MS = 120000;
const TEST_TIMEOUT_MS = 10000;
const MAX_RETRIES = 2;

const ALLOWED_LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8'
});

const STATIC_WHITELIST = new Set([
  '/index.html',
  '/styles.css',
  '/app.js',
  '/lib/prompt.js',
  '/lib/schema.js',
  '/lib/verify.js',
  '/lib/merge.js',
  '/lib/export.js',
  '/vendor/pdf.min.mjs',
  '/vendor/pdf.worker.min.mjs',
  '/vendor/LICENSE.pdfjs',
  '/vendor/README.txt'
]);

const ERROR_MESSAGES = Object.freeze({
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
  'E-12': '结果缺少必要字段；已修复一次',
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
});

class ApiError extends Error {
  constructor(code, message, extra = {}) {
    super(message || ERROR_MESSAGES[code] || '请求失败');
    this.name = 'ApiError';
    this.code = code;
    this.upstreamStatus = extra.upstreamStatus || null;
    this.retryAfter = extra.retryAfter || null;
    this.httpStatus = extra.httpStatus || 200;
  }
}

class ValidationError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message || ERROR_MESSAGES[code] || '请求参数不合法');
    this.name = 'ValidationError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function normalizeHostName(value) {
  return String(value || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function parseHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return null;
  try {
    const u = new URL('http://' + hostHeader);
    return {
      hostname: normalizeHostName(u.hostname),
      port: u.port || '80'
    };
  } catch (e) {
    return null;
  }
}

function validateHostHeader(hostHeader) {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;
  if (!ALLOWED_LOCAL_HOSTS.has(parsed.hostname)) return false;
  // Host 端口必须与当前监听端口一致，避免 DNS rebinding / 端口穿越。
  return String(parsed.port) === String(PORT);
}

function validateOriginHeader(origin) {
  if (!origin) return true; // 非浏览器客户端可由 token 防护；存在时严格校验。
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:') return false;
    if (!ALLOWED_LOCAL_HOSTS.has(normalizeHostName(u.hostname))) return false;
    return String(u.port || '80') === String(PORT);
  } catch (e) {
    return false;
  }
}

function tokenIsValid(req) {
  const raw = req.headers['x-gapminer-token'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !value) return false;
  const a = Buffer.from(value, 'utf8');
  const b = Buffer.from(SESSION_TOKEN, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function securityHeaders(extra = {}) {
  return {
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    ...extra
  };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, securityHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders
  }));
  res.end(body);
}

function sendApiError(res, status, code, message, extra = {}) {
  sendJson(res, status, {
    ok: false,
    error_code: code,
    message: message || ERROR_MESSAGES[code] || '请求失败',
    upstream_status: extra.upstreamStatus || null,
    ...(extra.retryAfter ? { retry_after: extra.retryAfter } : {}),
    ...(extra.details ? { details: extra.details } : {})
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > REQUEST_LIMIT) {
      reject(new ValidationError('E-14', '请求体超过 1MB 上限', 413));
      req.resume();
      return;
    }
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > REQUEST_LIMIT) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new ValidationError('E-14', '请求体超过 1MB 上限', 413));
        return;
      }
      const type = String(req.headers['content-type'] || '').toLowerCase();
      if (type && !type.includes('application/json')) {
        reject(new ValidationError('E-14', '请求体必须是 application/json', 415));
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        reject(new ValidationError('E-14', '请求体为空', 400));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        reject(new ValidationError('E-14', '请求体不是合法 JSON', 400));
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new ValidationError('E-14', '请求体必须是 JSON 对象', 400));
        return;
      }
      resolve(parsed);
    });
    req.on('error', err => reject(err));
  });
}

function ipv4IsBlocked(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function ipv6IsBlocked(ip) {
  const s = String(ip || '').toLowerCase().split('%')[0];
  if (s === '::1' || s === '::') return true;
  if (s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') || s.startsWith('feb')) return true;
  if (s.startsWith('fc') || s.startsWith('fd')) return true;
  if (s.startsWith('ff')) return true;
  if (s.startsWith('2001:db8')) return true;
  if (s.startsWith('::ffff:127.') || s.startsWith('::ffff:10.') || s.startsWith('::ffff:192.168.')) return true;
  return false;
}

function isLocalHostname(hostname) {
  return ALLOWED_LOCAL_HOSTS.has(normalizeHostName(hostname));
}

function isBlockedAddress(address) {
  const ip = String(address || '').replace(/^\[|\]$/g, '');
  const kind = net.isIP(ip);
  if (kind === 4) return ipv4IsBlocked(ip);
  if (kind === 6) return ipv6IsBlocked(ip);
  return true;
}

/**
 * SSRF 防护：https 公网或 http(s) localhost/127.0.0.1/::1。
 * 拒绝 IP 字面量私网/链路本地/元数据地址；域名解析后再次拒绝。
 */
async function validateBaseUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new ValidationError('E-14', '缺少 API 地址');
  if (raw.length > 2048) throw new ValidationError('E-14', 'API 地址过长');
  let url;
  try {
    url = new URL(raw.trim());
  } catch (e) {
    throw new ValidationError('E-14', 'API 地址格式不合法');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new ValidationError('E-14', 'API 地址只支持 http/https');
  if (url.username || url.password) throw new ValidationError('E-14', 'API 地址不得包含用户名或密码');
  if (url.hash) throw new ValidationError('E-14', 'API 地址不得包含 # 片段');
  if (url.search) throw new ValidationError('E-14', 'API 地址不得包含查询参数');
  const hostname = normalizeHostName(url.hostname);
  const local = isLocalHostname(hostname);

  if (!local && url.protocol !== 'https:') {
    throw new ValidationError('E-14', '公网 API 地址必须使用 https');
  }

  if (net.isIP(hostname)) {
    if (local) {
      // 只允许 loopback 字面量。
      if (!(hostname === '127.0.0.1' || hostname === '::1')) {
        throw new ValidationError('E-14', '只允许 localhost/127.0.0.1/::1 访问本地模型');
      }
    } else if (isBlockedAddress(hostname)) {
      throw new ValidationError('E-14', '不允许访问私网、链路本地或元数据地址');
    }
  } else {
    if (local) return url;
    let records;
    try {
      records = await dns.lookup(hostname, { all: true, verbatim: true });
    } catch (e) {
      throw new ValidationError('E-14', 'API 地址无法解析，请检查主机名');
    }
    if (!Array.isArray(records) || !records.length) {
      throw new ValidationError('E-14', 'API 地址无法解析，请检查主机名');
    }
    for (const record of records) {
      if (isBlockedAddress(record.address)) {
        throw new ValidationError('E-14', '域名解析到私网/保留地址，已阻止');
      }
    }
  }
  return url;
}

function normalizeChatEndpoint(baseUrl) {
  const u = new URL(baseUrl.toString());
  let pathname = u.pathname.replace(/\/+$/, '');
  if (!pathname.toLowerCase().endsWith('/chat/completions')) {
    pathname = (pathname || '') + '/chat/completions';
  }
  return {
    url: u.origin + pathname,
    originPath: u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''))
  };
}

function classifyUpstreamStatus(status) {
  if (status === 400 || status === 413 || status === 422) return 'E-14';
  if (status === 401 || status === 403) return 'E-08';
  if (status === 402) return 'E-16';
  if (status === 404) return 'E-17';
  if (status === 429) return 'E-09';
  if (status >= 500) return 'E-18';
  return 'E-19';
}

function validateMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) throw new ValidationError('E-14', 'messages 必须是非空数组');
  if (messages.length > 40) throw new ValidationError('E-14', 'messages 数量过多');
  return messages.map((m, i) => {
    if (!m || typeof m !== 'object') throw new ValidationError('E-14', `messages[${i}] 不合法`);
    if (!['system', 'user', 'assistant'].includes(m.role)) throw new ValidationError('E-14', `messages[${i}].role 不合法`);
    if (typeof m.content !== 'string' || !m.content.trim()) throw new ValidationError('E-14', `messages[${i}].content 必须是非空字符串`);
    return { role: m.role, content: m.content };
  });
}

function normalizeAnalyzePayload(payload) {
  const baseUrlRaw = payload.baseUrl;
  if (typeof payload.model !== 'string' || !payload.model.trim()) throw new ValidationError('E-14', '缺少模型名称');
  if (payload.model.length > 200) throw new ValidationError('E-14', '模型名称过长');
  if (typeof payload.stage !== 'string' || !payload.stage.trim()) throw new ValidationError('E-14', '缺少 stage');
  if (!['stage1', 'stage2', 'stage3'].includes(payload.stage)) throw new ValidationError('E-14', 'stage 必须是 stage1/stage2/stage3');
  const messages = validateMessages(payload.messages);
  if (!MOCK_LLM && (typeof payload.apiKey !== 'string' || !payload.apiKey.trim())) {
    throw new ValidationError('E-07', ERROR_MESSAGES['E-07']);
  }
  if (!MOCK_LLM && !baseUrlRaw) throw new ValidationError('E-14', '缺少 API 地址');
  if (MOCK_LLM) {
    return {
      baseUrl: typeof baseUrlRaw === 'string' ? baseUrlRaw.trim() : '',
      model: payload.model.trim(),
      apiKey: typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '',
      stage: payload.stage,
      messages,
      temperature: normalizeTemperature(payload.temperature),
      max_tokens: normalizeMaxTokens(payload.max_tokens, 3072),
      response_format: { type: 'json_object' },
      timeout_ms: Math.min(ANALYSIS_TIMEOUT_MS, Math.max(1000, Number(payload.timeout_ms) || ANALYSIS_TIMEOUT_MS))
    };
  }
  return {
    baseUrl: payload.baseUrl,
    model: payload.model.trim(),
    apiKey: payload.apiKey.trim(),
    stage: payload.stage,
    messages,
    temperature: normalizeTemperature(payload.temperature),
    max_tokens: normalizeMaxTokens(payload.max_tokens, 3072),
    response_format: payload.response_format && payload.response_format.type === 'json_object'
      ? { type: 'json_object' }
      : undefined,
    timeout_ms: Math.min(ANALYSIS_TIMEOUT_MS, Math.max(1000, Number(payload.timeout_ms) || ANALYSIS_TIMEOUT_MS))
  };
}

function normalizeTemperature(value) {
  if (value == null) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 2) throw new ValidationError('E-14', 'temperature 必须在 0–2');
  return n;
}

function normalizeMaxTokens(value, fallback) {
  if (value == null) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 8192) throw new ValidationError('E-14', 'max_tokens 必须在 1–8192');
  return n;
}

function normalizeTestPayload(payload) {
  if (!payload.baseUrl) throw new ValidationError('E-14', '缺少 API 地址');
  if (typeof payload.model !== 'string' || !payload.model.trim()) throw new ValidationError('E-14', '缺少模型名称');
  if (payload.model.length > 200) throw new ValidationError('E-14', '模型名称过长');
  if (typeof payload.apiKey !== 'string' || !payload.apiKey.trim()) throw new ValidationError('E-07', ERROR_MESSAGES['E-07']);
  return {
    baseUrl: payload.baseUrl,
    model: payload.model.trim(),
    apiKey: payload.apiKey.trim(),
    timeoutMs: TEST_TIMEOUT_MS
  };
}

async function readResponseLimited(response, limit = RESPONSE_LIMIT) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    try { await response.body?.cancel(); } catch (e) {}
    throw new ApiError('E-19', '上游响应超过 10MB，已中止');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        try { await reader.cancel(); } catch (e) {}
        throw new ApiError('E-19', '上游响应超过 10MB，已中止');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try { reader.releaseLock(); } catch (e) {}
  }
  return Buffer.concat(chunks).toString('utf8');
}

function retryDelayMs(response, attempt) {
  const header = response.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(5000, seconds * 1000);
    const when = Date.parse(header);
    if (Number.isFinite(when)) return Math.min(5000, Math.max(0, when - Date.now()));
  }
  return attempt === 0 ? 1000 : 2000;
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function requestCompletion(config, options = {}) {
  const baseUrl = await validateBaseUrl(config.baseUrl);
  const endpoint = normalizeChatEndpoint(baseUrl);
  const timeoutMs = Math.min(ANALYSIS_TIMEOUT_MS, Math.max(1000, Number(options.timeoutMs) || ANALYSIS_TIMEOUT_MS));
  const outerSignal = options.signal;
  const allowLength = Boolean(options.allowLength);
  const deadline = Date.now() + timeoutMs;
  const body = {
    model: config.model,
    messages: config.messages,
    temperature: config.temperature == null ? 0 : config.temperature,
    max_tokens: config.max_tokens,
    stream: false
  };
  if (config.response_format) body.response_format = config.response_format;

  let attempt = 0;
  while (attempt <= MAX_RETRIES) {
    if (outerSignal && outerSignal.aborted) {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }
    const remaining = deadline - Date.now();
    if (remaining <= 300) throw new ApiError('E-10', ERROR_MESSAGES['E-10']);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, remaining);
    const onOuterAbort = () => controller.abort();
    if (outerSignal) outerSignal.addEventListener('abort', onOuterAbort, { once: true });

    try {
      const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Authorization': 'Bearer ' + config.apiKey,
          'User-Agent': 'GapMiner-local/' + APP_VERSION
        },
        body: JSON.stringify(body),
        redirect: 'manual',
        signal: controller.signal
      });

      if (response.status >= 300 && response.status < 400) {
        try { await response.body?.cancel(); } catch (e) {}
        throw new ApiError('E-21', '上游返回重定向，已阻止', { upstreamStatus: response.status });
      }

      if ((response.status === 429 || response.status >= 500) && attempt < MAX_RETRIES) {
        const delay = retryDelayMs(response, attempt);
        const retryAfter = response.headers.get('retry-after');
        try { await response.body?.cancel(); } catch (e) {}
        if (Date.now() + delay >= deadline - 200) {
          throw new ApiError(classifyUpstreamStatus(response.status), ERROR_MESSAGES[classifyUpstreamStatus(response.status)], {
            upstreamStatus: response.status,
            retryAfter: retryAfter ? Number(retryAfter) || retryAfter : null
          });
        }
        await abortableSleep(delay, outerSignal);
        attempt++;
        continue;
      }

      if (!response.ok) {
        try { await response.body?.cancel(); } catch (e) {}
        const code = classifyUpstreamStatus(response.status);
        const retryAfter = response.headers.get('retry-after');
        throw new ApiError(code, ERROR_MESSAGES[code], {
          upstreamStatus: response.status,
          retryAfter: retryAfter ? Number(retryAfter) || retryAfter : null
        });
      }

      const raw = await readResponseLimited(response);
      let data;
      try {
        data = JSON.parse(raw);
      } catch (e) {
        throw new ApiError('E-19', '上游返回不是可解析 JSON', { upstreamStatus: response.status });
      }
      if (!Array.isArray(data.choices) || !data.choices.length) {
        throw new ApiError('E-19', ERROR_MESSAGES['E-19'], { upstreamStatus: response.status });
      }
      const choice = data.choices[0] || {};
      const content = choice.message && typeof choice.message.content === 'string'
        ? choice.message.content
        : (typeof choice.text === 'string' ? choice.text : '');
      if (!content.trim()) {
        throw new ApiError('E-19', ERROR_MESSAGES['E-19'], { upstreamStatus: response.status });
      }
      if (choice.finish_reason === 'length' && !allowLength) {
        throw new ApiError('E-15', ERROR_MESSAGES['E-15'], { upstreamStatus: response.status });
      }
      const usage = data.usage && typeof data.usage === 'object' ? {
        prompt_tokens: Number(data.usage.prompt_tokens) || 0,
        completion_tokens: Number(data.usage.completion_tokens) || 0,
        total_tokens: Number(data.usage.total_tokens) || 0
      } : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      return {
        content,
        finish_reason: choice.finish_reason || 'stop',
        usage,
        upstream_status: response.status,
        endpoint_origin_path: endpoint.originPath
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (timedOut) throw new ApiError('E-10', ERROR_MESSAGES['E-10']);
      if (outerSignal && outerSignal.aborted) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      if (err && err.name === 'AbortError') {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      // fetch 的 DNS/TLS/连接失败通常是 TypeError。
      if (err instanceof TypeError || (err && /fetch failed|network|dns|tls/i.test(String(err.message)))) {
        throw new ApiError('E-21', ERROR_MESSAGES['E-21']);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
    }
  }
  throw new ApiError('E-10', ERROR_MESSAGES['E-10']);
}

/* ------------------------------------------------------------------ */
/* MOCK_LLM fixture                                                    */
/* ------------------------------------------------------------------ */

function tryParseObject(text) {
  const raw = String(text == null ? '' : text);
  const start = raw.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(raw.slice(start, i + 1)); } catch (e) { return null; }
      }
    }
  }
  return null;
}

function mockInputFromRequest(payload) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user' && typeof m.content === 'string') {
      const parsed = tryParseObject(m.content);
      if (parsed) return parsed;
    }
  }
  return {};
}

function unwrapRepairInput(input) {
  if (input && input.task === 'schema_repair' && input.original_input && typeof input.original_input === 'object') {
    return input.original_input;
  }
  return input || {};
}

function mockLanguage(input, text) {
  if (input.language_hint === 'zh' || input.language_hint === 'en' || input.language_hint === 'mixed') return input.language_hint;
  const sample = String(text || '');
  const cjk = (sample.match(/[㐀-鿿]/g) || []).length;
  const latin = (sample.match(/[A-Za-z]/g) || []).length;
  if (cjk && latin > cjk * 0.6) return 'mixed';
  return cjk ? 'zh' : 'en';
}

function chooseQuote(text) {
  const raw = String(text || '');
  const clean = raw.replace(/[…]+/g, '；').replace(/\.{3,}/g, '；');
  const candidates = [];
  const sentences = clean.split(/(?<=[。！？!?；;])\s*/);
  for (const s of sentences) {
    const t = s.trim();
    if (!t) continue;
    if (t.length >= 20 && t.length <= 300 && !/…|\.{3,}/.test(t)) candidates.push(t);
  }
  if (candidates.length) return candidates[0];
  // 按空白/中文标点附近截取连续片段；只使用原文子串，保证可定位。
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let snippet = trimmed.slice(0, 240);
  if (snippet.length < 20) return '';
  const cut = Math.max(
    snippet.lastIndexOf(' '), snippet.lastIndexOf('，'), snippet.lastIndexOf('。'),
    snippet.lastIndexOf('；'), snippet.lastIndexOf('\n')
  );
  if (cut >= 60) snippet = snippet.slice(0, cut);
  snippet = snippet.trim();
  if (snippet.length < 20 || /…|\.{3,}/.test(snippet)) {
    // 使用中段连续文本，仍是原文子串。
    snippet = trimmed.slice(0, 80).trim();
  }
  return snippet.length >= 20 && snippet.length <= 300 ? snippet : '';
}

function evidenceFromQuote(paperId, page, quote) {
  return { paper_id: String(paperId), page: Number(page), quote: String(quote) };
}

function safeEvidenceList(list) {
  const out = [];
  const seen = new Set();
  for (const ev of Array.isArray(list) ? list : []) {
    if (!ev || !ev.paper_id || !Number.isInteger(Number(ev.page)) || typeof ev.quote !== 'string') continue;
    const quote = ev.quote.trim();
    if (quote.length < 20 || quote.length > 500 || /…|\.{3,}/.test(quote)) continue;
    const key = `${ev.paper_id}|${ev.page}|${quote}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const item = { paper_id: String(ev.paper_id), page: Number(ev.page), quote };
    if (ev.page_end != null) item.page_end = Number(ev.page_end);
    out.push(item);
  }
  return out;
}

function collectMockEvidence(value, out = []) {
  if (!value) return out;
  if (Array.isArray(value)) {
    for (const item of value) collectMockEvidence(item, out);
    return out;
  }
  if (typeof value !== 'object') return out;
  if (value.paper_id && value.page && typeof value.quote === 'string') {
    out.push({ paper_id: String(value.paper_id), page: Number(value.page), quote: value.quote, page_end: value.page_end });
  }
  for (const v of Object.values(value)) collectMockEvidence(v, out);
  return out;
}

function mockStage1(input) {
  const inputPapers = Array.isArray(input.papers) ? input.papers : [];
  const corpusSize = Number(input.corpus_size) || 1;
  const topic = String(input.topic || '').trim();
  const papersOut = [];
  const candidates = [];
  let candidateIndex = 0;
  const types = ['method', 'population', 'mechanism', 'measurement', 'context'];
  const gapStatements = {
    method: '方法层面仍缺少对关键模块的独立消融与误差来源分析',
    population: '研究对象集中在部分场景，边界人群或跨场景样本仍然不足',
    mechanism: '结果背后的作用机制仍未被直接检验，相关解释多为事后推断',
    measurement: '评价指标集中在单一维度，缺少多维度的联合测量',
    context: '研究情境较单一，迁移到邻近情境时的稳健性仍不清楚'
  };

  for (const rawPaper of inputPapers) {
    const pid = String(rawPaper.paper_id || rawPaper.id || 'P1');
    const pages = Array.isArray(rawPaper.pages) ? rawPaper.pages : [];
    const quotes = [];
    for (const pg of pages) {
      const q = chooseQuote(pg && pg.text);
      if (q) quotes.push(evidenceFromQuote(pid, Number(pg.page) || 1, q));
      if (quotes.length >= 3) break;
    }
    if (!quotes.length) {
      quotes.push(evidenceFromQuote(pid, 1, 'MOCK_LLM 离线占位引文：当前页没有可用于定位的连续文本。'));
    }
    const q1 = quotes[0];
    const q2 = quotes[1] || q1;
    const q3 = quotes[2] || q2;
    const topicPhrase = topic || '该研究主题';
    const profile = {
      research_problem: { value: `围绕${topicPhrase}，文献关注的问题在输入文本中有所体现。`, basis: 'quote', evidence: [q1] },
      method: { value: '文本中报告了相应的研究方法与实验设置。', basis: 'quote', evidence: [q2] },
      data: { value: '未提及', basis: 'not_mentioned', evidence: [] },
      findings: { value: ['文本报告了主要发现，但不同结果的适用边界仍需核对。'], basis: 'quote', evidence: [q1] },
      limitations: { value: ['作者或文本明确提到的局限需要在后续工作中进一步核对。'], basis: 'quote', evidence: [q3] }
    };
    papersOut.push({
      id: pid,
      title_inferred: String(rawPaper.title_local || rawPaper.file || '').replace(/\.pdf$/i, ''),
      profile
    });
    for (let i = 0; i < 2; i++) {
      const type = types[(candidateIndex + i) % types.length];
      candidateIndex++;
      candidates.push({
        id: 'CG' + candidateIndex,
        type,
        scope: i === 1 ? 'authors_stated' : 'within_corpus',
        corpus_size: corpusSize,
        statement: `${gapStatements[type]}；离线 Mock 针对「${topicPhrase}」标记的候选缺口 ${candidateIndex}。`,
        why_gap: `本批文献的当前分块未提供充分、可交叉核对的直接证据，属于相对本批 ${corpusSize} 篇的候选缺口。`,
        confidence: i === 0 ? 'medium' : 'low',
        confidence_reason: '离线 Mock 依据当前分块文本生成，仅用于流程验证。',
        evidence: [i === 0 ? q1 : q2]
      });
    }
  }

  return {
    meta: {
      schema_version: SCHEMA_VERSION,
      app_version: APP_VERSION,
      prompt_version: PROMPT_VERSION,
      analysis_mode: 'map_reduce',
      paper_count: inputPapers.length,
      language: mockLanguage(input, inputPapers.map(p => (p.pages || []).map(pg => pg.text).join(' ')).join(' ')),
      truncated: false
    },
    papers: papersOut,
    candidate_gaps: candidates
  };
}

function mockStage2(input) {
  const inputPapers = Array.isArray(input.papers) ? input.papers : [];
  const paperIds = [];
  for (const p of inputPapers) {
    const id = p.paper_id || p.id;
    if (id && !paperIds.includes(String(id))) paperIds.push(String(id));
  }
  const evidence = safeEvidenceList(collectMockEvidence(input.candidate_gaps || []));
  if (!evidence.length) safeEvidenceList(collectMockEvidence(inputPapers)).forEach(e => evidence.push(e));
  const fallback = evidence[0] || evidenceFromQuote(paperIds[0] || 'P1', 1, 'MOCK_LLM 离线占位引文：未从输入中提取到可定位的连续文本。');
  const corpusSize = Number(input.corpus_size) || paperIds.length || 1;
  const topic = String(input.topic || '').trim();
  const topicPhrase = topic || '该研究主题';
  const distinctPaperCount = new Set(evidence.map(e => e.paper_id)).size;
  const specs = [
    ['method', '方法缺口', '在本批文献中，关键方法的独立消融与跨数据集稳健性仍缺少系统证据。'],
    ['population', '对象缺口', '本批文献的研究对象覆盖有限，边界人群或跨场景样本仍未被充分检验。'],
    ['mechanism', '机制缺口', '现有结果多停留在相关性层面，关于作用机制的因果识别证据不足。'],
    ['measurement', '测量缺口', '评价以单一精度指标为主，覆盖率、多样性与误差的联合测量不足。'],
    ['context', '情境缺口', '研究情境集中于有限平台或数据集，向邻近情境迁移的边界尚不清楚。'],
    ['contradiction', '矛盾缺口', '本批文献对同一方法收益的结论存在不一致，尚未见统一解释。']
  ];
  const gaps = [];
  for (let i = 0; i < specs.length; i++) {
    const [type, label, statement] = specs[i];
    if (type === 'contradiction' && distinctPaperCount < 2) continue;
    const chosen = [];
    const seenPaper = new Set();
    for (let j = 0; j < evidence.length && chosen.length < (i === 5 ? 2 : 2); j++) {
      const ev = evidence[(i + j) % evidence.length];
      if (seenPaper.has(ev.paper_id)) continue;
      seenPaper.add(ev.paper_id);
      chosen.push(ev);
    }
    if (!chosen.length) chosen.push(fallback);
    if (type === 'contradiction' && new Set(chosen.map(e => e.paper_id)).size < 2) continue;
    gaps.push({
      id: 'G' + (gaps.length + 1),
      type,
      scope: type === 'context' ? 'authors_stated' : 'within_corpus',
      corpus_size: corpusSize,
      statement: `${statement.replace('本批文献', `本批 ${corpusSize} 篇文献`)}（${label}，主题：${topicPhrase}）`,
      why_gap: `相对本批 ${corpusSize} 篇语料，该问题缺少可交叉验证的直接证据；不能外推为整个领域空白。`,
      confidence: chosen.length >= 2 ? 'high' : 'medium',
      confidence_reason: chosen.length >= 2
        ? `有 ${new Set(chosen.map(e => e.paper_id)).size} 篇文献的证据可交叉核对（离线 Mock）。`
        : '仅单一文献/分块证据（离线 Mock）。',
      evidence: chosen
    });
  }
  if (!gaps.length) {
    gaps.push({
      id: 'G1',
      type: 'method',
      scope: 'within_corpus',
      corpus_size: corpusSize,
      statement: `本批 ${corpusSize} 篇文献中，关于「${topicPhrase}」的方法证据仍不充分。`,
      why_gap: '相对本批文献缺少可交叉核对的直接证据，不能外推为领域空白。',
      confidence: 'low',
      confidence_reason: '离线 Mock 的兜底缺口。',
      evidence: [fallback]
    });
  }
  return {
    meta: {
      schema_version: SCHEMA_VERSION,
      app_version: APP_VERSION,
      prompt_version: PROMPT_VERSION,
      analysis_mode: 'map_reduce',
      paper_count: paperIds.length,
      language: 'zh',
      truncated: false
    },
    gaps
  };
}

function mockStage3(input) {
  const gaps = Array.isArray(input.gaps) ? input.gaps : [];
  const safeGaps = gaps.filter(g => g && g.id && Array.isArray(g.evidence) && g.evidence.length);
  const questions = [];
  const topics = [];
  const topic = String(input.topic || '').trim();
  const topicPhrase = topic || '该研究主题';

  for (let i = 0; i < Math.min(3, safeGaps.length); i++) {
    const gap = safeGaps[i];
    const ev = safeEvidenceList(gap.evidence);
    if (!ev.length) continue;
    questions.push({
      id: 'Q' + (questions.length + 1),
      gap_ids: [gap.id],
      question: `在本批语料所揭示的「${gap.statement.slice(0, 40)}」问题下，关键变量之间的作用关系是什么？`,
      hypothesis: `控制数据与情境差异后，${topicPhrase}中的关键变量仍会产生可检验的稳定效应。`,
      confidence: gap.confidence === 'high' ? 'medium' : 'low',
      confidence_reason: '由离线 Mock 根据缺口证据生成，需真实数据检验。',
      evidence: ev.slice(0, 2)
    });
  }
  if (!questions.length && safeGaps.length) {
    // 兜底不应发生：safeGaps 已确保有证据。
    const g = safeGaps[0];
    questions.push({
      id: 'Q1', gap_ids: [g.id], question: '该缺口能否通过一个可证伪的实验加以检验？',
      hypothesis: '在控制混杂因素后，缺口所涉变量存在可观测效应。', confidence: 'low',
      confidence_reason: '离线 Mock 兜底。', evidence: safeEvidenceList(g.evidence).slice(0, 1)
    });
  }

  const topicSeeds = questions.length ? questions : [];
  const count = Math.min(3, Math.max(topicSeeds.length, 0));
  for (let i = 0; i < count; i++) {
    const q = topicSeeds[i];
    const ev = safeEvidenceList(q.evidence);
    if (!ev.length) continue;
    const titles = [
      `面向${topicPhrase}的关键机制识别与边界检验`,
      `跨情境下的${topicPhrase}方法再评估与联合测量`,
      `基于本批证据的${topicPhrase}缺口验证研究`
    ];
    topics.push({
      id: 'T' + (topics.length + 1),
      title: titles[i % titles.length],
      question_ids: [q.id],
      rationale: '把缺口转为可检验问题，并在本批文献的证据边界内设计验证。',
      innovation: '相对本批文献，显式检验缺口并报告失败情形，而非只追求单一精度提升。',
      feasibility: {
        data: '可使用公开数据集与本地可获取样本，先做小规模预实验。',
        method: '采用对照实验、消融或再分析，并预设失败判定标准。'
      },
      risks: '数据可得性与外部效度有限；结论只适用于本批语料边界。',
      confidence: 'low',
      confidence_reason: '离线 Mock 题目建议，需真实数据与导师评审。',
      evidence: ev.slice(0, 2)
    });
  }
  // 若只有一个问题，保证至少两个候选题目且都引用有效问题。
  if (questions.length === 1 && topics.length === 1) {
    topics.push({
      id: 'T2',
      title: `面向${topicPhrase}的跨情境稳健性研究`,
      question_ids: [questions[0].id],
      rationale: '用同一研究问题检验不同情境下的稳定性。',
      innovation: '相对本批文献，把情境边界作为显式检验对象。',
      feasibility: { data: '优先复用公开数据；不足时补充小规模数据。', method: '迁移实验与稳健性检验。' },
      risks: '情境变量难以完全操作化。',
      confidence: 'low',
      confidence_reason: '离线 Mock 题目建议。',
      evidence: safeEvidenceList(questions[0].evidence).slice(0, 2)
    });
  }

  return {
    meta: {
      schema_version: SCHEMA_VERSION,
      app_version: APP_VERSION,
      prompt_version: PROMPT_VERSION,
      analysis_mode: 'map_reduce',
      paper_count: Number(input.paper_count) || 0,
      language: 'zh',
      truncated: false
    },
    questions: questions.filter(q => q.evidence.length),
    topics: topics.filter(t => t.evidence.length)
  };
}

function mockAnalyzeResponse(config) {
  const rawInput = mockInputFromRequest(config);
  const input = unwrapRepairInput(rawInput);
  let stage = config.stage;
  if (!stage || !['stage1', 'stage2', 'stage3'].includes(stage)) {
    const task = input && input.task;
    if (task === 'stage1_profile') stage = 'stage1';
    else if (task === 'stage2_synthesis') stage = 'stage2';
    else if (task === 'stage3_questions_topics') stage = 'stage3';
  }
  if (!['stage1', 'stage2', 'stage3'].includes(stage)) {
    throw new ValidationError('E-14', 'Mock 无法判断阶段，请提供 stage');
  }
  const data = stage === 'stage1' ? mockStage1(input)
    : stage === 'stage2' ? mockStage2(input)
      : mockStage3(input);
  const content = JSON.stringify(data);
  const promptChars = JSON.stringify(config.messages).length;
  const outChars = content.length;
  const promptTokens = Math.max(1, Math.ceil(promptChars / 3));
  const completionTokens = Math.max(1, Math.ceil(outChars / 3));
  return {
    content,
    finish_reason: 'stop',
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens
    },
    upstream_status: 200,
    mock: true
  };
}

/* ------------------------------------------------------------------ */
/* PDF.js 本地资源                                                     */
/* ------------------------------------------------------------------ */

const PDFJS_SOURCES = {
  'pdf.min.mjs': [
    '/tmp/pdfjs/pdf.min.mjs',
    '/tmp/pdfjs/build/pdf.min.mjs',
    '/tmp/pdfjs/package/build/pdf.min.mjs'
  ],
  'pdf.worker.min.mjs': [
    '/tmp/pdfjs/pdf.worker.min.mjs',
    '/tmp/pdfjs/build/pdf.worker.min.mjs',
    '/tmp/pdfjs/package/build/pdf.worker.min.mjs'
  ]
};

const externalPdfjs = new Map();
let pdfjsReady = false;

function ensurePdfjsAssets() {
  try { fs.mkdirSync(VENDOR_DIR, { recursive: true }); } catch (e) {}
  let available = 0;
  for (const [targetName, sources] of Object.entries(PDFJS_SOURCES)) {
    const target = path.join(VENDOR_DIR, targetName);
    if (fs.existsSync(target)) { available++; continue; }
    let source = null;
    for (const candidate of sources) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) { source = candidate; break; }
      } catch (e) {}
    }
    if (!source) continue;
    externalPdfjs.set(targetName, source);
    try {
      fs.copyFileSync(source, target);
      available++;
      if (VERBOSE) console.log(`[vendor] 已从本地 pdf.js 源复制 ${targetName}`);
    } catch (e) {
      // 启动时无法复制也不阻断服务：静态路由会只读回退到固定的独立文件路径。
      if (VERBOSE) console.warn(`[vendor] 无法复制 ${targetName}，将使用只读回退路径`);
    }
  }
  pdfjsReady = available === Object.keys(PDFJS_SOURCES).length;
  const vendorReadme = path.join(VENDOR_DIR, 'README.txt');
  if (!fs.existsSync(vendorReadme)) {
    try {
      fs.writeFileSync(vendorReadme,
        'PDF.js 5.4.149 (Apache-2.0). pdf.min.mjs / pdf.worker.min.mjs 应在首次启动时从 /tmp/pdfjs 复制到本目录。\n' +
        '如果本目录缺少这两个文件，请将 pdfjs-dist@5.4.149 的 build/pdf.min.mjs 与 build/pdf.worker.min.mjs 放到这里。\n');
    } catch (e) {}
  }
}

async function servePdfjsFallback(res, targetName, method) {
  const filePath = externalPdfjs.get(targetName);
  if (!filePath) return false;
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return false;
    res.writeHead(200, securityHeaders({
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache'
    }));
    if (method === 'HEAD') { res.end(); return true; }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => { if (!res.writableEnded) res.destroy(); });
    stream.pipe(res);
    return true;
  } catch (e) {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 静态文件                                                            */
/* ------------------------------------------------------------------ */

function decodePathname(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch (e) {
    return null;
  }
}

async function serveStatic(req, res, pathname) {
  let decoded = decodePathname(pathname);
  if (decoded == null) { sendPlain(res, 400, 'Bad Request'); return; }
  if (decoded === '/') decoded = '/index.html';
  if (decoded.includes('\0') || decoded.includes('..') || !STATIC_WHITELIST.has(decoded)) {
    sendPlain(res, 404, 'Not Found');
    return;
  }
  const filePath = path.resolve(PUBLIC_DIR, '.' + decoded);
  const prefix = PUBLIC_DIR + path.sep;
  if (!filePath.startsWith(prefix)) { sendPlain(res, 404, 'Not Found'); return; }
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) { sendPlain(res, 404, 'Not Found'); return; }
    let content = null;
    if (decoded === '/index.html') {
      content = await fsp.readFile(filePath, 'utf8');
      content = content.replace(/__GAPMINER_TOKEN__/g, SESSION_TOKEN);
    }
    const ext = path.extname(filePath).toLowerCase();
    const headers = securityHeaders({
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      ...(decoded === '/index.html'
        ? { 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(content || '') }
        : { 'Cache-Control': 'no-cache', ...(content == null ? { 'Content-Length': stat.size } : { 'Content-Length': Buffer.byteLength(content) }) })
    });
    if (decoded === '/index.html') {
      const body = Buffer.from(content, 'utf8');
      headers['Content-Length'] = body.length;
      res.writeHead(200, headers);
      if (req.method === 'HEAD') res.end(); else res.end(body);
      return;
    }
    res.writeHead(200, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => { if (!res.writableEnded) res.destroy(); });
    stream.pipe(res);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      if (await servePdfjsFallback(res, path.basename(decoded), req.method)) return;
    }
    sendPlain(res, 404, 'Not Found');
  }
}

function sendPlain(res, status, text) {
  if (res.writableEnded) return;
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, securityHeaders({
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  }));
  res.end(body);
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

function apiCommonChecks(req, res) {
  if (!validateHostHeader(req.headers.host)) {
    sendApiError(res, 403, 'LOCAL_HOST', 'Host 校验失败；请通过 http://127.0.0.1:' + PORT + ' 访问');
    return false;
  }
  if (!validateOriginHeader(req.headers.origin)) {
    sendApiError(res, 403, 'LOCAL_ORIGIN', 'Origin 校验失败；只允许本机同源访问');
    return false;
  }
  if (!tokenIsValid(req)) {
    sendApiError(res, 403, 'LOCAL_AUTH', '本地会话凭证无效或已过期，请刷新页面后重试');
    return false;
  }
  return true;
}

async function handleHealth(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendApiError(res, 405, 'E-14', '仅支持 GET');
    return;
  }
  sendJson(res, 200, {
    ok: true,
    version: APP_VERSION,
    uptime_s: Math.floor(process.uptime()),
    mock_llm: MOCK_LLM,
    pdfjs_ready: pdfjsReady,
    schema_version: SCHEMA_VERSION
  });
}

async function handleTest(req, res) {
  if (req.method !== 'POST') {
    sendApiError(res, 405, 'E-14', '仅支持 POST');
    return;
  }
  let clientGone = false;
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      clientGone = true;
      controller.abort();
    }
  };
  req.on('aborted', onClose);
  res.on('close', onClose);
  let payload;
  try {
    payload = await readJsonBody(req);
    const normalized = normalizeTestPayload(payload);
    const started = Date.now();
    const result = await requestCompletion({
      baseUrl: normalized.baseUrl,
      model: normalized.model,
      apiKey: normalized.apiKey,
      messages: [{ role: 'user', content: '这是连接测试。请只回复：OK' }],
      temperature: 0,
      max_tokens: 8
    }, { timeoutMs: normalized.timeoutMs, signal: controller.signal, allowLength: true });
    if (clientGone || res.writableEnded) return;
    sendJson(res, 200, {
      ok: true,
      status: result.upstream_status,
      latency_ms: Date.now() - started,
      model: normalized.model,
      error_code: null,
      upstream_status: result.upstream_status,
      usage: result.usage
    });
  } catch (err) {
    if (clientGone || res.writableEnded) return;
    respondWithError(res, err);
  } finally {
    req.removeListener('aborted', onClose);
    res.removeListener('close', onClose);
  }
}

async function handleAnalyze(req, res) {
  if (req.method !== 'POST') {
    sendApiError(res, 405, 'E-14', '仅支持 POST');
    return;
  }
  let clientGone = false;
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      clientGone = true;
      controller.abort();
    }
  };
  req.on('aborted', onClose);
  res.on('close', onClose);

  try {
    const payload = await readJsonBody(req);
    const config = normalizeAnalyzePayload(payload);

    if (MOCK_LLM) {
      await new Promise(resolve => setTimeout(resolve, Math.min(350, 60 + (config.messages.length * 20))));
      if (clientGone || res.writableEnded) return;
      const fixture = mockAnalyzeResponse(config);
      sendJson(res, 200, {
        ok: true,
        content: fixture.content,
        finish_reason: fixture.finish_reason,
        usage: fixture.usage,
        upstream_status: 200,
        error_code: null,
        mock: true
      });
      return;
    }

    if (clientGone) return;
    const result = await requestCompletion(config, {
      timeoutMs: config.timeout_ms,
      signal: controller.signal
    });
    if (clientGone || res.writableEnded) return;
    sendJson(res, 200, {
      ok: true,
      content: result.content,
      finish_reason: result.finish_reason,
      usage: result.usage,
      upstream_status: result.upstream_status,
      error_code: null
    });
  } catch (err) {
    if (clientGone || res.writableEnded) return;
    respondWithError(res, err);
  } finally {
    req.removeListener('aborted', onClose);
    res.removeListener('close', onClose);
  }
}

function respondWithError(res, err) {
  if (err instanceof ValidationError) {
    sendApiError(res, err.httpStatus || 400, err.code || 'E-14', err.message);
    return;
  }
  if (err instanceof ApiError) {
    sendApiError(res, 200, err.code || 'E-19', err.message || ERROR_MESSAGES[err.code], {
      upstreamStatus: err.upstreamStatus,
      retryAfter: err.retryAfter
    });
    return;
  }
  if (err && err.name === 'AbortError') {
    // 客户端已经断开；正常路径不会走到这里。
    if (!res.writableEnded) sendApiError(res, 200, 'E-10', ERROR_MESSAGES['E-10']);
    return;
  }
  sendApiError(res, 500, 'E-19', '本地服务处理失败，请重试');
}

const server = http.createServer((req, res) => {
  const started = Date.now();
  if (VERBOSE) {
    res.on('finish', () => {
      // 只记录元数据，绝不记录请求体、文献内容、API Key 或 token。
      console.log(`[req] ${req.method} ${String(req.url || '').split('?')[0]} -> ${res.statusCode} ${Date.now() - started}ms`);
    });
  }
  if (!validateHostHeader(req.headers.host)) {
    sendApiError(res, 403, 'LOCAL_HOST', 'Host 校验失败；仅允许本机访问');
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
  } catch (e) {
    sendPlain(res, 400, 'Bad Request');
    return;
  }

  if (pathname.startsWith('/api/')) {
    if (req.method === 'OPTIONS') {
      sendApiError(res, 405, 'E-14', '不支持预检请求；仅允许同源访问');
      return;
    }
    if (!apiCommonChecks(req, res)) return;
    if (pathname === '/api/health') {
      handleHealth(req, res).catch(err => respondWithError(res, err));
      return;
    }
    if (pathname === '/api/test') {
      handleTest(req, res).catch(err => respondWithError(res, err));
      return;
    }
    if (pathname === '/api/analyze') {
      handleAnalyze(req, res).catch(err => respondWithError(res, err));
      return;
    }
    sendApiError(res, 404, 'E-14', 'API 不存在');
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendPlain(res, 405, 'Method Not Allowed');
    return;
  }
  serveStatic(req, res, pathname).catch(() => sendPlain(res, 404, 'Not Found'));
});

server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

server.on('error', err => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`E-22 端口 ${PORT} 已被占用。请换端口运行：PORT=${PORT + 1} node server.js`);
    process.exitCode = 1;
    return;
  }
  console.error('本地服务启动失败：', err && err.code ? err.code : '未知错误');
  process.exitCode = 1;
});

ensurePdfjsAssets();

server.listen(PORT, HOST, () => {
  console.log(`研隙 GapMiner v${APP_VERSION} 已启动：http://${HOST}:${PORT}`);
  console.log(`模式：${MOCK_LLM ? 'MOCK_LLM=1（不调用真实 API）' : '真实 API 代理'}；数据仅在本机内存处理。`);
  if (!pdfjsReady) {
    console.log('提示：public/vendor 缺少 pdf.js 资源；请放入 pdf.min.mjs / pdf.worker.min.mjs，或在 /tmp/pdfjs 提供后重启。');
  }
  if (VERBOSE) console.log('警告：--verbose 已开启，仅输出方法/路径/状态/耗时元数据。');
});

process.on('SIGINT', () => {
  server.close(() => process.exit(0));
});
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});

module.exports = {
  server,
  SESSION_TOKEN,
  validateBaseUrl,
  normalizeChatEndpoint,
  validateHostHeader,
  validateOriginHeader,
  APP_VERSION,
  MOCK_LLM
};
