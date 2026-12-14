import { expect } from "bun:test";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { schemaHash } from "../src/release";
import { version } from "../package.json";

// Both the real stdio subprocess and the authenticated HTTP server must match
// this reviewed contract. Change the digest only after reviewing the SDK diff.
const expectedSchema = "bfb484f2dba8c89456166dadc686063d5b26f6c70515c07080c8183295562336";

export async function checkContract(client: Client, tools: Tool[]) {
  expect(schemaHash(tools)).toBe(expectedSchema);
  expect(tools.every(t => t.annotations?.readOnlyHint)).toBe(true);
  for (const name of ["ecb_list_datasets", "ecb_get_structure", "ecb_get_data"]) {
    expect(tools.some(t => t.name === name)).toBe(true);
  }
  const selector = tools.find(t => t.name === "select_source")!;
  expect(selector.inputSchema.properties?.fresh).toMatchObject({type:"boolean", default:false});
  const health = await client.callTool({name:"connection_health", arguments:{sources:["ABS"], probe:false}});
  expect(health.isError).not.toBe(true);
  expect(health.structuredContent).toMatchObject({
    mode:"saved_access_status", providers:[{provider:"ABS"}],
    release:{version, toolCount:tools.length, schemaSha256:expectedSchema},
  });
  const args = {measure:"real_gdp_growth_qoq", countries:["AU"], preferred_source:"ABS", verify:false};
  for (const window of [{}, {start_period:"2025-Q3",end_period:"2026-Q2",fresh:true}]) {
    const plan = await client.callTool({name:"select_source", arguments:{...args,...window}});
    expect(plan.isError).not.toBe(true);
    const selected = (plan.structuredContent as any).selected.requests[0].arguments;
    expect(selected).toMatchObject({dataset_id:"ANA_AGG",series_key:"M2.GPM.20.AUS.Q"});
    if ("start_period" in window) expect(selected).toMatchObject({start_period:window.start_period,end_period:window.end_period});
    else expect(selected.limit).toBe(12);
  }
}
