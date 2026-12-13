import { FieldValue } from "firebase-admin/firestore";

import { firestore } from "../firebase";
import { logger } from "../logger";
import type { ParsedTransaction } from "../types";

/**
 * The CAMS/KFintech feeds only carry the RTA scheme code, so most stored rows
 * have no AMFI code. The app can only price a holding when it knows the AMFI
 * code (otherwise it falls back to a name search, which misses many funds: the
 * RTA prints "Aditya Birla SL" where AMFI prints "Aditya Birla Sun Life", and
 * mfapi's /search endpoint only finds a literal substring of the full name).
 * This module resolves the AMFI code from the scheme name against the whole
 * AMFI catalogue and keeps the answer in Firestore, so a name is looked up
 * only once.
 */
const CACHE_DOCUMENT = "settings/amfi_codes";
const MFAPI_BASE = "https://api.mfapi.in/mf";
const CATALOGUE_TIMEOUT_MS = 60_000;
const SEARCH_TIMEOUT_MS = 8000;
/** Firestore documents are capped at 1 MiB; stay well below it. */
const MAX_CACHED_CODES = 4000;
/** A single run must not spend minutes on name lookups. */
const MAX_LOOKUPS_PER_RUN = 80;

/** Words that describe the plan, not the fund. */
const STOP_WORDS = new Set<string>([
  "fund",
  "funds",
  "plan",
  "scheme",
  "option",
  "mutual",
  "regular",
  "direct",
  "growth",
  "idcw",
  "dividend",
  "payout",
  "reinvestment",
  "the",
  "and",
  "of",
  "to",
  "formerly",
  "known",
  "as",
  "amc",
  "mfs",
]);

/** RTA short forms that AMFI spells out in full. */
const ABBREVIATIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bbirla\s+sun\s+life\b/g, " aditya birla sun life "],
  [/\baditya\s+birla\s+sl\b/g, " aditya birla sun life "],
  [/\babs l\b/g, " aditya birla sun life "],
  [/\bsl\b/g, " sun life "],
  [/\bicici\s+pru\b/g, " icici prudential "],
  [/\bpru\b/g, " prudential "],
  [/\breliance\b/g, " nippon india "],
  [/\bfranklin\s+temp\b/g, " franklin templeton "],
  [/\bmirae\b/g, " mirae asset "],
  [/\bppfas\b/g, " parag parikh "],
  [/\bl\s*&\s*t\b/g, " l and t "],
];

/**
 * SEBI's 2024 recategorisation renamed several funds. The RTA statement keeps
 * the old name for years, so rewrite it to the category AMFI now publishes
 * ("HDFC Top 100" and "SBI Blue Chip" are both "Large Cap Fund" now).
 */
const CATEGORY_ALIASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\btop\s*\d+\b/g, " large cap "],
  [/\bblue\s*-?\s*chip\b/g, " large cap "],
  [/\btax\s*(saver|saving|shield|plan)\b/g, " elss "],
  [/\blong\s*term\s*equity\b/g, " elss "],
];

/**
 * Qualifiers that change what a fund is. A name that answers the statement
 * must not carry one of these unless the statement does too — otherwise
 * "ICICI Prudential Bluechip" would resolve to the US Bluechip fund.
 */
const QUALIFIERS = new Set<string>([
  "us",
  "usa",
  "global",
  "overseas",
  "international",
  "fof",
  "feeder",
  "segregated",
  "unclaimed",
  "bonus",
  "institutional",
  "shariah",
  "esg",
]);

/**
 * Extra words that make the AMFI scheme a different product. "HDFC Equity
 * Fund" must never resolve to "HDFC Equity Savings Fund".
 */
const VETO_EXTRAS = new Set<string>([
  "savings",
  "arbitrage",
  "liquid",
  "overnight",
  "gilt",
  "bond",
  "bonds",
  "debt",
  "hybrid",
  "balanced",
  "banking",
  "pharma",
  "auto",
  "consumption",
  "infrastructure",
  "index",
  "etf",
  "us",
  "global",
  "overseas",
  "international",
  "fof",
  "feeder",
  "elss",
  "tax",
  "children",
  "retirement",
  "pension",
  "credit",
  "duration",
  "money",
  "gold",
  "silver",
]);

/** Lower-case key used to store one scheme name. */
function cacheKey(schemeName: string): string {
  return schemeName.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Significant, de-duplicated words of a scheme name, in order. */
export function schemeTokens(schemeName: string): string[] {
  let cleaned = schemeName.toLowerCase();
  const formerly = cleaned.indexOf("(formerly");
  if (formerly > 0) cleaned = cleaned.slice(0, formerly);
  cleaned = cleaned.replace(/&/g, " and ");
  for (const [pattern, value] of ABBREVIATIONS) cleaned = cleaned.replace(pattern, value);
  for (const [pattern, value] of CATEGORY_ALIASES) cleaned = cleaned.replace(pattern, value);

  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const word of cleaned.split(/[^a-z0-9]+/)) {
    if (word.length < 2 || STOP_WORDS.has(word)) continue;
    if (seen.has(word)) continue;
    seen.add(word);
    tokens.push(word);
  }
  return tokens;
}

/** A scheme name reduced to its significant words, without separators. */
function compactName(name: string): string {
  return schemeTokens(name).join("");
}

interface CatalogueEntry {
  schemeCode: number;
  schemeName: string;
  lower: string;
  tokens: string[];
  compact: string;
}

function toEntry(schemeCode: number, schemeName: string): CatalogueEntry {
  return {
    schemeCode,
    schemeName,
    lower: schemeName.toLowerCase(),
    tokens: schemeTokens(schemeName),
    compact: compactName(schemeName),
  };
}

let cataloguePromise: Promise<CatalogueEntry[]> | null = null;

/**
 * The whole AMFI catalogue is downloaded once per process. The name search
 * endpoint returns a handful of literal substring hits, which is not enough to
 * pick the right plan.
 */
async function loadCatalogue(): Promise<CatalogueEntry[]> {
  if (cataloguePromise) return cataloguePromise;

  cataloguePromise = (async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CATALOGUE_TIMEOUT_MS);
    try {
      const response = await fetch(MFAPI_BASE, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (!response.ok) return [];

      const body: unknown = await response.json();
      if (!Array.isArray(body)) return [];

      const entries: CatalogueEntry[] = [];
      for (const item of body) {
        if (typeof item !== "object" || item === null) continue;
        const entry = item as { schemeCode?: unknown; schemeName?: unknown };
        if (typeof entry.schemeCode !== "number" || typeof entry.schemeName !== "string") {
          continue;
        }
        entries.push(toEntry(entry.schemeCode, entry.schemeName));
      }
      logger.info("Loaded the AMFI scheme catalogue", { schemes: entries.length });
      return entries;
    } catch (error) {
      logger.warn("Could not load the AMFI scheme catalogue", error);
      return [];
    } finally {
      clearTimeout(timeout);
    }
  })();

  const entries = await cataloguePromise;
  // Do not cache a failed download for the life of the process.
  if (entries.length === 0) cataloguePromise = null;
  return entries;
}

function pickFromCatalogue(schemeName: string, entries: CatalogueEntry[]): number {
  const targetTokens = schemeTokens(schemeName);
  const targetCompact = targetTokens.join("");
  if (targetCompact.length < 6) return 0;

  const lower = schemeName.toLowerCase();
  const wantRegular = lower.includes("regular") || !lower.includes("direct");
  const wantGrowth = lower.includes("growth") || !lower.includes("idcw");
  const hasPlanB = /\bplan\s*b\b/i.test(schemeName);

  let bestCode = 0;
  let bestScore = 0;
  let bestExtras = Number.MAX_SAFE_INTEGER;

  for (const entry of entries) {
    // A direct plan is a different scheme with no distributor trail.
    if (wantRegular && entry.lower.includes("direct plan")) continue;
    // Those are different schemes, not renamed ones.
    if (!hasPlanB && /\bplan\s*b\b/.test(entry.lower)) continue;
    if (!lower.includes("institutional") && entry.lower.includes("institutional")) {
      continue;
    }
    // The significant words of the statement must appear, in order, in the
    // AMFI name. Comparing the words without separators handles "Mid Cap" vs
    // "Midcap" and "Blue Chip" vs "Bluechip" without loose substring matches
    // that would turn "Large Cap" into "Large & Mid Cap".
    if (!entry.compact.includes(targetCompact)) continue;

    const extras = entry.tokens.filter((token) => !targetCompact.includes(token));
    if (extras.some((extra) => VETO_EXTRAS.has(extra))) continue;
    // A renamed fund adds one category word; a long tail like "Opp Fund - II
    // - 1126D May 2017" is a different, closed scheme.
    if (extras.length > 3) continue;

    let score = targetTokens.length * 100;
    if (entry.compact === targetCompact) score += 50;
    if (wantRegular && entry.lower.includes("regular")) score += 15;
    if (wantGrowth && entry.lower.includes("growth")) score += 10;
    if (wantGrowth && /idcw|dividend|payout|bonus/.test(entry.lower)) score -= 20;
    if (!hasPlanB && /\bplan\s*b\b/.test(entry.lower)) score -= 30;
    for (const extra of extras) score -= QUALIFIERS.has(extra) ? 25 : 8;

    if (score > bestScore || (score === bestScore && extras.length < bestExtras)) {
      bestScore = score;
      bestExtras = extras.length;
      bestCode = entry.schemeCode;
    }
  }

  return bestScore > 0 ? bestCode : 0;
}

/** Fallback for when the full catalogue cannot be downloaded. */
async function searchBySubstring(schemeName: string): Promise<number> {
  const words = schemeTokens(schemeName);
  if (words.length === 0) return 0;

  const queries = [
    ...new Set([words.slice(0, 8).join(" "), words.slice(0, 5).join(" ")]),
  ].filter((query) => query.length > 0);

  for (const query of queries) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);
    try {
      const url = new URL(`${MFAPI_BASE}/search`);
      url.searchParams.set("q", query);
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      });
      if (!response.ok) continue;

      const body: unknown = await response.json();
      if (!Array.isArray(body)) continue;

      const entries: CatalogueEntry[] = [];
      for (const item of body) {
        if (typeof item !== "object" || item === null) continue;
        const entry = item as { schemeCode?: unknown; schemeName?: unknown };
        if (typeof entry.schemeCode !== "number" || typeof entry.schemeName !== "string") {
          continue;
        }
        entries.push(toEntry(entry.schemeCode, entry.schemeName));
      }

      const code = pickFromCatalogue(schemeName, entries);
      if (code > 0) return code;
    } catch {
      // Offline or malformed payload: the next run tries again.
      return 0;
    } finally {
      clearTimeout(timeout);
    }
  }

  return 0;
}

/** The AMFI scheme code for a statement scheme name, or 0 when unknown. */
export async function lookupAmfiCode(schemeName: string): Promise<number> {
  const catalogue = await loadCatalogue();
  if (catalogue.length > 0) {
    const code = pickFromCatalogue(schemeName, catalogue);
    if (code > 0) return code;
  }
  return searchBySubstring(schemeName);
}

/** Resolves scheme names to AMFI codes and remembers the answers. */
export class AmfiCodeResolver {
  private codes = new Map<string, number>();
  private lookups = 0;
  private dirty = false;

  static async load(): Promise<AmfiCodeResolver> {
    const resolver = new AmfiCodeResolver();
    try {
      const snapshot = await firestore().doc(CACHE_DOCUMENT).get();
      const stored = snapshot.data()?.codes;
      if (stored && typeof stored === "object") {
        for (const [name, code] of Object.entries(stored as Record<string, unknown>)) {
          const parsed = Number(code);
          if (Number.isFinite(parsed) && parsed > 0) {
            resolver.codes.set(cacheKey(name), parsed);
          }
        }
      }
    } catch (error) {
      logger.warn("Could not read the AMFI scheme code cache", error);
    }
    return resolver;
  }

  /** The known AMFI code for a scheme name, or 0. */
  code(schemeName: string): number {
    return this.codes.get(cacheKey(schemeName)) ?? 0;
  }

  /** Looks up every unknown name (bounded per run). */
  async resolveAll(schemeNames: Iterable<string>): Promise<void> {
    const missing = [
      ...new Set(
        [...schemeNames]
          .map(cacheKey)
          .filter((key) => key.length > 0 && !this.codes.has(key)),
      ),
    ];

    for (const key of missing) {
      if (this.lookups >= MAX_LOOKUPS_PER_RUN) break;
      this.lookups += 1;
      const code = await lookupAmfiCode(key);
      if (code > 0) {
        this.codes.set(key, code);
        this.dirty = true;
      }
    }
  }

  async save(): Promise<void> {
    if (!this.dirty) return;

    const entries = [...this.codes.entries()].slice(-MAX_CACHED_CODES);
    const codes: Record<string, number> = {};
    for (const [name, code] of entries) codes[name] = code;

    try {
      await firestore()
        .doc(CACHE_DOCUMENT)
        .set(
          {
            codes,
            count: entries.length,
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      this.dirty = false;
    } catch (error) {
      logger.warn("Could not store the AMFI scheme code cache", error);
    }
  }

  get size(): number {
    return this.codes.size;
  }
}

/**
 * Fills `schemeCode` on every row whose statement carried only the RTA code,
 * so the app can fetch a NAV for all funds without a name search.
 */
export async function applyAmfiCodes(
  resolver: AmfiCodeResolver,
  transactions: ParsedTransaction[],
): Promise<void> {
  const missing = transactions.filter(
    (transaction) => transaction.schemeCode <= 0 && transaction.schemeName.trim().length > 0,
  );
  if (missing.length === 0) return;

  await resolver.resolveAll(missing.map((transaction) => transaction.schemeName));

  for (const transaction of missing) {
    const code = resolver.code(transaction.schemeName);
    if (code > 0) transaction.schemeCode = code;
  }
}
