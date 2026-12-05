import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import qrcode from "qrcode-generator";

import { SECRET_BYTES, deriveKeys, openHandshake, pairingURI, sealPairingAck } from "./crypto.js";

export const PAIRING_LIFETIME_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 2000;
const CLOSE_DELAY_MS = 15_000;
const ACK_ATTEMPTS = 4;
const ACK_RETRY_MS = 500;

const TEXT = {
  en: {
    title: "Connect iPhone",
    step: "On your iPhone, open Amigolang → Options → AI Assistant → Connect Computer, then scan this code.",
    note: "Keep this code private. It works once and expires in 5 minutes.",
    connected: "iPhone connected. You can close this window and ask for a word list in the chat.",
    expired: "This code has expired. Ask the assistant to connect your iPhone again.",
    failed: "Pairing failed. Ask the assistant to connect your iPhone again.",
  },
  ru: {
    title: "Подключение iPhone",
    step: "На iPhone откройте Amigolang → Настройки → ИИ-ассистент → Подключить компьютер и отсканируйте код.",
    note: "Никому не показывайте этот код. Он одноразовый и действует 5 минут.",
    connected: "iPhone подключён. Закройте окно и попросите список слов в чате.",
    expired: "Срок действия кода истёк. Попросите ассистента подключить iPhone снова.",
    failed: "Привязка не удалась. Попросите ассистента подключить iPhone снова.",
  },
};

function renderPage(uri, language, nonce) {
  const text = TEXT[language];
  const code = qrcode(0, "M");
  code.addData(uri, "Byte");
  code.make();
  const svg = code.createSvgTag({ cellSize: 6, margin: 12, scalable: true });
  const messages = JSON.stringify({ connected: text.connected, expired: text.expired, failed: text.failed });
  return `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Amigolang · ${text.title}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:Canvas;color:CanvasText;
font:16px/1.45 -apple-system,"Segoe UI",sans-serif}
main{max-width:420px;padding:32px 16px;text-align:center}
h1{font-size:24px;margin:0 0 12px}
#code{background:#fff;border-radius:16px;padding:8px;margin:20px auto;width:min(320px,80vw)}
#code svg{display:block;width:100%;height:auto}
small{opacity:.7}
#result{font-weight:600}
</style></head><body><main>
<h1>${text.title}</h1><p id="step">${text.step}</p>
<div id="code">${svg}</div><small id="note">${text.note}</small><p id="result" role="status"></p>
</main><script nonce="${nonce}">
const messages=${messages};
async function poll(){
  try{
    const response=await fetch(location.pathname+"/status",{cache:"no-store"});
    const {state}=await response.json();
    if(state!=="waiting"){
      for(const id of ["code","step","note"])document.getElementById(id).remove();
      document.getElementById("result").textContent=messages[state]??messages.failed;return;
    }
  }catch{}
  setTimeout(poll,1500);
}
poll();
</script></body></html>`;
}

/** Opens the default browser without going through a shell. */
export function openInBrowser(url, platform = process.platform) {
  return new Promise((resolve, reject) => {
    const [command, args] = platform === "win32"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : ["/usr/bin/open", [url]];
    execFile(command, args, { windowsHide: true }, (error) => (error ? reject(error) : resolve()));
  });
}

/**
 * Shows the code in a local window and waits for the iPhone's sealed address.
 * The secret stays inside this object and the local page, and is never returned to the assistant.
 */
export function createPairingSession({
  relay,
  name,
  openWindow = openInBrowser,
  onPaired,
  onConfirmed = async () => {},
  onUnconfirmed = async () => {},
  log = () => {},
  lifetimeMs = PAIRING_LIFETIME_MS,
  pollIntervalMs = POLL_INTERVAL_MS,
  ackRetryMs = ACK_RETRY_MS,
  secret = randomBytes(SECRET_BYTES),
}) {
  const keys = deriveKeys(secret);
  const pageToken = randomBytes(16).toString("base64url");
  const uri = pairingURI(secret, name);
  let state = "waiting";
  let server;
  let pollTimer;
  let closeTimer;

  function finish(result) {
    if (state !== "waiting") return;
    state = result;
    secret.fill(0);
    clearTimeout(pollTimer);
    // The page needs a moment to read the final state.
    closeTimer = setTimeout(() => server?.close(), CLOSE_DELAY_MS);
    closeTimer.unref?.();
  }

  function handleRequest(request, response) {
    const { port } = server.address();
    const headers = {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    };
    // The Host check blocks DNS rebinding from other websites.
    if (request.headers.host !== `127.0.0.1:${port}` || request.method !== "GET") {
      response.writeHead(403, headers).end();
      return;
    }
    if (request.url === `/${pageToken}/status`) {
      response.writeHead(200, { ...headers, "Content-Type": "application/json" });
      response.end(JSON.stringify({ state }));
      return;
    }
    if (request.url === `/${pageToken}` && state === "waiting") {
      const nonce = randomBytes(16).toString("base64");
      const language = /^ru\b/i.test(request.headers["accept-language"] ?? "") ? "ru" : "en";
      response.writeHead(200, {
        ...headers,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": [
          "default-src 'none'",
          "style-src 'unsafe-inline'",
          `script-src 'nonce-${nonce}'`,
          "connect-src 'self'",
          "img-src data:",
        ].join("; "),
      });
      response.end(renderPage(uri, language, nonce));
      return;
    }
    response.writeHead(404, headers).end();
  }

  /** Tells the iPhone the outcome. It reports success only after receiving this answer. */
  async function deliverAck(ok) {
    const sealed = sealPairingAck(ok, keys);
    for (let attempt = 1; attempt <= ACK_ATTEMPTS; attempt += 1) {
      try {
        await relay.putHandshake(keys.ackBoxID, sealed);
        return true;
      } catch (error) {
        log("pairing confirmation", error);
        if (attempt < ACK_ATTEMPTS) await new Promise((resolve) => setTimeout(resolve, ackRetryMs * attempt));
      }
    }
    return false;
  }

  async function completePairing(record) {
    let isStored = false;
    try {
      const { address, issuedAt } = openHandshake(record.blob, keys);
      await onPaired({ boxID: keys.boxID, encKey: keys.encKey, address, issuedAt, computerName: name });
      isStored = true;
    } catch (error) {
      log("pairing", error);
    }

    const isDelivered = await deliverAck(isStored).catch((error) => {
      log("pairing confirmation", error);
      return false;
    });
    if (isStored && isDelivered) {
      await onConfirmed().catch((error) => log("pairing cleanup", error));
      finish("connected");
      return;
    }
    // Without a delivered answer the iPhone rolls back, so this side must not stay paired either.
    if (isStored) await onUnconfirmed().catch((error) => log("pairing rollback", error));
    finish("failed");
  }

  async function poll(deadline) {
    if (state !== "waiting") return;
    if (Date.now() >= deadline) {
      finish("expired");
      return;
    }
    let record = null;
    try {
      record = await relay.takeHandshake(keys.boxID);
    } catch {
      // A short network problem should not end the five-minute window.
    }
    if (record?.kind === "pair") {
      await completePairing(record);
      return;
    }
    pollTimer = setTimeout(() => poll(deadline), pollIntervalMs);
  }

  return {
    get state() {
      return state;
    },

    async start() {
      server = createServer(handleRequest);
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const { port } = server.address();
      try {
        await openWindow(`http://127.0.0.1:${port}/${pageToken}`);
      } catch (error) {
        server.close();
        state = "failed";
        throw error;
      }
      poll(Date.now() + lifetimeMs);
    },

    cancel() {
      finish("failed");
      clearTimeout(closeTimer);
      server?.close();
    },
  };
}
