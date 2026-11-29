import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;
const delay = ms => new Promise(r => setTimeout(r, ms));

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(BASE + '/');
      if (res.ok) {
        const html = await res.text();
        const m = html.match(/name="gapminer-token" content="([^"]+)"/);
        if (m) return m[1];
      }
    } catch (e) { /* retry */ }
    await delay(100);
  }
  throw new Error('server did not start');
}

test('MVP server integration in mock mode', async (t) => {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, MOCK_LLM: '1', PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d.toString(); });
  child.stderr.on('data', d => { stderr += d.toString(); });
  t.after(() => { try { child.kill('SIGKILL'); } catch (e) {} });

  const token = await waitForServer();

  const health = await fetch(BASE + '/api/health', { headers: { 'x-gapminer-token': token } });
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.mock_llm, true);

  const noToken = await fetch(BASE + '/api/health');
  assert.equal(noToken.status, 403);

  const badOrigin = await fetch(BASE + '/api/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gapminer-token': token, origin: 'http://evil.example' },
    body: JSON.stringify({ model: 'deepseek-chat', stage: 'stage1', messages: [{ role: 'user', content: '{}' }] })
  });
  assert.equal(badOrigin.status, 403);

  const quote = '这是一段用于集成测试的连续文本，长度超过二十个字符以便生成可定位的证据引文。';
  const userInput = {
    papers: [{ paper_id: 'P1', title_local: 'test.pdf', pages: [{ page: 1, text: quote }] }],
    corpus_size: 1
  };
  const res = await fetch(BASE + '/api/analyze', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gapminer-token': token },
    body: JSON.stringify({
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      stage: 'stage1',
      messages: [{ role: 'user', content: JSON.stringify(userInput) }],
      max_tokens: 2048,
      response_format: { type: 'json_object' }
    })
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.mock, true);
  const content = JSON.parse(body.content);
  assert.equal(content.papers.length, 1);
  assert.equal(content.papers[0].id, 'P1');

  // 默认零请求日志：不应把文献文本写进 stdout/stderr。
  assert.ok(!stdout.includes(quote), 'stdout must not contain literature text');
  assert.ok(!stderr.includes(quote), 'stderr must not contain literature text');
});
