// Adds or removes Pocket Ping's "hooks" in Claude Code's settings file
// (~/.claude/settings.json). A hook tells Claude Code: "when X happens, call this address".
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const MARK = '/pocketping/'; // every hook we add has this in its address

function settingsPath() {
  return path.join(os.homedir(), '.claude', 'settings.json');
}

function hookUrl(port, token) {
  return `http://127.0.0.1:${port}${MARK}${token}/hook`;
}

function mcpUrl(port, token) {
  return `http://127.0.0.1:${port}${MARK}${token}/mcp`;
}

function isOurs(group) {
  return (
    group &&
    Array.isArray(group.hooks) &&
    group.hooks.some((h) => h && typeof h.url === 'string' && h.url.includes(MARK))
  );
}

/** Take our hooks out of a settings object (leaves everybody else's alone). */
function strip(settings) {
  if (!settings.hooks || typeof settings.hooks !== 'object') return settings;
  for (const event of Object.keys(settings.hooks)) {
    if (!Array.isArray(settings.hooks[event])) continue;
    settings.hooks[event] = settings.hooks[event].filter((g) => !isOurs(g));
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return settings;
}

function add(settings, port, token, waitSeconds) {
  strip(settings);
  const url = hookUrl(port, token);
  const quick = { type: 'http', url, timeout: 10 };
  const waits = { type: 'http', url, timeout: waitSeconds + 20 };
  settings.hooks = settings.hooks || {};
  const push = (event, group) => {
    settings.hooks[event] = settings.hooks[event] || [];
    settings.hooks[event].push(group);
  };
  push('Stop', { hooks: [quick] });
  push('PermissionRequest', { hooks: [waits] });
  push('PreToolUse', { matcher: 'AskUserQuestion', hooks: [waits] });
  return settings;
}

function read(file) {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (!text.trim()) return {};
  const data = JSON.parse(text); // throws if the file is broken; we then refuse to touch it
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('settings.json is not an object');
  return data;
}

function write(file, settings) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.pocketping-backup');
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', 'utf8');
}

function install(port, token, waitSeconds, file) {
  file = file || settingsPath();
  write(file, add(read(file), port, token, waitSeconds));
  return file;
}

function remove(file) {
  file = file || settingsPath();
  if (!fs.existsSync(file)) return file;
  write(file, strip(read(file)));
  return file;
}

function isInstalled(port, token, file) {
  file = file || settingsPath();
  try {
    const s = read(file);
    const url = hookUrl(port, token);
    return ['Stop', 'PermissionRequest', 'PreToolUse'].every(
      (e) => s.hooks && Array.isArray(s.hooks[e]) && s.hooks[e].some((g) => isOurs(g) && g.hooks.some((h) => h.url === url))
    );
  } catch (_) {
    return false;
  }
}

module.exports = { install, remove, isInstalled, settingsPath, hookUrl, mcpUrl, add, strip };
