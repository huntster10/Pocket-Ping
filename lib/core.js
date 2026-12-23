// The engine of Pocket Ping. It does not depend on VS Code, so it can be tested alone.
//
// How it works:
//   1. It runs a small web server that only this computer can reach (127.0.0.1).
//   2. AI agents call that server (Claude Code "hooks", or any agent through MCP).
//   3. It sends a notification to your phone through ntfy, with answer buttons.
//   4. Tapping a button posts a short code to a private "reply" topic on ntfy.
//   5. It is listening on that reply topic, and hands the answer back to the agent.
'use strict';
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const ntfy = require('./ntfy');

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no look-alikes such as 0/o or 1/l

function randomWord(len) {
  const bytes = crypto.randomBytes(len);
  let s = '';
  for (let i = 0; i < len; i++) s += ALPHABET[bytes[i] % ALPHABET.length];
  return s;
}

/** Make a fresh set of secrets. The alert topic is the one typed into the phone. */
function newSecrets() {
  return {
    alertTopic: `pp-${randomWord(5)}-${randomWord(5)}-${randomWord(5)}`,
    replyTopic: `ppr-${crypto.randomBytes(20).toString('hex')}`,
    token: crypto.randomBytes(20).toString('hex'),
  };
}

function clip(text, max) {
  text = String(text == null ? '' : text);
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function projectName(cwd) {
  return cwd ? path.basename(String(cwd)) : '';
}

/** A short, human description of what the agent wants to do. */
function describeTool(name, input) {
  input = input || {};
  if (name === 'Bash' || name === 'PowerShell') return `Run command:\n${clip(input.command, 600)}`;
  if (input.file_path) return `${name}: ${input.file_path}`;
  if (input.url) return `${name}: ${input.url}`;
  if (name === 'ExitPlanMode') return `Approve this plan?\n${clip(input.plan, 600)}`;
  let json = '';
  try {
    json = JSON.stringify(input);
  } catch (_) {
    /* ignore */
  }
  return `${name}${json && json !== '{}' ? `: ${clip(json, 400)}` : ''}`;
}

class PocketPing {
  /**
   * getConfig() must return:
   * { server, alertTopic, replyTopic, token, port, waitSeconds, enabled,
   *   notifyOnFinish, approvals, questions, linkFallback }
   */
  constructor(getConfig, log) {
    this.getConfig = getConfig;
    this.log = log || (() => {});
    this.pending = new Map(); // id -> { count, resolve }
    this.server = null;
    this.sub = null;
    this.subKey = '';
    this.retryTimer = null;
    this.listening = false;
    this.onStatus = () => {};
  }

  // ---------- start / stop ----------

  start() {
    this._listen();
    this._subscribe();
  }

  stop() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.server) this.server.close();
    this.server = null;
    this.listening = false;
    if (this.sub) this.sub.stop();
    this.sub = null;
    this.subKey = '';
    for (const p of this.pending.values()) p.resolve(null);
    this.pending.clear();
  }

  /** Call after settings change. */
  refresh() {
    const cfg = this.getConfig();
    if (this.server && this.boundPort !== cfg.port) {
      this.server.close();
      this.server = null;
      this.listening = false;
    }
    if (!this.server) this._listen();
    this._subscribe();
  }

  _listen() {
    const cfg = this.getConfig();
    if (this.server || !cfg.token) return;
    const server = http.createServer((req, res) => this._handle(req, res));
    server.on('error', (err) => {
      this.server = null;
      this.listening = false;
      // Another VS Code window is probably already serving. Try again later in
      // case that window closes, so one window is always in charge.
      this.log(`Local server not started (${err.code || err.message}); will retry.`);
      this.onStatus();
      if (!this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this._listen();
        }, 10000);
      }
    });
    server.listen(cfg.port, '127.0.0.1', () => {
      this.listening = true;
      this.boundPort = cfg.port;
      this.log(`Listening on 127.0.0.1:${cfg.port}`);
      this.onStatus();
    });
    // Agents may wait several minutes for a phone answer.
    server.requestTimeout = 0;
    server.headersTimeout = 0;
    server.timeout = 0;
    this.server = server;
  }

  _subscribe() {
    const cfg = this.getConfig();
    const key = cfg.replyTopic ? `${cfg.server}|${cfg.replyTopic}` : '';
    if (key === this.subKey) return;
    if (this.sub) this.sub.stop();
    this.sub = null;
    this.subKey = key;
    if (!key) return;
    this.sub = ntfy.subscribe(
      cfg.server,
      cfg.replyTopic,
      (text) => this._onReply(text),
      (state, why) => this.log(`Reply channel ${state}${why ? ` (${why})` : ''}`)
    );
  }

  // ---------- talking to the phone ----------

  _onReply(text) {
    const m = /^([0-9a-f]{16}):(\d{1,2})$/.exec(text.trim());
    if (!m) return;
    const p = this.pending.get(m[1]);
    const idx = Number(m[2]);
    if (!p || idx >= p.count) return;
    this.pending.delete(m[1]);
    p.resolve(idx);
  }

  /** Send a plain notification (no answer expected). */
  async notify(title, message, opts) {
    const cfg = this.getConfig();
    if (!cfg.alertTopic) throw new Error('Pocket Ping is not set up yet.');
    opts = opts || {};
    await ntfy.publish(cfg.server, {
      topic: cfg.alertTopic,
      title: clip(title, 120),
      message: clip(message, 1500) || ' ',
      priority: opts.priority || 3,
      tags: opts.tags || [],
    });
  }

  /**
   * Ask a question with answer buttons and wait for a tap.
   * Resolves to the index of the chosen option, or null if nobody answered in time.
   * `signal.cancel` may be set by the caller to a function; calling it stops waiting.
   */
  async ask(title, message, options, opts) {
    const cfg = this.getConfig();
    if (!cfg.alertTopic || !cfg.replyTopic) throw new Error('Pocket Ping is not set up yet.');
    opts = opts || {};
    options = options.slice(0, 9);
    const id = crypto.randomBytes(8).toString('hex');
    const replyUrl = `${cfg.server.replace(/\/+$/, '')}/${cfg.replyTopic}`;

    const waiter = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(null);
      }, (opts.waitSeconds || cfg.waitSeconds) * 1000);
      this.pending.set(id, {
        count: options.length,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
      });
    });

    // ntfy allows three buttons per notification, so longer lists are sent in parts.
    try {
      for (let start = 0; start < options.length; start += 3) {
        const part = options.slice(start, start + 3);
        let text = start === 0 ? clip(message, 1200) : 'More answers:';
        if (cfg.linkFallback) {
          text += '\n';
          part.forEach((label, i) => {
            text += `\n${label}: ${replyUrl}/publish?message=${id}:${start + i}`;
          });
        }
        await ntfy.publish(cfg.server, {
          topic: cfg.alertTopic,
          title: clip(title, 120),
          message: text,
          priority: opts.priority || 4,
          tags: opts.tags || ['bell'],
          actions: part.map((label, i) => ({
            action: 'http',
            label: clip(label, 40),
            url: replyUrl,
            method: 'POST',
            body: `${id}:${start + i}`,
            clear: true,
          })),
        });
      }
    } catch (err) {
      const p = this.pending.get(id);
      this.pending.delete(id);
      if (p) p.resolve(null);
      throw err;
    }

    if (opts.signal) {
      opts.signal.cancel = () => {
        const p = this.pending.get(id);
        this.pending.delete(id);
        if (p) p.resolve(null);
      };
    }
    return waiter;
  }

  // ---------- the local web server ----------

  _handle(req, res) {
    const cfg = this.getConfig();
    const parts = (req.url || '').split('?')[0].split('/').filter(Boolean);
    // Allowed paths: /pocketping/<token>/hook  and  /pocketping/<token>/mcp
    const ok =
      parts.length === 3 &&
      parts[0] === 'pocketping' &&
      cfg.token &&
      parts[1].length === cfg.token.length &&
      crypto.timingSafeEqual(Buffer.from(parts[1]), Buffer.from(cfg.token));
    if (!ok) return this._send(res, 404, { error: 'not found' });
    if (req.method !== 'POST') return this._send(res, 405, { error: 'POST only' });

    let raw = '';
    let tooBig = false;
    req.setEncoding('utf8');
    req.on('data', (d) => {
      raw += d;
      if (raw.length > 2e6) {
        tooBig = true;
        req.destroy();
      }
    });
    req.on('end', async () => {
      if (tooBig) return;
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch (_) {
        return this._send(res, 400, { error: 'bad json' });
      }
      // If the agent gives up waiting (for example you answered on the computer),
      // stop waiting for the phone.
      const signal = {};
      res.on('close', () => {
        if (!res.writableEnded && signal.cancel) signal.cancel();
      });
      try {
        if (parts[2] === 'hook') {
          const out = await this._hook(body, signal);
          if (out) this._send(res, 200, out);
          else if (!res.writableEnded) res.writeHead(200).end(); // empty = "carry on as normal"
        } else if (parts[2] === 'mcp') {
          await this._mcp(body, res, signal);
        } else {
          this._send(res, 404, { error: 'not found' });
        }
      } catch (err) {
        this.log(`Error: ${err.message}`);
        // On any problem, answer "carry on as normal" so the agent is never stuck.
        if (!res.headersSent) {
          if (parts[2] === 'hook') res.writeHead(200).end();
          else this._send(res, 500, { error: err.message });
        }
      }
    });
  }

  _send(res, status, obj) {
    if (res.writableEnded) return;
    const text = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(text);
  }

  // ---------- Claude Code hooks ----------

  async _hook(input, signal) {
    const cfg = this.getConfig();
    if (!cfg.enabled || !cfg.alertTopic) return null;
    const event = input.hook_event_name;
    const where = projectName(input.cwd);
    const suffix = where ? ` (${where})` : '';

    if (event === 'Stop') {
      if (cfg.notifyOnFinish && !input.stop_hook_active) {
        const msg = clip(input.last_assistant_message || 'The agent has stopped and is waiting for you.', 500);
        // Do not make the agent wait for the phone network.
        this.notify(`Claude finished${suffix}`, msg, { tags: ['white_check_mark'] }).catch((e) =>
          this.log(`Could not send finish ping: ${e.message}`)
        );
      }
      return null;
    }

    if (event === 'Notification') {
      this.notify(`Claude needs you${suffix}`, input.message || 'Claude is waiting for your input.', {
        tags: ['hourglass'],
        priority: 4,
      }).catch((e) => this.log(`Could not send ping: ${e.message}`));
      return null;
    }

    if (event === 'PermissionRequest') {
      if (!cfg.approvals || input.tool_name === 'AskUserQuestion') return null;
      const choice = await this.ask(
        `Claude asks permission${suffix}`,
        describeTool(input.tool_name, input.tool_input),
        ['Approve', 'Deny'],
        { signal, tags: ['lock'] }
      );
      if (choice === 0) {
        this.log(`Approved from phone: ${input.tool_name}`);
        return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
      }
      if (choice === 1) {
        this.log(`Denied from phone: ${input.tool_name}`);
        return {
          hookSpecificOutput: {
            hookEventName: 'PermissionRequest',
            decision: { behavior: 'deny', message: 'The user denied this from their phone.' },
          },
        };
      }
      return null; // no answer: the normal prompt on the computer stays in charge
    }

    if (event === 'PreToolUse' && input.tool_name === 'AskUserQuestion') {
      if (!cfg.questions) return null;
      const questions = (input.tool_input && input.tool_input.questions) || [];
      // Only simple pick-one questions can be answered with buttons.
      const simple =
        questions.length > 0 &&
        questions.every((q) => !q.multiSelect && Array.isArray(q.options) && q.options.length > 0);
      if (!simple) {
        this.notify(`Claude has a question${suffix}`, 'This one needs to be answered on the computer.', {
          tags: ['question'],
          priority: 4,
        }).catch(() => {});
        return null;
      }
      const answers = {};
      for (const q of questions) {
        const labels = q.options.map((o) => String(o.label));
        const detail = q.options
          .map((o) => (o.description ? `• ${o.label}: ${o.description}` : `• ${o.label}`))
          .join('\n');
        const choice = await this.ask(`Claude asks${suffix}`, `${q.question}\n\n${clip(detail, 800)}`, labels, {
          signal,
          tags: ['question'],
        });
        if (choice === null) return null; // not answered: fall back to the computer
        answers[q.question] = labels[choice];
      }
      this.log('Question answered from phone.');
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          updatedInput: { questions, answers },
        },
      };
    }

    return null;
  }

  // ---------- MCP (works with any AI agent that supports MCP over HTTP) ----------

  async _mcp(msg, res, signal) {
    if (Array.isArray(msg)) return this._send(res, 400, { error: 'batches are not supported' });
    const reply = (result) => this._send(res, 200, { jsonrpc: '2.0', id: msg.id, result });
    const fail = (code, message) => this._send(res, 200, { jsonrpc: '2.0', id: msg.id, error: { code, message } });
    const text = (t, isError) => reply({ content: [{ type: 'text', text: t }], isError: !!isError });

    if (msg.id === undefined || msg.id === null) {
      res.writeHead(202).end(); // a notification from the agent; nothing to answer
      return;
    }
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'pocket-ping', version: '0.1.1' },
          instructions:
            'Use notify_phone to tell the user something on their phone. Use ask_phone when you need a decision and the user may be away from the computer.',
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({
          tools: [
            {
              name: 'notify_phone',
              description: "Send a short notification to the user's phone. Use when a task is finished or blocked.",
              inputSchema: {
                type: 'object',
                properties: {
                  title: { type: 'string', description: 'Short headline' },
                  message: { type: 'string', description: 'One or two sentences' },
                },
                required: ['message'],
              },
            },
            {
              name: 'ask_phone',
              description:
                "Ask the user a question on their phone and wait for them to tap one of the answers. Returns the chosen answer, or says that there was no reply.",
              inputSchema: {
                type: 'object',
                properties: {
                  question: { type: 'string' },
                  options: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 2,
                    maxItems: 6,
                    description: 'Short answer labels, for example ["Yes", "No"]',
                  },
                },
                required: ['question', 'options'],
              },
            },
          ],
        });
      case 'tools/call': {
        const cfg = this.getConfig();
        const p = msg.params || {};
        const a = p.arguments || {};
        if (!cfg.enabled) return text('Phone pings are turned off by the user. Ask in the chat instead.', true);
        if (p.name === 'notify_phone') {
          if (!a.message) return text('message is required', true);
          await this.notify(a.title || 'Message from your AI agent', a.message, { tags: ['robot'] });
          return text('Sent to the phone.');
        }
        if (p.name === 'ask_phone') {
          const options = Array.isArray(a.options) ? a.options.map(String).filter(Boolean) : [];
          if (!a.question || options.length < 2 || options.length > 6) {
            return text('question and 2 to 6 options are required', true);
          }
          const choice = await this.ask('Your AI agent asks', String(a.question), options, {
            signal,
            tags: ['question'],
          });
          if (choice === null) {
            return text(`No reply from the phone within ${cfg.waitSeconds} seconds. Ask in the chat instead.`);
          }
          return text(`The user chose: ${options[choice]}`);
        }
        return fail(-32602, `Unknown tool: ${p.name}`);
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`);
    }
  }
}

module.exports = { PocketPing, newSecrets, describeTool };
