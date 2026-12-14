import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { stable } from "./core/result";
import { version } from "../package.json";

// Fingerprint the actual SDK output rather than maintaining a second tool registry.
export function schemaHash(tools: Tool[]) {
  const contract = tools.map(({name, inputSchema, outputSchema, annotations}) =>
    ({name, inputSchema, outputSchema, annotations}))
    .sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return createHash("sha256").update(stable(contract)).digest("hex");
}

export function buildCommit(env: NodeJS.ProcessEnv, root = resolve(import.meta.dir, "..")) {
  const valid = (value?: string) => value && /^[0-9a-f]{40}$/i.test(value) ? value.toLowerCase() : null;
  for (const raw of [env.ECONSTATS_BUILD_SHA, env.NF_DEPLOYMENT_SHA, env.NF_GIT_SHA]) {
    const commit = valid(raw);
    if (commit) return commit;
  }
  // A source archive may have no .git entry. Never infer a parent checkout.
  if (!existsSync(resolve(root, ".git"))) return null;
  try {
    return valid(execFileSync("git", ["-C", root, "rev-parse", "--verify", "HEAD"], {
      encoding:"utf8", timeout:2000, windowsHide:true, stdio:["ignore","pipe","ignore"]
    }).trim());
  } catch { return null; }
}

const commit = buildCommit(process.env);
async function discover(createServer: () => McpServer) {
  const server = createServer();
  const client = new Client({name:"local-schema-check",version});
  const [left,right] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(right), client.connect(left)]);
    const { tools } = await client.listTools();
    return { version, commit, toolCount:tools.length, schemaSha256:schemaHash(tools) };
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
let release: ReturnType<typeof discover> | undefined;
export function releaseInfo(createServer: () => McpServer) {
  return release ??= discover(createServer).catch(error => {release = undefined; throw error;});
}

