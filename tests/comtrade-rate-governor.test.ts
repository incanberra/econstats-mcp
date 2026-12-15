import {test,expect} from "bun:test";
import {RequestGovernor,AccessError} from "../src/core/access";
import {withRequestContext} from "../src/core/request-context";

test("concurrent Comtrade reservations are spaced",async()=>{
 const g=new RequestGovernor();
 const times:number[]=[];
 await Promise.all([1,2,3].map(async()=>{await g.reserve("COMTRADE");times.push(Date.now());}));
 times.sort((a,b)=>a-b);
 expect(times[1]-times[0]).toBeGreaterThanOrEqual(1050);
 expect(times[2]-times[1]).toBeGreaterThanOrEqual(1050);
 const s=await g.snapshot("COMTRADE");
 expect(s.dailyBudget.used).toBe(3);
 expect(s.minIntervalMs).toBe(1100);
});
test("rolling daily cap blocks before dispatch and recovers",async()=>{
 const old=process.env.ECONSTATS_BUDGET_COMTRADE_PER_DAY;
 process.env.ECONSTATS_BUDGET_COMTRADE_PER_DAY="1";
 try{
  let now=Date.now();const g=new RequestGovernor(undefined,{},()=>now);
  await g.reserve("COMTRADE");
  now+=1200;
  await expect(g.reserve("COMTRADE")).rejects.toBeInstanceOf(AccessError);
  expect((await g.snapshot("COMTRADE")).dailyBudget.remaining).toBe(0);
  now+=86400000;
  await g.reserve("COMTRADE");
  expect((await g.snapshot("COMTRADE")).dailyBudget.used).toBe(1);
 }finally{if(old===undefined)delete process.env.ECONSTATS_BUDGET_COMTRADE_PER_DAY;else process.env.ECONSTATS_BUDGET_COMTRADE_PER_DAY=old;}
});
test("cancelled queued reservation does not consume a request",async()=>{
 const g=new RequestGovernor();await g.reserve("COMTRADE");
 const c=new AbortController();
 const p=withRequestContext({signal:c.signal},()=>g.reserve("COMTRADE"));
 c.abort();
 await expect(p).rejects.toThrow();
 expect((await g.snapshot("COMTRADE")).budget.used).toBe(1);
});
test("cooldown is checked before dispatch",async()=>{
 const g=new RequestGovernor();await g.record("COMTRADE","rate_limited",429,60000);
 await expect(g.reserve("COMTRADE")).rejects.toBeInstanceOf(AccessError);
 expect((await g.snapshot("COMTRADE")).budget.used).toBe(0);
});
