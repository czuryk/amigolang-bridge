<p align="center"><img src="icon.png" width="128" height="128" alt="Amigolang icon"></p>

# Amigolang for Claude and Codex

Ask Claude or Codex on your computer for a vocabulary list, and it arrives in Amigolang on your iPhone, end-to-end
encrypted. You review every list on the iPhone and tap **Add** or **Discard**. Nothing reaches your library without your
confirmation.

This repository holds the Amigolang plugin: a small local MCP server and a skill that tells the assistant how to build
good word lists. It works in Claude Desktop, Claude Code and Codex on macOS and Windows.

## What you need

- The Amigolang app on your iPhone.
- Claude Desktop, Claude Code, or Codex in the ChatGPT desktop app, on a Mac or a Windows PC.
- Nothing else for Claude Desktop and Codex: they run Amigolang with the Node.js they already include. Claude Code
  needs Node.js 20 or later.

## Install

### Claude Desktop

1. Download [amigolang-bridge.mcpb](https://github.com/czuryk/amigolang-bridge/raw/main/amigolang-bridge.mcpb).
2. Open the downloaded file. Claude Desktop shows the extension. Click **Install**.

You can also drag the file into the Claude window, or choose it in **Settings → Extensions**. To update, download the
file again and install it over the old version.

### Claude Code

```bash
claude plugin marketplace add czuryk/amigolang-bridge
```

```bash
claude plugin install amigolang@amigolang
```

### Codex

Two ways, both in the ChatGPT desktop app on a Mac or a Windows PC. Neither needs a terminal.

**Option 1: add it yourself.**

1. Open **Plugins**, click **Add**, and choose **Add a marketplace**.
2. Enter `czuryk/amigolang-bridge` in **Source** and click **Add marketplace**.
3. Find **Amigolang** in the plugin list and click **+** to install it.
4. Start a new chat in Codex.

**Option 2: let Codex do it.** Paste this into a new Codex chat and approve the commands when Codex asks. The same
prompt updates Amigolang later.

```text
Install the Amigolang plugin for Codex. Use the Codex CLI whose path is in the CODEX_APP_RUNTIME_CLI_PATH
environment variable, or `codex` if that variable is not set. Run these three commands in order and stop at the
first error:
plugin marketplace add czuryk/amigolang-bridge
plugin marketplace upgrade amigolang
plugin add amigolang@amigolang
They need network access and change Codex settings, so ask me to approve them if the sandbox blocks them. Do not
edit any files yourself. When all three succeed, tell me to start a new chat and say "connect my iPhone".
```

With the standalone Codex CLI, run `codex plugin marketplace add czuryk/amigolang-bridge`, then
`codex plugin add amigolang@amigolang`.

## Connect your iPhone

1. In the chat, say "connect my iPhone". A QR code opens in a window on this computer.
2. On the iPhone, open Amigolang, then **Options → AI Assistant → Connect Computer**, and scan the code.

You pair once. Claude and Codex on the same computer share the pairing.

## Use it

- "Send me 20 Spanish words about food to Amigolang."
- "Make a list of phrasal verbs with examples for my iPhone."
- "What should I learn next?" The assistant can look at your progress only if **Share Progress** is on for this
  computer in Amigolang.

If a list does not arrive, ask the assistant to send it again.

| Tool | What it does |
|---|---|
| `connect_iphone` | Opens a local QR code that pairs this computer with the iPhone. |
| `send_word_list` | Sends an encrypted word list, with optional examples, to the iPhone for review. |
| `get_learning_progress` | Asks the iPhone for study progress, to recommend what to learn next. |
| `resend_last_list` | Sends a recently sent list again. |
| `bridge_status` | Shows the connection state and recent lists. |
| `disconnect_iphone` | Disconnects the iPhone and removes the keys from this computer. |

## Privacy

- Lists are encrypted on this computer with ChaCha20-Poly1305 and can be read only on your iPhone. The key is derived
  with HKDF-SHA256 from a secret that both sides got during pairing.
- The QR code holds a one-time secret. It is shown only in a local window and never reaches the chat or the AI provider.
- A relay on Google Firebase passes each list to Apple's push service. It sees only ciphertext, its size, the time and
  the IP address, and it stores no lists. It pushes only to addresses it issued during pairing, so it cannot be used to
  send pushes to other devices.
- The assistant can only propose a list. It cannot read or change your library.
- Progress is shared only when the assistant asks, and only with computers where **Share Progress** is on. It is off by
  default, and the iPhone shows a notification for every request.
- On the computer, the key is kept in the macOS Keychain or protected with Windows DPAPI. Pairing details and an
  encrypted copy of recent lists are kept in `~/.amigolang-bridge`. `disconnect_iphone` removes the key and these files.
- No account and no Apple ID are needed on the computer.

## Build from source

`dist/server.mjs` is a readable, unminified bundle of `src/` and its dependencies. Their licenses are listed in
`dist/THIRD_PARTY_NOTICES.txt`. To build it yourself:

```bash
npm ci
```

```bash
AMIGOLANG_RELAY_URL="https://europe-west1-amigolang-bridge.cloudfunctions.net/relay" npm run build
```

```bash
npm test
```

The build writes the Claude Desktop extension to `build/amigolang-bridge.mcpb`.

## License

MIT. See [LICENSE](LICENSE).
