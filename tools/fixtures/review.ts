import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fixtureNames, prepareFixture } from "./repository.ts";

const scenario = process.argv[2] ?? "broken";
const names = fixtureNames;
if (scenario === "--list" && process.argv.length === 3) {
  console.log(names.join("\n"));
  process.exit(0);
}
const options = process.argv.slice(3);
const json = options.includes("--json");
const modelArgs = options.filter(option => option !== "--json");
const modelFlags = ["--anthropic-model", "--openai-model", "--opencode-chat-model", "--claude-cli-model"];
if (!names.includes(scenario) || options.filter(option => option === "--json").length > 1
  || (modelArgs.length && (modelArgs.length !== 2 || !modelFlags.includes(modelArgs[0]!) || !modelArgs[1]))) {
  console.error("Usage: pnpm review:fixture [case] [--anthropic-model | --openai-model | --opencode-chat-model | --claude-cli-model MODEL_ID] [--json]. Use --list to see case names.");
  process.exit(2);
}

const cli = fileURLToPath(new URL("../../apps/runner/src/index.ts", import.meta.url));
const fixture = prepareFixture(scenario);
try {
  const proc = spawnSync(process.execPath, [cli, "review", "--repo", fixture.dir, "--base", fixture.base, "--head", fixture.head, ...modelArgs, ...(json ? ["--json"] : [])], {
    stdio: "inherit", windowsHide: true,
  });
  process.exitCode = proc.status ?? 1;
} finally {
  fixture.dispose();
}
