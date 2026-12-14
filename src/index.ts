#!/usr/bin/env bun
/**
 * EconStats MCP Server v3
 *
 * Economic data tools with methodology guide.
 * FRED, BLS, BEA, IMF, OECD, Eurostat, BIS, EIA, World Bank, ECB + inflation adjustment.
 *
 * Usage:
 *   bun run src/index.ts          (stdio, for Claude Desktop/Code)
 *   FRED_API_KEY=xxx bun src/index.ts
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createHttpServer, httpConfig, installShutdownHandlers, configuredPort } from "./hosting/http";
import { z } from "zod";
import { EconStatsCoreClient } from "./core/client";
import { MEASURES, SOURCES } from "./core/selection";
import {renderResult} from "./core/result";
import {AccessError,ValidationError,PROVIDERS} from "./core/access";
import {COMTRADE_CLASSIFICATIONS} from './core/comtrade';
import {OECD_SPACES} from './core/oecd';
import {PORTWATCH_DATASETS} from './core/portwatch';
import {version} from '../package.json';
import {phase} from './core/request-context';

import { releaseInfo } from "./release";

const READ_ONLY_REMOTE = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const READ_ONLY_LOCAL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const ERROR_PREFIX = /^(?:FRED|BLS|BEA|WORLD_BANK|World Bank|ECB|IMF|OECD|Eurostat|BIS|EIA|ABS|COMTRADE) error:/;

function txt(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    ...(ERROR_PREFIX.test(text) ? { isError: true } : {}),
  };
}

function safeErrorText(error: unknown, fallback: string): string {
  if (error instanceof AccessError || error instanceof ValidationError) {
    return error.message;
  }
  return fallback;
}

const client = new EconStatsCoreClient();

async function data(tool: string, args: Record<string, any>) {
  const { fresh = false, ...parameters } = args;
  try {
    const result = await client.getStructuredData({ tool, arguments: parameters }, fresh);
    return {
      content: [{ type: "text" as const, text: await phase("result.render", () => renderResult(result)) }],
      structuredContent: result as unknown as Record<string, unknown>,
    };
  } catch (error) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: safeErrorText(
            error,
            "Data retrieval failed validation. Check dataset metadata, parameters, credentials and provider availability; no data were inferred.",
          ),
        },
      ],
    };
  }
}

async function jsonResult(work: () => Promise<any>, fallback = "Request failed. Check metadata, parameters and local storage.") {
  try {
    const result = await work();
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      structuredContent: result as Record<string, unknown>,
    };
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: safeErrorText(error, fallback) }],
    };
  }
}

// ── Server ──────────────────────────────────────────────────────────────

export function createMcpServer(): McpServer {
const server = new McpServer({
  name: "econstats",
  version,
}, {
  instructions: `You are an expert economic analyst. Plain English in, cited analysis out.

HARD RULES:
- NO emojis. NO "Let me fetch..." narration. Just present results.
- Every fact needs a citation. If you can't cite it, cut it.
- Be concise: 200-300 words, lead with the answer.
- Distinguish price index levels, year-on-year inflation and period changes. Use the requested measure and label any explicit transformation.
- Don't compute averages or trends in your head — cite specific data points.

SOURCE ROUTING:
- For source recommendations, call select_source with the exact measure, country codes, requested dates and purpose. Include partner, product, industry or location filters when relevant. For discovery_required, follow the returned discovery steps and requirements before fetching exact data. It verifies structured provider records and returns definitions, aligned observations, citations, and rejection reasons. Never treat an unverified plan as confirmed data or silently override a preferred source. If no exact match is verified, refine the definition or use provider discovery tools.
- Honor an explicitly requested source. Otherwise choose by the requested measure, geography, frequency, comparable definitions and latest usable observations; there is no universal best source.
- Prefer the original statistical producer for release-day or detailed national figures. FRED is convenient redistribution; identify the underlying producer when available. Prefer harmonised definitions for country comparisons.
- Australian data: abs_list_datasets, abs_get_structure, abs_get_data. Validate codes, adjustment, units and publication freshness.
- Merchandise trade: comtrade_list_reference, comtrade_search_products, comtrade_get_availability, then comtrade_get_data. Use numeric Comtrade area codes, exact products and periods. Public preview completeness is unverified. Distinguish reporting countries from partners, World totals from bilateral trade, HS editions, value from quantity and exports from re-exports. Do not sum overlapping totals or substitute mirror trade. Authenticated access requires COMTRADE_API_KEY; never expose it.
- Direct data tools return structuredContent schemaVersion 1.0 and text rendered from the same observations. Unknown units/scaling stay null; native values are not silently transformed.
- Use fresh=true for an explicit revision check, then revision_history with the returned series_id. These are observed snapshots, not official publication vintages.
- US macro: choose by purpose through select_source; FRED redistributes producer data and is not a universal first choice.
- Granular CPI/employment (metro, industry) → bls_get_series
- US NIPA GDP detail → bea_get_data. State/regional and GDP-by-industry APIs are not exposed by this tool.
- International → imf_list_datasets, imf_get_structure, then imf_get_data with current dataset codes. IFS was split into topic datasets.
- International (long-run) → worldbank_get_data
- OECD comparisons, productivity, labour markets and TiVA → oecd_list_datasets, oecd_get_structure, then oecd_get_data. Use space='sti-public' for TiVA discovery; DSD_TIVA_ datasets automatically use that service for structure/data. TiVA data requires both start_period and end_period. Always inspect dataset dimensions and definitions first.
- Detailed European statistics → eurostat_list_datasets, eurostat_get_structure, eurostat_get_data. Use current datasets and explicit non-time filters; check coverage and dataset notes for discontinued series.
- Credit, debt service, international banking, property prices and effective exchange rates across countries → bis_list_datasets, bis_get_structure, bis_get_data. Validate sector, valuation, adjustment, units, real/nominal definitions and breaks.
- Energy prices, production, stocks, electricity and other energy statistics → eia_list_routes, eia_get_metadata, eia_get_data. Requires EIA_API_KEY. Distinguish spot/futures, grade/sector, units and observed statistics versus outlook projections. Never include the API key in citations.
- Maritime disruption, shipping and chokepoints → portwatch_list_locations, portwatch_get_metadata, portwatch_get_data. Daily AIS-derived estimates. Select exact location IDs, fields and dates. Chokepoint capacity means vessel deadweight capacity, not actual cargo tonnage. Do not sum totals with their components.
- Food, agricultural production and fertiliser security → faostat_list_domains, faostat_list_codes, faostat_get_data. Uses installed official public CSV snapshots, not live API observations. Inspect snapshot/update dates and native FAOSTAT area/item/element codes. fresh=true does not rebuild snapshots. Food availability is not inventory; nutrient and product tonnes differ.
- ECB monetary policy, euro-area monetary aggregates and bank statistics → ecb_list_datasets, ecb_get_structure, then ecb_get_data; European inflation and national accounts → Eurostat, using comparable definitions.
- "What is $X worth today?" → inflation_adjust
- Release day (jobs, CPI, GDP) → check_release_calendar, then BLS/BEA direct
- Inspect metadata and actual coverage before settling on a source. State why it fits and flag stale or missing observations. If it fails, try an appropriate fallback and disclose the change; never silently substitute CPI/CPIH/HICP, national accounts growth conventions, borrower sectors or nominal/real series.
- For comparisons use common observation periods. Explain differences in definitions or revisions before combining sources. Include dataset/series, units, observation dates, source URL and retrieval date in citations.

METHODOLOGY (what makes this different):
- "Jobs added?" → use change, not level. "Unemployment?" → consider U-6 alongside U-3.
- "How tight is the labor market?" → prime-age EPOP (LNS12300060) + JOLTS openings + quits rate.
- CPI vs PCE: CPI for general, PCE for Fed policy. CPI shelter LAGS market rents.
- GDP: distinguish real and nominal levels, quarter-on-quarter growth and annualized growth. Follow each source's convention; quarterly growth is not universally annualized. US GDPC1 is a real GDP level, not a growth rate. Preliminary estimates can be revised.
- "Real wages" has multiple measures — explain which you're using.
- BLS series include indexes, counts, earnings and rates. Read units and adjustment metadata; chart the requested measure and label transformations.
- OECD returns exact units, adjustment and transformation labels. Do not confuse national CPI/CPIH/HICP or annual growth with period-on-period growth. Respect different country coverage and observation dates.

COMMON FRED IDS:
PAYEMS (nonfarm payrolls), UNRATE (unemployment), U6RATE (broad), LNS12300060 (prime-age EPOP),
CPIAUCSL (CPI), CPILFESL (core CPI), PCEPILFE (core PCE), GDPC1 (real GDP),
A191RL1Q225SBEA (GDP growth), FEDFUNDS (fed funds), DGS10 (10yr treasury), DGS2 (2yr),
T10Y2Y (yield curve), MORTGAGE30US (30yr mortgage), HOUST (housing starts),
CSUSHPINSA (Case-Shiller), SP500 (S&P 500), JTSJOL (job openings), JTSQUR (quits rate),
CES0500000003 (avg hourly earnings), RSAFS (retail sales), PSAVERT (savings rate).`,
});

server.registerTool(
  "connection_health",
  {
    description:
      "Inspect the release version, commit, tool count, schema hash, key readiness, saved connection status, request budgets and provider cooldowns. probe=false makes no upstream requests and does not claim live connectivity. probe=true performs a live access check for up to 3 explicitly selected sources, consumes budgets and bypasses data caches. Never returns credentials. A healthy endpoint is not proof of dataset coverage or freshness.",
    inputSchema: {
      sources: z.array(z.enum(PROVIDERS)).min(1).max(PROVIDERS.length).optional(),
      probe: z.boolean().default(false),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ sources, probe }) =>
    jsonResult(
      async () => ({ ...await client.connectionHealthData(sources, probe), release: await releaseInfo(createMcpServer) }),
      "Connection health error: choose valid sources; live probes support at most 3 sources per call.",
    ),
);

server.tool(
  "select_source",
  "Recommend economic sources for an EXACT measure and countries. Uses a curated registry and checks structured provider observations, country, units/scaling, frequency, adjustment and transformation. Returns aligned numeric observations, provenance, common periods, age, all exact-match alternatives and rejection reasons. Missing required metadata prevents verification; provider-specific caveats remain visible. No silent CPI/CPIH/HICP or GDP-growth substitutions. Honor preferred_source even if unavailable; verify=false returns explicitly unverified plans. Coverage checks are not an exhaustive catalogue or vintage audit. Trade, TiVA, agriculture and shipping return explicit discovery plans until native codes and observations are validated. Date ranges constrain retrieval. Ranking uses latest, comparison or release purpose; discovery_required never means verified data.",
  {
    measure:z.enum(MEASURES).describe("Exact statistical definition; ask the user if the requested definition is ambiguous"),
    countries:z.array(z.string()).max(5).describe("1–5 reporting country ISO2/ISO3 codes; EA for euro area. For named shipping locations only, [] is allowed. TiVA: final-demand destinations for foreign value added in final demand, exporters for domestic value added in exports."),
    frequency:z.enum(["daily","weekly","monthly","quarterly","annual"]).optional(),
    purpose:z.enum(["latest","comparison","release"]).optional(),
    preferred_source:z.enum(SOURCES).optional().describe("Explicit source override; alternatives do not override it"),
    observations:z.number().int().min(1).max(120).optional().describe("Required common observations per country. Defaults to all monthly/quarterly/annual periods in a bounded date range (max 120), otherwise 12. Explicit count selects the latest common periods inside the range."),
    verify:z.boolean().default(true).describe("Verify structured provider records and definitions, reusing source caches"),
    fresh:z.boolean().default(false).describe("Refresh provider observations during verification. Metadata caches and request limits still apply."),
    max_age_days:z.number().int().min(0).optional().describe("Maximum age of latest common observation period, measured at period end"),
    start_period:z.string().optional().describe('Inclusive start: YYYY or a period at the requested frequency.'),
    end_period:z.string().optional().describe('Inclusive end: YYYY or a period at the requested frequency.'),
    partner_countries:z.array(z.string()).min(1).max(5).optional().describe('Trade partners; TiVA origin for foreign value added in final demand, destination for domestic value added in exports. WLD means World.'),
    product_query:z.string().min(1).max(200).optional().describe('Product description for merchandise trade or agriculture discovery.'),
    product_codes:z.array(z.string().regex(/^(TOTAL|\d{2}|\d{4}|\d{6})$/)).min(1).max(10).optional().describe('Exact merchandise HS codes, checked through discovery.'),
    classification:z.enum(['H0','H1','H2','H3','H4','H5','H6']).optional().describe('Pinned HS edition for merchandise comparisons.'),
    industry_query:z.string().min(1).max(200).optional().describe('TiVA industry description to resolve against the discovered structure.'),
    location_query:z.string().min(1).max(200).optional().describe('Port or chokepoint name for shipping discovery.'),
    location_type:z.enum(['ports','chokepoints']).optional().describe('Location type, particularly for vessel transits.'),
  },
  READ_ONLY_REMOTE,
  async ({measure,countries,frequency,purpose,preferred_source,observations,verify,fresh,max_age_days,start_period,end_period,partner_countries,product_query,product_codes,classification,industry_query,location_query,location_type})=>{
    return jsonResult(() => client.selectSourceData({measure,countries,frequency,purpose,preferredSource:preferred_source,observations,verify,fresh,maxAgeDays:max_age_days,startPeriod:start_period,endPeriod:end_period,partnerCountries:partner_countries,productQuery:product_query,productCodes:product_codes,classification,industryQuery:industry_query,locationQuery:location_query,locationType:location_type}), "Source selection failed. Check measure, countries, period and frequency.");
  }
);

server.registerTool(
  "fred_search",
  {
    description:
      "Search for FRED economic data series by keyword. FRED has 800K+ US series covering GDP, employment, inflation, interest rates, housing, trade, and more. Use this when you don't know the series ID. Common IDs you can use directly with fred_get_series: UNRATE (unemployment), PAYEMS (nonfarm payrolls), CPIAUCSL (CPI), PCEPILFE (core PCE), GDPC1 (real GDP), FEDFUNDS (fed funds rate), DGS10 (10yr Treasury), MORTGAGE30US (30yr mortgage), HOUST (housing starts), SP500 (S&P 500).",
    inputSchema: {
      query: z.string().describe("Search terms, e.g. 'housing starts' or 'consumer sentiment'"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ query }) => txt(await client.fredSearch(query)),
);

server.registerTool(
  "fred_get_series",
  {
    description:
      "Fetch FRED time series with an explicit transformation and optional inclusive date bounds. For year-on-year inflation use units='pc1'; for index levels use 'lin'. For monthly payroll changes use 'chg'; rates normally use 'lin'. Match the requested real or nominal GDP definition: GDPC1 is a real level; A191RL1Q225SBEA is US annualized quarterly real growth. Preserve source units and national growth conventions.",
    inputSchema: {
      fresh: z.boolean().default(false).describe("Bypass observation cache to check revisions; budgets and cooldowns still apply."),
      series_id: z.string().describe("FRED series ID, e.g. CPIAUCSL, UNRATE, GDPC1"),
      limit: z.number().default(36).describe("Observations (default 36 = 3 years monthly)"),
      units: z.enum(["lin", "pc1", "pch", "ch1", "chg"]).default("lin").describe("lin=levels, pc1=YoY%, pch=MoM%, chg=change"),
      start_period: z.string().optional().describe("Optional inclusive start date YYYY-MM-DD (FRED observation_start)"),
      end_period: z.string().optional().describe("Optional inclusive end date YYYY-MM-DD (FRED observation_end)"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("fred_get_series", args),
);

// ── BLS ─────────────────────────────────────────────────────────────────

server.registerTool(
  "bls_get_series",
  {
    description:
      "Fetch data direct from Bureau of Labor Statistics. Use instead of FRED when: (1) you need data on release day (BLS publishes at 8:30am ET, FRED lags 30-60 min), (2) you need metro-area CPI or state employment detail FRED doesn't have. Returns native reported levels, footnotes and available provider calculations in structured observation attributes. Use select_source for verified CPI YoY or payroll changes. For labor market analysis, consider fetching multiple series: unemployment (LNS14000000) + prime-age EPOP (LNS12300060) + job openings (JTS000000000000000JOL) gives a much fuller picture than unemployment alone.",
    inputSchema: {
      fresh: z.boolean().default(false).describe("Bypass observation cache to check revisions; budgets and cooldowns still apply."),
      series_ids: z.array(z.string()).min(1).max(50).describe("BLS series IDs, e.g. ['CUSR0000SA0', 'CES0000000001']"),
      start_year: z.string().optional().describe("Start year, e.g. '2022'"),
      end_year: z.string().optional().describe("End year, e.g. '2026'"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("bls_get_series", args),
);

server.registerTool(
  "bls_series_lookup",
  {
    description:
      "Find BLS series IDs by keyword. Has ~35 common series (CPI components, employment by industry, unemployment demographics, JOLTS). Also returns CPI metro area codes (S12A=NYC, S23A=Chicago, S49A=LA, etc.) for constructing regional CPI series IDs. Use this before bls_get_series when you don't know the ID.",
    inputSchema: {
      query: z.string().describe("Search terms, e.g. 'shelter CPI', 'construction employment', 'Black unemployment'"),
    },
    annotations: READ_ONLY_LOCAL,
  },
  async ({ query }) => txt(await client.blsSeriesLookup(query)),
);

// ── BEA ─────────────────────────────────────────────────────────────────

server.registerTool(
  "bea_get_data",
  {
    description:
      "Fetch BEA NIPA national accounts tables with every returned line, units, scaling and notes. Regional and GDPbyIndustry are not supported by this parameter set.",
    inputSchema: {
      fresh: z.boolean().default(false).describe("Bypass observation cache to check revisions; budgets and cooldowns still apply."),
      dataset: z.enum(["NIPA"]).describe("NIPA tables. Regional and GDPbyIndustry require parameters not exposed by this interface."),
      table_name: z.string().describe("e.g. T10101 (annualised real GDP growth), T10106 (real GDP level)"),
      frequency: z.enum(["A", "Q", "M"]).default("Q"),
      year: z.string().default("LAST5"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("bea_get_data", args),
);

// ── IMF ─────────────────────────────────────────────────────────────────

server.registerTool(
  "imf_list_datasets",
  {
    description:
      "Search the current IMF dataset catalogue by keyword or dataset code. IFS was split into topic datasets: CPI (inflation), ER (exchange rates), ANEA/QNEA (GDP), IMTS (trade), BOP, etc. Use this before guessing a dataset. No API key required.",
    inputSchema: {
      query: z.string().optional().describe("Keywords, e.g. inflation, exchange rate, GDP, trade"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ query }) => txt(await client.imfListDatasets(query)),
);

server.registerTool(
  "imf_get_structure",
  {
    description:
      "Get an IMF dataset's ordered series-key dimensions and valid code labels. Call again with dimension_id and query to find a specific country or indicator. Modern codes differ from legacy IFS/DOT/BOP codes; do not guess translations.",
    inputSchema: {
      database_id: z.string().describe("Dataset ID such as CPI, ER, BOP, or IMF.RES:WEO"),
      dimension_id: z.string().optional().describe("Optional dimension from the returned order, e.g. COUNTRY or TYPE_OF_TRANSFORMATION"),
      query: z.string().optional().describe("Filter code labels within the selected dimension"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ database_id, dimension_id, query }) => txt(await client.imfGetStructure(database_id, dimension_id, query)),
);

server.registerTool(
  "imf_get_data",
  {
    description:
      "Fetch the current IMF SDMX API. First inspect imf_get_structure, then supply series_key in that dataset's exact dimension order (usually ISO3 countries). For CPI convenience queries, supply country_codes (ISO2/ISO3), frequency, and indicator: PCPI_PC_CP_A_PT=YoY inflation, PCPI_IX=index, PCPI_PC_PP_PT=period-over-period change. These CPI shortcuts also accept database_id=IFS for compatibility. Other legacy IFS indicators cannot be translated automatically. Results retain units, scale, reference periods, and observation-status flags. No key required.",
    inputSchema: {
      fresh: z.boolean().default(false).describe("Bypass observation cache to check revisions; budgets and cooldowns still apply."),
      database_id: z.string().describe("Current dataset, e.g. CPI, ER, ANEA, QNEA, IMTS, BOP, IMF.RES:WEO. IFS supported only for the listed CPI shortcuts."),
      series_key: z.string().optional().describe("Full current key, e.g. USA+GBR.CPI._T.YOY_PCH_PA_PT.M. Use this OR country_codes/indicator."),
      frequency: z.enum(["A", "Q", "M"]).optional().describe("For CPI convenience queries only; defaults to A. A full series_key includes its own frequency."),
      country_codes: z.array(z.string()).min(1).max(20).optional().describe("For CPI convenience queries only; ISO2 or ISO3, e.g. ['US', 'GB']"),
      indicator: z.string().optional().describe("For CPI: PCPI_PC_CP_A_PT (YoY%), PCPI_IX (index), PCPI_PC_PP_PT (period-over-period%), or CPI._T.YOY_PCH_PA_PT. Defaults to YoY inflation."),
      start_period: z.string().optional(),
      end_period: z.string().optional(),
      limit: z.number().int().min(1).max(120).default(36).describe("Latest observations per series, within the requested range"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("imf_get_data", args),
);

// ── OECD ────────────────────────────────────────────────────────────────

server.registerTool(
  "oecd_list_datasets",
  {
    description:
      "Search OECD's current Data Explorer catalogue by topic or dataset code. Use space='sti-public' for TiVA; omitted space searches public. Results return agency,dataset, version and retrieval space. No API key required; cached searches share one download per space.",
    inputSchema: {
      query: z.string().optional().describe("Keywords, e.g. inflation, unemployment, productivity, GDP"),
      space: z.enum(OECD_SPACES).optional().describe("public (default) or sti-public (TiVA)"),
      offset: z.number().int().min(0).default(0).describe("Skip this many matching datasets"),
      limit: z.number().int().min(1).max(50).default(20),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ query, offset, limit, space }) => txt(await client.oecdListDatasets(query, offset, limit, space)),
);

server.registerTool(
  "oecd_get_structure",
  {
    description:
      "Inspect an OECD dataset's exact series-key dimension order and code labels. DSD_TIVA_ datasets automatically use sti-public; space can select the service explicitly. Call with dimension_id and query to find codes. Structure codes do not guarantee observations. Do not guess dimension positions or equate CPI, CPIH and HICP.",
    inputSchema: {
      dataset_id: z.string().describe("agency,dataset from discovery, e.g. OECD.SDD.TPS,DSD_PRICES@DF_PRICES_ALL"),
      space: z.enum(OECD_SPACES).optional().describe("Optional service override; DSD_TIVA_ datasets default to sti-public, others to public"),
      version: z.string().optional().describe("Dataset version from discovery; defaults to latest"),
      dimension_id: z.string().optional().describe("e.g. REF_AREA, UNIT_MEASURE or TRANSFORMATION"),
      query: z.string().optional().describe("Filter code labels, e.g. United Kingdom or growth rate"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ dataset_id, version, dimension_id, query, space }) => txt(await client.oecdGetStructure(dataset_id, version, dimension_id, query, space)),
);

server.registerTool(
  "oecd_get_data",
  {
    description:
      "Fetch OECD SDMX data after inspecting oecd_get_structure. Specify every dimension explicitly; combine codes with +. DSD_TIVA_ datasets automatically use sti-public. TiVA requires both start_period and end_period; latest-observation parameters are blocked. space can override the service. Returns native units, labels, scaling, status, source URL and retrieval date. Missing values are not zero. No key required. OECD limits downloads to 60/hour; valid responses are cached.",
    inputSchema: {
      fresh: z.boolean().default(false).describe("Bypass observation cache to check revisions; budgets and cooldowns still apply."),
      dataset_id: z.string().describe("agency,dataset from discovery"),
      space: z.enum(OECD_SPACES).optional().describe("Optional service override; DSD_TIVA_ datasets default to sti-public, others to public"),
      version: z.string().optional().describe("Dataset version; defaults to latest"),
      series_key: z.string().describe("Exact ordered dimensions from structure, e.g. USA+GBR.M.N.CPI.PA._T.N.GY for DSD_PRICES@DF_PRICES_ALL. No wildcard dimensions."),
      start_period: z.string().optional().describe("Inclusive start, e.g. 2025-01 or 2024-Q1"),
      end_period: z.string().optional().describe("Inclusive end, e.g. 2026-08"),
      limit: z.number().int().min(1).max(120).default(36).describe("Latest observations per series within the requested range"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("oecd_get_data", args),
);

// ── Eurostat ────────────────────────────────────────────────────────────

server.registerTool(
  "eurostat_list_datasets",
  {
    description:
      "Search the current Eurostat catalogue for European inflation, GDP, unemployment and other official statistics. Returns dataset codes, coverage and update dates, with pagination. Check coverage: some older datasets are discontinued or replaced. No API key required.",
    inputSchema: {
      query: z.string().optional().describe("Keywords or dataset code, e.g. inflation, GDP, unemployment, prc_hicp_minr"),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(50).default(20),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ query, offset, limit }) => txt(await client.eurostatListDatasets(query, offset, limit)),
);

server.registerTool(
  "eurostat_get_structure",
  {
    description:
      "Inspect a Eurostat dataset's required non-time filters and code labels, coverage, notes and update date. Use dimension_id and query to find countries, units, adjustments or components. Select annual/monthly growth rates explicitly for inflation. Do not assume old and current HICP classifications use the same component codes.",
    inputSchema: {
      dataset_id: z.string().describe("Dataset code from discovery, e.g. prc_hicp_minr, namq_10_gdp, une_rt_m"),
      dimension_id: z.string().optional().describe("Filter a dimension, e.g. unit, geo, coicop18 or s_adj"),
      query: z.string().optional().describe("Filter code labels, e.g. annual rate or Germany"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ dataset_id, dimension_id, query }) => txt(await client.eurostatGetStructure(dataset_id, dimension_id, query)),
);

server.registerTool(
  "eurostat_get_data",
  {
    description:
      "Fetch Eurostat observations with exact series definitions, units, status flags, coverage, update/retrieval dates and citation URLs. First inspect eurostat_get_structure, then supply explicit code arrays for EVERY non-time dimension. Missing values are not zero. limit selects the latest time positions (some countries may have missing observations); period bounds are inclusive. Main Eurostat datasets only; separate DS-/Comext and asynchronous bulk downloads are not supported. No key required.",
    inputSchema: {
      fresh: z.boolean().default(false).describe("Bypass observation cache to check revisions; budgets and cooldowns still apply."),
      dataset_id: z.string().describe("Eurostat dataset code, e.g. prc_hicp_minr"),
      filters: z.record(z.string(), z.array(z.string()).min(1).max(50)).describe("Every non-time dimension mapped to exact code arrays. HICP example: {freq:['M'],unit:['RCH_A'],coicop18:['TOTAL'],geo:['DE','FR']}"),
      start_period: z.string().optional().describe("Inclusive start, e.g. 2025-01, 2024-Q1 or 2020"),
      end_period: z.string().optional().describe("Inclusive end in the same frequency, e.g. 2026-08"),
      limit: z.number().int().min(1).max(120).default(36).describe("Latest time positions; at most this many numeric observations shown per series"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("eurostat_get_data", args),
);

// ── BIS ─────────────────────────────────────────────────────────────────

server.registerTool(
  "bis_list_datasets",
  {
    description:
      "Search BIS datasets for cross-country credit, debt service, banking, property prices, policy rates, effective exchange rates and related financial statistics. Returns current WS_ dataset IDs and versions. No API key required.",
    inputSchema: {
      query: z.string().optional().describe("Keywords or dataset ID, e.g. credit, debt service, housing, exchange rates, WS_TC"),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(50).default(20),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ query, offset, limit }) => txt(await client.bisListDatasets(query, offset, limit)),
);

server.registerTool(
  "bis_get_structure",
  {
    description:
      "Inspect a BIS dataset's ordered key dimensions, code labels and definition. Use dimension_id and query to select country, sector, valuation, unit, real/nominal or basket codes. Codelists do not guarantee observations. Inspect this before bis_get_data.",
    inputSchema: {
      dataset_id: z.string().describe("WS_ code from discovery, e.g. WS_TC, WS_DSR, WS_SPP, WS_EER, WS_CBPOL"),
      version: z.string().optional().describe("Discovered version, or latest (default)"),
      dimension_id: z.string().optional().describe("Exact dimension name, e.g. REF_AREA, BORROWERS_CTY, UNIT_TYPE"),
      query: z.string().optional().describe("Filter codes/labels, e.g. United Kingdom or GDP"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ dataset_id, version, dimension_id, query }) => txt(await client.bisGetStructure(dataset_id, version, dimension_id, query)),
);

server.registerTool(
  "bis_get_data",
  {
    description:
      "Fetch BIS observations with exact dimensions, units, status flags, compilation/break notes, retrieval date and citation URL. First inspect bis_get_structure. Specify every key dimension; join alternatives with +. Maximum 50 series. Missing observations are not zero. Returns current revised data; latest dates may differ across countries. No key required.",
    inputSchema: {
      fresh: z.boolean().default(false).describe("Bypass observation cache to check revisions; budgets and cooldowns still apply."),
      dataset_id: z.string().describe("BIS dataset ID, e.g. WS_CBPOL"),
      version: z.string().optional().describe("Discovered version, or latest (default); citation pins the resolved version"),
      series_key: z.string().describe("Explicit codes in metadata order, e.g. M.US+GB for monthly central-bank policy rates"),
      start_period: z.string().optional().describe("Inclusive start YYYY, YYYY-MM, YYYY-Qq, YYYY-Ss or YYYY-MM-DD"),
      end_period: z.string().optional().describe("Inclusive end period"),
      limit: z.number().int().min(1).max(120).default(36).describe("Latest observations shown per series, default 36"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("bis_get_data", args),
);

// ── EIA ─────────────────────────────────────────────────────────────────

server.registerTool(
  "eia_list_routes",
  {
    description:
      "Browse EIA's current API hierarchy for energy data. Search child routes within a node; this is not a global catalogue search. Start with route='' for electricity, petroleum, natural-gas, international, outlooks and other categories, then descend. Requires EIA_API_KEY.",
    inputSchema: {
      route: z.string().default(""),
      query: z.string().optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(50).default(20),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ route, query, offset, limit }) => txt(await client.eiaListRoutes(route, query, offset, limit)),
);

server.registerTool(
  "eia_get_metadata",
  {
    description:
      "Inspect EIA route definitions, frequency, facets, data fields/units and coverage. With facet, fetch code labels and filter the downloaded codes using query/offset/limit. Metadata coverage is not proof of selected-series observations. Requires EIA_API_KEY.",
    inputSchema: {
      route: z.string(),
      facet: z.string().optional(),
      query: z.string().optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(60).default(30),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ route, facet, query, offset, limit }) => txt(await client.eiaGetMetadata(route, facet, query, offset, limit)),
);

server.registerTool(
  "eia_get_data",
  {
    description:
      "Fetch EIA API v2 data with reported units, exact facets, dates and citation query (API key omitted). Inspect metadata first. Select every facet, or explicit series codes on routes with a series facet. length is total rows per page, not observations per series; use offset to continue. Keep states/sectors/products and spot/futures distinct. Outlook routes contain projections. Requires EIA_API_KEY.",
    inputSchema: {
      fresh: z.boolean().default(false).describe("Bypass observation cache to check revisions; budgets and cooldowns still apply."),
      route: z.string(),
      frequency: z.string(),
      data_fields: z.array(z.string()).min(1).max(5),
      facets: z.record(z.string(), z.array(z.string()).min(1).max(50)),
      start_period: z.string().optional(),
      end_period: z.string().optional(),
      length: z.number().int().min(1).max(5000).default(120),
      offset: z.number().int().min(0).default(0),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("eia_get_data", args),
);

// ── World Bank ──────────────────────────────────────────────────────────

server.registerTool(
  "worldbank_get_data",
  {
    description:
      "Fetch World Bank development indicators. Best for long-run cross-country comparisons (annual data, may lag 1-2 years). Covers 200+ countries. Common indicators: NY.GDP.MKTP.KD.ZG (GDP growth %), FP.CPI.TOTL.ZG (inflation %), SL.UEM.TOTL.ZS (unemployment %), SP.POP.TOTL (population). Use 'WLD' for world aggregate, 'OED' for OECD. For recent/current data, use imf_get_data instead.",
    inputSchema: {
      fresh: z.boolean().default(false).describe("Bypass observation cache to check revisions; budgets and cooldowns still apply."),
      country_codes: z.array(z.string()).describe("ISO2/ISO3 codes. 'WLD'=world, 'OED'=OECD"),
      indicator: z.string().describe("e.g. NY.GDP.MKTP.KD.ZG (GDP growth), FP.CPI.TOTL.ZG (inflation)"),
      start_year: z.number().optional(),
      end_year: z.number().optional(),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("worldbank_get_data", args),
);

server.registerTool(
  "worldbank_search",
  {
    description: "Search World Bank indicators by keyword.",
    inputSchema: {
      query: z.string().describe("e.g. 'GDP growth', 'poverty rate', 'CO2 emissions'"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ query }) => txt(await client.worldBankSearch(query)),
);

// ── ECB ─────────────────────────────────────────────────────────────────

server.registerTool(
  "ecb_list_datasets",
  {
    description:
      "Search the ECB SDMX dataflow catalogue (e.g. FM financial markets, EXR exchange rates, ICP HICP inflation, BSI monetary/balance-sheet statistics). Inspect ecb_get_structure before constructing an exact ECB series key. No API key required.",
    inputSchema: {
      query: z.string().optional().describe("Keywords or flow_ref, e.g. exchange rate, interest rate, HICP, FM, EXR"),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(50).default(20),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ query, offset, limit }) => jsonResult(() => client.ecbListDatasets(query, offset, limit)),
);

server.registerTool(
  "ecb_get_structure",
  {
    description:
      "Inspect an ECB dataflow's ordered series-key dimensions and valid code labels. Paginate code lists with dimension_id, query, offset and limit before calling ecb_get_data. No API key required.",
    inputSchema: {
      flow_ref: z.string().describe("ECB flow_ref from ecb_list_datasets, e.g. FM, EXR, ICP, BSI"),
      dimension_id: z.string().optional().describe("Optional dimension ID to inspect, e.g. FREQ, REF_AREA, CURRENCY"),
      query: z.string().optional().describe("Filter code labels within the selected dimension"),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(50),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ flow_ref, dimension_id, query, offset, limit }) =>
    jsonResult(() => client.ecbGetStructure(flow_ref, dimension_id, query, offset, limit)),
);

server.registerTool(
  "ecb_get_data",
  {
    description: "Fetch ECB data. Euro area rates, HICP inflation, money supply, exchange rates. Inspect ecb_get_structure when unsure of dimension order or codes.",
    inputSchema: {
      fresh: z.boolean().default(false).describe("Bypass observation cache to check revisions; budgets and cooldowns still apply."),
      flow_ref: z.string().describe("EXR (exchange rates), FM (financial), ICP (HICP), BSI (money supply)"),
      key: z.string().describe("e.g. 'M.U2.N.000000.4.ANR' for euro HICP YoY"),
      start_period: z.string().optional(),
      end_period: z.string().optional(),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("ecb_get_data", args),
);

// ── Inflation Adjust ────────────────────────────────────────────────────

server.registerTool(
  "inflation_adjust",
  {
    description:
      "Convert dollar amounts between dates using CPI-U (FRED CPIAUCNS). Use for: 'what is $X worth today?', real wages, inflation-adjusted prices, purchasing power comparisons. Returns the adjusted amount with source CPI values and provenance so the result is fully citable. Note: 'real wages' has multiple valid measures — this tool adjusts a single dollar amount, not a time series.",
    inputSchema: {
      amount: z.number().describe("Dollar amount to convert"),
      from_date: z.string().describe("Original date, YYYY-MM-01"),
      to_date: z.string().describe("Target date, YYYY-MM-01"),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ amount, from_date, to_date }) => {
    try {
      const r = await client.inflationAdjustStructured(amount, from_date, to_date);
      const text = `$${r.amount} from ${r.from_date} = $${r.adjusted_amount.toFixed(2)} in ${r.to_date} dollars\nCPI ${r.from_date}: ${r.from_cpi}\nCPI ${r.to_date}: ${r.to_cpi}\nCumulative inflation: ${r.cumulative_inflation_pct.toFixed(1)}%\nSource: FRED CPIAUCNS (${r.url})\nRetrieved: ${r.retrievedAt}`;
      return {
        content: [{ type: "text" as const, text }],
        structuredContent: r as unknown as Record<string, unknown>,
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: safeErrorText(error, "FRED error: Could not calculate inflation adjustment. Check dates (YYYY-MM-01) and FRED_API_KEY."),
          },
        ],
      };
    }
  },
);

// ── Release Calendar ────────────────────────────────────────────────────

server.registerTool(
  "check_release_calendar",
  {
    description: "Check if today is a major economic data release day (jobs, CPI, GDP, etc). If yes, use BLS/BEA direct instead of FRED.",
    inputSchema: {},
    annotations: READ_ONLY_REMOTE,
  },
  async () => txt(await client.checkReleaseCalendar()),
);

// ── ABS & Revisions ─────────────────────────────────────────────────────

server.registerTool(
  "abs_list_datasets",
  {
    description: "Search the ABS Data API catalogue. Free, no API key. Inspect structures and publication freshness before retrieving data.",
    inputSchema: {
      query: z.string().optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(50).default(20),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ query, offset, limit }) => jsonResult(() => client.absListDatasets(query, offset, limit)),
);

server.registerTool(
  "abs_get_structure",
  {
    description: "Inspect ABS dataset version, ordered dimensions and code labels. Paginate code lists. Codes do not guarantee observations.",
    inputSchema: {
      dataset_id: z.string(),
      version: z.string().optional(),
      dimension_id: z.string().optional(),
      query: z.string().optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(50),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ dataset_id, version, dimension_id, query, offset, limit }) =>
    jsonResult(() => client.absGetStructure(dataset_id, version, dimension_id, query, offset, limit)),
);

server.registerTool(
  "abs_get_data",
  {
    description:
      "Fetch exact ABS series after inspecting abs_get_structure. Returns common structured data, native units, flags, source query, original retrieval time and revision changes. Pin the discovered version. API freshness may lag the publication. No automatic annualisation or scaling.",
    inputSchema: {
      dataset_id: z.string(),
      version: z.string().optional(),
      series_key: z.string(),
      start_period: z.string().optional(),
      end_period: z.string().optional(),
      limit: z.number().int().min(1).max(120).default(36),
      fresh: z.boolean().default(false),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("abs_get_data", args),
);

server.registerTool(
  "revision_history",
  {
    description:
      "Read locally observed snapshots and changes for a series_id returned by a data tool. Does not fetch upstream data or reconstruct official release vintages. Retains up to 50 changed snapshots per series by default.",
    inputSchema: {
      series_id: z.string().regex(/^[a-f0-9]{64}$/),
      limit: z.number().int().min(1).max(50).default(10),
    },
    annotations: READ_ONLY_LOCAL,
  },
  async ({ series_id, limit }) => jsonResult(() => client.revisionHistory(series_id, limit)),
);

// ── UN Comtrade ─────────────────────────────────────────────────────────

const comtradeSelection = {
  reporter_code: z.number().int().min(1).max(999),
  periods: z.array(z.string()).min(1).max(12),
  frequency: z.enum(["A", "M"]),
  classification: z.enum(COMTRADE_CLASSIFICATIONS).default("HS"),
  access_mode: z.enum(["preview", "authenticated"]).default("preview"),
};

server.registerTool(
  "comtrade_list_reference",
  {
    description:
      "Discover Comtrade reporters, partners, HS classifications, flows and units. Search results preserve native numeric codes, historical validity and group flags. No key required.",
    inputSchema: {
      reference: z.enum(["reporters", "partners", "classifications", "flows", "quantity_units", "customs", "transport"]),
      query: z.string().max(200).optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(50),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ reference, query, offset, limit }) => jsonResult(() => client.comtradeReferences(reference, query, offset, limit)),
);

server.registerTool(
  "comtrade_search_products",
  {
    description:
      "Search official HS commodity codes and hierarchy. Pin an edition H0-H6 for comparisons; HS combines editions. Product discovery does not prove data availability. No key required.",
    inputSchema: {
      classification: z.enum(COMTRADE_CLASSIFICATIONS).default("HS"),
      query: z.string().max(200).optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(50),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ classification, query, offset, limit }) => jsonResult(() => client.comtradeProducts(classification, query, offset, limit)),
);

server.registerTool(
  "comtrade_get_availability",
  {
    description:
      "Check final merchandise data availability for one reporter and 1-12 explicit periods. Annual YYYY, monthly YYYYMM. Does not verify individual products or partners. Preview mode is public; authenticated requires COMTRADE_API_KEY. Makes up to one bounded request per period; fresh bypasses cache.",
    inputSchema: { ...comtradeSelection, fresh: z.boolean().default(false) },
    annotations: READ_ONLY_REMOTE,
  },
  async ({ fresh, ...args }) => jsonResult(() => client.comtradeAvailability(args, fresh)),
);

server.registerTool(
  "comtrade_get_data",
  {
    description:
      "Retrieve bounded final merchandise trade for exact reporter, partner, HS products and periods in classic mode (partner2=0, customs=C00, transport=0). Values are USD, netWgt is kg; quantity uses reported units. Preview is always marked incomplete/unverified; authenticated requires a key and never falls back silently. Up to 12 requests, 500 rows per period; no wildcard downloads or automatic pagination. Native flags and HS editions are preserved. fresh=true checks revisions; use revision_history for observed changes.",
    inputSchema: {
      ...comtradeSelection,
      partner_code: z.number().int().min(0).max(999).describe("Comtrade partner code; 0 means World"),
      product_codes: z.array(z.string().regex(/^(TOTAL|\d{2}|\d{4}|\d{6})$/)).min(1).max(10),
      flow_code: z.enum(["M", "X", "RM", "RX"]),
      fields: z.array(z.enum(["primaryValue", "netWgt", "qty"])).min(1).max(3).default(["primaryValue"]),
      max_records: z.number().int().min(1).max(500).default(500),
      fresh: z.boolean().default(false),
    },
    annotations: READ_ONLY_REMOTE,
  },
  async (args) => data("comtrade_get_data", args),
);

server.tool('portwatch_list_locations','Search IMF PortWatch ports or chokepoints by name, ID or country. Returns exact native location IDs for bounded daily queries. Catalogue presence does not establish date coverage. No key required.',
 {dataset:z.enum(PORTWATCH_DATASETS),query:z.string().max(200).optional(),country_iso3:z.string().regex(/^[A-Z]{3}$/).optional(),offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(100).default(30)},
 READ_ONLY_REMOTE,async({dataset,query,country_iso3,offset,limit})=>jsonResult(()=>client.portwatchListLocations(dataset,query,country_iso3,offset,limit)));
server.tool('portwatch_get_metadata','Inspect IMF PortWatch fields, units and latest upstream edit time. Chokepoint capacity is vessel deadweight capacity; port imports/exports are estimated shipment volumes. Vessel totals overlap their component types. No key required.',
 {dataset:z.enum(PORTWATCH_DATASETS)},READ_ONLY_REMOTE,async({dataset})=>jsonResult(()=>client.portwatchGetMetadata(dataset)));
server.tool('portwatch_get_data','Fetch daily IMF PortWatch estimates for 1–5 exact port/chokepoint IDs, 1–5 fields and a date range of at most 367 days. Up to 2000 location/day rows; partial pages are flagged and require narrower queries. Returns native units, citations and observed revision tracking. No key required.',
 {dataset:z.enum(PORTWATCH_DATASETS),location_ids:z.array(z.string()).min(1).max(5),fields:z.array(z.string()).min(1).max(5),start_date:z.string(),end_date:z.string(),limit:z.number().int().min(1).max(2000).default(1000),fresh:z.boolean().default(false)},READ_ONLY_REMOTE,async(args)=>data('portwatch_get_data',args));
const faostatDomain=z.enum(['QCL','FBS','RFN','RFB']);
server.tool('faostat_list_domains','List installed official FAOSTAT public-data snapshots: crop/livestock production, food balances, fertilisers by nutrient/product. Includes actual coverage, upstream update and download dates. No account or key required. Snapshots update when the image is rebuilt.',
 {},READ_ONLY_LOCAL,async()=>jsonResult(()=>client.faostatListDomains()));
server.tool('faostat_list_codes','Find native FAOSTAT area, item or element codes and labels within an installed domain. Use these numeric codes rather than ISO or Comtrade codes. Search each dimension before requesting data. No key required.',
 {domain:faostatDomain,dimension:z.enum(['area','item','element']),query:z.string().max(200).optional(),offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(100).default(30)},
 READ_ONLY_LOCAL,async({domain,dimension,query,offset,limit})=>jsonResult(()=>client.faostatListCodes(domain,dimension,query,offset,limit)));
server.tool('faostat_get_data','Query annual official FAOSTAT public snapshots from 1990 onward (FBS from 2010), using exact native area/item/element codes and explicit years. Retains units, source flags, notes, source/update/download dates and observed revisions. No live API or key. fresh only bypasses result cache; rebuild snapshots for new releases. Food availability is not inventory; nutrient and product mass differ. Limit is rows, not observations per series; narrow queries if truncated.',
 {domain:faostatDomain,area_codes:z.array(z.string()).min(1).max(5),item_codes:z.array(z.string()).min(1).max(10),element_codes:z.array(z.string()).min(1).max(5),start_year:z.number().int().min(1990).max(2100),end_year:z.number().int().min(1990).max(2100),limit:z.number().int().min(1).max(5000).default(1000),fresh:z.boolean().default(false)},READ_ONLY_LOCAL,async(args)=>data('faostat_get_data',args));

return server;
}

if (import.meta.main) {
const PORT = configuredPort(process.env);

if (PORT > 0) {
  const config = httpConfig(process.env);
  const httpServer = createHttpServer(createMcpServer, config);
  installShutdownHandlers(httpServer);
  httpServer.listen(PORT, config.host, () => {
    console.error(`EconStats MCP ${version} running on port ${PORT}/mcp (Streamable HTTP; ${config.auth.mode})`);
    if (process.env.PREFETCH_HOT_SERIES === "true") {
      client.prefetchReleaseDaySeries();
    }
  });
} else {
  // Stdio mode — for Claude Desktop/Code
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  const shutdown = () => { void server.close().finally(() => process.exit(0)); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  server.connect(transport).then(() => {
    console.error("EconStats MCP " + version + " running on stdio");
    if (process.env.PREFETCH_HOT_SERIES === "true") {
      client.prefetchReleaseDaySeries();
    }
  });
}
}
