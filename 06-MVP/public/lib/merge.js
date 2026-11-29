/**
 * 三阶段结果合并与去重（纯函数）。
 *
 * - Stage 1 同一论文多块：画像字段合并，findings/limitations 去重，证据并集；
 * - 缺口：同类型且证据重叠，或陈述归一化 Jaccard >= 0.6 时合并；
 * - 研究问题/题目：按文本归一化相似度与关联 ID 去重。
 */

import { PROFILE_FIELDS } from './schema.js';

const CONFIDENCE_RANK = { high: 3, medium: 2, low: 1 };

export function confidenceRank(c) {
  return CONFIDENCE_RANK[c] || 0;
}

export function strongestConfidence(list) {
  return (list || []).reduce((best, c) => (confidenceRank(c) > confidenceRank(best) ? c : best), 'low');
}

export function normalizeForSimilarity(input) {
  return String(input == null ? '' : input)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s　]+/g, ' ')
    .replace(/[，。！？；：、,.!?;:'"“”‘’（）()【】\[\]{}<>《》—–\-_/\\|]+/g, ' ')
    .trim();
}

function similarityTokens(text) {
  const norm = normalizeForSimilarity(text);
  if (!norm) return new Set();
  const tokens = new Set();
  const latinWords = norm.match(/[a-z0-9]+/g) || [];
  latinWords.forEach(w => tokens.add('w:' + w));
  const cjkRuns = norm.match(/[㐀-鿿]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) tokens.add('c:' + run);
    const chars = Array.from(run);
    for (let i = 0; i < chars.length - 1; i++) tokens.add('c:' + chars[i] + chars[i + 1]);
    if (chars.length > 1) {
      for (const ch of chars) tokens.add('g:' + ch);
    }
  }
  return tokens;
}

/** 归一化 Jaccard 相似度（中文 bigram + 英文字词）。 */
export function jaccardSimilarity(a, b) {
  const na = normalizeForSimilarity(a);
  const nb = normalizeForSimilarity(b);
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ta = similarityTokens(na);
  const tb = similarityTokens(nb);
  if (!ta.size && !tb.size) return 1;
  let intersection = 0;
  for (const t of ta) if (tb.has(t)) intersection++;
  const union = ta.size + tb.size - intersection;
  return union ? intersection / union : 0;
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function normText(v) {
  return String(v == null ? '' : v).trim();
}

export function evidenceKey(ev) {
  if (!ev) return '';
  const quote = String(ev.quote || '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  return [
    ev.paper_id || ev.paperId || '',
    Number(ev.page),
    Number(ev.page_end == null ? (ev.pageEnd == null ? '' : ev.pageEnd) : ev.page_end),
    quote
  ].join('|');
}

export function dedupeEvidence(list) {
  const seen = new Set();
  const out = [];
  for (const ev of Array.isArray(list) ? list : []) {
    if (!ev || !ev.quote) continue;
    const normalized = {
      paper_id: String(ev.paper_id || ev.paperId || ''),
      page: Number(ev.page),
      quote: String(ev.quote),
      ...(ev.page_end != null ? { page_end: Number(ev.page_end) } : {})
    };
    if (!normalized.paper_id || !Number.isInteger(normalized.page)) continue;
    const key = evidenceKey(normalized);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

function valueIsEmpty(value) {
  if (Array.isArray(value)) return !value.length || value.every(v => !normText(v) || normText(v) === '未提及');
  return !normText(value) || normText(value) === '未提及';
}

export function mergeProfileFields(fields) {
  const list = (fields || []).filter(f => f && typeof f === 'object');
  const result = {};
  for (const fieldName of PROFILE_FIELDS) {
    const arr = list
      .map(f => f[fieldName])
      .filter(f => f && typeof f === 'object');
    const isArray = fieldName === 'findings' || fieldName === 'limitations';
    let values = [];
    for (const f of arr) {
      if (Array.isArray(f.value)) values.push(...f.value);
      else if (typeof f.value === 'string') values.push(f.value);
    }
    values = values.map(v => String(v).trim()).filter(v => v && v !== '未提及');
    const unique = [];
    const seen = new Set();
    for (const v of values) {
      const key = normalizeForSimilarity(v);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(v);
    }
    let value;
    if (isArray) {
      value = unique.length ? unique : ['未提及'];
    } else {
      value = unique.length ? unique.slice(0, 3).join('；') : '未提及';
    }
    const bases = arr.map(f => f.basis).filter(b => ['quote', 'inference', 'not_mentioned'].includes(b));
    let basis = 'not_mentioned';
    if (unique.length) {
      if (bases.includes('quote')) basis = 'quote';
      else if (bases.includes('inference')) basis = 'inference';
    }
    const evidence = dedupeEvidence(arr.flatMap(f => Array.isArray(f.evidence) ? f.evidence : []));
    if (!unique.length && isArray) value = ['未提及'];
    if (!unique.length && !isArray) value = '未提及';
    result[fieldName] = { value, basis, evidence };
  }
  return result;
}

function mergeGapList(gaps, options = {}) {
  const sameType = (a, b) => a.type === b.type;
  const evidenceOverlap = (a, b) => {
    const bkeys = new Set((b.evidence || []).map(evidenceKey));
    return (a.evidence || []).some(ev => bkeys.has(evidenceKey(ev)));
  };
  const merged = [];
  for (const raw of Array.isArray(gaps) ? gaps : []) {
    if (!raw || typeof raw !== 'object') continue;
    const gap = {
      ...clone(raw),
      type: raw.type || 'method',
      scope: raw.scope === 'authors_stated' ? 'authors_stated' : 'within_corpus',
      corpus_size: Number(raw.corpus_size) > 0 ? Number(raw.corpus_size) : 1,
      statement: normText(raw.statement),
      why_gap: normText(raw.why_gap),
      confidence: ['high', 'medium', 'low'].includes(raw.confidence) ? raw.confidence : 'low',
      confidence_reason: normText(raw.confidence_reason),
      evidence: dedupeEvidence(raw.evidence)
    };
    if (!gap.evidence.length) continue;

    const match = merged.find(existing =>
      sameType(existing, gap) &&
      (evidenceOverlap(existing, gap) || jaccardSimilarity(existing.statement, gap.statement) >= 0.6)
    );

    if (!match) {
      merged.push(gap);
      continue;
    }
    // 合并：保留更完整的陈述/理由，证据并集，最高置信度。
    if (gap.statement.length > match.statement.length) match.statement = gap.statement;
    if (gap.why_gap.length > match.why_gap.length) match.why_gap = gap.why_gap;
    match.confidence = strongestConfidence([match.confidence, gap.confidence]);
    const reasons = [match.confidence_reason, gap.confidence_reason].filter(Boolean);
    match.confidence_reason = Array.from(new Set(reasons)).join('；');
    match.evidence = dedupeEvidence([...match.evidence, ...gap.evidence]);
    match.corpus_size = Math.max(match.corpus_size, gap.corpus_size);
    if (gap.scope === 'authors_stated') match.scope = 'authors_stated';
    if (!match.why_gap) match.why_gap = gap.why_gap;
  }

  const prefix = options.idPrefix || 'G';
  merged.forEach((g, i) => { g.id = prefix + (i + 1); });
  if (Number(options.corpusSize) > 0) {
    merged.forEach(g => { g.corpus_size = Number(options.corpusSize); });
  }
  return merged;
}

export function mergeGaps(gapLists, options = {}) {
  const flat = [];
  for (const list of Array.isArray(gapLists) ? gapLists : []) {
    if (Array.isArray(list)) flat.push(...list);
  }
  return mergeGapList(flat, options);
}

export function mergeCandidateGaps(candidateLists, options = {}) {
  return mergeGaps(candidateLists, { ...options, idPrefix: options.idPrefix || 'CG' });
}

/**
 * 合并 Stage 1 多个分块结果。
 * @param {Array<{paperId:string,data:object}>} taskResults
 * @param {{paperIds?:string[], corpusSize?:number}} options
 */
export function mergeStage1(taskResults, options = {}) {
  const byPaper = new Map();
  const candidates = [];
  for (const task of Array.isArray(taskResults) ? taskResults : []) {
    const data = task && (task.data || task);
    if (!data) continue;
    for (const p of Array.isArray(data.papers) ? data.papers : []) {
      if (!p || !p.id || !p.profile) continue;
      if (!byPaper.has(String(p.id))) byPaper.set(String(p.id), []);
      byPaper.get(String(p.id)).push(p);
    }
    if (Array.isArray(data.candidate_gaps)) candidates.push(...data.candidate_gaps);
  }
  const papers = [];
  for (const [id, chunks] of byPaper) {
    const profile = mergeProfileFields(chunks.map(c => c.profile));
    const title = chunks
      .map(c => normText(c.title_inferred))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length)[0] || '';
    papers.push({ id, title_inferred: title, profile });
  }
  papers.sort((a, b) => {
    const ai = Number(String(a.id).replace(/\D/g, ''));
    const bi = Number(String(b.id).replace(/\D/g, ''));
    if (Number.isFinite(ai) && Number.isFinite(bi) && ai !== bi) return ai - bi;
    return String(a.id).localeCompare(String(b.id));
  });
  const corpusSize = Number(options.corpusSize) || (Array.isArray(options.paperIds) ? options.paperIds.length : papers.length);
  const candidateGaps = mergeCandidateGaps([candidates], { corpusSize });
  return { papers, candidateGaps };
}

function mergeQuestionListDetailed(lists, validGapIds) {
  const flat = [];
  for (const list of Array.isArray(lists) ? lists : []) if (Array.isArray(list)) flat.push(...list);
  const valid = validGapIds instanceof Set ? validGapIds : new Set(validGapIds || []);
  const merged = [];
  const alias = new Map(); // 旧 question.id -> 合并后的 question 对象
  for (const raw of flat) {
    if (!raw || typeof raw !== 'object') continue;
    const oldId = normText(raw.id);
    const q = {
      ...clone(raw),
      question: normText(raw.question),
      hypothesis: normText(raw.hypothesis),
      confidence: ['high', 'medium', 'low'].includes(raw.confidence) ? raw.confidence : 'low',
      confidence_reason: normText(raw.confidence_reason),
      gap_ids: Array.from(new Set((Array.isArray(raw.gap_ids) ? raw.gap_ids : []).map(String).filter(id => !valid.size || valid.has(id)))),
      evidence: dedupeEvidence(raw.evidence)
    };
    if (!q.question || !q.gap_ids.length || !q.evidence.length) continue;
    const match = merged.find(existing => jaccardSimilarity(existing.question, q.question) >= 0.8);
    if (!match) {
      merged.push(q);
      if (oldId) alias.set(oldId, q);
      continue;
    }
    if (oldId) alias.set(oldId, match);
    if (q.question.length > match.question.length) match.question = q.question;
    if (q.hypothesis.length > match.hypothesis.length) match.hypothesis = q.hypothesis;
    match.gap_ids = Array.from(new Set([...match.gap_ids, ...q.gap_ids]));
    match.evidence = dedupeEvidence([...match.evidence, ...q.evidence]);
    match.confidence = strongestConfidence([match.confidence, q.confidence]);
    match.confidence_reason = Array.from(new Set([match.confidence_reason, q.confidence_reason].filter(Boolean))).join('；');
  }
  merged.forEach((q, i) => {
    const oldId = q.id;
    q.id = 'Q' + (i + 1);
    if (oldId) alias.set(oldId, q);
    alias.set(q.id, q);
  });
  return { questions: merged, alias };
}

function mergeQuestionList(lists, validGapIds) {
  return mergeQuestionListDetailed(lists, validGapIds).questions;
}

function mergeTopicList(lists, validQuestionIds) {
  const flat = [];
  for (const list of Array.isArray(lists) ? lists : []) if (Array.isArray(list)) flat.push(...list);
  const valid = validQuestionIds instanceof Set ? validQuestionIds : new Set(validQuestionIds || []);
  const merged = [];
  for (const raw of flat) {
    if (!raw || typeof raw !== 'object') continue;
    const t = {
      ...clone(raw),
      title: normText(raw.title),
      rationale: normText(raw.rationale),
      innovation: normText(raw.innovation),
      feasibility: {
        data: normText(raw.feasibility && raw.feasibility.data),
        method: normText(raw.feasibility && raw.feasibility.method)
      },
      risks: normText(raw.risks),
      confidence: ['high', 'medium', 'low'].includes(raw.confidence) ? raw.confidence : 'low',
      confidence_reason: normText(raw.confidence_reason),
      question_ids: Array.from(new Set((Array.isArray(raw.question_ids) ? raw.question_ids : []).map(String).filter(id => !valid.size || valid.has(id)))),
      evidence: dedupeEvidence(raw.evidence)
    };
    if (!t.title || !t.question_ids.length || !t.evidence.length) continue;
    const match = merged.find(existing =>
      jaccardSimilarity(existing.title, t.title) >= 0.8
    );
    if (!match) { merged.push(t); continue; }
    if (t.title.length > match.title.length) match.title = t.title;
    if (t.rationale.length > match.rationale.length) match.rationale = t.rationale;
    if (t.innovation.length > match.innovation.length) match.innovation = t.innovation;
    if (t.risks.length > match.risks.length) match.risks = t.risks;
    if (t.feasibility.data.length > match.feasibility.data.length) match.feasibility.data = t.feasibility.data;
    if (t.feasibility.method.length > match.feasibility.method.length) match.feasibility.method = t.feasibility.method;
    match.question_ids = Array.from(new Set([...match.question_ids, ...t.question_ids]));
    match.evidence = dedupeEvidence([...match.evidence, ...t.evidence]);
    match.confidence = strongestConfidence([match.confidence, t.confidence]);
    match.confidence_reason = Array.from(new Set([match.confidence_reason, t.confidence_reason].filter(Boolean))).join('；');
  }
  merged.forEach((t, i) => { t.id = 'T' + (i + 1); });
  return merged;
}

export function mergeQuestions(questionLists, gapIds) {
  return mergeQuestionList(questionLists, gapIds);
}

export function mergeTopics(topicLists, questionIds) {
  return mergeTopicList(topicLists, questionIds);
}

/** 合并 Stage 3 的多个批次。 */
export function mergeStage3(taskResults, gapIds) {
  const questions = [];
  const topics = [];
  for (const task of Array.isArray(taskResults) ? taskResults : []) {
    const data = task && (task.data || task);
    if (!data) continue;
    if (Array.isArray(data.questions)) questions.push(data.questions);
    if (Array.isArray(data.topics)) topics.push(data.topics);
  }
  const detailed = mergeQuestionListDetailed(questions, gapIds);
  const validQuestionIds = new Set(detailed.questions.map(q => q.id));
  // 多批 Stage 3 会各自从 Q1 开始，app 已加批次前缀；合并去重后需要把
  // topic.question_ids 从旧 ID 映射到最终 Q ID，不能按原 ID 直接过滤。
  const remappedTopics = topics.map(list => (Array.isArray(list) ? list : []).map(t => {
    const ids = (Array.isArray(t && t.question_ids) ? t.question_ids : [])
      .map(id => detailed.alias.get(String(id)))
      .filter(Boolean)
      .map(q => q.id);
    return { ...t, question_ids: Array.from(new Set(ids)) };
  }));
  const mergedTopics = mergeTopicList(remappedTopics, validQuestionIds);
  return { questions: detailed.questions, topics: mergedTopics };
}

/**
 * 把模型画像与本地 manifest 对账，模型不能改 ID、页数或标题来源。
 */
export function buildManifestPapers(manifest, profiles, inferredTitles = {}) {
  return (Array.isArray(manifest) ? manifest : []).map(m => {
    const id = String(m.paper_id || m.id);
    const profile = profiles instanceof Map ? profiles.get(id) : (profiles && profiles[id]);
    return {
      id,
      file: m.file,
      title_local: m.title_local || m.file || id,
      title_inferred: normText(inferredTitles[id]),
      page_count: Number(m.page_count) || 0,
      char_count: Number(m.char_count) || 0,
      was_truncated: Boolean(m.was_truncated),
      truncated_pages: Array.isArray(m.truncated_pages) ? m.truncated_pages.slice() : [],
      profile: profile || mergeProfileFields([])
    };
  });
}

/** 生成题目/问题的关联数量（用于 UI，不改变核心 ID）。 */
export function buildRelations(gaps, questions, topics) {
  const questionById = new Map((questions || []).map(q => [q.id, q]));
  const gapToQuestions = new Map();
  for (const q of questions || []) {
    for (const gid of q.gap_ids || []) {
      if (!gapToQuestions.has(gid)) gapToQuestions.set(gid, []);
      gapToQuestions.get(gid).push(q.id);
    }
  }
  const questionToTopics = new Map();
  for (const t of topics || []) {
    for (const qid of t.question_ids || []) {
      if (!questionToTopics.has(qid)) questionToTopics.set(qid, []);
      questionToTopics.get(qid).push(t.id);
    }
  }
  const gapToTopics = new Map();
  for (const g of gaps || []) {
    const qids = gapToQuestions.get(g.id) || [];
    const tids = new Set();
    for (const qid of qids) {
      for (const tid of questionToTopics.get(qid) || []) tids.add(tid);
    }
    gapToTopics.set(g.id, Array.from(tids));
  }
  return {
    gapToQuestions,
    gapToTopics,
    questionToTopics,
    questionById
  };
}

export { mergeGapList };
