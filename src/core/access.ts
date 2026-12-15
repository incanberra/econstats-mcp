import {mkdir} from "node:fs/promises";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {atomicWrite,readStored,storageDirectory,storagePath,withFileLock} from "./storage";
import {abortable,checkCancelled,requestSignal} from './request-context';

export const PROVIDERS=["FRED","BLS","BEA","IMF","OECD","EUROSTAT","BIS","EIA","WORLD_BANK","ECB","ABS","COMTRADE","PORTWATCH","FAOSTAT"] as const;
export type Provider=typeof PROVIDERS[number];
export type AccessKind="healthy"|"missing_key"|"rejected_key"|"rate_limited"|"budget_exhausted"|"unavailable"|"request_rejected"|"invalid_response"|"not_checked";
export class AccessError extends Error {
  constructor(public provider:Provider,public kind:AccessKind,message:string,public retryAfterMs?:number){super(`${provider==="EUROSTAT"?"Eurostat":provider==="WORLD_BANK"?"World Bank":provider} ${kind.replaceAll("_"," ")}: ${message}`);}
}
/**
 * Deterministic, credential-free local input or parameter validation failure.
 * Surfaced directly to MCP callers so corrective instructions are preserved
 * without risking upstream body or secret leakage.
 */
export class ValidationError extends Error {
  constructor(message: string, public provider?: Provider) {
    super(provider ? `${provider === "EUROSTAT" ? "Eurostat" : provider === "WORLD_BANK" ? "World Bank" : provider} error: ${message}` : message);
    this.name = "ValidationError";
  }
}
type State={started:number;used:number;blockedUntil:number;status:AccessKind;checkedAt?:string;lastSuccess?:string;httpStatus?:number;lastStarted?:number;dailyAttempts?:number[]};
export function providerFor(url:URL):Provider {
  const hosts:Record<string,Provider>={"api.stlouisfed.org":"FRED","api.bls.gov":"BLS","apps.bea.gov":"BEA","api.imf.org":"IMF","sdmx.oecd.org":"OECD","ec.europa.eu":"EUROSTAT","stats.bis.org":"BIS","api.eia.gov":"EIA","api.worldbank.org":"WORLD_BANK","data-api.ecb.europa.eu":"ECB"};
  hosts['data.api.abs.gov.au']='ABS';
  hosts['comtradeapi.un.org']='COMTRADE';
  hosts['services9.arcgis.com']='PORTWATCH';
  hosts['bulks-faostat.fao.org']='FAOSTAT';
  const provider=hosts[url.hostname];if(!provider)throw new Error("Unsupported economic API host.");return provider;
}
export class RequestGovernor {
  private states=new Map<Provider,State>();
  private queue:Promise<any>=Promise.resolve();
  constructor(private directory?:string,private limits:Partial<Record<Provider,number>>={},private clock=()=>Date.now()){}
  private limit(p:Provider){
    const env=process.env[`ECONSTATS_BUDGET_${p}_PER_HOUR`];
    const limit=this.limits[p]??(env===undefined?(p==="OECD"?60:300):Number(env));
    if(!Number.isInteger(limit)||limit<0)throw new AccessError(p,"request_rejected","Request budget must be a nonnegative integer.");return limit;
  }
  private setting(p:Provider,suffix:string,fallback:number){
    const raw=process.env[`ECONSTATS_${suffix.replace("{PROVIDER}",p)}`];
    const n=raw===undefined?fallback:Number(raw);
    if(!Number.isSafeInteger(n)||n<0)throw new AccessError(p,"request_rejected","Rate settings must be nonnegative safe integers.");
    return n;
  }
  private spacing(p:Provider){return this.setting(p,"MIN_INTERVAL_{PROVIDER}_MS",p==="COMTRADE"?1100:0);}
  private dailyLimit(p:Provider){return this.setting(p,"BUDGET_{PROVIDER}_PER_DAY",p==="COMTRADE"?500:0);}
  private async update<T>(p:Provider,fn:(s:State)=>T):Promise<T>{
    const work=async()=>{
      const now=this.clock(),fresh=():State=>({started:now,used:0,blockedUntil:0,status:"not_checked"});
      const apply=async(path?:string)=>{
        let s=path?await readStored(path,true):this.states.get(p);
        if(s&&(!Number.isFinite(s.started)||!Number.isInteger(s.used)||s.used<0||!Number.isFinite(s.blockedUntil)))throw new Error("Corrupt local budget state; no upstream request sent.");
        if(!s)s=fresh();
        if(s.lastStarted!==undefined&&!Number.isFinite(s.lastStarted)||s.dailyAttempts!==undefined&&(!Array.isArray(s.dailyAttempts)||s.dailyAttempts.some((t:unknown)=>!Number.isFinite(t))))throw new Error("Corrupt local rate state; no upstream request sent.");
        if(s.dailyAttempts)s.dailyAttempts=s.dailyAttempts.filter((t:number)=>t>now-86400000);
        if(now-s.started>=3600000){s.started=now;s.used=0;if(s.status==="budget_exhausted")s.status="not_checked";}
        if(s.status==="rate_limited"&&s.blockedUntil<=now)s.status="not_checked";
        const value=fn(s);this.states.set(p,s);if(path)await atomicWrite(path,s);return value;
      };
      if(!this.directory)return apply();
      const directory=join(this.directory,"access");await mkdir(directory,{recursive:true});
      const path=storagePath(directory,`provider:${p}`);return withFileLock(path,()=>apply(path));
    };
    const task=this.queue.then(work,work);this.queue=task.catch(()=>{});return task;
  }
  async reserve(p:Provider){
    // Wait outside the state lock; recheck cooldown and both budgets after waking.
    // A reservation is made only at the actual dispatch slot, never in advance.
    const signal=requestSignal(), deadline=this.clock()+20000;
    while(true){
      checkCancelled(signal);
      const result=await this.update(p,s=>{
        checkCancelled(signal);
        const now=this.clock(),limit=this.limit(p),daily=this.dailyLimit(p);
        if(s.blockedUntil>now)return {error:new AccessError(p,"rate_limited",`Provider cooldown until ${new Date(s.blockedUntil).toISOString()}; no request sent.`,s.blockedUntil-now)};
        if(limit&&s.used>=limit){s.status="budget_exhausted";return {error:new AccessError(p,"budget_exhausted",`Local hourly budget exhausted; resets ${new Date(s.started+3600000).toISOString()}. No request sent.`)};}
        const attempts=s.dailyAttempts??[];
        if(daily&&attempts.length>=daily){s.status="budget_exhausted";return {error:new AccessError(p,"budget_exhausted",`Local rolling daily budget exhausted; next slot ${new Date(attempts[0]+86400000).toISOString()}. No request sent.`)};}
        const wait=s.lastStarted===undefined?0:Math.max(0,s.lastStarted+this.spacing(p)-now);
        if(wait)return {wait};
        s.used++;s.lastStarted=now;
        if(daily)s.dailyAttempts=[...attempts,now];
        if(s.status==="budget_exhausted")s.status="not_checked";
        return {};
      });
      if(result.error)throw result.error;
      if(!result.wait)return;
      if(this.clock()+result.wait>deadline)throw new AccessError(p,"rate_limited","Local dispatch queue is busy; retry later. No request sent.");
      await sleep(result.wait,undefined,{signal});
    }
  }
  async record(p:Provider,status:AccessKind,httpStatus?:number,cooldownMs=0){
    await this.update(p,s=>{s.status=status;s.checkedAt=new Date(this.clock()).toISOString();if(httpStatus!==undefined)s.httpStatus=httpStatus;
      if(status==="healthy")s.lastSuccess=s.checkedAt;
      if(cooldownMs)s.blockedUntil=Math.max(s.blockedUntil,this.clock()+cooldownMs);
    });
  }
  async snapshot(p:Provider){return this.update(p,s=>({provider:p,status:s.blockedUntil>this.clock()?"rate_limited":(this.limit(p)&&s.used>=this.limit(p))||(this.dailyLimit(p)&&(s.dailyAttempts?.length??0)>=this.dailyLimit(p))?"budget_exhausted":s.status==="budget_exhausted"?"not_checked":s.status,checkedAt:s.checkedAt??null,lastSuccess:s.lastSuccess??null,httpStatus:s.httpStatus??null,budget:{limitPerHour:this.limit(p),used:s.used,remaining:this.limit(p)?Math.max(0,this.limit(p)-s.used):null,resetsAt:new Date(s.started+3600000).toISOString()},minIntervalMs:this.spacing(p),lastRequestAt:s.lastStarted===undefined?null:new Date(s.lastStarted).toISOString(),dailyBudget:{limit:this.dailyLimit(p),used:s.dailyAttempts?.length??0,remaining:this.dailyLimit(p)?Math.max(0,this.dailyLimit(p)-(s.dailyAttempts?.length??0)):null,window:"rolling_24h",nextSlotAt:s.dailyAttempts?.length?new Date(s.dailyAttempts[0]+86400000).toISOString():null},cooldownUntil:s.blockedUntil>this.clock()?new Date(s.blockedUntil).toISOString():null}));}
}
let governor:RequestGovernor|undefined;
export function accessGovernor(){return governor??=new RequestGovernor(storageDirectory());}
export function resetAccessState(){governor=undefined;}
export async function providerFetch(input:string|URL,init?:RequestInit):Promise<Response>{
  checkCancelled();
  const url=new URL(input),provider=providerFor(url),g=accessGovernor();await abortable(g.reserve(provider));checkCancelled();
  const signals=[init?.signal??AbortSignal.timeout(30000),requestSignal()].filter((s):s is AbortSignal=>!!s);
  const signal=AbortSignal.any(signals);
  let response:Response;
  try{response=await abortable(fetch(url,{...init,signal}),signal);}
  catch{checkCancelled();await g.record(provider,"unavailable");throw new AccessError(provider,"unavailable","Network failure or timeout. No credentials or authenticated URLs are returned.");}
  if(!response.ok){
    const status=response.status;
    let kind:AccessKind=status===429?"rate_limited":status===401||(status===403&&(["FRED","BEA","BLS","EIA"].includes(provider)||provider==='COMTRADE'&&new Headers(init?.headers).has('Ocp-Apim-Subscription-Key')))?"rejected_key":status>=500?"unavailable":"request_rejected";
    if(status===400&&["FRED","BEA","BLS","EIA"].includes(provider)){
      const body=await response.clone().text().catch(()=>"");
      if(/(?:api[_ ]?key|userid|registrationkey).*?(?:invalid|not registered|not active|reject)|(?:invalid|unregistered).*?(?:api[_ ]?key|userid|registrationkey)/i.test(body.slice(0,20000)))kind="rejected_key";
    }
    const retry=response.headers.get("Retry-After");
    const delay=retry?(/^\d+(\.\d+)?$/.test(retry)?Number(retry)*1000:Date.parse(retry)-Date.now()):60000;
    const cooldown=status===429?Math.max(1000,Number.isFinite(delay)?delay:60000):0;
    await g.record(provider,kind,status,cooldown);
    throw new AccessError(provider,kind,`HTTP ${status}. ${kind==="rejected_key"?"Provider rejected the API key; check registration/activation.":kind==="rate_limited"?`Retry after the provider cooldown (${new Date(Date.now()+cooldown).toISOString()}).`:status===413?"Query too large. Specify start_period and end_period and narrow the selection.":"Check endpoint availability and request parameters."}`,cooldown||undefined);
  }
  if(response.status!==202)await abortable(g.record(provider,"healthy",response.status));checkCancelled();return response;
}
