// Tiny ntfy client: publish a notification, and listen for replies.
// Uses only Node's built-in modules so the extension needs no extra packages.
'use strict';
const http = require('http');
const https = require('https');
const { URL } = require('url');

function pick(u) {
  return u.protocol === 'http:' ? http : https;
}

/** Send one notification. `payload` is ntfy's JSON publish format. */
function publish(server, payload) {
  return new Promise((resolve, reject) => {
    const u = new URL(server);
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = pick(u).request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || undefined,
        path: '/',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
        timeout: 15000,
      },
      (res) => {
        let text = '';
        res.on('data', (d) => (text += d));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(text);
          else reject(new Error(`ntfy answered ${res.statusCode}: ${text.slice(0, 200)}`));
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('ntfy did not answer in time')));
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Keep a connection open to a topic and call onMessage(text) for each message.
 * Reconnects by itself. Returns { stop() }.
 */
function subscribe(server, topic, onMessage, onState) {
  let stopped = false;
  let req = null;
  let timer = null;
  let lastId = null;
  let delay = 1000;

  function connect() {
    if (stopped) return;
    const u = new URL(server);
    const since = lastId ? `?since=${encodeURIComponent(lastId)}` : '';
    req = pick(u).get(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || undefined,
        path: `/${encodeURIComponent(topic)}/json${since}`,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          retry(`ntfy answered ${res.statusCode}`);
          return;
        }
        delay = 1000;
        if (onState) onState('connected');
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const ev = JSON.parse(line);
              if (ev.event === 'message') {
                lastId = ev.id || lastId;
                onMessage(String(ev.message || ''));
              }
            } catch (_) {
              /* ignore a broken line */
            }
          }
        });
        res.on('end', () => retry('connection closed'));
        res.on('error', (e) => retry(e.message));
      }
    );
    // ntfy sends a keepalive roughly every 45s; if nothing for 2 minutes, reconnect.
    req.setTimeout(120000, () => req.destroy(new Error('no keepalive')));
    req.on('error', (e) => retry(e.message));
  }

  function retry(why) {
    if (stopped || timer) return;
    if (onState) onState('reconnecting', why);
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, delay);
    delay = Math.min(delay * 2, 30000);
  }

  connect();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (req) req.destroy();
    },
  };
}

module.exports = { publish, subscribe };
