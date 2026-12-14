import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildCommit, schemaHash } from "../src/release";
import { createHttpServer, httpConfig } from "../src/hosting/http";
import { checkContract } from "./contract";

test("only publish a valid source commit, even with malformed build metadata", () => {
  const sha = "a7".repeat(20);
  expect(buildCommit({ECONSTATS_BUILD_SHA:sha, NF_DEPLOYMENT_SHA:"b".repeat(40)})).toBe(sha);
  expect(buildCommit({ECONSTATS_BUILD_SHA:"unknown", NF_DEPLOYMENT_SHA:sha})).toBe(sha);
  expect(buildCommit({NF_GIT_SHA:sha.toUpperCase()})).toBe(sha);
  expect(buildCommit({NF_GIT_SHA:"not-a-commit"},import.meta.dir)).toBeNull();
});

test("schema fingerprint ignores listing order and detects changes to defaults", () => {
  const tool = (name:string, fresh:boolean) => ({name, inputSchema:{type:"object" as const,properties:{fresh:{type:"boolean",default:fresh}}}});
  const a=tool("a",true), b=tool("b",false);
  expect(schemaHash([a,b])).toBe(schemaHash([b,a]));
  expect(schemaHash([a,b])).not.toBe(schemaHash([tool("a",false),b]));
});

test("a local HTTP start binds to loopback and exposes the stdio contract", async () => {
  const previous = process.env.ECONSTATS_DISK_CACHE;
  process.env.ECONSTATS_DISK_CACHE = "false";
  const client = new Client({name:"loopback-contract",version:"1"});
  const config = httpConfig({});
  const {createMcpServer} = await import("../src/index");
  const http = createHttpServer(createMcpServer,config);
  try {
    await new Promise<void>((ready, reject) => {
      http.once("error",reject);
      http.listen(0,config.host,ready);
    });
    const {address,port}=http.address()!;
    expect(address).toBe("127.0.0.1");
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://${address}:${port}/mcp`)));
    await checkContract(client,(await client.listTools()).tools);
  } finally {
    await client.close();
    http.close();
    if (previous === undefined) delete process.env.ECONSTATS_DISK_CACHE;
    else process.env.ECONSTATS_DISK_CACHE = previous;
  }
},15000);
