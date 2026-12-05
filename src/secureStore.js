import { execFile, spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const SERVICE = "com.msoft.amigolang.bridge";
const ACCOUNT = "encryption-key";

/** Feeds data through stdin, so a secret never appears in a process list. */
function runWithInput(command, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(output) : reject(new Error(`${command} exited with ${code}`))));
    child.stdin.end(input);
  });
}

function macKeychainStore(keychain) {
  const target = keychain ? [keychain] : [];
  const quoted = keychain ? ` "${keychain}"` : "";
  return {
    async save(key) {
      const command = `add-generic-password -U -a ${ACCOUNT} -s ${SERVICE} -w ${key.toString("hex")}${quoted}\n`;
      const output = await runWithInput("/usr/bin/security", ["-i"], command);
      if (/error|failed/i.test(output)) throw new Error("Keychain write failed");
    },
    async load() {
      try {
        const args = ["find-generic-password", "-a", ACCOUNT, "-s", SERVICE, "-w", ...target];
        const { stdout } = await run("/usr/bin/security", args);
        return Buffer.from(stdout.trim(), "hex");
      } catch {
        return null;
      }
    },
    async remove() {
      const args = ["delete-generic-password", "-a", ACCOUNT, "-s", SERVICE, ...target];
      await run("/usr/bin/security", args).catch(() => {});
    },
  };
}

function windowsDpapiStore(home) {
  const file = join(home, "key.dpapi");
  const script = (method) => [
    "Add-Type -AssemblyName System.Security",
    "$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
    `$out = [Security.Cryptography.ProtectedData]::${method}($in, $null, 'CurrentUser')`,
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join("; ");
  const powershell = (method, input) => runWithInput(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script(method)],
    input,
  );
  return {
    async save(key) {
      await writeFile(file, await powershell("Protect", key.toString("base64")), { mode: 0o600 });
    },
    async load() {
      try {
        const protectedKey = await readFile(file, "utf8");
        return Buffer.from(await powershell("Unprotect", protectedKey), "base64");
      } catch {
        return null;
      }
    },
    async remove() {
      await rm(file, { force: true });
    },
  };
}

/** Keeps the encryption key in the system's protected storage. It is never written in the clear. */
export function createSecureStore({ home, platform = process.platform, env = process.env }) {
  if (platform === "darwin") return macKeychainStore(env.AMIGOLANG_BRIDGE_KEYCHAIN);
  if (platform === "win32") return windowsDpapiStore(home);
  throw new Error("Amigolang Bridge supports macOS and Windows");
}
