import { XMLParser } from "fast-xml-parser";
import { ValidationError, type Provider } from "./access";

export interface SdmxDimension {
  id: string;
  label: string;
  codes: { code: string; label: string }[];
}

export interface SdmxDefinition {
  id: string;
  agency: string;
  version: string;
  label: string;
  description?: string;
  notes: string[];
  attributeIds: string[];
  dimensions: SdmxDimension[];
  annotations?: any[];
}

/** Normalise an XML node (scalar, array, or undefined) into a flat array. */
export function sdmxList<T = any>(value: T | T[] | null | undefined): T[] {
  return value == null ? [] : Array.isArray(value) ? value : [value];
}

/** Extract the English text value (falling back to the first available language) from an SDMX element. */
export function sdmxEnglish(value: any, field = "Name", decodeEntities = false): string {
  const names = sdmxList<any>(value?.[field]);
  const match = names.find((n) => n?.lang === "en") ?? names[0];
  const text = typeof match === "string" ? match : String(match?.["#text"] ?? "");
  if (!decodeEntities) return text;
  return text
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

/**
 * Safely parse an SDMX 2.1 Structure XML payload with XXE/DOCTYPE rejection
 * and explicit size limits.
 */
export function parseSdmxStructures(xml: string, label = "SDMX", maxBytes = 20_000_000): any {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new Error(`Unexpected XML document type in ${label} response.`);
  }
  if (xml.length > maxBytes) {
    throw new Error(`Unsafe or oversized ${label} metadata.`);
  }
  const structures = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    removeNSPrefix: true,
    processEntities: false,
    parseTagValue: false,
  }).parse(xml).Structure?.Structures;
  if (!structures) {
    throw new Error(`Unexpected ${label} metadata response.`);
  }
  return structures;
}

export interface ExtractSdmxOptions {
  id: string;
  agency?: string;
  version?: string;
  label?: string;
  lowercaseDimensions?: boolean;
  decodeEntities?: boolean;
  requireCodelists?: boolean;
}

/**
 * Resolve a Dataflow → DataStructure → DimensionList → ConceptScheme → Codelist
 * chain from an SDMX 2.1 Structure document.
 */
export function extractSdmxDefinition(xml: string, options: ExtractSdmxOptions): SdmxDefinition {
  const version = options.version ?? "latest";
  const decode = options.decodeEntities ?? false;
  const s = parseSdmxStructures(xml, options.label ?? "SDMX");
  const flows = sdmxList<any>(s.Dataflows?.Dataflow);
  const flow = flows.find(
    (f) =>
      f.id === options.id &&
      (!options.agency || f.agencyID === options.agency) &&
      (version === "latest" || version === "+" || String(f.version) === String(version)),
  );
  const ref = flow?.Structure?.Ref;
  const dsd = sdmxList<any>(s.DataStructures?.DataStructure).find(
    (d) =>
      d.id === ref?.id &&
      d.agencyID === ref?.agencyID &&
      (!ref?.version || String(d.version) === String(ref.version)),
  );
  if (!flow || !dsd) {
    throw new Error(`${options.label ?? "SDMX"} metadata is missing the requested dataset or referenced structure.`);
  }

  const schemes = sdmxList<any>(s.Concepts?.ConceptScheme);
  const codelists = sdmxList<any>(s.Codelists?.Codelist);

  const dimensions: SdmxDimension[] = sdmxList<any>(dsd.DataStructureComponents?.DimensionList?.Dimension)
    .sort((a, b) => Number(a.position) - Number(b.position))
    .map((d) => {
      const r = d.ConceptIdentity?.Ref;
      const scheme = schemes.find(
        (c) =>
          c.id === r?.maintainableParentID &&
          c.agencyID === r?.agencyID &&
          (!r?.maintainableParentVersion || String(c.version) === String(r.maintainableParentVersion)),
      );
      const concept = sdmxList<any>(scheme?.Concept).find((c) => c.id === r?.id);
      const enumeration = d.LocalRepresentation?.Enumeration?.Ref ?? concept?.CoreRepresentation?.Enumeration?.Ref;
      const cl = codelists.find(
        (c) =>
          c.id === enumeration?.id &&
          c.agencyID === enumeration?.agencyID &&
          (!enumeration?.version || String(c.version) === String(enumeration.version)),
      );
      const id = options.lowercaseDimensions ? String(d.id).toLowerCase() : String(d.id);
      return {
        id,
        label: sdmxEnglish(concept, "Name", decode),
        codes: sdmxList<any>(cl?.Code).map((c) => ({
          code: String(c.id),
          label: sdmxEnglish(c, "Name", decode),
        })),
      };
    });

  const requireCodelists = options.requireCodelists ?? true;
  if (
    !dimensions.length ||
    new Set(dimensions.map((d) => d.id)).size !== dimensions.length ||
    (requireCodelists &&
      dimensions.some((d) => !d.codes.length || new Set(d.codes.map((c) => c.code)).size !== d.codes.length))
  ) {
    throw new Error("Missing or duplicate SDMX dimensions/codelists.");
  }

  const annotations = sdmxList<any>(flow.Annotations?.Annotation);
  const description = sdmxEnglish(flow, "Description", decode);
  const notes = [
    description,
    ...annotations.map((a) =>
      [a.AnnotationType, sdmxEnglish(a, "AnnotationText", decode), a.AnnotationTitle, a.AnnotationURL]
        .filter(Boolean)
        .join(": "),
    ),
  ].filter(Boolean);

  return {
    id: String(flow.id),
    agency: String(flow.agencyID),
    version: String(flow.version),
    label: sdmxEnglish(flow, "Name", decode),
    description,
    notes,
    dimensions,
    attributeIds: sdmxList<any>(dsd.DataStructureComponents?.AttributeList?.Attribute).map((a) => String(a.id)),
    annotations,
  };
}

/**
 * Validate a dot-separated SDMX series key against a resolved DSD definition.
 * Throws a safe `ValidationError` naming the exact required dimension order or unknown code.
 */
export function validateSdmxSeriesKey(def: SdmxDefinition, key: string, provider?: Provider): void {
  const parts = key.split(".");
  if (parts.length !== def.dimensions.length) {
    throw new ValidationError(
      `Key requires ${def.dimensions.length} dimensions in order: ${def.dimensions.map((d) => d.id).join(".")}.`,
      provider,
    );
  }
  def.dimensions.forEach((d, i) => {
    for (const code of parts[i].split("+")) {
      if (!d.codes.some((c) => c.code === code)) {
        throw new ValidationError(`Unknown ${d.id} code ${code}; inspect dataset structure.`, provider);
      }
    }
  });
}

/**
 * Convert an SDMX period string (`YYYY`, `YYYY-MM`, `YYYY-Mmm`, `YYYY-Qq`, `YYYY-Ss`,
 * `YYYY-MM-DD`) into a UTC epoch timestamp at period start or period end for
 * accurate range ordering.
 */
export function sdmxPeriodTimestamp(raw: string, end = false, provider?: Provider): number {
  const normalized = raw.replace(/^(\d{4})-M(0[1-9]|1[0-2])$/, "$1-$2");
  if (!/^\d{4}(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?|-(?:Q[1-4]|S[12]))?$/.test(normalized)) {
    throw new ValidationError("Invalid period. Use YYYY, YYYY-MM, YYYY-Qq, YYYY-Ss or YYYY-MM-DD.", provider);
  }
  const [yearStr, part, dayStr] = normalized.split("-");
  if (dayStr) {
    const dt = new Date(`${normalized}T00:00:00Z`);
    if (!Number.isFinite(+dt) || dt.toISOString().slice(0, 10) !== normalized) {
      throw new ValidationError("Invalid calendar date.", provider);
    }
  }
  const year = Number(yearStr);
  const month = !part
    ? (end ? 12 : 1)
    : part.startsWith("Q")
      ? Number(part.slice(1)) * 3 - (end ? 0 : 2)
      : part.startsWith("S")
        ? Number(part.slice(1)) * 6 - (end ? 0 : 5)
        : Number(part);
  const day = dayStr ? Number(dayStr) : end ? new Date(Date.UTC(year, month, 0)).getUTCDate() : 1;
  return Date.UTC(year, month - 1, day);
}
