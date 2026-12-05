import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { open, seal } from "./crypto.js";

const HISTORY_LIMIT = 5;
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 25;
const LOCK_ATTEMPTS = 400;

function historyAAD(boxID) {
  return Buffer.from(`amigolang-bridge-v1/history/${boxID}`, "utf8");
}

/** Pairing state in a private folder. The key lives in the secure store and lists are stored encrypted. */
export function createState({ home, secureStore }) {
  const stateFile = join(home, "state.json");
  const historyFile = join(home, "history.bin");
  const lockDirectory = join(home, "state.lock");

  async function ensureHome() {
    await mkdir(home, { recursive: true, mode: 0o700 });
  }

  /** Claude and Codex run separate server processes, so writes go through a lock folder. */
  async function withLock(body) {
    await ensureHome();
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt += 1) {
      try {
        await mkdir(lockDirectory);
        try {
          return await body();
        } finally {
          await rm(lockDirectory, { recursive: true, force: true });
        }
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const info = await stat(lockDirectory).catch(() => null);
        if (info && Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await rm(lockDirectory, { recursive: true, force: true });
        }
        await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
      }
    }
    throw new Error("Could not lock the bridge state");
  }

  async function readState() {
    try {
      return JSON.parse(await readFile(stateFile, "utf8"));
    } catch {
      return null;
    }
  }

  async function writeAtomic(file, data) {
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, data, { mode: 0o600 });
    await rename(temporary, file);
  }

  return {
    /** The saved pairing with its key, or `null`. */
    async load() {
      const saved = await readState();
      if (!saved) return null;
      const encKey = await secureStore.load();
      return encKey?.length === 32 ? { ...saved, encKey } : null;
    },

    async savePairing({ boxID, encKey, address, issuedAt, computerName }) {
      await withLock(async () => {
        await secureStore.save(encKey);
        // The pairing is useless without its key, so a failed write must not pass silently.
        const stored = await secureStore.load();
        if (!stored?.equals(encKey)) throw new Error("Could not store the encryption key");
        await rm(historyFile, { force: true });
        const value = { boxID, address, issuedAt, computerName, nextNumber: 1, pairedAt: Date.now() };
        await writeAtomic(stateFile, JSON.stringify(value));
      });
    },

    async clearPairing() {
      await withLock(async () => {
        await secureStore.remove();
        await rm(stateFile, { force: true });
        await rm(historyFile, { force: true });
      });
    },

    /** Reserves the next message number. */
    async allocateNumber() {
      return withLock(async () => {
        const saved = await readState();
        if (!saved) throw new Error("Not paired");
        const number = saved.nextNumber;
        await writeAtomic(stateFile, JSON.stringify({ ...saved, nextNumber: number + 1 }));
        return number;
      });
    },

    /** Applies a newer push address from the iPhone. Older or repeated records change nothing. */
    async updateAddress(address, issuedAt) {
      return withLock(async () => {
        const saved = await readState();
        if (!saved || issuedAt <= saved.issuedAt) return false;
        await writeAtomic(stateFile, JSON.stringify({ ...saved, address, issuedAt }));
        return true;
      });
    },

    async history(pairing) {
      try {
        const sealed = await readFile(historyFile, "utf8");
        return JSON.parse(open(sealed, pairing.encKey, historyAAD(pairing.boxID)).toString("utf8"));
      } catch {
        return [];
      }
    },

    /** Remembers a list for `resend_last_list`, newest first. */
    async remember(pairing, message) {
      await withLock(async () => {
        let items = [];
        try {
          const sealed = await readFile(historyFile, "utf8");
          items = JSON.parse(open(sealed, pairing.encKey, historyAAD(pairing.boxID)).toString("utf8"));
        } catch {
          items = [];
        }
        const next = [message, ...items].slice(0, HISTORY_LIMIT);
        const data = seal(Buffer.from(JSON.stringify(next), "utf8"), pairing.encKey, historyAAD(pairing.boxID));
        await writeAtomic(historyFile, data);
      });
    },
  };
}
