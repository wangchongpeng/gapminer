/**
 * 证据定位引擎（前端纯函数，可在浏览器/Node 测试中复用）
 *
 * 契约：
 * - 使用完整页文本定位，模型只看到发送副本；
 * - NFKC、英文小写、弯引号/破折号统一、软连字符移除、行末断词还原、
 *   空白折叠、中文去空白；
 * - 建立「归一化字符 -> 原文字符」映射，返回原文高亮区间；
 * - 状态：located / located_cross_page / not_found / too_short /
 *   not_in_sent_text / not_grounded；
 * - 「可定位」不等于「支持结论」。
 */

export const EVIDENCE_STATUS = Object.freeze({
  LOCATED: 'located',
  CROSS_PAGE: 'located_cross_page',
  NOT_FOUND: 'not_found',
  TOO_SHORT: 'too_short',
  NOT_IN_SENT_TEXT: 'not_in_sent_text',
  NOT_GROUNDED: 'not_grounded'
});

export const MIN_QUOTE_CHARS = 20;
export const MAX_QUOTE_CHARS = 500;
export const LOCATED_STATUSES = Object.freeze([
  EVIDENCE_STATUS.LOCATED,
  EVIDENCE_STATUS.CROSS_PAGE
]);

const CJK_RE = /[⺀-⿿぀-ヿ㐀-䶿一-鿿豈-﫿]/u;
const ALNUM_RE = /[\p{L}\p{N}]/u;

export function isLocatedStatus(status) {
  return status === EVIDENCE_STATUS.LOCATED || status === EVIDENCE_STATUS.CROSS_PAGE;
}

export function statusLabel(status) {
  switch (status) {
    case EVIDENCE_STATUS.LOCATED:
      return '引文可定位';
    case EVIDENCE_STATUS.CROSS_PAGE:
      return '引文跨页可定位';
    case EVIDENCE_STATUS.TOO_SHORT:
      return '引文过短，未计入定位';
    case EVIDENCE_STATUS.NOT_IN_SENT_TEXT:
      return '页码不存在或该页未提供';
    case EVIDENCE_STATUS.NOT_GROUNDED:
      return '引文落在未发送区间';
    case EVIDENCE_STATUS.NOT_FOUND:
    default:
      return '未在原文定位';
  }
}

function normalizePunctuationChar(ch) {
  switch (ch) {
    case '­': // soft hyphen
      return '';
    case '‘':
    case '’':
    case '‚':
    case '‛':
    case '′':
      return "'";
    case '“':
    case '”':
    case '„':
    case '‟':
    case '″':
      return '"';
    case '‐':
    case '‑':
    case '‒':
    case '–':
    case '—':
    case '―':
    case '−':
      return '-';
    default:
      return ch;
  }
}

/**
 * 归一化并保留映射。
 * 返回 { text, starts, ends, original }：
 * - starts[i]/ends[i] 是归一化第 i 个字符对应的原文 UTF-16 区间。
 */
export function normalizeWithMapping(input) {
  const original = String(input == null ? '' : input);
  const entries = [];
  let pendingSpace = null;
  let lastWasHyphen = false;

  for (let i = 0; i < original.length;) {
    const cp = original.codePointAt(i);
    const rawChar = String.fromCodePoint(cp);
    const rawLen = rawChar.length;
    let normalized = rawChar.normalize('NFKC');
    normalized = Array.from(normalized).map(normalizePunctuationChar).join('');
    normalized = normalized.toLowerCase();

    if (rawChar === '­' || normalized === '') {
      i += rawLen;
      continue;
    }

    if (/^\s+$/u.test(normalized)) {
      if (!pendingSpace) pendingSpace = { start: i, end: i + rawLen, newline: /[\n\r\u2028\u2029]/u.test(rawChar) };
      else {
        pendingSpace.end = i + rawLen;
        pendingSpace.newline = pendingSpace.newline || /[\n\r\u2028\u2029]/u.test(rawChar);
      }
      i += rawLen;
      continue;
    }

    // 行末断词：连字符 + 换行 + 后续字母/数字 => 去掉连字符和空白。
    let suppressSpace = false;
    if (pendingSpace) {
      if (lastWasHyphen && pendingSpace.newline && ALNUM_RE.test(normalized)) {
        const last = entries[entries.length - 1];
        if (last && last.ch === '-') {
          entries.pop();
          suppressSpace = true;
          lastWasHyphen = false;
        }
      }
      if (!suppressSpace && entries.length > 0) {
        const prev = entries[entries.length - 1];
        if (prev.ch !== ' ') {
          entries.push({ ch: ' ', start: pendingSpace.start, end: pendingSpace.end });
        }
      }
      pendingSpace = null;
    }

    for (const outChar of Array.from(normalized)) {
      entries.push({ ch: outChar, start: i, end: i + rawLen });
    }
    lastWasHyphen = normalized.endsWith('-');
    i += rawLen;
  }

  // 去掉首尾空白。
  while (entries.length && entries[0].ch === ' ') entries.shift();
  while (entries.length && entries[entries.length - 1].ch === ' ') entries.pop();

  // 中文相邻空白去除（保留英文单词之间的单空格）。
  const filtered = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.ch === ' ') {
      let p = i - 1;
      while (p >= 0 && entries[p].ch === ' ') p--;
      let n = i + 1;
      while (n < entries.length && entries[n].ch === ' ') n++;
      const prevCh = p >= 0 ? entries[p].ch : '';
      const nextCh = n < entries.length ? entries[n].ch : '';
      if (CJK_RE.test(prevCh) || CJK_RE.test(nextCh)) continue;
    }
    filtered.push(e);
  }

  return {
    text: filtered.map(e => e.ch).join(''),
    starts: filtered.map(e => e.start),
    ends: filtered.map(e => e.end),
    original
  };
}

export function normalizeText(input) {
  return normalizeWithMapping(input).text;
}

export function normalizeQuote(input) {
  return normalizeText(String(input == null ? '' : input).trim());
}

function findAllOccurrences(haystack, needle) {
  const matches = [];
  if (!needle) return matches;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    matches.push(at);
    from = at + Math.max(1, needle.length);
  }
  return matches;
}

function pageTextOf(page) {
  if (!page) return '';
  if (typeof page.text === 'string') return page.text;
  if (typeof page.content === 'string') return page.content;
  return '';
}

function pageNumberOf(page) {
  if (!page) return NaN;
  const n = Number(page.page != null ? page.page : page.page_number);
  return Number.isInteger(n) ? n : NaN;
}

function toPageList(paper) {
  const pages = Array.isArray(paper && paper.pages) ? paper.pages : [];
  return pages
    .map(p => ({ page: pageNumberOf(p), text: pageTextOf(p) }))
    .filter(p => Number.isInteger(p.page))
    .sort((a, b) => a.page - b.page);
}

function sentRangeList(paper) {
  if (!paper) return [];
  const ranges = paper.sent_ranges || paper.sentRanges || paper.sent_page_ranges || [];
  if (!Array.isArray(ranges)) return [];
  return ranges
    .map(r => {
      if (Array.isArray(r)) return [Number(r[0]), Number(r[1] === undefined ? r[0] : r[1])];
      return [Number(r.page_start), Number(r.page_end == null ? r.page_start : r.page_end)];
    })
    .filter(([a, b]) => Number.isInteger(a) && Number.isInteger(b) && a >= 1 && b >= a);
}

function isPageInRanges(page, ranges) {
  if (!ranges.length) return true;
  return ranges.some(([a, b]) => page >= a && page <= b);
}

function unsentReason(paper, page, pageMap, ranges) {
  if (!pageMap.has(page)) return EVIDENCE_STATUS.NOT_IN_SENT_TEXT;
  const truncated = new Set(
    (Array.isArray(paper && paper.truncated_pages) ? paper.truncated_pages : []).map(Number)
  );
  if (truncated.has(page)) return EVIDENCE_STATUS.NOT_GROUNDED;
  if (Array.isArray(paper && paper.sent_pages) && paper.sent_pages.length) {
    const sent = new Set(paper.sent_pages.map(Number));
    if (!sent.has(page)) return EVIDENCE_STATUS.NOT_GROUNDED;
  }
  if (Array.isArray(paper && paper.sent_ranges) && paper.sent_ranges.length && !isPageInRanges(page, ranges)) {
    return EVIDENCE_STATUS.NOT_GROUNDED;
  }
  if (Array.isArray(paper && paper.sentRanges) && paper.sentRanges.length && !isPageInRanges(page, ranges)) {
    return EVIDENCE_STATUS.NOT_GROUNDED;
  }
  return null;
}

function spanFor(norm, index, length) {
  if (!norm || !norm.starts.length || !length) return null;
  const last = Math.min(norm.starts.length - 1, index + length - 1);
  return {
    start: norm.starts[index],
    end: norm.ends[last]
  };
}

function samePageMatches(page, normPage, normQuote) {
  return findAllOccurrences(normPage.text, normQuote).map(at => {
    const span = spanFor(normPage, at, normQuote.length);
    return {
      page,
      page_end: page,
      page_spans: span ? [{ page, start: span.start, end: span.end }] : []
    };
  });
}

function groupSpansFromRange(pageNorms, index, length) {
  // pageNorms: [{page, norm, offset}]，offset 为拼接文本中的起点。
  const spans = [];
  let current = null;
  for (let pos = index; pos < index + length; pos++) {
    const holder = pageNorms.find(p => pos >= p.offset && pos < p.offset + p.norm.text.length);
    if (!holder) continue; // 页间分隔符
    const local = pos - holder.offset;
    const span = spanFor(holder.norm, local, 1);
    if (!span) continue;
    if (current && current.page === holder.page) {
      current.end = span.end;
    } else {
      if (current) spans.push(current);
      current = { page: holder.page, start: span.start, end: span.end };
    }
  }
  if (current) spans.push(current);
  return spans;
}

function crossPageMatches(pageNorms, normQuote) {
  const matches = [];
  for (const separator of ['', ' ']) {
    let combined = '';
    const offsets = [];
    for (const item of pageNorms) {
      offsets.push({ ...item, offset: combined.length });
      combined += item.norm.text;
      if (separator && item !== pageNorms[pageNorms.length - 1]) combined += separator;
    }
    const withOffsets = offsets;
    const occurrences = findAllOccurrences(combined, normQuote);
    for (const at of occurrences) {
      const spans = groupSpansFromRange(withOffsets, at, normQuote.length);
      const distinctPages = Array.from(new Set(spans.map(s => s.page)));
      if (distinctPages.length < 2) continue;
      matches.push({
        page: distinctPages[0],
        page_end: distinctPages[distinctPages.length - 1],
        page_spans: spans
      });
    }
    if (matches.length) break;
  }
  const seen = new Set();
  return matches.filter(m => {
    const key = m.page_spans.map(s => `${s.page}:${s.start}:${s.end}`).join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function emptyResult(status, extra = {}) {
  return {
    status,
    quoted: '',
    matches: [],
    match_count: 0,
    page_end: null,
    ...extra
  };
}

/**
 * 定位一条证据。
 * @param {object} evidence {paper_id,page,page_end?,quote}
 * @param {object} paper {id,pages:[{page,text}],sent_ranges?,truncated_pages?,sent_pages?}
 * @param {object} options
 * @returns {{status:string,matches:Array,match_count:number,page_end:number|null}}
 */
export function verifyEvidence(evidence, paper, options = {}) {
  const ev = evidence || {};
  const paperId = ev.paper_id || ev.paperId;
  const quote = String(ev.quote == null ? '' : ev.quote);
  const normalizedQuote = normalizeQuote(quote);

  if (!paper || (paperId && paper.id && String(paperId) !== String(paper.id))) {
    return emptyResult(EVIDENCE_STATUS.NOT_IN_SENT_TEXT, { reason: 'paper_not_found' });
  }

  if (!normalizedQuote || Array.from(normalizedQuote).length < MIN_QUOTE_CHARS) {
    return emptyResult(EVIDENCE_STATUS.TOO_SHORT);
  }

  const pages = toPageList(paper);
  const pageMap = new Map(pages.map(p => [p.page, p]));
  const page = Number(ev.page);
  const requestedEnd = Number(ev.page_end == null ? (ev.pageEnd == null ? NaN : ev.pageEnd) : ev.page_end);
  if (!Number.isInteger(page) || !pageMap.has(page)) {
    return emptyResult(EVIDENCE_STATUS.NOT_IN_SENT_TEXT, { page_end: Number.isInteger(requestedEnd) ? requestedEnd : null });
  }

  const ranges = sentRangeList(paper);
  const pageUnsent = unsentReason(paper, page, pageMap, ranges);
  if (pageUnsent) {
    return emptyResult(pageUnsent, {
      page,
      page_end: Number.isInteger(requestedEnd) ? requestedEnd : null
    });
  }

  const normalizedPages = new Map();
  const getNorm = p => {
    if (!normalizedPages.has(p)) normalizedPages.set(p, normalizeWithMapping(pageTextOf(p)));
    return normalizedPages.get(p);
  };

  const normPage = getNorm(pageMap.get(page));
  const sameMatches = samePageMatches(page, normPage, normalizedQuote);
  if (sameMatches.length) {
    return {
      status: EVIDENCE_STATUS.LOCATED,
      quoted: quote,
      matches: sameMatches,
      match_count: sameMatches.length,
      page,
      page_end: page
    };
  }

  // 跨页：优先使用模型给出的 page_end；否则尝试 page + 1。
  let endPage = Number.isInteger(requestedEnd) && requestedEnd >= page ? requestedEnd : page + 1;
  const maxEnd = Math.max(...pages.map(p => p.page));
  if (endPage > maxEnd) endPage = maxEnd;
  const rangePages = [];
  for (let p = page; p <= endPage; p++) {
    if (pageMap.has(p)) rangePages.push(p);
  }

  // 若指定区间内有页未发送，先给出更精确的未发送状态。
  if (rangePages.length > 1) {
    for (const p of rangePages) {
      const reason = unsentReason(paper, p, pageMap, ranges);
      if (reason) {
        return emptyResult(reason, { page, page_end: endPage });
      }
    }
    const pageNorms = rangePages.map(p => ({ page: p, norm: getNorm(pageMap.get(p)) }));
    const crossMatches = crossPageMatches(pageNorms, normalizedQuote);
    if (crossMatches.length) {
      return {
        status: EVIDENCE_STATUS.CROSS_PAGE,
        quoted: quote,
        matches: crossMatches,
        match_count: crossMatches.length,
        page: crossMatches[0].page,
        page_end: crossMatches[0].page_end
      };
    }
  }

  // 即使给出了更大的 page_end，也尝试原始页与下一页，包容模型的页码误差。
  if (!Number.isInteger(requestedEnd) && page + 1 <= maxEnd && pageMap.has(page + 1)) {
    const reason = unsentReason(paper, page + 1, pageMap, ranges);
    if (!reason) {
      const two = [page, page + 1].map(p => ({ page: p, norm: getNorm(pageMap.get(p)) }));
      const crossMatches = crossPageMatches(two, normalizedQuote);
      if (crossMatches.length) {
        return {
          status: EVIDENCE_STATUS.CROSS_PAGE,
          quoted: quote,
          matches: crossMatches,
          match_count: crossMatches.length,
          page: crossMatches[0].page,
          page_end: crossMatches[0].page_end
        };
      }
    }
  }

  return emptyResult(EVIDENCE_STATUS.NOT_FOUND, {
    page,
    page_end: Number.isInteger(requestedEnd) ? requestedEnd : null
  });
}

/** 页面级简易定位（便于单元测试/调试）。 */
export function locateQuote(pageText, quote) {
  const fakePaper = {
    id: 'P1',
    pages: [{ page: 1, text: String(pageText == null ? '' : pageText) }]
  };
  const result = verifyEvidence({ paper_id: 'P1', page: 1, quote }, fakePaper, { defaultSent: true });
  return result;
}

function evidenceKey(ev) {
  return [
    ev.paper_id || ev.paperId || '',
    Number(ev.page),
    Number(ev.page_end == null ? (ev.pageEnd == null ? '' : ev.pageEnd) : ev.page_end),
    normalizeQuote(ev.quote)
  ].join('|');
}

function annotateEvidence(ev, paper, eidCounter) {
  const result = verifyEvidence(ev, paper);
  const out = {
    ...ev,
    paper_id: ev.paper_id || ev.paperId,
    page: Number(ev.page),
    quote: String(ev.quote == null ? '' : ev.quote),
    status: result.status,
    matches: result.matches,
    match_count: result.match_count,
    located: isLocatedStatus(result.status),
    eid: 'E' + eidCounter
  };
  if (result.page_end != null && (out.page_end == null || !Number.isInteger(Number(out.page_end)))) {
    out.page_end = result.page_end;
  } else if (out.page_end == null) {
    out.page_end = null;
  }
  return out;
}

/**
 * 给完整结果标注证据状态并汇总唯一证据。
 * 不修改输入。返回 {result, stats, evidenceById}。
 */
export function verifyResult(inputResult, papers, options = {}) {
  const result = JSON.parse(JSON.stringify(inputResult == null ? {} : inputResult));
  const paperList = Array.isArray(papers) ? papers : [];
  const paperMap = new Map(paperList.map(p => [String(p.id || p.paper_id), p]));
  const evidenceMap = new Map();
  const unique = new Map();
  const stats = {
    total: 0,
    located: 0,
    located_cross_page: 0,
    located_direct: 0,
    not_found: 0,
    too_short: 0,
    not_in_sent_text: 0,
    not_grounded: 0,
    rate: 0
  };
  let eidCounter = 0;

  const visit = arr => {
    if (!Array.isArray(arr)) return [];
    return arr.map(ev => {
      const pid = ev && (ev.paper_id || ev.paperId);
      const paper = paperMap.get(String(pid));
      const annotated = annotateEvidence(ev, paper, ++eidCounter);
      evidenceMap.set(annotated.eid, { ...annotated, refs: [] });
      const key = evidenceKey(annotated);
      if (!unique.has(key)) {
        unique.set(key, annotated.eid);
        stats.total++;
        if (annotated.status === EVIDENCE_STATUS.LOCATED) stats.located_direct++;
        else if (annotated.status === EVIDENCE_STATUS.CROSS_PAGE) stats.located_cross_page++;
        else if (Object.prototype.hasOwnProperty.call(stats, annotated.status)) stats[annotated.status]++;
        else stats.not_found++;
      }
      const mapEv = evidenceMap.get(annotated.eid);
      mapEv.refs.push(key);
      return annotated;
    });
  };

  (result.papers || []).forEach(p => {
    const profile = p && p.profile ? p.profile : {};
    Object.keys(profile).forEach(k => {
      if (profile[k] && Array.isArray(profile[k].evidence)) {
        profile[k].evidence = visit(profile[k].evidence);
      }
    });
  });
  (result.gaps || []).forEach(g => { g.evidence = visit(g.evidence); });
  (result.questions || []).forEach(q => { q.evidence = visit(q.evidence); });
  (result.topics || []).forEach(t => { t.evidence = visit(t.evidence); });

  stats.located = stats.located_direct + stats.located_cross_page;
  stats.rate = stats.total ? Math.round((stats.located / stats.total) * 100) : 0;
  stats.notLocated = stats.total - stats.located;
  stats.not_located = stats.notLocated;

  result.verification = stats;
  result.evidenceMap = Object.fromEntries(evidenceMap);
  return { result, stats, evidenceById: result.evidenceMap };
}

/** 汇总任意证据数组（不改变状态）。 */
export function summarizeEvidence(evidenceList) {
  const stats = {
    total: 0,
    located: 0,
    located_cross_page: 0,
    located_direct: 0,
    not_found: 0,
    too_short: 0,
    not_in_sent_text: 0,
    not_grounded: 0,
    rate: 0
  };
  const seen = new Set();
  for (const ev of evidenceList || []) {
    const key = evidenceKey(ev);
    if (seen.has(key)) continue;
    seen.add(key);
    stats.total++;
    if (isLocatedStatus(ev.status)) {
      stats.located++;
      if (ev.status === EVIDENCE_STATUS.CROSS_PAGE) stats.located_cross_page++;
      else stats.located_direct++;
    } else if (Object.prototype.hasOwnProperty.call(stats, ev.status)) {
      stats[ev.status]++;
    } else {
      stats.not_found++;
    }
  }
  stats.rate = stats.total ? Math.round((stats.located / stats.total) * 100) : 0;
  stats.notLocated = stats.total - stats.located;
  stats.not_located = stats.notLocated;
  return stats;
}

/** 从结果中取出全部证据（保留引用路径），便于调试/导出。 */
export function collectEvidence(result) {
  const out = [];
  (result && result.papers || []).forEach(p => {
    const profile = p.profile || {};
    Object.keys(profile).forEach(k => {
      (profile[k] && profile[k].evidence || []).forEach(ev => out.push({ owner_type: 'paper', owner_id: p.id, field: k, ...ev }));
    });
  });
  (result && result.gaps || []).forEach(g => (g.evidence || []).forEach(ev => out.push({ owner_type: 'gap', owner_id: g.id, ...ev })));
  (result && result.questions || []).forEach(q => (q.evidence || []).forEach(ev => out.push({ owner_type: 'question', owner_id: q.id, ...ev })));
  (result && result.topics || []).forEach(t => (t.evidence || []).forEach(ev => out.push({ owner_type: 'topic', owner_id: t.id, ...ev })));
  return out;
}
