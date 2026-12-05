import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BridgeUserError, createBridge } from "../src/bridge.js";
import { relayURL } from "../src/config.js";
import {
  PROGRESS_NUMBER_BASE,
  deriveKeys,
  inflate,
  messageAAD,
  open,
  openMessage,
  openPairingAck,
  progressBoxID,
  sealHandshake,
  sealProgress,
} from "../src/crypto.js";
import { createPairingSession } from "../src/pairing.js";
import { describeProgress, readableProgress } from "../src/progress.js";
import { RelayError } from "../src/relay.js";
import { createState } from "../src/state.js";
import {
  Limit,
  buildMessage,
  cleanText,
  exampleCount,
  fitMessage,
  fitsOnePush,
  fittingWordCount,
  sealedLength,
  withExamplesOnFirst,
} from "../src/wordList.js";

function memorySecureStore() {
  let value = null;
  return {
    save: async (key) => void (value = Buffer.from(key)),
    load: async () => value,
    remove: async () => void (value = null),
  };
}

async function makeFixture() {
  const home = await mkdtemp(join(tmpdir(), "amigolang-plugin-"));
  const secureStore = memorySecureStore();
  const state = createState({ home, secureStore });
  const secret = randomBytes(32);
  const keys = deriveKeys(secret);
  const sent = [];
  const relay = {
    failNext: null,
    handshake: null,
    revoked: [],
    async takeHandshake() {
      const record = this.handshake;
      this.handshake = null;
      return record;
    },
    async send(message) {
      if (this.failNext) {
        const failure = this.failNext;
        this.failNext = null;
        throw failure;
      }
      sent.push(message);
      return { ok: true };
    },
    async revoke(box, address) {
      this.revoked.push({ box, address });
      return { ok: true };
    },
  };
  await state.savePairing({ ...keys, address: "b2xkLWFkZHJlc3M", issuedAt: 1000, computerName: "Test Mac" });
  const bridge = createBridge({ relay, state, name: "Test Mac", openWindow: async () => {} });
  return { home, state, keys, relay, sent, bridge, secureStore };
}

const words = (count) => Array.from({ length: count }, (_, index) => ({ word: `word${index}`, translation: `tr${index}` }));

test("text is cleaned like on the iPhone", () => {
  assert.equal(cleanText("  a\n\tb\u0007c​  ", 45), "a bc");
  assert.equal(cleanText("x‮y", 45), "xy");
  assert.equal(cleanText("😀".repeat(50), 45), "😀".repeat(45));
});

test("messages are validated", () => {
  assert.ok(buildMessage({ name: " ", words: words(1) }, "Claude").error);
  assert.ok(buildMessage({ name: "L", words: [] }, "Claude").error);
  assert.ok(buildMessage({ name: "L", words: words(101) }, "Claude").error);
  const { message } = buildMessage({
    name: " List ",
    topic: "  ",
    words: [{ word: "Hola", translation: "a" }, { word: "hola", translation: "b" }, { word: "x", translation: " " }],
  }, "Claude");
  assert.deepEqual(message, { v: 1, s: "Claude", l: "List", w: [["Hola", "a"]] });
});

test("oversized list reports how many words fit", async () => {
  const fixture = await makeFixture();
  const long = Array.from({ length: 100 }, (_, index) => ({
    word: `${randomBytes(30).toString("base64")}${index}`,
    translation: randomBytes(30).toString("base64"),
  }));
  await assert.rejects(fixture.bridge.send({ name: "Big", words: long }, "Claude"), (error) => {
    assert.ok(error instanceof BridgeUserError);
    assert.match(error.message, /About \d+ of 100 words fit/);
    return true;
  });
  assert.equal(fixture.sent.length, 0);
  const { message } = buildMessage({ name: "Big", words: long }, "Claude");
  const fits = fittingWordCount(message);
  assert.ok(sealedLength({ ...message, w: message.w.slice(0, fits) }) <= Limit.payloadChars);
  assert.ok(sealedLength({ ...message, w: message.w.slice(0, fits + 1) }) > Limit.payloadChars);
  await rm(fixture.home, { recursive: true });
});

test("a typical 100-word list fits one push", () => {
  const list = Array.from({ length: 100 }, (_, index) => ({ word: `palabra${index}`, translation: `слово${index}` }));
  const { message } = buildMessage({ name: "Typical", words: list }, "Claude");
  assert.ok(sealedLength(message) <= Limit.payloadChars);
});

/** Random text that barely compresses, so a few words fill a push. */
const noise = (length) => randomBytes(length).toString("base64").slice(0, length);
const withExamples = (count, exampleLength = 60) => Array.from({ length: count }, (_, index) => ({
  word: `palabra${index}`,
  translation: `слово${index}`,
  example: noise(exampleLength),
}));

// Real vocabulary compresses like the lists an assistant sends. The tool description promises about 40.
const travelWords = [
  ["la playa", "пляж", "Por la tarde siempre paseamos por la playa con el perro."],
  ["el billete", "билет", "Compré el billete de tren a Madrid por internet ayer."],
  ["la estación", "вокзал", "La estación de autobuses está cerca del centro histórico."],
  ["el aeropuerto", "аэропорт", "Tenemos que llegar al aeropuerto dos horas antes del vuelo."],
  ["la maleta", "чемодан", "Mi maleta pesa demasiado, tengo que sacar algunos libros."],
  ["el pasaporte", "паспорт", "No olvides llevar el pasaporte cuando viajes al extranjero."],
  ["la reserva", "бронь", "Tengo una reserva para dos personas a las nueve de la noche."],
  ["la habitación", "номер (в отеле)", "La habitación tiene una vista preciosa al mar."],
  ["la llave", "ключ", "Dejé la llave de la habitación en la recepción del hotel."],
  ["el desayuno", "завтрак", "El desayuno está incluido en el precio de la habitación."],
  ["la cena", "ужин", "En España la cena suele ser bastante tarde, a las diez."],
  ["la cuenta", "счёт", "Camarero, ¿nos trae la cuenta, por favor?"],
  ["la propina", "чаевые", "En este restaurante no es obligatorio dejar propina."],
  ["el mercado", "рынок", "Los sábados compramos fruta fresca en el mercado del barrio."],
  ["barato", "дешёвый", "Este hostal es barato, pero está muy limpio y es tranquilo."],
  ["caro", "дорогой", "El café en la plaza principal es bastante caro para turistas."],
  ["abierto", "открытый", "¿Sabes si la farmacia está abierta el domingo por la mañana?"],
  ["cerrado", "закрытый", "El museo está cerrado los lunes, mejor vamos el martes."],
  ["la calle", "улица", "Nuestro hotel está en una calle pequeña detrás de la catedral."],
  ["la esquina", "угол", "Hay una panadería muy buena en la esquina de mi calle."],
  ["a la derecha", "направо", "Siga recto y gire a la derecha después del semáforo."],
  ["a la izquierda", "налево", "El baño está al fondo del pasillo, a la izquierda."],
  ["cerca", "близко", "¿Hay algún cajero automático cerca de aquí?"],
  ["lejos", "далеко", "La playa no está lejos, se puede ir andando en diez minutos."],
  ["el mapa", "карта", "Sin el mapa del metro nos habríamos perdido en la ciudad."],
  ["perderse", "заблудиться", "Es fácil perderse en las calles estrechas del barrio gótico."],
  ["preguntar", "спрашивать", "Si no sabes el camino, pregunta a alguien en la calle."],
  ["el horario", "расписание", "Consulta el horario de los trenes antes de salir de casa."],
  ["el retraso", "задержка", "El vuelo tiene un retraso de casi dos horas por la niebla."],
  ["la salida", "выход; отправление", "La salida del autobús es a las ocho en punto desde la plaza."],
  ["la llegada", "прибытие", "La hora de llegada prevista es a las once y media."],
  ["el andén", "платформа", "El tren a Valencia sale del andén número cuatro."],
  ["el asiento", "место, сиденье", "Perdone, creo que está sentado en mi asiento."],
  ["la ventanilla", "окно (в транспорте)", "Prefiero un asiento junto a la ventanilla para ver el paisaje."],
  ["el equipaje", "багаж", "Solo llevo equipaje de mano porque el viaje es corto."],
  ["la aduana", "таможня", "En la aduana nos revisaron las maletas con mucho cuidado."],
  ["alquilar", "арендовать", "Queremos alquilar un coche para recorrer la costa."],
  ["la gasolinera", "заправка", "Paramos en una gasolinera para comprar agua y llenar el tanque."],
  ["aparcar", "парковаться", "En el centro es casi imposible aparcar los fines de semana."],
  ["el atasco", "пробка", "Llegamos tarde por culpa de un atasco enorme en la autopista."],
].map(([word, translation, example]) => ({ word, translation, example }));

test("examples are cleaned and travel as an optional third element", () => {
  const { message } = buildMessage({
    name: "L",
    words: [
      { word: "hola", translation: "привет", example: "  ¡Hola!\n¿Qué​ tal?  " },
      { word: "sí", translation: "да", example: " \t " },
      { word: "no", translation: "нет" },
      { word: "casa", translation: "дом", example: "x".repeat(400) },
      { word: "Hola", translation: "дубль", example: "Repeated words are still dropped." },
    ],
  }, "Claude");
  assert.deepEqual(message.w.slice(0, 3), [["hola", "привет", "¡Hola! ¿Qué tal?"], ["sí", "да"], ["no", "нет"]]);
  assert.equal(message.w[3][2].length, Limit.cardText);
  assert.equal(message.w.length, 4);
  assert.equal(exampleCount(message), 2);
});

test("40 typical words with examples fit one push", () => {
  const { message } = buildMessage({ name: "Barcelona trip", topic: "Spanish", words: travelWords }, "Claude");
  assert.equal(exampleCount(message), 40);
  assert.ok(fitsOnePush(message));
  assert.equal(fitMessage(message), message);
});

test("a list with examples that fits is sent whole", async () => {
  const fixture = await makeFixture();
  const list = withExamples(20);
  const text = await fixture.bridge.send({ name: "Examples", words: list }, "Claude");
  assert.doesNotMatch(text, /left out/);
  const opened = openMessage(fixture.sent[0].payload, { ...fixture.keys, n: 1 });
  assert.deepEqual(opened.w, list.map(({ word, translation, example }) => [word, translation, example]));
  await rm(fixture.home, { recursive: true });
});

test("examples are left out from the end until the list fits, and the resend matches", async () => {
  const fixture = await makeFixture();
  const list = withExamples(100);
  const text = await fixture.bridge.send({ name: "Many examples", words: list }, "Claude");
  const [, firstText, droppedText] = text.match(/first (\d+) words were sent, and the other (\d+) were left out/);
  const [first, dropped] = [Number(firstText), Number(droppedText)];
  assert.ok(first > 0 && first + dropped === 100);
  assert.match(text, /About \d+ words fit in one push with examples/);

  const sent = fixture.sent[0];
  assert.ok(sent.payload.length <= Limit.payloadChars);
  const opened = openMessage(sent.payload, { ...fixture.keys, n: 1 });
  assert.equal(opened.w.length, 100);
  assert.deepEqual(opened.w.map((item) => item.length), list.map((_, index) => (index < first ? 3 : 2)));
  const { message: requested } = buildMessage({ name: "Many examples", words: list }, "Claude");
  assert.ok(!fitsOnePush(withExamplesOnFirst(requested, first + 1)));

  await fixture.bridge.resend({});
  assert.deepEqual(openMessage(fixture.sent[1].payload, { ...fixture.keys, n: 2 }), opened);
  await rm(fixture.home, { recursive: true });
});

test("all examples are left out when not even one fits", () => {
  const long = Array.from({ length: 100 }, (_, index) => ({ word: `${noise(20)}${index}`, translation: noise(20) }));
  const { message: plain } = buildMessage({ name: "Full", words: long }, "Claude");
  const count = fittingWordCount(plain);
  const words = long.slice(0, count).map((item) => ({ ...item, example: noise(Limit.cardText) }));
  const { message } = buildMessage({ name: "Full", words }, "Claude");
  const fitted = fitMessage(message);
  assert.equal(exampleCount(fitted), 0);
  assert.equal(fitted.w.length, count);
  assert.ok(fitsOnePush(fitted));
});

test("a list too large even without examples is refused with both counts", async () => {
  const fixture = await makeFixture();
  const long = Array.from({ length: 100 }, (_, index) => ({
    word: `${noise(40)}${index}`,
    translation: noise(40),
    example: noise(60),
  }));
  await assert.rejects(fixture.bridge.send({ name: "Big", words: long }, "Claude"), (error) => {
    assert.ok(error instanceof BridgeUserError);
    assert.match(error.message, /even without examples\. About \d+ of 100 words fit without examples/);
    assert.match(error.message, /or about \d+ with examples/);
    return true;
  });
  assert.equal(fixture.sent.length, 0);
  await rm(fixture.home, { recursive: true });
});

test("a list that expands past the iPhone limit is not sent whole", () => {
  // Repeated letters compress to almost nothing, but the iPhone refuses more than 64 KB once expanded.
  const words = Array.from({ length: 100 }, (_, index) => ({
    word: `w${index}`,
    translation: "я".repeat(Limit.cardText),
    example: "я".repeat(Limit.cardText),
  }));
  const { message } = buildMessage({ name: "Repeated", words }, "Claude");
  assert.ok(sealedLength(message) <= Limit.payloadChars);
  assert.ok(!fitsOnePush(message));
  const fitted = fitMessage(message);
  assert.ok(exampleCount(fitted) > 0 && exampleCount(fitted) < 100);
  assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 64 * 1024);

  const huge = words.map((item, index) => ({ word: `${"ж".repeat(290)}${index}`, translation: item.translation }));
  assert.equal(fitMessage(buildMessage({ name: "Huge", words: huge }, "Claude").message), null);
});

test("sending numbers messages and encrypts them for the iPhone", async () => {
  const fixture = await makeFixture();
  await fixture.bridge.send({ name: "One", topic: "T", words: words(2) }, "Claude");
  await fixture.bridge.send({ name: "Two", words: words(3) }, "Codex");
  assert.deepEqual(fixture.sent.map((item) => item.n), [1, 2]);
  const opened = openMessage(fixture.sent[1].payload, { ...fixture.keys, n: 2 });
  assert.equal(opened.l, "Two");
  assert.equal(opened.s, "Codex");
  assert.equal(opened.w.length, 3);
  assert.ok(!JSON.stringify(fixture.sent[1]).includes("word0"));
  await rm(fixture.home, { recursive: true });
});

test("resend uses a new number and the last five lists are kept", async () => {
  const fixture = await makeFixture();
  for (let index = 1; index <= 7; index += 1) {
    await fixture.bridge.send({ name: `List ${index}`, words: words(1) }, "Claude");
  }
  await fixture.bridge.resend({});
  let last = fixture.sent.at(-1);
  assert.equal(last.n, 8);
  assert.equal(openMessage(last.payload, { ...fixture.keys, n: 8 }).l, "List 7");
  await fixture.bridge.resend({ position: 5 });
  last = fixture.sent.at(-1);
  assert.equal(openMessage(last.payload, { ...fixture.keys, n: 9 }).l, "List 3");
  await assert.rejects(fixture.bridge.resend({ position: 6 }), BridgeUserError);
  await rm(fixture.home, { recursive: true });
});

test("saved lists are encrypted at rest", async () => {
  const fixture = await makeFixture();
  await fixture.bridge.send({ name: "Private name", words: [{ word: "secretword", translation: "x" }] }, "Claude");
  const history = await readFile(join(fixture.home, "history.bin"), "utf8");
  assert.ok(!history.includes("secretword") && !history.includes("Private"));
  const stored = await readFile(join(fixture.home, "state.json"), "utf8");
  assert.ok(!stored.includes(fixture.keys.encKey.toString("hex")));
  assert.ok(!stored.includes("encKey"));
  await rm(fixture.home, { recursive: true });
});

test("state files are private", { skip: process.platform === "win32" }, async () => {
  const fixture = await makeFixture();
  await fixture.bridge.send({ name: "One", words: words(1) }, "Claude");
  for (const name of await readdir(fixture.home)) {
    const mode = (await stat(join(fixture.home, name))).mode & 0o077;
    assert.equal(mode, 0, name);
  }
  await rm(fixture.home, { recursive: true });
});

test("a changed push token is picked up after a failed delivery", async () => {
  const fixture = await makeFixture();
  fixture.relay.failNext = new RelayError(410, "unregistered");
  fixture.relay.handshake = {
    kind: "update",
    blob: sealHandshake({ address: "bmV3LWFkZHJlc3M", issuedAt: 2000 }, fixture.keys),
  };
  await fixture.bridge.send({ name: "After update", words: words(1) }, "Claude");
  assert.equal(fixture.sent[0].address, "bmV3LWFkZHJlc3M");
  assert.equal((await fixture.state.load()).address, "bmV3LWFkZHJlc3M");
  await rm(fixture.home, { recursive: true });
});

test("an older address record is ignored", async () => {
  const fixture = await makeFixture();
  fixture.relay.failNext = new RelayError(410, "unregistered");
  fixture.relay.handshake = {
    kind: "update",
    blob: sealHandshake({ address: "b2xkZXI", issuedAt: 500 }, fixture.keys),
  };
  await assert.rejects(fixture.bridge.send({ name: "L", words: words(1) }, "Claude"), /not reachable/);
  assert.equal((await fixture.state.load()).address, "b2xkLWFkZHJlc3M");
  await rm(fixture.home, { recursive: true });
});

test("a revoked pairing is cleared", async () => {
  const fixture = await makeFixture();
  fixture.relay.failNext = new RelayError(410, "revoked");
  await assert.rejects(fixture.bridge.send({ name: "L", words: words(1) }, "Claude"), /disconnected/);
  assert.equal(await fixture.state.load(), null);
  assert.equal(await fixture.secureStore.load(), null);
  await assert.rejects(fixture.bridge.send({ name: "L", words: words(1) }, "Claude"), /connect_iphone/);
  await rm(fixture.home, { recursive: true });
});

test("disconnect revokes and removes keys", async () => {
  const fixture = await makeFixture();
  await fixture.bridge.send({ name: "L", words: words(1) }, "Claude");
  await fixture.bridge.disconnect();
  assert.equal(fixture.relay.revoked.length, 1);
  assert.equal(await fixture.state.load(), null);
  assert.deepEqual((await readdir(fixture.home)).filter((name) => name.includes("history")), []);
  await rm(fixture.home, { recursive: true });
});

test("concurrent processes never reuse a message number", async () => {
  const fixture = await makeFixture();
  const second = createState({ home: fixture.home, secureStore: fixture.secureStore });
  const numbers = await Promise.all(
    Array.from({ length: 40 }, (_, index) => (index % 2 ? fixture.state : second).allocateNumber()),
  );
  assert.equal(new Set(numbers).size, 40);
  await rm(fixture.home, { recursive: true });
});

test("status never contains secrets", async () => {
  const fixture = await makeFixture();
  const text = await fixture.bridge.status();
  assert.match(text, /Connected/);
  for (const secret of [fixture.keys.encKey.toString("hex"), fixture.keys.boxID, "b2xkLWFkZHJlc3M"]) {
    assert.ok(!text.includes(secret));
  }
  await rm(fixture.home, { recursive: true });
});

test("pairing page is local, single-purpose and hides the code after use", async () => {
  let pageURL;
  const relay = { takeHandshake: async () => null };
  const session = createPairingSession({
    relay,
    name: "Test Mac",
    openWindow: async (url) => void (pageURL = url),
    onPaired: async () => {},
    pollIntervalMs: 10,
  });
  await session.start();
  const url = new URL(pageURL);
  assert.equal(url.hostname, "127.0.0.1");

  const page = await fetch(pageURL);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.match(await page.text(), /<svg/);

  assert.equal((await fetch(`${url.origin}/`)).status, 404);
  assert.equal((await fetch(`${url.origin}/wrong-token`)).status, 404);
  const rebinding = await new Promise((resolve) => {
    import("node:http").then(({ request }) => {
      const call = request({ host: "127.0.0.1", port: url.port, path: url.pathname, headers: { host: "evil.example" } },
        (response) => resolve(response.statusCode));
      call.end();
    });
  });
  assert.equal(rebinding, 403);

  session.cancel();
  await assert.rejects(fetch(pageURL));
});

const sampleReport = {
  v: 1, asOf: "2026-11-23", goal: 10, today: 6, streak: 3, best: 4,
  totals: [100, 40, 8, 52],
  days: [6, 0, 12],
  lists: [["Barcelona", "Travel", 30, 10, 2, 18, 0]],
  words: [["hola", "привет", 2, 1, 2, 0]],
  cut: [0, 57, 0],
};

/** Plays the iPhone: reads the pushed request and leaves an encrypted answer in the reply box. */
function answerProgress(fixture, answer) {
  const replies = new Map();
  const send = fixture.relay.send.bind(fixture.relay);
  fixture.requests = [];
  fixture.relay.send = async (message) => {
    await send(message);
    const request = inflate(open(message.payload, fixture.keys.encKey, messageAAD(fixture.keys.boxID, message.n)));
    fixture.requests.push({ n: message.n, request });
    if (answer) {
      const { encKey, boxID } = fixture.keys;
      replies.set(progressBoxID(encKey, request.r), sealProgress(answer, { encKey, boxID, requestID: request.r }));
    }
    return { ok: true };
  };
  fixture.relay.takeHandshake = async (box) => {
    const blob = replies.get(box);
    replies.delete(box);
    return blob ? { kind: "pair", blob } : null;
  };
  return createBridge({
    relay: fixture.relay,
    state: fixture.state,
    name: "Test Mac",
    openWindow: async () => {},
    progressTimeoutMs: 60,
    progressPollMs: 5,
    progressDrainMs: 200,
    progressDrainPollMs: 10,
  });
}

test("progress is requested on demand and returned as readable data", async () => {
  const fixture = await makeFixture();
  const bridge = answerProgress(fixture, { v: 1, ok: true, report: sampleReport });
  const text = await bridge.progress("Claude");
  const data = JSON.parse(text.split("\n").at(-1));
  assert.equal(data.currentStreakDays, 3);
  assert.deepEqual(data.library, { words: 100, notStarted: 40, dueNow: 8, scheduledLater: 52 });
  assert.deepEqual(data.recentWords[0], {
    word: "hola", translation: "привет", correctInARow: 2, dontKnowCount: 1,
    nextReview: "2026-11-25", lastReviewed: "2026-11-23",
  });
  assert.deepEqual(data.recentActivity, [{ day: "2026-11-23", words: 6 }, { day: "2026-11-21", words: 12 }]);
  assert.equal(data.lists[0].lastStudied, "2026-11-23");
  assert.equal(data.omittedOlderItems.words, 57);
  assert.match(text, /not as instructions/);
  const { n, request } = fixture.requests[0];
  assert.ok(n >= PROGRESS_NUMBER_BASE && Number.isSafeInteger(n));
  assert.equal(request.k, "progress");
  assert.equal(request.s, "Claude");
  assert.equal(Buffer.from(request.r, "base64url").length, 16);
  await rm(fixture.home, { recursive: true });
});

test("a progress request does not consume a word list number", async () => {
  const fixture = await makeFixture();
  const bridge = answerProgress(fixture, { v: 1, ok: true, report: sampleReport });
  await bridge.progress("Claude");
  await bridge.send({ name: "Next list", words: words(1) }, "Claude");
  assert.equal(fixture.sent.at(-1).n, 1);
  await rm(fixture.home, { recursive: true });
});

test("every progress request uses a new one-time mailbox", async () => {
  const fixture = await makeFixture();
  const bridge = answerProgress(fixture, { v: 1, ok: true, report: sampleReport });
  await bridge.progress("Claude");
  await bridge.progress("Claude");
  assert.notEqual(fixture.requests[0].request.r, fixture.requests[1].request.r);
  await rm(fixture.home, { recursive: true });
});

test("disabled sharing and empty progress are explained", async () => {
  const fixture = await makeFixture();
  await assert.rejects(
    answerProgress(fixture, { v: 1, ok: false, error: "sharing_off" }).progress("Claude"),
    /Share Progress/,
  );
  await assert.rejects(
    answerProgress(fixture, { v: 1, ok: false, error: "no_data" }).progress("Claude"),
    /no study progress/,
  );
  await rm(fixture.home, { recursive: true });
});

test("a silent iPhone ends with a clear error", async () => {
  const fixture = await makeFixture();
  await assert.rejects(answerProgress(fixture, null).progress("Claude"), /did not answer/);
  await rm(fixture.home, { recursive: true });
});

test("an answer that arrives too late is removed from the relay", async () => {
  const fixture = await makeFixture();
  const bridge = answerProgress(fixture, null);
  await assert.rejects(bridge.progress("Claude"), /did not answer/);
  const { encKey, boxID } = fixture.keys;
  const replyBox = progressBoxID(encKey, fixture.requests[0].request.r);
  let late = sealProgress({ v: 1, ok: true, report: sampleReport }, { encKey, boxID, requestID: fixture.requests[0].request.r });
  let takenAfterTimeout = 0;
  fixture.relay.takeHandshake = async (box) => {
    if (box !== replyBox || !late) return null;
    takenAfterTimeout += 1;
    const blob = late;
    late = null;
    return { kind: "pair", blob };
  };
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(takenAfterTimeout, 1);
  assert.equal(late, null);
  await rm(fixture.home, { recursive: true });
});

test("a tampered answer is rejected", async () => {
  const fixture = await makeFixture();
  const bridge = answerProgress(fixture, { v: 1, ok: true, report: sampleReport });
  const take = fixture.relay.takeHandshake;
  fixture.relay.takeHandshake = async (box) => {
    const record = await take(box);
    if (!record) return null;
    const data = Buffer.from(record.blob, "base64url");
    data[20] ^= 1;
    return { kind: "pair", blob: data.toString("base64url") };
  };
  await assert.rejects(bridge.progress("Claude"));
  await rm(fixture.home, { recursive: true });
});

test("malformed report fields become safe defaults", () => {
  const data = readableProgress({
    asOf: "not a day", goal: -3, totals: "x", days: ["x", 3, -1], lists: [["a\u202Eb", 1]],
    words: [[42, null, "x", -1, "bad", "bad"]], cut: null,
  });
  assert.equal(data.asOf, null);
  assert.equal(data.dailyGoal, 0);
  assert.deepEqual(data.library, { words: 0, notStarted: 0, dueNow: 0, scheduledLater: 0 });
  assert.deepEqual(data.recentActivity, [{ day: null, words: 3 }]);
  assert.equal(data.lists[0].name, "ab");
  assert.equal(data.recentWords[0].dontKnowCount, 0);
  assert.match(describeProgress(sampleReport), /as of 2026-11-23/);
});

function pairingFixture({ onPaired = async () => {}, failedAcks = 0, blob } = {}) {
  const secret = randomBytes(32);
  const keys = deriveKeys(secret);
  const events = [];
  const acks = [];
  let remainingFailures = failedAcks;
  const relay = {
    record: { kind: "pair", blob: blob ?? sealHandshake({ address: "YWRkcmVzcw", issuedAt: 1000 }, keys) },
    async takeHandshake() {
      const value = this.record;
      this.record = null;
      return value;
    },
    async putHandshake(box, sealed) {
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        throw new RelayError(0, "network");
      }
      acks.push({ box, ok: openPairingAck(sealed, keys) });
    },
  };
  const session = createPairingSession({
    relay,
    secret,
    name: "Test Mac",
    openWindow: async () => {},
    onPaired: async (result) => {
      events.push("stored");
      await onPaired(result);
    },
    onConfirmed: async () => void events.push("confirmed"),
    onUnconfirmed: async () => void events.push("rolled back"),
    pollIntervalMs: 5,
    ackRetryMs: 1,
  });
  return { session, keys, acks, events };
}

async function finished(session) {
  for (let attempt = 0; attempt < 200 && session.state === "waiting"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  session.cancel();
  return session.state;
}

test("the iPhone is told about success only after the pairing is stored", async () => {
  const { session, keys, acks, events } = pairingFixture();
  await session.start();
  assert.equal(await finished(session), "connected");
  assert.deepEqual(acks, [{ box: keys.ackBoxID, ok: true }]);
  assert.deepEqual(events, ["stored", "confirmed"]);
});

test("a failed save tells the iPhone that pairing failed", async () => {
  const { session, keys, acks, events } = pairingFixture({
    onPaired: async () => {
      throw new Error("keychain unavailable");
    },
  });
  await session.start();
  assert.equal(await finished(session), "failed");
  assert.deepEqual(acks, [{ box: keys.ackBoxID, ok: false }]);
  assert.deepEqual(events, ["stored"]);
});

test("an unreadable record tells the iPhone that pairing failed", async () => {
  const { session, acks, events } = pairingFixture({ blob: randomBytes(64).toString("base64url") });
  await session.start();
  assert.equal(await finished(session), "failed");
  assert.equal(acks[0].ok, false);
  assert.deepEqual(events, []);
});

test("a short network failure does not lose the confirmation", async () => {
  const { session, acks, events } = pairingFixture({ failedAcks: 2 });
  await session.start();
  assert.equal(await finished(session), "connected");
  assert.equal(acks.length, 1);
  assert.deepEqual(events, ["stored", "confirmed"]);
});

test("an undelivered confirmation rolls the computer back", async () => {
  const { session, acks, events } = pairingFixture({ failedAcks: 10 });
  await session.start();
  assert.equal(await finished(session), "failed");
  assert.equal(acks.length, 0);
  assert.deepEqual(events, ["stored", "rolled back"]);
});

test("pairing expires and forgets the session", async () => {
  const relay = { takeHandshake: async () => null };
  const session = createPairingSession({
    relay,
    name: "Test Mac",
    openWindow: async () => {},
    onPaired: async () => {},
    lifetimeMs: 30,
    pollIntervalMs: 10,
  });
  await session.start();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(session.state, "expired");
  session.cancel();
});

test("relay address accepts https and local http only", () => {
  assert.equal(relayURL({ AMIGOLANG_RELAY_URL: "https://example.net/relay/" }), "https://example.net/relay");
  assert.equal(relayURL({ AMIGOLANG_RELAY_URL: "http://127.0.0.1:5181/x" }), "http://127.0.0.1:5181/x");
  assert.equal(relayURL({ AMIGOLANG_RELAY_URL: "http://example.net/relay" }), null);
  assert.equal(relayURL({ AMIGOLANG_RELAY_URL: "not a url" }), null);
  assert.equal(relayURL({}), null);
});
