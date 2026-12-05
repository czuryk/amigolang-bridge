import { randomBytes, randomInt } from "node:crypto";

import { PROGRESS_NUMBER_BASE, openHandshake, openProgress, progressBoxID, sealMessage } from "./crypto.js";
import { createPairingSession } from "./pairing.js";
import { describeProgress } from "./progress.js";
import { RelayError } from "./relay.js";
import {
  buildMessage,
  cleanText,
  exampleCount,
  fitMessage,
  fittingWordCount,
  withExamplesOnFirst,
} from "./wordList.js";

/** A problem the assistant should explain to the user. */
export class BridgeUserError extends Error {}

const NOT_CONNECTED = "No iPhone is connected. Call connect_iphone first.";
const PROGRESS_TIMEOUT_MS = 25_000;
const PROGRESS_POLL_MS = 1_500;
const PROGRESS_DRAIN_MS = 90_000;
const PROGRESS_DRAIN_POLL_MS = 5_000;

/** Advice for a list that does not fit in one push even without its examples. */
function tooLargeAdvice(message) {
  const total = message.w.length;
  if (exampleCount(message) === 0) {
    return `The list is too large for one push. About ${fittingWordCount(message)} of ${total} words fit. ` +
      "Send fewer words or shorter translations.";
  }
  const withoutExamples = fittingWordCount(withExamplesOnFirst(message, 0));
  return `The list is too large for one push, even without examples. About ${withoutExamples} of ${total} words ` +
    `fit without examples, or about ${fittingWordCount(message)} with examples. ` +
    "Send fewer words or shorter translations.";
}

/** Explains which examples were left out so that the list fits. */
function examplesNote(requested, sent) {
  const dropped = exampleCount(requested) - exampleCount(sent);
  if (dropped === 0) return "";
  const firstWithout = sent.w.findIndex((item, index) => item.length < requested.w[index].length);
  const what = exampleCount(sent) === 0
    ? `All ${dropped} examples were left out, because the list does not fit in one push with them.`
    : `Only the examples of the first ${firstWithout} words were sent, and the other ${dropped} were left out, ` +
      "because the list does not fit in one push with all of them.";
  return ` ${what} About ${fittingWordCount(requested)} words fit in one push with examples, so send smaller lists ` +
    "when every word needs an example. Tell the user.";
}

export function createBridge({
  relay,
  state,
  name,
  openWindow,
  log = () => {},
  progressTimeoutMs = PROGRESS_TIMEOUT_MS,
  progressPollMs = PROGRESS_POLL_MS,
  progressDrainMs = PROGRESS_DRAIN_MS,
  progressDrainPollMs = PROGRESS_DRAIN_POLL_MS,
}) {
  let pairing = null;

  function requireRelay() {
    if (!relay) throw new BridgeUserError("This build of the plugin has no relay address configured yet.");
  }

  async function requirePairing() {
    const saved = await state.load();
    if (!saved) throw new BridgeUserError(NOT_CONNECTED);
    return saved;
  }

  /** After a failed delivery the iPhone may have left a newer push address. */
  async function refreshAddress(saved) {
    const record = await relay.takeHandshake(saved.boxID);
    if (!record || record.kind !== "update") return null;
    const { address, issuedAt } = openHandshake(record.blob, saved);
    if (!(await state.updateAddress(address, issuedAt))) return null;
    return { ...saved, address, issuedAt };
  }

  async function deliver(saved, message) {
    const n = await state.allocateNumber();
    await push(saved, n, sealMessage(message, { encKey: saved.encKey, boxID: saved.boxID, n }));
  }

  /** Removes an answer that arrives after the tool gave up, so it does not wait on the relay for its expiry. */
  function drainLateAnswer(replyBox) {
    const deadline = Date.now() + progressDrainMs;
    const check = async () => {
      if (Date.now() >= deadline) return;
      const record = await relay.takeHandshake(replyBox).catch(() => null);
      if (!record) setTimeout(check, progressDrainPollMs).unref?.();
    };
    setTimeout(check, progressDrainPollMs).unref?.();
  }

  async function push(saved, n, payload) {
    try {
      await relay.send({ box: saved.boxID, address: saved.address, n, payload });
    } catch (error) {
      if (!(error instanceof RelayError)) throw error;
      if (error.code === "unregistered") {
        const updated = await refreshAddress(saved);
        if (updated) {
          // The ciphertext is bound to its number, so the retry reuses both.
          await relay.send({ box: updated.boxID, address: updated.address, n, payload });
          return;
        }
        throw new BridgeUserError(
          "The iPhone is not reachable right now. Ask the user to open Amigolang on the iPhone once, then try again.",
        );
      }
      if (error.code === "revoked") {
        await state.clearPairing();
        throw new BridgeUserError("The iPhone disconnected this computer. Call connect_iphone to pair again.");
      }
      if (error.code === "rate_limited") {
        throw new BridgeUserError("Too many lists were sent recently. Try again later.");
      }
      if (error.code === "network") {
        throw new BridgeUserError("Could not reach the relay. Check the internet connection and try again.");
      }
      throw new BridgeUserError(`The relay refused the list (${error.code}).`);
    }
  }

  return {
    async connect({ replace = false } = {}) {
      requireRelay();
      if (pairing?.state === "waiting") {
        return "The pairing window is already open. Scan the code in Amigolang: " +
          "Options, AI Assistant, Connect Computer.";
      }
      const existing = await state.load();
      if (existing && !replace) {
        return `An iPhone is already connected to "${existing.computerName}". Use replace: true to pair again.`;
      }

      pairing = createPairingSession({
        relay,
        name,
        openWindow,
        log,
        onPaired: (result) => state.savePairing(result),
        onConfirmed: async () => {
          if (existing) await relay.revoke(existing.boxID, existing.address).catch(() => {});
        },
        onUnconfirmed: () => state.clearPairing(),
      });
      try {
        await pairing.start();
      } catch {
        pairing = null;
        throw new BridgeUserError("Could not open the pairing window on this computer.");
      }
      return "A window with a QR code is open on this computer. On the iPhone, open Amigolang, then Options, " +
        "AI Assistant, Connect Computer, and scan it. The code expires in 5 minutes. Call bridge_status to confirm.";
    },

    async send({ name: listName, topic, words }, sender) {
      requireRelay();
      const saved = await requirePairing();
      const { message: requested, error } = buildMessage({ name: listName, topic, words }, sender);
      if (error) throw new BridgeUserError(error);

      const message = fitMessage(requested);
      if (!message) throw new BridgeUserError(tooLargeAdvice(requested));

      // History keeps the list as sent, so a resend fits too.
      await state.remember(saved, message);
      await deliver(saved, message);
      return `Sent "${message.l}" with ${message.w.length} words. It is waiting on the iPhone, ` +
        "where the user can review it and tap Add or Discard." + examplesNote(requested, message);
    },

    async resend({ position = 1 } = {}) {
      requireRelay();
      const saved = await requirePairing();
      const items = await state.history(saved);
      const message = items[position - 1];
      if (!message) throw new BridgeUserError("There is no saved list at that position.");
      await deliver(saved, message);
      return `Sent "${message.l}" again with ${message.w.length} words.`;
    },

    /** Asks the iPhone for fresh study data and waits for its encrypted answer. */
    async progress(sender) {
      requireRelay();
      const saved = await requirePairing();
      const requestID = randomBytes(16).toString("base64url");
      const n = PROGRESS_NUMBER_BASE + randomInt(2 ** 40);
      const request = { v: 1, k: "progress", r: requestID, t: Date.now(), s: cleanText(sender ?? "AI", 20) || "AI" };
      await push(saved, n, sealMessage(request, { encKey: saved.encKey, boxID: saved.boxID, n }));

      const replyBox = progressBoxID(saved.encKey, requestID);
      const deadline = Date.now() + progressTimeoutMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, progressPollMs));
        const record = await relay.takeHandshake(replyBox).catch(() => null);
        if (!record) continue;

        const answer = openProgress(record.blob, { encKey: saved.encKey, boxID: saved.boxID, requestID });
        if (answer.ok === true && answer.report) return describeProgress(answer.report);
        if (answer.error === "sharing_off") {
          throw new BridgeUserError(
            "Progress sharing is off for this computer. Ask the user to turn on Share Progress in Amigolang: " +
              "Options, AI Assistant, then try again.",
          );
        }
        if (answer.error === "no_data") throw new BridgeUserError("The iPhone has no study progress to share yet.");
        throw new BridgeUserError("The iPhone could not prepare its progress.");
      }
      drainLateAnswer(replyBox);
      throw new BridgeUserError(
        "The iPhone did not answer. Check that it is online, notifications are allowed for Amigolang, and the app " +
          "is up to date, then try again.",
      );
    },

    async status() {
      const saved = await state.load();
      const lines = [];
      if (pairing?.state === "waiting") lines.push("Pairing window is open, waiting for the iPhone to scan the code.");
      if (pairing?.state === "expired") lines.push("The last pairing code expired.");
      if (pairing?.state === "failed") lines.push("The last pairing attempt failed. Call connect_iphone to try again.");
      if (saved) {
        const recent = await state.history(saved);
        lines.push(`Connected. This computer appears on the iPhone as "${saved.computerName}".`);
        lines.push(`Lists available to resend: ${recent.length}.`);
        recent.forEach((item, index) => lines.push(`${index + 1}. ${item.l} (${item.w.length} words)`));
      } else if (lines.length === 0) {
        lines.push("No iPhone is connected.");
      }
      if (!relay) lines.push("This build of the plugin has no relay address configured yet.");
      return lines.join("\n");
    },

    async disconnect() {
      pairing?.cancel();
      pairing = null;
      const saved = await state.load();
      if (!saved) return "No iPhone is connected.";
      if (relay) {
        await relay.revoke(saved.boxID, saved.address).catch(() => {});
      }
      await state.clearPairing();
      return "Disconnected. The encryption key and saved lists were removed from this computer.";
    },
  };
}
