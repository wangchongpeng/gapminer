/**
 * Markdown / JSON 导出（纯函数）。
 * 导出内容不含 API Key；baseUrl 只保留 origin + path。
 */

import { SCHEMA_VERSION, APP_VERSION, PROMPT_VERSION, GAP_TYPES } from './schema.js';
import { isLocatedStatus, summarizeEvidence, collectEvidence, statusLabel } from './verify.js';

export const GAP_TYPE_LABELS = Object.freeze({
  method: '方法缺口',
  population: '对象/人群缺口',
  mechanism: '机制缺口',
  measurement: '测量缺口',
  context: '情境缺口',
  contradiction: '矛盾/不一致'
});

export const CONFIDENCE_LABELS = Object.freeze({ high: '高置信', medium: '中置信', low: '低置信' });
export const BASIS_LABELS = Object.freeze({ quote: '原文', inference: '推断', not_mentioned: '未提及' });

export function gapTypeLabel(type) {
  return GAP_TYPE_LABELS[type] || type || '未知类型';
}

export function confidenceLabel(c) {
  return CONFIDENCE_LABELS[c] || c || '未知';
}

export function basisLabel(b) {
  return BASIS_LABELS[b] || b || '未知';
}

export function safeBaseUrlInfo(baseUrl) {
  try {
    const u = new URL(String(baseUrl || '').trim());
    if (!['http:', 'https:'].includes(u.protocol)) return '';
    const path = u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/$/, '') : '';
    return u.origin + path;
  } catch (e) {
    return '';
  }
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

function evidenceArray(ev) {
  if (!Array.isArray(ev)) return [];
  return ev.map(x => ({ ...x }));
}

function filterLocated(result, onlyLocated) {
  if (!onlyLocated) return result;
  const keep = ev => isLocatedStatus(ev.status);
  result.papers.forEach(p => {
    Object.values(p.profile || {}).forEach(field => {
      if (field && Array.isArray(field.evidence)) field.evidence = field.evidence.filter(keep);
    });
  });
  result.gaps.forEach(g => { g.evidence = evidenceArray(g.evidence).filter(keep); });
  result.questions.forEach(q => { q.evidence = evidenceArray(q.evidence).filter(keep); });
  result.topics.forEach(t => { t.evidence = evidenceArray(t.evidence).filter(keep); });
  return result;
}

function recomputeVerification(result, priorStats) {
  const all = collectEvidence(result);
  const stats = summarizeEvidence(all);
  if (!all.length && priorStats && priorStats.total === 0) return priorStats;
  return stats;
}

/**
 * 构建 JSON 导出对象。不会包含 apiKey、PDF 字节或完整设置。
 */
export function buildExportJson(result, options = {}) {
  const source = cloneJson(result || {});
  const onlyLocated = Boolean(options.onlyLocated);
  const priorVerification = source.verification || {};
  const filtered = filterLocated(source, onlyLocated);
  const verification = recomputeVerification(filtered, priorVerification);
  const candidates = Array.isArray(options.candidates)
    ? options.candidates.slice()
    : Array.isArray(source.candidates) ? source.candidates.slice() : [];
  return {
    schema_version: SCHEMA_VERSION,
    app_version: APP_VERSION,
    prompt_version: PROMPT_VERSION,
    run_id: source.run_id || options.runId || '',
    generated_at: options.generatedAt || new Date().toISOString(),
    model: options.model || source.model || '',
    base_url_origin: safeBaseUrlInfo(options.baseUrl || source.base_url || ''),
    analysis_mode: source.analysis_mode || (source.meta && source.meta.analysis_mode) || 'map_reduce',
    meta: source.meta || {
      schema_version: SCHEMA_VERSION,
      app_version: APP_VERSION,
      prompt_version: PROMPT_VERSION,
      analysis_mode: 'map_reduce',
      paper_count: (source.papers || []).length,
      language: 'mixed',
      truncated: false
    },
    coverage: source.coverage || {},
    usage: source.usage || {},
    elapsed_ms: source.elapsed_ms || 0,
    calls: source.calls || 0,
    warnings: source.warnings || [],
    stage_errors: source.stage_errors || [],
    verification,
    candidates,
    papers: filtered.papers || [],
    gaps: filtered.gaps || [],
    questions: filtered.questions || [],
    topics: filtered.topics || [],
    export_note: onlyLocated
      ? '仅导出已定位证据；未定位证据已从证据数组中移除。定位 ≠ 支持结论，请人工核对。'
      : 'AI 生成内容仅供选题参考；定位 ≠ 支持结论，未定位引文不得直接引用。'
  };
}

function mdEscape(value) {
  const s = String(value == null ? '' : value);
  return s
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/([\\`*_[\]{}()#+\-.!|>])/g, '\\$1')
    )
    .join(' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function inline(value) {
  return mdEscape(value);
}

function evidenceLine(ev) {
  const status = statusLabel(ev.status);
  const cross = ev.status === 'located_cross_page' && ev.page_end ? `–${ev.page_end}` : '';
  return `  - ${inline(ev.paper_id)} 第 ${ev.page}${cross} 页：${inline(ev.quote)}（${inline(status)}）`;
}

function fieldText(field) {
  if (!field) return '未提及';
  if (Array.isArray(field.value)) return field.value.map(v => inline(v)).join('；');
  return inline(field.value);
}

function pct(stats) {
  return stats && Number.isFinite(stats.rate) ? stats.rate + '%' : '0%';
}

/**
 * 构建 Markdown 导出。所有模型/用户文本均转义，不生成原始 HTML 链接。
 */
export function buildExportMarkdown(result, options = {}) {
  const data = buildExportJson(result, options);
  const line = [];
  const push = (...args) => line.push(...args);
  push('# 研隙 GapMiner 分析报告');
  push('');
  push(`- 生成时间：${inline(data.generated_at)}`);
  push(`- 运行 ID：${inline(data.run_id)}`);
  push(`- 模型：${inline(data.model)}`);
  push(`- API 地址：${inline(data.base_url_origin || '（未记录）')}`);
  push(`- Schema 版本：${inline(data.schema_version)}；Prompt 版本：${inline(data.prompt_version)}；应用版本：${inline(data.app_version)}`);
  push(`- 分析模式：${inline(data.analysis_mode)}`);
  const cov = data.coverage || {};
  push(`- 覆盖：${Number(cov.processed || (data.papers || []).length)} / ${Number(cov.requested || (data.papers || []).length)} 篇${cov.failed && cov.failed.length ? `；失败：${inline(cov.failed.join('、'))}` : ''}`);
  push(`- 证据定位：${data.verification.located} / ${data.verification.total}（${pct(data.verification)}）`);
  if (options.onlyLocated) push('- 导出范围：仅已定位证据');
  if (data.usage && data.usage.total_tokens) {
    push(`- Token 用量：prompt ${Number(data.usage.prompt_tokens) || 0} / completion ${Number(data.usage.completion_tokens) || 0} / total ${Number(data.usage.total_tokens) || 0}`);
  }
  if (data.calls) push(`- 调用次数：${data.calls}`);
  if (data.warnings && data.warnings.length) {
    push('');
    push('## 警示');
    data.warnings.forEach(w => push(`- ${inline(w)}`));
  }

  push('');
  push('## 文献画像');
  (data.papers || []).forEach(p => {
    push('');
    push(`### ${inline(p.id)} ${inline(p.title_local)}`);
    push(`- 文件：${inline(p.file)}`);
    push(`- 页数 / 字符数：${p.page_count} 页 / ${p.char_count} 字符${p.was_truncated ? '（有截断）' : ''}`);
    for (const [key, label] of [
      ['research_problem', '研究问题'],
      ['method', '方法'],
      ['data', '数据'],
      ['findings', '主要发现'],
      ['limitations', '局限']
    ]) {
      const f = p.profile && p.profile[key];
      push(`- ${label}：${fieldText(f)}（${inline(basisLabel(f && f.basis))}）`);
      if (f && Array.isArray(f.evidence) && f.evidence.length) f.evidence.forEach(ev => push(evidenceLine(ev)));
    }
  });

  push('');
  push('## 缺口');
  const gaps = [...(data.gaps || [])];
  const typeOrder = new Map(GAP_TYPES.map((t, i) => [t, i]));
  gaps.sort((a, b) => (typeOrder.get(a.type) ?? 99) - (typeOrder.get(b.type) ?? 99));
  gaps.forEach(g => {
    push('');
    push(`### ${inline(g.id)} ${inline(g.statement)}`);
    push(`- 类型：${inline(gapTypeLabel(g.type))}`);
    push(`- 范围：${g.scope === 'authors_stated' ? '作者自述' : `本批 ${g.corpus_size} 篇中未见`}`);
    push(`- 置信度：${inline(confidenceLabel(g.confidence))}（${inline(g.confidence_reason)}）`);
    push(`- 为何是缺口：${inline(g.why_gap)}`);
    push('- 证据：');
    (g.evidence || []).forEach(ev => push(evidenceLine(ev)));
  });
  if (!gaps.length) push('- 本次未生成可通过证据校验的缺口。');

  push('');
  push('## 研究问题');
  (data.questions || []).forEach(q => {
    push('');
    push(`### ${inline(q.id)} ${inline(q.question)}`);
    push(`- 关联缺口：${inline((q.gap_ids || []).join('、'))}`);
    push(`- 可检验假设：${inline(q.hypothesis || '未提及')}`);
    push(`- 置信度：${inline(confidenceLabel(q.confidence))}（${inline(q.confidence_reason)}）`);
    push('- 证据：');
    (q.evidence || []).forEach(ev => push(evidenceLine(ev)));
  });
  if (!(data.questions || []).length) push('- 尚未生成研究问题。');

  push('');
  push('## 题目建议');
  (data.topics || []).forEach(t => {
    push('');
    push(`### ${inline(t.id)} ${inline(t.title)}`);
    push(`- 关联研究问题：${inline((t.question_ids || []).join('、'))}`);
    push(`- 理由：${inline(t.rationale)}`);
    push(`- 创新点（相对本批文献）：${inline(t.innovation)}`);
    push(`- 数据可行性：${inline(t.feasibility && t.feasibility.data)}`);
    push(`- 方法可行性：${inline(t.feasibility && t.feasibility.method)}`);
    push(`- 风险：${inline(t.risks)}`);
    push(`- 置信度：${inline(confidenceLabel(t.confidence))}（${inline(t.confidence_reason)}）`);
    push('- 证据：');
    (t.evidence || []).forEach(ev => push(evidenceLine(ev)));
  });
  if (!(data.topics || []).length) push('- 尚未生成题目建议。');

  if (data.candidates && data.candidates.length) {
    push('');
    push('## 候选题目');
    data.candidates.forEach(id => {
      const t = (data.topics || []).find(x => x.id === id);
      if (t) push(`- ${inline(t.id)} ${inline(t.title)}`);
    });
  }

  push('');
  push('## 证据定位统计');
  const v = data.verification;
  push(`- 总数：${v.total}`);
  push(`- 可定位（含跨页）：${v.located}`);
  push(`- 未定位：${v.not_found || 0}`);
  push(`- 过短：${v.too_short || 0}`);
  push(`- 未被发送/未 grounding：${(v.not_in_sent_text || 0) + (v.not_grounded || 0)}`);
  push(`- 定位率：${pct(v)}`);
  if ((v.total || 0) > (v.located || 0)) push(`- 警示：存在 ${v.total - v.located} 条未定位证据，不得直接引用。`);

  push('');
  push('> 免责声明：本报告由 AI 辅助生成，仅用于选题线索；所有结论与引文需人工核对。引文可定位不等于支持结论。未定位引文不得直接引用。');
  return line.join('\n');
}

export function timestampForFilename(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function exportFilename(result, format, date = new Date()) {
  const run = String(result && result.run_id || 'run');
  const suffix = run.slice(-8).replace(/[^a-zA-Z0-9_-]/g, '') || 'run';
  return `gapminer_${timestampForFilename(date)}_${suffix}.${format === 'json' ? 'json' : 'md'}`;
}
