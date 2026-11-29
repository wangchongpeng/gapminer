import test from 'node:test';
import assert from 'node:assert/strict';

import {
  locateQuote, verifyEvidence, verifyResult,
  EVIDENCE_STATUS, MIN_QUOTE_CHARS
} from '../public/lib/verify.js';
import { extractJson, validateFinal } from '../public/lib/schema.js';
import { mergeGaps } from '../public/lib/merge.js';
import { buildExportJson, buildExportMarkdown, exportFilename } from '../public/lib/export.js';

const P1_1 = '本研究的核心问题是跨模态对齐模块对冷启动推荐的真实贡献尚不清楚。';
const P1_2 = '多数工作没有报告对齐模块的独立消融结果，难以判断其真实贡献。';
const P1_3 = '评价指标仍以精度为主，覆盖率与多样性较少被同时报告。';
const P2_1 = '实验数据来自英文电商平台，用户评论与商品描述均为英文。';
const P2_2 = '跨域推荐中的负迁移风险在冷启动条件下仍缺少系统研究。';

const manifest = [
  { paper_id: 'P1', file: 'p1.pdf', title_local: 'P1', page_count: 3, char_count: 1200 },
  { paper_id: 'P2', file: 'p2.pdf', title_local: 'P2', page_count: 2, char_count: 800 }
];

const pages = {
  P1: [
    { page: 1, text: P1_1 },
    { page: 2, text: P1_2 },
    { page: 3, text: P1_3 }
  ],
  P2: [
    { page: 1, text: P2_1 },
    { page: 2, text: P2_2 }
  ]
};

function ev(paperId, page, quote) {
  return { paper_id: paperId, page, quote };
}

function profile(paperId, page1, page2, page3) {
  return {
    research_problem: { value: '研究问题', basis: 'quote', evidence: [ev(paperId, page1, pages[paperId][page1 - 1].text)] },
    method: { value: '研究方法', basis: 'inference', evidence: [] },
    data: { value: '未提及', basis: 'not_mentioned', evidence: [] },
    findings: { value: ['主要发现'], basis: 'quote', evidence: [ev(paperId, page2, pages[paperId][page2 - 1].text)] },
    limitations: { value: ['局限'], basis: 'quote', evidence: [ev(paperId, page3, pages[paperId][page3 - 1].text)] }
  };
}

function baseResult() {
  return {
    meta: {
      schema_version: '2.0',
      app_version: '0.1.0',
      prompt_version: 'p1',
      analysis_mode: 'map_reduce',
      paper_count: 2,
      language: 'zh',
      truncated: false
    },
    papers: [
      { id: 'P1', file: 'p1.pdf', title_local: 'P1', page_count: 3, char_count: 1200, profile: profile('P1', 1, 2, 3) },
      { id: 'P2', file: 'p2.pdf', title_local: 'P2', page_count: 2, char_count: 800, profile: profile('P2', 1, 1, 2) }
    ],
    gaps: [
      {
        id: 'G1', type: 'method', scope: 'within_corpus', corpus_size: 2,
        statement: '跨模态对齐模块缺少独立消融', why_gap: '本批文献未报告独立消融。',
        confidence: 'high', confidence_reason: '两篇文献均指向该缺失。',
        evidence: [ev('P1', 2, P1_2), ev('P2', 1, P2_1)]
      },
      {
        id: 'G2', type: 'contradiction', scope: 'within_corpus', corpus_size: 2,
        statement: '两篇文献对迁移效果结论不一致', why_gap: '一篇强调收益，一篇强调负迁移风险。',
        confidence: 'medium', confidence_reason: '结论方向不一致。',
        evidence: [ev('P1', 1, P1_1), ev('P2', 2, P2_2)]
      }
    ],
    questions: [
      {
        id: 'Q1', gap_ids: ['G1'],
        question: '对齐模块的独立贡献有多大？', hypothesis: '贡献主要来自语义一致性。',
        confidence: 'medium', confidence_reason: '证据支持但缺少对照。',
        evidence: [ev('P1', 2, P1_2)]
      }
    ],
    topics: [
      {
        id: 'T1', title: '对齐消融与跨场景评估',
        question_ids: ['Q1'], rationale: '把缺口转成可检验问题。',
        innovation: '相对本批文献，首次做对齐消融。',
        feasibility: { data: '公开数据', method: '消融实验' },
        risks: '数据规模有限。',
        confidence: 'medium', confidence_reason: '路径清晰但需预实验。',
        evidence: [ev('P1', 2, P1_2)]
      }
    ]
  };
}

test('validateFinal accepts a complete Schema v2 result', () => {
  assert.deepEqual(validateFinal(baseResult(), manifest), []);
});

test('validateFinal rejects short evidence quotes', () => {
  const bad = baseResult();
  bad.gaps[0].evidence[0].quote = '太短';
  const errors = validateFinal(bad, manifest);
  assert.ok(errors.some(e => e.includes(`少于 ${MIN_QUOTE_CHARS}`)), errors.join('\n'));
});

test('validateFinal rejects contradiction with only one paper', () => {
  const bad = baseResult();
  bad.gaps[1].evidence = [ev('P1', 1, P1_1)];
  const errors = validateFinal(bad, manifest);
  assert.ok(errors.some(e => e.includes('至少 2 篇不同文献')), errors.join('\n'));
});

test('validateFinal rejects a missing manifest paper', () => {
  const bad = baseResult();
  bad.papers = bad.papers.filter(p => p.id !== 'P2');
  const errors = validateFinal(bad, manifest);
  assert.ok(errors.some(e => e.includes('缺少 manifest 文献：P2')), errors.join('\n'));
});

test('extractJson handles plain, fenced, and prefixed JSON', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(extractJson('模型输出如下：{"a":3} 完毕'), { a: 3 });
  assert.throws(() => extractJson('没有 JSON'), /未找到可解析/);
});

test('locateQuote locates exact text', () => {
  const r = locateQuote(P1_2, P1_2);
  assert.equal(r.status, EVIDENCE_STATUS.LOCATED);
  assert.equal(r.match_count, 1);
});

test('locateQuote tolerates whitespace/newline differences', () => {
  const page = P1_2.replace('多数工作', '多数\n工作');
  const r = locateQuote(page, P1_2);
  assert.equal(r.status, EVIDENCE_STATUS.LOCATED);
});

test('locateQuote restores line-end hyphenation', () => {
  const page = 'multi-\nmodal learning improves cold-start recommendation significantly.';
  const quote = 'multimodal learning improves cold-start recommendation significantly.';
  const r = locateQuote(page, quote);
  assert.equal(r.status, EVIDENCE_STATUS.LOCATED);
});

test('locateQuote rejects a fabricated quote', () => {
  const r = locateQuote(P1_2, '这是一条完全不存在的引文内容，长度也足够二十个字符。');
  assert.equal(r.status, EVIDENCE_STATUS.NOT_FOUND);
});

test('locateQuote marks too-short quotes', () => {
  const r = locateQuote(P1_2, '太短');
  assert.equal(r.status, EVIDENCE_STATUS.TOO_SHORT);
});

test('verifyEvidence locates a quote that spans two pages', () => {
  const a = '前半部分：跨模态对齐模块的独立消融结果仍然缺失，';
  const b = '后半部分：因此无法判断其真实贡献。';
  const paper = { id: 'P1', pages: [{ page: 1, text: a }, { page: 2, text: b }] };
  const r = verifyEvidence({ paper_id: 'P1', page: 1, page_end: 2, quote: a + b }, paper);
  assert.equal(r.status, EVIDENCE_STATUS.CROSS_PAGE);
  assert.equal(r.page, 1);
  assert.equal(r.page_end, 2);
});

test('verifyEvidence marks evidence on an unsent page as not grounded', () => {
  const paper = {
    id: 'P2',
    pages: [{ page: 1, text: P2_1 }, { page: 2, text: P2_2 }],
    sent_ranges: [{ page_start: 1, page_end: 1 }]
  };
  const r = verifyEvidence({ paper_id: 'P2', page: 2, quote: P2_2 }, paper);
  assert.equal(r.status, EVIDENCE_STATUS.NOT_GROUNDED);
});

test('verifyEvidence marks truncated pages as not grounded', () => {
  const paper = {
    id: 'P2',
    pages: [{ page: 1, text: P2_1 }, { page: 2, text: P2_2 }],
    truncated_pages: [2]
  };
  const r = verifyEvidence({ paper_id: 'P2', page: 2, quote: P2_2 }, paper);
  assert.equal(r.status, EVIDENCE_STATUS.NOT_GROUNDED);
});

test('verifyResult annotates evidence and computes stats', () => {
  const paper = { id: 'P1', pages: [{ page: 1, text: P1_2 }] };
  const out = verifyResult({
    papers: [paper],
    gaps: [{ id: 'G1', evidence: [ev('P1', 1, P1_2)] }],
    questions: [],
    topics: []
  }, [paper]);
  assert.equal(out.stats.total, 1);
  assert.equal(out.stats.located, 1);
  assert.equal(out.stats.rate, 100);
  assert.equal(out.result.gaps[0].evidence[0].status, EVIDENCE_STATUS.LOCATED);
});

test('mergeGaps deduplicates overlapping gaps and unions evidence', () => {
  const g1 = baseResult().gaps[0];
  const g2 = JSON.parse(JSON.stringify(g1));
  g2.id = 'G9';
  g2.evidence = [g1.evidence[1]];
  const merged = mergeGaps([[g1], [g2]], { corpusSize: 2 });
  assert.equal(merged.length, 1);
  assert.ok(merged[0].evidence.length >= 2);
});

test('export JSON contains schema metadata and sanitizes base URL', () => {
  const data = buildExportJson(baseResult(), {
    model: 'deepseek-chat',
    baseUrl: 'https://api.deepseek.com/v1?secret=abc'
  });
  assert.equal(data.schema_version, '2.0');
  assert.equal(data.model, 'deepseek-chat');
  assert.ok(!JSON.stringify(data).includes('secret=abc'));
});

test('export Markdown escapes HTML from model output', () => {
  const result = baseResult();
  result.gaps[0].statement = '<script>alert(1)</script>';
  const md = buildExportMarkdown(result, { model: 'deepseek-chat' });
  assert.ok(md.includes('研隙 GapMiner'));
  assert.ok(md.includes('&lt;script&gt;'));
  assert.ok(!md.includes('<script>'));
});

test('exportFilename includes timestamp and extension', () => {
  const name = exportFilename(baseResult(), 'md', new Date('2026-11-29T14:05:06'));
  assert.match(name, /^gapminer_\d{8}_\d{6}_.*\.md$/);
});
