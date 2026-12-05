import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { BridgeUserError, createBridge } from "./bridge.js";
import { bridgeHome, computerName, relayURL } from "./config.js";
import { openInBrowser } from "./pairing.js";
import { createRelayClient } from "./relay.js";
import { createSecureStore } from "./secureStore.js";
import { createState } from "./state.js";
import { Limit } from "./wordList.js";

const home = bridgeHome();
const relayAddress = relayURL();
const state = createState({ home, secureStore: createSecureStore({ home }) });

// Only test builds can hand the page address to a harness. Release builds compile this branch out.
const windowOpener = __AMIGOLANG_TEST_HOOKS__ && process.env.AMIGOLANG_BRIDGE_OPEN_FILE
  ? async (url) => {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(process.env.AMIGOLANG_BRIDGE_OPEN_FILE, url, { mode: 0o600 });
    }
  : openInBrowser;

/** Writes only the stage and error class to the host's log. Messages could contain paths or data. */
function logFailure(stage, error) {
  console.error(`[amigolang-bridge] ${stage} failed: ${error?.code ?? error?.name ?? "unknown"}`);
}

const bridge = createBridge({
  relay: relayAddress ? createRelayClient(relayAddress) : null,
  state,
  name: computerName(),
  openWindow: windowOpener,
  log: logFailure,
});

const server = new McpServer({ name: "amigolang-bridge", version: "1.2.1" });

function senderName() {
  const client = server.server.getClientVersion()?.name?.toLowerCase() ?? "";
  if (client.includes("claude")) return "Claude";
  if (client.includes("codex")) return "Codex";
  return "AI";
}

async function respond(action) {
  try {
    return { content: [{ type: "text", text: await action() }] };
  } catch (error) {
    // Unexpected errors stay generic, so internal details cannot reach the chat.
    if (!(error instanceof BridgeUserError)) logFailure("tool", error);
    const text = error instanceof BridgeUserError ? error.message : "The Amigolang bridge hit an unexpected error.";
    return { isError: true, content: [{ type: "text", text }] };
  }
}

server.registerTool(
  "connect_iphone",
  {
    title: "Connect iPhone",
    description:
      "Opens a local window with a one-time QR code that pairs this computer with the Amigolang app on the user's " +
      "iPhone. The code is shown only in that window and is never returned to the chat.",
    inputSchema: { replace: z.boolean().optional().describe("Pair again even if an iPhone is already connected.") },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ replace }) => respond(() => bridge.connect({ replace })),
);

server.registerTool(
  "send_word_list",
  {
    title: "Send Word List",
    description:
      `Sends a vocabulary list of up to ${Limit.words} words to the Amigolang app on the connected iPhone. ` +
      "The list arrives end-to-end encrypted, and the user reviews it on the iPhone before anything is added. " +
      "Use it when the user asks for words to study. Each word can carry an example sentence. About 40 words " +
      "with examples fit in one push. When they do not all fit, the last examples are left out and the result " +
      "says so. If the list is too large, follow the returned advice.",
    inputSchema: {
      name: z.string().min(1).max(Limit.name).describe("Short list name, for example \"Barcelona trip\"."),
      topic: z.string().max(Limit.name).optional().describe("Optional topic to file the list under, like \"Spanish\"."),
      words: z
        .array(z.object({
          word: z.string().min(1).max(Limit.cardText).describe("Word or phrase being learned."),
          translation: z.string().min(1).max(Limit.cardText).describe("Translation into the user's language."),
          example: z
            .string()
            .max(Limit.cardText)
            .optional()
            .describe("Optional short sentence in the language being learned that uses the word, without translation."),
        }))
        .min(1)
        .max(Limit.words),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ name, topic, words }) => respond(() => bridge.send({ name, topic, words }, senderName())),
);

server.registerTool(
  "get_learning_progress",
  {
    title: "Get Learning Progress",
    description:
      "Requests the user's study progress from the Amigolang app on the iPhone: streak, daily activity, progress by " +
      "list, and the most recently studied words with how often each was missed. Use it before recommending new " +
      "words. The user must turn on Share Progress for this computer, and the iPhone shows a notification each time.",
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  () => respond(() => bridge.progress(senderName())),
);

server.registerTool(
  "resend_last_list",
  {
    title: "Resend Last List",
    description:
      "Sends a recently sent list again, for example when the iPhone reports that a list did not arrive. " +
      "This computer remembers the last 5 lists.",
    inputSchema: {
      position: z.number().int().min(1).max(5).optional().describe("1 is the newest list. Defaults to 1."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  ({ position }) => respond(() => bridge.resend({ position })),
);

server.registerTool(
  "bridge_status",
  {
    title: "Bridge Status",
    description: "Shows whether an iPhone is connected and which recent lists can be resent.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  () => respond(() => bridge.status()),
);

server.registerTool(
  "disconnect_iphone",
  {
    title: "Disconnect iPhone",
    description: "Disconnects the iPhone and removes the encryption key and saved lists from this computer.",
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
  () => respond(() => bridge.disconnect()),
);

await server.connect(new StdioServerTransport());
