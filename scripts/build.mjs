// Bundles the server into one readable file and packs the Claude Desktop extension.
// Set AMIGOLANG_RELAY_URL to embed the deployed relay address.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const output = process.argv[2] ?? join(root, "build");
const relayURL = process.env.AMIGOLANG_RELAY_URL ?? "";
const noticesPath = join(root, "dist/THIRD_PARTY_NOTICES.txt");

const result = await build({
  absWorkingDir: root,
  entryPoints: [join(root, "src/index.js")],
  outfile: join(root, "dist/server.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // Not minified, so anyone can read what runs on their computer.
  minify: false,
  // Licenses of bundled packages go to THIRD_PARTY_NOTICES.txt instead.
  legalComments: "none",
  metafile: true,
  // Bundled CommonJS packages expect `require`, which ES modules do not define.
  banner: { js: "import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);" },
  define: {
    __AMIGOLANG_RELAY_URL__: JSON.stringify(relayURL),
    __AMIGOLANG_TEST_HOOKS__: process.env.AMIGOLANG_TEST_HOOKS === "1" ? "true" : "false",
  },
});
writeFileSync(noticesPath, thirdPartyNotices(result.metafile));

const stage = mkdtempSync(join(tmpdir(), "amigolang-mcpb-"));
try {
  mkdirSync(join(stage, "dist"));
  mkdirSync(output, { recursive: true });
  cpSync(join(root, "dist/server.mjs"), join(stage, "dist/server.mjs"));
  cpSync(noticesPath, join(stage, "dist/THIRD_PARTY_NOTICES.txt"));
  cpSync(join(root, "manifest.json"), join(stage, "manifest.json"));
  cpSync(join(root, "icon.png"), join(stage, "icon.png"));
  if (existsSync(join(root, "LICENSE"))) cpSync(join(root, "LICENSE"), join(stage, "LICENSE"));

  const cli = join(root, "node_modules/@anthropic-ai/mcpb/dist/cli/cli.js");
  execFileSync(process.execPath, [cli, "validate", join(stage, "manifest.json")], { stdio: "inherit" });
  execFileSync(process.execPath, [cli, "pack", stage, join(output, "amigolang-bridge.mcpb")], { stdio: "inherit" });
} finally {
  rmSync(stage, { recursive: true, force: true });
}

/** Lists every package inside the bundle with its license text. */
function thirdPartyNotices(metafile) {
  const packages = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const match = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match && !packages.has(match[1])) packages.set(match[1], readPackage(join(root, match[1])));
  }
  const sections = [...packages.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(({ name, version, license, text }) => {
      const rule = "=".repeat(80);
      return `${rule}\n${name} ${version} (${license})\n${rule}\n\n${text.trim()}\n`;
    });
  const intro = "dist/server.mjs bundles the following packages. Their licenses are reproduced below.\n";
  return [intro, ...sections].join("\n");
}

function readPackage(folder) {
  const info = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
  const license = typeof info.license === "string" ? info.license : (info.license?.type ?? "unknown");
  const file = readdirSync(folder).find((name) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(name));
  const text = file
    ? readFileSync(join(folder, file), "utf8")
    : `The package declares the ${license} license but ships no license file.`;
  return { name: info.name, version: info.version, license, text };
}
