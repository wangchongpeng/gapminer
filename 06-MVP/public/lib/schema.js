/**
 * Schema v2 提取、校验与最终结果整理。
 * 校验函数返回中文错误路径数组；空数组代表通过。
 */

import { MIN_QUOTE_CHARS, MAX_QUOTE_CHARS } from './verify.js';

export const SCHEMA_VERSION = '2.0';
export const APP_VERSION = '0.1.0';
export const PROMPT_VERSION = 'p1';

export const GAP_TYPES = Object.freeze(['method', 'population', 'mechanism', 'measurement', 'context', 'contradiction']);
export const BASIS_TYPES = Object.freeze(['quote', 'inference', 'not_mentioned']);
export const CONFIDENCE_TYPES = Object.freeze(['high', 'medium', 'low']);
export const SCOPE_TYPES = Object.freeze(['within_corpus', 'authors_stated']);
export const PROFILE_FIELDS = Object.freeze(['research_problem', 'method', 'data', 'findings', 'limitations']);

const ELLIPSIS_RE = /…|\.{3,}/;

function str(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validPage(v) {
  return Number.isInteger(v) && v >= 1;
}

/**
 * 从模型原文提取第一个 JSON 对象。兼容偶发代码围栏/前后说明。
 */
export function extractJson(raw) {
  if (isPlainObject(raw)) return raw;
  let text = String(raw == null ? '' : raw).replace(/^﻿/, '').trim();
  if (!text) throw new Error('模型返回为空');
  // 去掉常见 Markdown 围栏，但保留围栏内内容。
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  let start = text.indexOf('{');
  while (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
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
          const candidate = text.slice(start, i + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (isPlainObject(parsed)) return parsed;
          } catch (e) {
            break;
          }
          start = text.indexOf('{', i + 1);
          break;
        }
      }
    }
    if (start < 0) break;
    const maybeNext = text.indexOf('{', start + 1);
    if (maybeNext <= start) break;
    start = maybeNext;
  }
  throw new Error('未找到可解析的 JSON 对象');
}

function contextIds(ctx) {
  if (!ctx) return { paperIds: new Set(), pageCounts: new Map() };
  if (Array.isArray(ctx)) return { paperIds: new Set(ctx.map(String)), pageCounts: new Map() };
  const rawIds = ctx.paperIds || ctx.allowedPaperIds || [];
  const ids = new Set(Array.from(rawIds, v => String(v)));
  const pageCounts = new Map();
  if (ctx.pageCounts && typeof ctx.pageCounts === 'object') {
    for (const [k, v] of Object.entries(ctx.pageCounts)) pageCounts.set(String(k), Number(v));
  }
  return { paperIds: ids, pageCounts };
}

function validateEvidence(evidence, path, ctx, errors, options = {}) {
  const { paperIds, pageCounts } = contextIds(ctx);
  if (!Array.isArray(evidence)) {
    errors.push(`${path} 必须是数组`);
    return;
  }
  if (options.required && evidence.length < 1) errors.push(`${path} 至少需要 1 条证据`);
  evidence.forEach((ev, i) => {
    const p = `${path}[${i}]`;
    if (!isPlainObject(ev)) { errors.push(`${p} 必须是对象`); return; }
    const pid = ev.paper_id || ev.paperId;
    if (!str(pid)) errors.push(`${p}.paper_id 缺失`);
    else if (paperIds.size && !paperIds.has(String(pid))) errors.push(`${p}.paper_id 不在本批文献中：${pid}`);
    if (!validPage(ev.page)) errors.push(`${p}.page 必须是 >=1 的整数`);
    if (ev.page_end != null) {
      if (!validPage(ev.page_end)) errors.push(`${p}.page_end 必须是 >=1 的整数`);
      else if (validPage(ev.page) && ev.page_end < ev.page) errors.push(`${p}.page_end 必须大于等于 page`);
    }
    if (ev.page_end != null && pageCounts.has(String(pid))) {
      const max = pageCounts.get(String(pid));
      if (Number(ev.page_end) > max) errors.push(`${p}.page_end 超出文献页数 ${max}`);
    }
    if (validPage(ev.page) && pageCounts.has(String(pid)) && ev.page > pageCounts.get(String(pid))) {
      errors.push(`${p}.page 超出文献页数 ${pageCounts.get(String(pid))}`);
    }
    const quote = typeof ev.quote === 'string' ? ev.quote.trim() : '';
    if (!quote) errors.push(`${p}.quote 缺失`);
    else {
      const len = Array.from(quote).length;
      if (len < MIN_QUOTE_CHARS) errors.push(`${p}.quote 少于 ${MIN_QUOTE_CHARS} 字符（当前 ${len}）`);
      if (len > MAX_QUOTE_CHARS) errors.push(`${p}.quote 超过硬上限 ${MAX_QUOTE_CHARS} 字符（当前 ${len}）`);
      if (ELLIPSIS_RE.test(quote)) errors.push(`${p}.quote 不得包含省略号；请改为原文连续片段`);
    }
  });
}

function validateProfileField(field, path, ctx, errors, fieldName) {
  if (!isPlainObject(field)) { errors.push(`${path} 必须是对象`); return; }
  const isArrayField = fieldName === 'findings' || fieldName === 'limitations';
  if (isArrayField) {
    if (!Array.isArray(field.value)) errors.push(`${path}.value 必须是字符串数组`);
    else {
      if (field.value.length < 1) errors.push(`${path}.value 至少需要 1 项`);
      field.value.forEach((v, i) => {
        if (typeof v !== 'string' || !v.trim()) errors.push(`${path}.value[${i}] 必须是非空字符串`);
      });
    }
  } else if (typeof field.value !== 'string' || !field.value.trim()) {
    errors.push(`${path}.value 必须是非空字符串`);
  }
  if (!BASIS_TYPES.includes(field.basis)) errors.push(`${path}.basis 必须是 quote/inference/not_mentioned`);
  if (!Array.isArray(field.evidence)) errors.push(`${path}.evidence 必须是数组`);
  else validateEvidence(field.evidence, `${path}.evidence`, ctx, errors, { required: false });
}

function validateProfile(profile, path, ctx, errors) {
  if (!isPlainObject(profile)) { errors.push(`${path} 必须是对象`); return; }
  for (const fieldName of PROFILE_FIELDS) {
    validateProfileField(profile[fieldName], `${path}.${fieldName}`, ctx, errors, fieldName);
  }
}

function validateGap(gap, path, ctx, errors, options = {}) {
  if (!isPlainObject(gap)) { errors.push(`${path} 必须是对象`); return; }
  if (options.requireId !== false && !str(gap.id)) errors.push(`${path}.id 缺失`);
  if (!GAP_TYPES.includes(gap.type)) errors.push(`${path}.type 必须是 ${GAP_TYPES.join('/')}`);
  if (!SCOPE_TYPES.includes(gap.scope)) errors.push(`${path}.scope 必须是 within_corpus/authors_stated`);
  if (!Number.isInteger(gap.corpus_size) || gap.corpus_size < 1) errors.push(`${path}.corpus_size 必须是 >=1 的整数`);
  if (!str(gap.statement)) errors.push(`${path}.statement 缺失`);
  if (!str(gap.why_gap)) errors.push(`${path}.why_gap 缺失`);
  if (!CONFIDENCE_TYPES.includes(gap.confidence)) errors.push(`${path}.confidence 必须是 high/medium/low`);
  if (!str(gap.confidence_reason)) errors.push(`${path}.confidence_reason 缺失`);
  if (!Array.isArray(gap.evidence)) errors.push(`${path}.evidence 必须是数组`);
  else validateEvidence(gap.evidence, `${path}.evidence`, ctx, errors, { required: true });
  if (gap.type === 'contradiction' && Array.isArray(gap.evidence)) {
    const ids = new Set(gap.evidence.map(e => String(e && (e.paper_id || e.paperId) || '')).filter(Boolean));
    if (ids.size < 2) errors.push(`${path} 为矛盾缺口，必须包含至少 2 篇不同文献的证据`);
  }
}

function validateQuestion(q, path, validGapIds, ctx, errors) {
  if (!isPlainObject(q)) { errors.push(`${path} 必须是对象`); return; }
  if (!str(q.id)) errors.push(`${path}.id 缺失`);
  if (!str(q.question)) errors.push(`${path}.question 缺失`);
  if (!str(q.hypothesis)) errors.push(`${path}.hypothesis 缺失`);
  if (!CONFIDENCE_TYPES.includes(q.confidence)) errors.push(`${path}.confidence 必须是 high/medium/low`);
  if (!str(q.confidence_reason)) errors.push(`${path}.confidence_reason 缺失`);
  if (!Array.isArray(q.gap_ids) || !q.gap_ids.length) errors.push(`${path}.gap_ids 至少需要 1 个关联缺口`);
  else {
    q.gap_ids.forEach((id, i) => {
      if (!str(id)) errors.push(`${path}.gap_ids[${i}] 为空`);
      else if (validGapIds && !validGapIds.has(String(id))) errors.push(`${path}.gap_ids[${i}] 未找到缺口 ${id}`);
    });
  }
  if (!Array.isArray(q.evidence)) errors.push(`${path}.evidence 必须是数组`);
  else validateEvidence(q.evidence, `${path}.evidence`, ctx, errors, { required: true });
}

function validateTopic(t, path, validQuestionIds, ctx, errors) {
  if (!isPlainObject(t)) { errors.push(`${path} 必须是对象`); return; }
  if (!str(t.id)) errors.push(`${path}.id 缺失`);
  if (!str(t.title)) errors.push(`${path}.title 缺失`);
  if (!Array.isArray(t.question_ids) || !t.question_ids.length) errors.push(`${path}.question_ids 至少需要 1 个关联研究问题`);
  else {
    t.question_ids.forEach((id, i) => {
      if (!str(id)) errors.push(`${path}.question_ids[${i}] 为空`);
      else if (validQuestionIds && !validQuestionIds.has(String(id))) errors.push(`${path}.question_ids[${i}] 未找到研究问题 ${id}`);
    });
  }
  if (!str(t.rationale)) errors.push(`${path}.rationale 缺失`);
  if (!str(t.innovation)) errors.push(`${path}.innovation 缺失`);
  if (!isPlainObject(t.feasibility) || !str(t.feasibility.data) || !str(t.feasibility.method)) {
    errors.push(`${path}.feasibility 必须包含 data 与 method`);
  }
  if (!str(t.risks)) errors.push(`${path}.risks 缺失`);
  if (!CONFIDENCE_TYPES.includes(t.confidence)) errors.push(`${path}.confidence 必须是 high/medium/low`);
  if (!str(t.confidence_reason)) errors.push(`${path}.confidence_reason 缺失`);
  if (!Array.isArray(t.evidence)) errors.push(`${path}.evidence 必须是数组`);
  else validateEvidence(t.evidence, `${path}.evidence`, ctx, errors, { required: true });
}

export function validateStage1(data, ctx = {}) {
  const errors = [];
  if (!isPlainObject(data)) return ['返回值必须是 JSON 对象'];
  const { paperIds } = contextIds(ctx);
  if (!Array.isArray(data.papers)) errors.push('papers 必须是数组');
  else {
    if (!data.papers.length) errors.push('papers 不能为空');
    const seen = new Set();
    data.papers.forEach((p, i) => {
      const path = `papers[${i}]`;
      if (!isPlainObject(p)) { errors.push(`${path} 必须是对象`); return; }
      const id = str(p.id);
      if (!id) errors.push(`${path}.id 缺失`);
      else if (paperIds.size && !paperIds.has(id)) errors.push(`${path}.id 不在输入文献中：${id}`);
      if (id && seen.has(id)) errors.push(`${path}.id 重复：${id}`);
      seen.add(id);
      if (typeof p.title_inferred !== 'string') errors.push(`${path}.title_inferred 必须是字符串`);
      validateProfile(p.profile, `${path}.profile`, ctx, errors);
    });
    if (paperIds.size) {
      for (const id of paperIds) {
        if (!seen.has(id)) errors.push(`papers 缺少输入文献：${id}`);
      }
    }
  }
  if (!Array.isArray(data.candidate_gaps)) errors.push('candidate_gaps 必须是数组');
  else {
    const ids = new Set();
    data.candidate_gaps.forEach((g, i) => {
      validateGap(g, `candidate_gaps[${i}]`, ctx, errors);
      if (g && str(g.id)) {
        if (ids.has(str(g.id))) errors.push(`candidate_gaps[${i}].id 重复：${g.id}`);
        ids.add(str(g.id));
      }
    });
  }
  return errors;
}

export function validateStage2(data, ctx = {}) {
  const errors = [];
  if (!isPlainObject(data)) return ['返回值必须是 JSON 对象'];
  if (!Array.isArray(data.gaps)) errors.push('gaps 必须是数组');
  else {
    const ids = new Set();
    data.gaps.forEach((g, i) => {
      validateGap(g, `gaps[${i}]`, ctx, errors);
      if (g && str(g.id)) {
        if (ids.has(str(g.id))) errors.push(`gaps[${i}].id 重复：${g.id}`);
        ids.add(str(g.id));
      }
    });
  }
  return errors;
}

export function validateStage3(data, ctx = {}) {
  const errors = [];
  if (!isPlainObject(data)) return ['返回值必须是 JSON 对象'];
  const validGapIds = new Set((ctx.gapIds || []).map(String));
  if (!Array.isArray(data.questions)) errors.push('questions 必须是数组');
  else {
    const qids = new Set();
    data.questions.forEach((q, i) => {
      validateQuestion(q, `questions[${i}]`, validGapIds.size ? validGapIds : null, ctx, errors);
      if (q && str(q.id)) {
        if (qids.has(str(q.id))) errors.push(`questions[${i}].id 重复：${q.id}`);
        qids.add(str(q.id));
      }
    });
  }
  if (!Array.isArray(data.topics)) errors.push('topics 必须是数组');
  else {
    const tids = new Set();
    const validQuestionIds = new Set((data.questions || []).map(q => str(q && q.id)).filter(Boolean));
    data.topics.forEach((t, i) => {
      validateTopic(t, `topics[${i}]`, validQuestionIds, ctx, errors);
      if (t && str(t.id)) {
        if (tids.has(str(t.id))) errors.push(`topics[${i}].id 重复：${t.id}`);
        tids.add(str(t.id));
      }
    });
  }
  return errors;
}

export function validateStage(stage, data, ctx = {}) {
  if (stage === 'stage1') return validateStage1(data, ctx);
  if (stage === 'stage2') return validateStage2(data, ctx);
  if (stage === 'stage3') return validateStage3(data, ctx);
  return ['未知阶段：' + stage];
}

export function manifestIds(manifest) {
  return (Array.isArray(manifest) ? manifest : []).map(p => String(p.paper_id || p.id));
}

export function manifestPageCounts(manifest) {
  const out = {};
  for (const p of Array.isArray(manifest) ? manifest : []) {
    out[String(p.paper_id || p.id)] = Number(p.page_count || p.pageCount || 0) || undefined;
  }
  return out;
}

/**
 * 最终 Schema v2 校验。papers 必须与 manifest 一一对应。
 */
export function validateFinal(data, manifest, options = {}) {
  const errors = [];
  if (!isPlainObject(data)) return ['结果必须是 JSON 对象'];
  const ids = manifestIds(manifest);
  const ctx = {
    paperIds: new Set((options.paperIds || ids).map(String)),
    pageCounts: options.pageCounts || manifestPageCounts(manifest)
  };
  if (!isPlainObject(data.meta)) errors.push('meta 必须是对象');
  else {
    if (data.meta.schema_version !== SCHEMA_VERSION) errors.push(`meta.schema_version 必须是 ${SCHEMA_VERSION}`);
    if (!str(data.meta.app_version)) errors.push('meta.app_version 缺失');
    if (!str(data.meta.prompt_version)) errors.push('meta.prompt_version 缺失');
    if (!['map_reduce', 'single'].includes(data.meta.analysis_mode)) errors.push('meta.analysis_mode 必须是 map_reduce/single');
  }
  if (!Array.isArray(data.papers)) errors.push('papers 必须是数组');
  else {
    const seen = new Set();
    data.papers.forEach((p, i) => {
      const path = `papers[${i}]`;
      if (!isPlainObject(p)) { errors.push(`${path} 必须是对象`); return; }
      if (!str(p.id)) errors.push(`${path}.id 缺失`);
      else {
        seen.add(str(p.id));
        if (!ctx.paperIds.has(String(p.id))) errors.push(`${path}.id 不在 manifest：${p.id}`);
      }
      if (!str(p.file)) errors.push(`${path}.file 缺失`);
      if (!str(p.title_local)) errors.push(`${path}.title_local 缺失`);
      if (!Number.isInteger(p.page_count) || p.page_count < 1) errors.push(`${path}.page_count 不合法`);
      if (!Number.isInteger(p.char_count) || p.char_count < 0) errors.push(`${path}.char_count 不合法`);
      validateProfile(p.profile, `${path}.profile`, ctx, errors);
    });
    if (ids.length) {
      for (const id of ids) if (!seen.has(id)) errors.push(`papers 缺少 manifest 文献：${id}`);
      for (const id of seen) if (!ids.includes(id)) errors.push(`papers 包含 manifest 外文献：${id}`);
    }
  }
  if (!Array.isArray(data.gaps)) errors.push('gaps 必须是数组');
  else data.gaps.forEach((g, i) => validateGap(g, `gaps[${i}]`, ctx, errors));
  const validGapIds = new Set((data.gaps || []).map(g => str(g && g.id)).filter(Boolean));
  if (!Array.isArray(data.questions)) errors.push('questions 必须是数组');
  else data.questions.forEach((q, i) => validateQuestion(q, `questions[${i}]`, validGapIds, ctx, errors));
  const validQuestionIds = new Set((data.questions || []).map(q => str(q && q.id)).filter(Boolean));
  if (!Array.isArray(data.topics)) errors.push('topics 必须是数组');
  else data.topics.forEach((t, i) => validateTopic(t, `topics[${i}]`, validQuestionIds, ctx, errors));
  return errors;
}

function cloneJson(v) {
  return JSON.parse(JSON.stringify(v));
}

function evidenceKey(ev) {
  return [ev.paper_id, ev.page, ev.page_end || '', String(ev.quote || '').trim()].join('|');
}

function dedupeEvidenceList(list, paperIds) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (!isPlainObject(raw)) continue;
    const ev = {
      paper_id: String(raw.paper_id || raw.paperId || ''),
      page: Number(raw.page),
      quote: typeof raw.quote === 'string' ? raw.quote : ''
    };
    if (raw.page_end != null) ev.page_end = Number(raw.page_end);
    if (!ev.paper_id || !Number.isInteger(ev.page) || !ev.quote.trim()) continue;
    if (paperIds && paperIds.size && !paperIds.has(ev.paper_id)) continue;
    const key = evidenceKey(ev);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ev);
  }
  return out;
}

/**
 * 尽力整理最终结果：修正元信息、补齐本地字段、剔除无效引用。
 * 用于合并后的最后一道防线；不替代 LLM repair。
 */
export function sanitizeFinal(data, manifest, options = {}) {
  const warnings = [];
  const out = cloneJson(isPlainObject(data) ? data : {});
  const manifestList = Array.isArray(manifest) ? manifest : [];
  const ids = new Set(manifestList.map(p => String(p.paper_id || p.id)));
  const paperMap = new Map(manifestList.map(p => [String(p.paper_id || p.id), p]));

  out.meta = isPlainObject(out.meta) ? out.meta : {};
  out.meta.schema_version = SCHEMA_VERSION;
  out.meta.app_version = out.meta.app_version || APP_VERSION;
  out.meta.prompt_version = out.meta.prompt_version || PROMPT_VERSION;
  out.meta.analysis_mode = out.meta.analysis_mode === 'single' ? 'single' : 'map_reduce';
  out.meta.paper_count = manifestList.length;
  out.meta.language = ['zh', 'en', 'mixed'].includes(out.meta.language) ? out.meta.language : 'mixed';
  out.meta.truncated = Boolean(out.meta.truncated);

  const profiles = new Map();
  (Array.isArray(out.papers) ? out.papers : []).forEach(p => {
    if (p && p.id && ids.has(String(p.id)) && p.profile) profiles.set(String(p.id), p.profile);
  });
  out.papers = manifestList.map(m => {
    const id = String(m.paper_id || m.id);
    const incoming = (Array.isArray(out.papers) ? out.papers : []).find(p => p && String(p.id) === id) || {};
    const profile = profiles.get(id) || incoming.profile || {};
    const cleanProfile = {};
    for (const fieldName of PROFILE_FIELDS) {
      const f = isPlainObject(profile[fieldName]) ? profile[fieldName] : {};
      const isArrayField = fieldName === 'findings' || fieldName === 'limitations';
      let value = f.value;
      if (isArrayField) {
        if (!Array.isArray(value)) value = value ? [String(value)] : ['未提及'];
        value = value.map(v => String(v)).filter(Boolean);
        if (!value.length) value = ['未提及'];
      } else {
        value = typeof value === 'string' && value.trim() ? value : '未提及';
      }
      let basis = BASIS_TYPES.includes(f.basis) ? f.basis : (value === '未提及' || (Array.isArray(value) && value[0] === '未提及') ? 'not_mentioned' : 'inference');
      if (basis === 'not_mentioned' && !isArrayField) value = '未提及';
      cleanProfile[fieldName] = {
        value,
        basis,
        evidence: dedupeEvidenceList(f.evidence, ids)
      };
    }
    return {
      id,
      file: m.file,
      title_local: m.title_local || m.file || id,
      title_inferred: str(incoming.title_inferred),
      page_count: Number(m.page_count) || 1,
      char_count: Number(m.char_count) || 0,
      was_truncated: Boolean(m.was_truncated),
      truncated_pages: Array.isArray(m.truncated_pages) ? m.truncated_pages : [],
      profile: cleanProfile
    };
  });

  const normalizeGap = (g, i, prefix) => {
    if (!isPlainObject(g)) return null;
    const evidence = dedupeEvidenceList(g.evidence, ids);
    if (!evidence.length) { warnings.push(`${prefix}${i + 1} 缺少有效证据，已剔除`); return null; }
    const type = GAP_TYPES.includes(g.type) ? g.type : 'method';
    if (type === 'contradiction' && new Set(evidence.map(e => e.paper_id)).size < 2) {
      warnings.push(`${prefix}${i + 1} 矛盾缺口不足 2 篇文献证据，已剔除`);
      return null;
    }
    return {
      id: str(g.id) || `${prefix}${i + 1}`,
      type,
      scope: SCOPE_TYPES.includes(g.scope) ? g.scope : 'within_corpus',
      corpus_size: Number.isInteger(g.corpus_size) && g.corpus_size > 0 ? g.corpus_size : manifestList.length,
      statement: str(g.statement) || '（模型未给出陈述）',
      why_gap: str(g.why_gap) || '（模型未给出理由）',
      confidence: CONFIDENCE_TYPES.includes(g.confidence) ? g.confidence : 'low',
      confidence_reason: str(g.confidence_reason) || '（模型未给出置信理由）',
      evidence
    };
  };

  out.gaps = (Array.isArray(out.gaps) ? out.gaps : []).map((g, i) => normalizeGap(g, i, 'G')).filter(Boolean);
  const gapIdMap = new Map();
  out.gaps.forEach((g, i) => {
    const old = g.id;
    g.id = 'G' + (i + 1);
    gapIdMap.set(old, g.id);
  });
  // 更新问题引用。
  out.questions = (Array.isArray(out.questions) ? out.questions : []).map((q, i) => {
    if (!isPlainObject(q)) return null;
    const evidence = dedupeEvidenceList(q.evidence, ids);
    let gapIds = Array.isArray(q.gap_ids) ? q.gap_ids.map(x => gapIdMap.get(String(x)) || String(x)) : [];
    gapIds = Array.from(new Set(gapIds.filter(id => out.gaps.some(g => g.id === id))));
    if (!gapIds.length || !evidence.length) { warnings.push(`研究问题 ${q.id || i + 1} 关联或证据无效，已剔除`); return null; }
    return {
      id: str(q.id) || 'Q' + (i + 1),
      gap_ids: gapIds,
      question: str(q.question) || '（模型未给出研究问题）',
      hypothesis: str(q.hypothesis) || '未提及',
      confidence: CONFIDENCE_TYPES.includes(q.confidence) ? q.confidence : 'low',
      confidence_reason: str(q.confidence_reason) || '（模型未给出置信理由）',
      evidence
    };
  }).filter(Boolean);
  const questionIdMap = new Map();
  out.questions.forEach((q, i) => {
    const old = q.id;
    q.id = 'Q' + (i + 1);
    questionIdMap.set(old, q.id);
  });
  out.topics = (Array.isArray(out.topics) ? out.topics : []).map((t, i) => {
    if (!isPlainObject(t)) return null;
    const evidence = dedupeEvidenceList(t.evidence, ids);
    let qIds = Array.isArray(t.question_ids) ? t.question_ids.map(x => questionIdMap.get(String(x)) || String(x)) : [];
    qIds = Array.from(new Set(qIds.filter(id => out.questions.some(q => q.id === id))));
    if (!qIds.length || !evidence.length) { warnings.push(`题目 ${t.id || i + 1} 关联或证据无效，已剔除`); return null; }
    return {
      id: str(t.id) || 'T' + (i + 1),
      title: str(t.title) || '（模型未给出题目）',
      question_ids: qIds,
      rationale: str(t.rationale) || '（模型未给出理由）',
      innovation: str(t.innovation) || '（模型未给出创新点）',
      feasibility: {
        data: str(t.feasibility && t.feasibility.data) || '未提及',
        method: str(t.feasibility && t.feasibility.method) || '未提及'
      },
      risks: str(t.risks) || '未提及',
      confidence: CONFIDENCE_TYPES.includes(t.confidence) ? t.confidence : 'low',
      confidence_reason: str(t.confidence_reason) || '（模型未给出置信理由）',
      evidence
    };
  }).filter(Boolean);
  out.topics.forEach((t, i) => { t.id = 'T' + (i + 1); });

  // 清理问题引用 ID 的最终值（如果 gap 重编号后变化）。
  const validGapIds = new Set(out.gaps.map(g => g.id));
  out.questions.forEach(q => {
    q.gap_ids = q.gap_ids.filter(id => validGapIds.has(id));
  });
  const validQuestionIds = new Set(out.questions.map(q => q.id));
  out.topics.forEach(t => { t.question_ids = t.question_ids.filter(id => validQuestionIds.has(id)); });

  return { data: out, warnings };
}

export function schemaVersionInfo() {
  return { schema_version: SCHEMA_VERSION, app_version: APP_VERSION, prompt_version: PROMPT_VERSION };
}
