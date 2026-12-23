// The VS Code side of Pocket Ping: commands, the status bar button, and the setup page.
'use strict';
const vscode = require('vscode');
const { PocketPing, newSecrets } = require('./lib/core');
const claude = require('./lib/claudeSettings');

let engine = null;
let statusItem = null;
let output = null;
let state = null; // VS Code's small storage that survives restarts

function secrets() {
  return state.get('secrets') || {};
}

function settings() {
  const c = vscode.workspace.getConfiguration('pocketPing');
  const wait = Math.min(7200, Math.max(15, Number(c.get('waitSeconds')) || 600));
  return {
    server: String(c.get('server') || 'https://ntfy.sh').replace(/\/+$/, ''),
    port: Number(c.get('port')) || 47821,
    waitSeconds: wait,
    notifyOnFinish: c.get('notifyOnFinish') !== false,
    approvals: c.get('approvals') !== false,
    questions: c.get('questions') !== false,
    linkFallback: c.get('linkFallback') === true,
  };
}

function config() {
  return Object.assign({ enabled: state.get('enabled') !== false }, settings(), secrets());
}

function log(line) {
  if (output) output.appendLine(`[${new Date().toLocaleTimeString()}] ${line}`);
}

function updateStatus() {
  if (!statusItem) return;
  const cfg = config();
  if (!cfg.alertTopic) {
    statusItem.text = '$(device-mobile) Set up Pocket Ping';
    statusItem.tooltip = 'Click to connect VS Code to your iPhone';
    statusItem.command = 'pocketPing.setup';
  } else if (cfg.enabled) {
    statusItem.text = '$(device-mobile) Phone pings: ON';
    statusItem.tooltip = 'Pocket Ping is sending pings to your phone. Click to turn off.';
    statusItem.command = 'pocketPing.toggle';
  } else {
    statusItem.text = '$(circle-slash) Phone pings: OFF';
    statusItem.tooltip = 'Pocket Ping is paused. Click to turn on.';
    statusItem.command = 'pocketPing.toggle';
  }
  statusItem.show();
}

async function ensureSecrets() {
  let s = secrets();
  if (!s.alertTopic) {
    s = newSecrets();
    await state.update('secrets', s);
    engine.refresh();
  }
  return s;
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function setupHtml(cfg, hooked) {
  const ownServer = cfg.server !== 'https://ntfy.sh';
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  body { font-family: var(--vscode-font-family); font-size: 15px; line-height: 1.6; max-width: 720px; padding: 8px 24px 48px; }
  h1 { font-size: 24px; } h2 { font-size: 17px; margin-top: 30px; }
  .topic { font-family: var(--vscode-editor-font-family); font-size: 26px; letter-spacing: 1px; padding: 14px 18px;
           background: var(--vscode-textCodeBlock-background); border-radius: 8px; display: inline-block; user-select: all; }
  button { font-size: 14px; padding: 8px 16px; margin: 6px 8px 6px 0; border: 0; border-radius: 4px; cursor: pointer;
           color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
  button:hover { background: var(--vscode-button-hoverBackground); }
  .note { opacity: .8; font-size: 13px; } .done { color: var(--vscode-testing-iconPassed); }
  li { margin: 6px 0; }
</style></head><body>
<h1>Pocket Ping setup</h1>
<p>Three steps. Do them in order. It takes about five minutes.</p>

<h2>Step 1 &mdash; Put the free "ntfy" app on your iPhone</h2>
<ol>
  <li>On your iPhone, open the <b>App Store</b>.</li>
  <li>Search for <b>ntfy</b> (four letters: n-t-f-y). Install it. It is free.</li>
  <li>Open the app. When it asks <i>"ntfy would like to send you notifications"</i>, tap <b>Allow</b>.</li>
  <li>Tap the <b>+</b> button at the top right.</li>
  <li>In the box called <b>Topic name</b>, type this exactly (the dashes matter, all lowercase):</li>
</ol>
<p><span class="topic">${esc(cfg.alertTopic)}</span></p>
${ownServer ? `<p>Also switch on <b>Use another server</b> and type: <code>${esc(cfg.server)}</code></p>` : ''}
<ol start="6"><li>Tap <b>Subscribe</b>.</li></ol>
<p class="note">Treat that name like a password. Anyone who knows it could see your pings and answer them.
Do not post it or share a screenshot of this page.</p>

<h2>Step 2 &mdash; Check that it works</h2>
<p><button data-cmd="test">Send a test ping</button> Your phone should buzz within a few seconds.</p>
<p><button data-cmd="testApproval">Send a test with Approve / Deny buttons</button>
On the phone, <b>press and hold</b> the notification (or open the ntfy app) to see the buttons, then tap one.
VS Code will tell you which one you tapped.</p>

<h2>Step 3 &mdash; Connect to Claude Code</h2>
<p><button data-cmd="installHooks">Connect to Claude Code</button>
${hooked ? '<span class="done">&#10003; Connected</span>' : ''}</p>
<p>After clicking, <b>start a new Claude Code chat</b> (old chats do not notice the change).</p>

<h2>What happens from now on</h2>
<ul>
  <li>Claude finishes a task &rarr; your phone gets a ping.</li>
  <li>Claude wants permission (to run a command or change a file) &rarr; your phone gets <b>Approve</b> and <b>Deny</b> buttons.</li>
  <li>Claude asks a pick-one question &rarr; your phone gets the answers as buttons.</li>
  <li>If you do not answer on the phone within ${Math.round(cfg.waitSeconds / 60)} minutes, nothing breaks. The question waits on the computer like normal.</li>
  <li>The button at the bottom of VS Code that says <b>Phone pings: ON</b> turns everything off and on.</li>
</ul>
<p class="note">VS Code must be open on your computer, and the computer must be awake, for pings to work.</p>
<script>
  const api = acquireVsCodeApi();
  document.querySelectorAll('button[data-cmd]').forEach(b => b.addEventListener('click', () => api.postMessage(b.dataset.cmd)));
</script>
</body></html>`;
}

let panel = null;
function renderPanel() {
  if (!panel) return;
  const cfg = config();
  panel.webview.html = setupHtml(cfg, claude.isInstalled(cfg.port, cfg.token));
}

async function cmdSetup() {
  await ensureSecrets();
  updateStatus();
  if (panel) {
    panel.reveal();
  } else {
    panel = vscode.window.createWebviewPanel('pocketPingSetup', 'Pocket Ping setup', vscode.ViewColumn.One, {
      enableScripts: true,
    });
    panel.onDidDispose(() => (panel = null));
    panel.webview.onDidReceiveMessage((cmd) => {
      if (['test', 'testApproval', 'installHooks'].includes(cmd)) {
        vscode.commands.executeCommand(`pocketPing.${cmd}`);
      }
    });
  }
  renderPanel();
}

async function needSetup() {
  if (secrets().alertTopic) return false;
  const pick = await vscode.window.showInformationMessage('Pocket Ping is not set up yet.', 'Set up now');
  if (pick) await cmdSetup();
  return true;
}

async function cmdTest() {
  if (await needSetup()) return;
  try {
    await engine.notify('Pocket Ping works!', 'This is a test ping from VS Code.', { tags: ['tada'] });
    vscode.window.showInformationMessage('Test ping sent. Check your iPhone.');
  } catch (err) {
    vscode.window.showErrorMessage(`Could not send the ping: ${err.message}. Is this computer online?`);
  }
}

async function cmdTestApproval() {
  if (await needSetup()) return;
  try {
    const answer = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Waiting up to 2 minutes for a tap on your phone…' },
      () =>
        engine.ask('Pocket Ping test', 'Tap Approve or Deny. This is only a test; nothing will happen.', ['Approve', 'Deny'], {
          waitSeconds: 120,
        })
    );
    if (answer === null) {
      vscode.window.showWarningMessage(
        'No tap arrived. If you saw no buttons, press and hold the notification. Still nothing? Turn on the "Link Fallback" setting of Pocket Ping and try again.'
      );
    } else {
      vscode.window.showInformationMessage(`It works! You tapped: ${answer === 0 ? 'Approve' : 'Deny'}`);
    }
  } catch (err) {
    vscode.window.showErrorMessage(`Could not send the ping: ${err.message}`);
  }
}

async function cmdInstallHooks() {
  if (await needSetup()) return;
  const cfg = config();
  try {
    const file = claude.install(cfg.port, cfg.token, cfg.waitSeconds);
    log(`Hooks written to ${file}`);
    vscode.window.showInformationMessage('Connected to Claude Code. Start a NEW Claude Code chat for it to take effect.');
  } catch (err) {
    vscode.window.showErrorMessage(
      `Could not update Claude Code's settings file (${claude.settingsPath()}): ${err.message}. Nothing was changed.`
    );
  }
  renderPanel();
}

async function cmdRemoveHooks() {
  try {
    claude.remove();
    vscode.window.showInformationMessage('Disconnected from Claude Code.');
  } catch (err) {
    vscode.window.showErrorMessage(`Could not update Claude Code's settings file: ${err.message}`);
  }
  renderPanel();
}

async function cmdToggle() {
  if (await needSetup()) return;
  const on = state.get('enabled') === false;
  await state.update('enabled', on);
  updateStatus();
  vscode.window.setStatusBarMessage(`Phone pings are now ${on ? 'ON' : 'OFF'}`, 3000);
}

async function cmdCopyMcp() {
  if (await needSetup()) return;
  const cfg = config();
  await vscode.env.clipboard.writeText(claude.mcpUrl(cfg.port, cfg.token));
  vscode.window.showInformationMessage(
    'MCP address copied. Add it to your AI agent as an "HTTP" MCP server named pocket-ping. Keep it private.'
  );
}

async function cmdReset() {
  const pick = await vscode.window.showWarningMessage(
    'Make a new secret phone channel? You will have to subscribe to the new name in the ntfy app and connect to Claude Code again.',
    { modal: true },
    'Reset'
  );
  if (pick !== 'Reset') return;
  try {
    claude.remove();
  } catch (_) {
    /* settings file unreadable; nothing to remove */
  }
  await state.update('secrets', newSecrets());
  engine.refresh();
  updateStatus();
  await cmdSetup();
}

function activate(context) {
  state = context.globalState;
  output = vscode.window.createOutputChannel('Pocket Ping');
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  engine = new PocketPing(config, log);
  engine.start();
  updateStatus();

  const reg = (name, fn) => context.subscriptions.push(vscode.commands.registerCommand(`pocketPing.${name}`, fn));
  reg('setup', cmdSetup);
  reg('test', cmdTest);
  reg('testApproval', cmdTestApproval);
  reg('installHooks', cmdInstallHooks);
  reg('removeHooks', cmdRemoveHooks);
  reg('toggle', cmdToggle);
  reg('copyMcpUrl', cmdCopyMcp);
  reg('reset', cmdReset);

  context.subscriptions.push(
    output,
    statusItem,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('pocketPing')) return;
      engine.refresh();
      updateStatus();
      const cfg = config();
      // Keep Claude Code pointed at the right port / wait time if those changed.
      try {
        const fs = require('fs');
        const file = claude.settingsPath();
        if (cfg.token && fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('/pocketping/')) {
          claude.install(cfg.port, cfg.token, cfg.waitSeconds);
        }
      } catch (_) {
        /* leave it; the user can press Connect again */
      }
      renderPanel();
    }),
    { dispose: () => engine.stop() }
  );
}

function deactivate() {
  if (engine) engine.stop();
}

module.exports = { activate, deactivate };
