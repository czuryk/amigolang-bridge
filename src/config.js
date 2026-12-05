import { execFileSync } from "node:child_process";
import { hostname, homedir } from "node:os";
import { join } from "node:path";

// Filled in at build time once the relay is deployed.
const BUILT_IN_RELAY_URL = typeof __AMIGOLANG_RELAY_URL__ === "string" ? __AMIGOLANG_RELAY_URL__ : "";
const MAX_COMPUTER_NAME = 40;

/** The relay address, or `null` when this build has none. Plain HTTP is allowed only to this machine. */
export function relayURL(env = process.env) {
  const text = env.AMIGOLANG_RELAY_URL || BUILT_IN_RELAY_URL;
  if (!text) return null;
  try {
    const url = new URL(text);
    const isLocal = url.protocol === "http:" && url.hostname === "127.0.0.1";
    return url.protocol === "https:" || isLocal ? text.replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

/** One folder shared by Claude and Codex, so both use the same pairing. */
export function bridgeHome(env = process.env) {
  return env.AMIGOLANG_BRIDGE_HOME || join(homedir(), ".amigolang-bridge");
}

export function computerName(platform = process.platform) {
  let name = "";
  if (platform === "darwin") {
    try {
      name = execFileSync("/usr/sbin/scutil", ["--get", "ComputerName"], { encoding: "utf8", timeout: 2000 });
    } catch {
      name = "";
    }
  }
  if (!name.trim()) name = hostname().replace(/\.local$/i, "");
  const clean = name.replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim();
  return clean.slice(0, MAX_COMPUTER_NAME) || "Computer";
}
