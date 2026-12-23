// Self-test. Runs a pretend ntfy server and a pretend phone, so no internet is needed.
//   npm test
'use strict';
const http = require('http');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PocketPing, newSecrets } = require('../lib/core');
const claude = require('../lib/claudeSettings');

// ----- pretend ntfy server -----
const streams = {}; // topic -> [res]
const published = []; // every notification sent to a topic
let n = 0;
const fake = http.createServer((req, res) => {
  const parts = req.url.split('?')[0].split('/').filter(Boolean);
  if (req.method === 'GET' && parts[1] === 'json') {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(JSON.stringify({ id: 'o', event: 'open', topic: parts[0] }) + '\n');
    (streams[parts[0]] = streams[parts[0]] || []).push(res);
    return;
  }
  let raw = '';
  req.on('data', (d) => (raw += d));
  req.on('end', () => {
    let topic, message, payload;
    if (parts.length === 0) {
      payload = JSON.parse(raw);
      topic = payload.topic;
      message = payload.message;
    } else {
      topic = parts[0];
      message = raw;
      payload = { topic, message };
    }
    published.push(payload);
    const ev = { id: `m${++n}`, event: 'message', topic, message };
    (streams[topic] || []).forEach((s) => s.write(JSON.stringify(ev) + '\n'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ev));
  });
});

function post(url, body) {
  return new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d));
      res.on('end', () => resolve({ status: res.statusCode, text, json: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The pretend phone: wait for the next notification with buttons, tap button `label`. */
async function tap(label, from) {
  for (let i = 0; i < 200; i++) {
    for (let j = from; j < published.length; j++) {
      const a = (published[j].actions || []).find((x) => x.label === label);
      if (a) {
        await post(a.url, a.body);
        return j + 1;
      }
    }
    await sleep(10);
  }
  throw new Error(`no button "${label}" appeared`);
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}

(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const server = `http://127.0.0.1:${fake.address().port}`;
  const cfg = Object.assign(
    { server, port: 47999, waitSeconds: 1, enabled: true, notifyOnFinish: true, approvals: true, questions: true, linkFallback: false },
    newSecrets()
  );
  const engine = new PocketPing(() => cfg);
  engine.start();
  await sleep(300);
  const hook = claude.hookUrl(cfg.port, cfg.token);
  const mcp = claude.mcpUrl(cfg.port, cfg.token);

  await check('wrong secret is rejected', async () => {
    const r = await post(`http://127.0.0.1:${cfg.port}/pocketping/${'0'.repeat(40)}/hook`, {});
    assert.strictEqual(r.status, 404);
  });

  await check('finish ping is sent', async () => {
    const before = published.length;
    const r = await post(hook, { hook_event_name: 'Stop', cwd: '/x/my-project', last_assistant_message: 'All done.' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.text, '');
    await sleep(100);
    const p = published[before];
    assert.strictEqual(p.topic, cfg.alertTopic);
    assert.ok(p.title.includes('my-project'));
    assert.strictEqual(p.message, 'All done.');
  });

  await check('permission: Approve on phone -> allow', async () => {
    const from = published.length;
    const wait = post(hook, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'npm test' } });
    await tap('Approve', from);
    const r = await wait;
    assert.strictEqual(r.json.hookSpecificOutput.decision.behavior, 'allow');
    assert.ok(published[from].message.includes('npm test'));
  });

  await check('permission: Deny on phone -> deny', async () => {
    const from = published.length;
    const wait = post(hook, { hook_event_name: 'PermissionRequest', tool_name: 'Write', tool_input: { file_path: '/a/b.txt' } });
    await tap('Deny', from);
    const r = await wait;
    assert.strictEqual(r.json.hookSpecificOutput.decision.behavior, 'deny');
  });

  await check('permission: no answer -> empty reply (computer prompt stays)', async () => {
    const r = await post(hook, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.text, '');
  });

  await check('a forged or stale reply is ignored', async () => {
    const from = published.length;
    const wait = post(hook, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
    await sleep(100);
    await post(`${server}/${cfg.replyTopic}`, 'deadbeefdeadbeef:0'); // wrong id
    const id = published[from].actions[0].body.split(':')[0];
    await post(`${server}/${cfg.replyTopic}`, `${id}:7`); // answer that was never offered
    const r = await wait;
    assert.strictEqual(r.text, '');
  });

  await check('question with 4 answers is split and answered', async () => {
    const from = published.length;
    const questions = [
      { question: 'Which colour?', header: 'Colour', multiSelect: false, options: ['Red', 'Green', 'Blue', 'Pink'].map((label) => ({ label })) },
    ];
    const wait = post(hook, { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: { questions } });
    await tap('Pink', from);
    const r = await wait;
    const out = r.json.hookSpecificOutput;
    assert.strictEqual(out.permissionDecision, 'allow');
    assert.deepStrictEqual(out.updatedInput.answers, { 'Which colour?': 'Pink' });
    assert.deepStrictEqual(out.updatedInput.questions, questions);
    assert.strictEqual(published[from].actions.length, 3);
    assert.strictEqual(published[from + 1].actions.length, 1);
  });

  await check('multi-select question is left for the computer', async () => {
    const r = await post(hook, {
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Pick some', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }] },
    });
    assert.strictEqual(r.text, '');
  });

  await check('turned OFF -> nothing is sent', async () => {
    cfg.enabled = false;
    const before = published.length;
    const r = await post(hook, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
    assert.strictEqual(r.text, '');
    assert.strictEqual(published.length, before);
    cfg.enabled = true;
  });

  await check('link fallback adds links', async () => {
    cfg.linkFallback = true;
    const from = published.length;
    const wait = post(hook, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } });
    await tap('Approve', from);
    await wait;
    assert.ok(published[from].message.includes(`/${cfg.replyTopic}/publish?message=`));
    cfg.linkFallback = false;
  });

  await check('MCP: initialize, list, notify, ask', async () => {
    let r = await post(mcp, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.strictEqual(r.json.result.protocolVersion, '2025-06-18');
    r = await post(mcp, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.strictEqual(r.status, 202);
    r = await post(mcp, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepStrictEqual(r.json.result.tools.map((t) => t.name), ['notify_phone', 'ask_phone']);
    r = await post(mcp, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'notify_phone', arguments: { message: 'hi' } } });
    assert.strictEqual(r.json.result.content[0].text, 'Sent to the phone.');
    const from = published.length;
    const wait = post(mcp, {
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'ask_phone', arguments: { question: 'Deploy?', options: ['Yes', 'No'] } },
    });
    await tap('No', from);
    r = await wait;
    assert.strictEqual(r.json.result.content[0].text, 'The user chose: No');
  });

  await check('Claude settings: install keeps other hooks, remove cleans up', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-'));
    const file = path.join(dir, 'settings.json');
    const mine = { model: 'x', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } };
    fs.writeFileSync(file, JSON.stringify(mine));
    claude.install(cfg.port, cfg.token, 300, file);
    claude.install(cfg.port, cfg.token, 300, file); // twice must not duplicate
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(s.hooks.Stop.length, 2);
    assert.strictEqual(s.hooks.PermissionRequest.length, 1);
    assert.strictEqual(s.hooks.PreToolUse[0].matcher, 'AskUserQuestion');
    assert.strictEqual(s.hooks.PermissionRequest[0].hooks[0].timeout, 320);
    assert.ok(claude.isInstalled(cfg.port, cfg.token, file));
    claude.remove(file);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), mine);
    fs.writeFileSync(file, '{ broken');
    assert.throws(() => claude.install(cfg.port, cfg.token, 300, file));
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ broken'); // untouched
  });

  engine.stop();
  fake.closeAllConnections();
  fake.close();
  console.log(`\nAll ${passed} checks passed.`);
})().catch((err) => {
  console.error('\nFAILED:', err);
  process.exit(1);
});
