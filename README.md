# Pocket Ping

Get a ping on your iPhone when your AI coding agent in VS Code finishes a task or needs you,
and **approve or deny its requests from your phone**.

- Works with **Claude Code** today (finish pings, permission requests, pick-one questions).
- Works with **any other AI agent that supports MCP** through two tools: `notify_phone` and `ask_phone`.
- Uses the free, open-source [ntfy](https://ntfy.sh) app for the phone side. No account, no Mac, no Apple developer fee.

## What you need

1. VS Code on your computer.
2. An iPhone (Android works too) with the free **ntfy** app from the App Store.
3. The Claude Code extension in VS Code, version 2.1 or newer.

## Install

1. Download the install file: [pocket-ping-0.1.1.vsix](https://github.com/huntster10/pocket-ping/raw/main/download/pocket-ping-0.1.1.vsix).
2. In VS Code, press `Ctrl+Shift+P` (Mac: `Cmd+Shift+P`). A box opens at the top.
3. Type `Install from VSIX` and press Enter.
4. Pick the file you downloaded.

## Set up (about five minutes)

1. Look at the bottom-right edge of VS Code. Click **Set up Pocket Ping**.
2. Follow the three steps on the page that opens:
   1. Install **ntfy** on the phone and subscribe to the secret name shown on the page.
   2. Press the test buttons to check that pings arrive.
   3. Press **Connect to Claude Code**, then start a **new** Claude Code chat.

## Using it

| What happens in VS Code | What you see on the phone |
| --- | --- |
| Claude finishes | A "Claude finished" ping with its last message |
| Claude wants to run a command or edit a file | **Approve** and **Deny** buttons |
| Claude asks a pick-one question | The answers as buttons |

To see the buttons on an iPhone, **press and hold** the notification, or open the ntfy app.

If you do not answer within 10 minutes (changeable in settings, up to 2 hours), nothing breaks: the question
waits on the computer as it always did. If you answer on the computer first, the phone ping is simply ignored.

Click **Phone pings: ON** at the bottom of VS Code to pause and resume.

## Commands

Press `Ctrl+Shift+P` and type "Pocket Ping" to see them all:

- **Set Up (start here)**
- **Send Test Ping to My Phone** / **Send Test Approve/Deny Ping**
- **Connect to Claude Code** / **Disconnect from Claude Code**
- **Turn Phone Pings On/Off**
- **Copy MCP Address (for other AI agents)**
- **Reset (make a new secret phone channel)**

## Other AI agents (MCP)

Run **Pocket Ping: Copy MCP Address**, then add that address to your agent as an **HTTP** MCP server
called `pocket-ping`. The agent gets two tools:

- `notify_phone(title, message)` sends a ping.
- `ask_phone(question, options)` sends answer buttons and waits for your tap.

## Safety, in plain words

- **The secret name is a password.** Pings travel through a "topic" on ntfy with a long random name.
  Anyone who learns that name could read your pings and tap Approve. Never share it or a screenshot of the
  setup page. If you think it leaked, run **Pocket Ping: Reset**.
- **What leaves your computer:** the text of each ping (for example the command Claude wants to run, or the
  last lines of its answer) goes through the ntfy server (`ntfy.sh` unless you set your own) to reach your phone.
  Do not use this on work where that text must stay private, or point the `pocketPing.server` setting at your own ntfy server.
- **Approving from the phone is real.** Tapping Approve lets the command run on your computer. Read it first.
- The helper inside VS Code listens only on your own computer (`127.0.0.1`) and requires a secret key.
- "Connect to Claude Code" edits `~/.claude/settings.json` and saves a copy next to it named
  `settings.json.pocketping-backup` first. "Disconnect" removes only what Pocket Ping added.

## Limits

- VS Code must be open and the computer awake.
- Questions where you may pick several answers, or type free text, still need the computer (you get a heads-up ping).
- ntfy shows at most three buttons per ping, so a four-answer question arrives as two pings.
- If buttons never appear on your phone, turn on the **Link Fallback** setting; answers then also arrive as tappable links.

## For developers

No build step and no runtime dependencies.

```
npm test          # runs the self-test with a pretend ntfy server and phone
npm install       # only needed for packaging
npx vsce package  # makes the .vsix file
```

## Licence and credit

Apache License 2.0. You may use, change and share this code, as long as you keep the `LICENSE` and
`NOTICE` files (which credit **Huntster10**) and say what you changed.

Pocket Ping is an independent project and is not affiliated with ntfy, Anthropic or any other product.
