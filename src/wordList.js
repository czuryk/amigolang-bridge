import { deflate } from "./crypto.js";

export const Limit = Object.freeze({
  words: 100,
  name: 45,
  cardText: 300,
  payloadChars: 3200,
});

const SEALED_OVERHEAD_BYTES = 12 + 16;
// The iPhone refuses a list that expands past this, however well it compresses.
const MAX_INFLATED_BYTES = 64 * 1024;

/** Same cleanup as the iPhone: plain text, single spaces, no control or invisible formatting characters. */
export function cleanText(text, limit) {
  const cleaned = String(text)
    .replace(/\s/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/ +/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, limit).join("").trim();
}

/** Builds the message, or returns the reason it cannot be sent. */
export function buildMessage({ name, topic, words }, sender) {
  const listName = cleanText(name ?? "", Limit.name);
  if (!listName) return { error: "The list needs a name." };

  const seen = new Set();
  const pairs = [];
  for (const item of words ?? []) {
    const word = cleanText(item?.word ?? "", Limit.cardText);
    const translation = cleanText(item?.translation ?? "", Limit.cardText);
    const key = word.toLocaleLowerCase();
    if (!word || !translation || seen.has(key)) continue;
    seen.add(key);
    // An example travels as an optional third element, which older versions of the app ignore.
    const example = cleanText(item?.example ?? "", Limit.cardText);
    pairs.push(example ? [word, translation, example] : [word, translation]);
  }
  if (pairs.length === 0) return { error: "The list has no valid word and translation pairs." };
  if (pairs.length > Limit.words) {
    return { error: `The list has ${pairs.length} words. The limit is ${Limit.words} at a time.` };
  }

  const message = { v: 1, s: cleanText(sender ?? "AI", 20) || "AI", l: listName, w: pairs };
  const cleanTopic = cleanText(topic ?? "", Limit.name);
  if (cleanTopic) message.t = cleanTopic;
  return { message };
}

/** Length of the encrypted field for this message. */
export function sealedLength(message) {
  return Math.ceil(((deflate(message).length + SEALED_OVERHEAD_BYTES) * 4) / 3);
}

/** Whether the message fits in one push and the iPhone accepts it after decompression. */
export function fitsOnePush(message) {
  return sealedLength(message) <= Limit.payloadChars &&
    Buffer.byteLength(JSON.stringify(message), "utf8") <= MAX_INFLATED_BYTES;
}

/** The largest count up to `total` that fits. A larger count never makes the message smaller. */
function largestFitting(total, fits) {
  let low = 0;
  let high = total;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return low;
}

/** The largest number of leading words that fits in one push. */
export function fittingWordCount(message) {
  return largestFitting(message.w.length, (count) => fitsOnePush({ ...message, w: message.w.slice(0, count) }));
}

/** The number of words that carry an example. */
export function exampleCount(message) {
  return message.w.filter((item) => item.length > 2).length;
}

/** The message with examples only on the first `count` words. */
export function withExamplesOnFirst(message, count) {
  return { ...message, w: message.w.map((item, index) => (index < count ? item : item.slice(0, 2))) };
}

/**
 * The message that fits in one push, or `null` when even its words and translations do not fit.
 *
 * Examples are the optional part, so they go before any word does: they stay on as many leading words as fit and are
 * left out on the rest.
 */
export function fitMessage(message) {
  if (fitsOnePush(message)) return message;
  if (exampleCount(message) === 0) return null;
  const count = largestFitting(message.w.length, (kept) => fitsOnePush(withExamplesOnFirst(message, kept)));
  const fitted = withExamplesOnFirst(message, count);
  return fitsOnePush(fitted) ? fitted : null;
}
