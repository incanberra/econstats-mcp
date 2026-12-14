import {checkContract} from "./contract";
import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {version} from '../package.json';

test('SDK delivers methodology instructions and exposes valid public data schemas without upstream requests',async()=>{
  const transport=new StdioClientTransport({command:process.execPath,args:['--no-env-file',resolve(import.meta.dir,'../src/index.ts')],env:{MCP_PORT:'0',PORT:'0',PREFETCH_HOT_SERIES:'false',ECONSTATS_DISK_CACHE:'false'},stderr:'pipe'});
  const c=new Client({name:'schema-regression',version:'1.0'});
  try{
    await c.connect(transport);expect(c.getServerVersion()?.version).toBe(version);expect(c.getInstructions()).toContain('SOURCE ROUTING');
    expect(c.getInstructions()).not.toContain('Quarterly figures are annualized');
    expect(c.getInstructions()).not.toContain('BLS data values are index levels');
    expect(c.getInstructions()).toContain('quarterly growth is not universally annualized');
    const {tools}=await c.listTools();expect(tools.length).toBe(43);
    for(const name of ['portwatch_list_locations','portwatch_get_metadata','portwatch_get_data','faostat_list_domains','faostat_list_codes','faostat_get_data'])expect(tools.some(t=>t.name===name)).toBe(true);
    expect(tools.find(t=>t.name==='portwatch_get_data')!.inputSchema.required).toContain('start_date');
    expect(tools.find(t=>t.name==='faostat_get_data')!.inputSchema.required).toContain('element_codes');
    for(const name of ['oecd_list_datasets','oecd_get_structure','oecd_get_data']){
      const schema=tools.find(t=>t.name===name)!.inputSchema;
      expect(schema.properties).toHaveProperty('space');
      expect((schema.properties!.space as any).enum).toEqual(['public','sti-public']);
      expect(schema.required??[]).not.toContain('space');
    }
    const selector=tools.find(t=>t.name==='select_source')!;
    for(const key of ['start_period','end_period','partner_countries','product_query','product_codes','industry_query','location_query'])expect(selector.inputSchema.properties).toHaveProperty(key);
    expect((selector.inputSchema.properties!.preferred_source as any).enum).toContain('COMTRADE');
    expect((selector.inputSchema.properties!.measure as any).enum).toContain('foreign_value_added_in_final_demand');
    expect((selector.inputSchema.properties!.observations as any).default).toBeUndefined();
    const plan=await c.callTool({name:'select_source',arguments:{measure:'foreign_value_added_in_final_demand',countries:['AU'],partner_countries:['CN'],start_period:'2000',end_period:'2022',industry_query:'manufacturing'}});
    expect(plan.isError).not.toBe(true);expect(JSON.stringify(plan.content)).toContain('discovery_required');expect(JSON.stringify(plan.content)).toContain('sti-public');
    const shipping=await c.callTool({name:'select_source',arguments:{measure:'chokepoint_capacity',countries:[],location_query:'Suez',start_period:'2025-01-01',end_period:'2025-12-31'}});
    expect(shipping.isError).not.toBe(true);expect(JSON.stringify(shipping.content)).toContain('PORTWATCH');
    const fred=tools.find(t=>t.name==='fred_get_series')!;expect(fred.inputSchema.properties).toHaveProperty('start_period');
    const tiva=await c.callTool({name:'oecd_get_data',arguments:{dataset_id:'OECD.STI.PIE,DSD_TIVA_MAINSH@DF_MAINSH',series_key:'AUS.A'}});
    expect(tiva.isError).toBe(true);expect(JSON.stringify(tiva.content)).toContain('requires both start_period and end_period');
    expect(tools.find(t=>t.name==='comtrade_get_data')!.inputSchema.required).toContain('reporter_code');
    expect(tools.find(t=>t.name==='comtrade_get_data')!.inputSchema.properties).toHaveProperty('fresh');
    const eia=tools.find(t=>t.name==='eia_get_data')!;expect(eia.inputSchema.properties).toHaveProperty('route');expect(eia.inputSchema.properties).toHaveProperty('fresh');expect(eia.inputSchema.required).toContain('route');expect(eia.inputSchema.properties).not.toHaveProperty('oute');
    expect(tools.find(t=>t.name==='abs_get_data')!.inputSchema.properties).toHaveProperty('series_key');expect(tools.find(t=>t.name==='revision_history')!.inputSchema.required).toContain('series_id');
    await checkContract(c,tools);
    // Local validation & missing-key errors must return specific actionable messages without upstream access.
    const wb = await c.callTool({ name: "worldbank_get_data", arguments: { country_codes: ["*"], indicator: "SP.POP.TOTL" } });
    expect(wb.isError).toBe(true);
    expect(JSON.stringify(wb.content)).toContain("no wildcards");

    const fredMissingKey = await c.callTool({ name: "fred_get_series", arguments: { series_id: "UNRATE" } });
    expect(fredMissingKey.isError).toBe(true);
    expect(JSON.stringify(fredMissingKey.content)).toContain("FRED_API_KEY");

    const absReversed = await c.callTool({
      name: "abs_get_data",
      arguments: { dataset_id: "ANA_AGG", series_key: "M1.GPM.20.AUS.Q", start_period: "2026-Q4", end_period: "2025-Q1" },
    });
    expect(absReversed.isError).toBe(true);
    expect(JSON.stringify(absReversed.content)).toContain("start_period must not be after end_period");

    const badInflation = await c.callTool({
      name: "inflation_adjust",
      arguments: { amount: 100, from_date: "2020-01-01&extra=1", to_date: "2025-01-01" },
    });
    expect(badInflation.isError).toBe(true);
    expect(JSON.stringify(badInflation.content)).toMatch(/YYYY-MM-01|FRED_API_KEY/);

  }finally{await c.close();}
},15000);
