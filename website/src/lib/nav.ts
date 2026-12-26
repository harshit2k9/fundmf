import { API_BASE_PUBLIC_URL } from './firebase';
import type { NavQuote } from './types';

const CACHE_TTL_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 12_000;
const STOP_WORDS = new Set(['fund','plan','scheme','option','mutual','regular','direct','growth','idcw','dividend','payout','reinvestment','the','and','of','to','formerly','known','as']);

interface Cached { quote: NavQuote; fetchedAt: number }
const codeCache = new Map<number, Cached>();
const nameCache = new Map<string, Cached>();
const inFlight = new Map<number, Promise<NavQuote | null>>();
const codeLookups = new Map<string, Promise<number | null>>();

const tokens = (name: string): string[] => {
  let cleaned = name.toLowerCase();
  const formerly = cleaned.indexOf('(formerly');
  if (formerly > 0) cleaned = cleaned.slice(0, formerly);
  const seen = new Set<string>();
  return cleaned.split(/[^a-z0-9]+/).filter((word) => {
    if (word.length < 2 || STOP_WORDS.has(word) || seen.has(word)) return false;
    seen.add(word);
    return true;
  });
};

const parseMfApiDate = (value: string): Date | null => {
  const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec((value ?? '').trim());
  if (!match) return null;
  const date = new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1]));
  return Number.isNaN(date.getTime()) ? null : date;
};

async function requestJson(url: string): Promise<unknown> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`MFAPI request failed (${response.status})`);
  return response.json();
}

async function fetchCode(schemeCode: number): Promise<NavQuote | null> {
  try {
    const body = await requestJson(`${API_BASE_PUBLIC_URL}/${schemeCode}`) as {
      meta?: { scheme_name?: string; fund_house?: string };
      data?: Array<{ nav?: string; date?: string }>;
    };
    const latest = body.data?.[0];
    if (!latest) return null;
    const nav = Number(String(latest.nav ?? '').replace(/,/g, '').trim());
    const date = parseMfApiDate(String(latest.date ?? ''));
    if (!Number.isFinite(nav) || nav <= 0 || !date) return null;
    return {
      schemeCode,
      schemeName: String(body.meta?.scheme_name ?? ''),
      fundHouse: String(body.meta?.fund_house ?? ''),
      nav,
      date,
    };
  } catch {
    // A transient outage must not be cached as a valid empty quote.
    return null;
  }
}

export async function latestNav(schemeCode: number): Promise<NavQuote | null> {
  if (!Number.isSafeInteger(schemeCode) || schemeCode <= 0) return null;
  const cached = codeCache.get(schemeCode);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.quote;
  const pending = inFlight.get(schemeCode);
  if (pending) return pending;

  const future = fetchCode(schemeCode).then((quote) => {
    if (quote) codeCache.set(schemeCode, { quote, fetchedAt: Date.now() });
    return quote;
  });
  inFlight.set(schemeCode, future);
  try { return await future; } finally { inFlight.delete(schemeCode); }
}

export async function latestNavBatch(
  schemeCodes: Iterable<number>,
  chunkSize = 6,
): Promise<Map<number, NavQuote>> {
  const unique = [...new Set([...schemeCodes].filter((code) => Number.isSafeInteger(code) && code > 0))].sort((a,b) => a-b);
  const result = new Map<number, NavQuote>();
  for (let start = 0; start < unique.length; start += Math.max(1, chunkSize)) {
    const chunk = unique.slice(start, start + Math.max(1, chunkSize));
    const quotes = await Promise.all(chunk.map(latestNav));
    quotes.forEach((quote, index) => { if (quote) result.set(chunk[index], quote); });
  }
  return result;
}

function bestMatch(schemeName: string, body: unknown): number | null {
  if (!Array.isArray(body)) return null;
  const target = new Set(tokens(schemeName));
  if (!target.size) return null;
  const lower = schemeName.toLowerCase();
  const wantRegular = lower.includes('regular') || !lower.includes('direct');
  const wantGrowth = lower.includes('growth') || !lower.includes('idcw');
  let bestCode: number | null = null, bestScore = 0, bestOverlap = 0;
  for (const item of body) {
    if (typeof item !== 'object' || item === null) continue;
    const candidate = item as { schemeCode?: unknown; schemeName?: unknown };
    if (typeof candidate.schemeCode !== 'number' || typeof candidate.schemeName !== 'string') continue;
    const candidateTokens = new Set(tokens(candidate.schemeName));
    let overlap = 0;
    for (const token of target) if (candidateTokens.has(token)) overlap++;
    if (!overlap) continue;
    const name = candidate.schemeName.toLowerCase();
    let score = overlap * 10;
    if (wantRegular && name.includes('regular')) score += 6;
    if (!wantRegular && name.includes('direct')) score += 6;
    if (wantRegular && name.includes('direct')) score -= 8;
    if (wantGrowth && name.includes('growth')) score += 6;
    score -= Math.min(Math.max(candidateTokens.size - overlap, 0), 5) * 2;
    if (!wantGrowth && (name.includes('idcw') || name.includes('dividend'))) score += 4;
    if (score > bestScore || (score === bestScore && overlap > bestOverlap)) {
      bestScore = score; bestOverlap = overlap; bestCode = candidate.schemeCode;
    }
  }
  return bestOverlap >= 2 ? bestCode : null;
}

async function searchSchemeCode(schemeName: string): Promise<number | null> {
  const words = tokens(schemeName);
  if (!words.length) return null;
  const queries = [...new Set([words.slice(0,8).join(' '), words.slice(0,5).join(' ')])].filter(Boolean);
  for (const query of queries) {
    const url = new URL(`${API_BASE_PUBLIC_URL}/search`);
    url.searchParams.set('q', query);
    try {
      const code = bestMatch(schemeName, await requestJson(url.toString()));
      if (code != null) return code;
    } catch {
      // Try the shorter query after a transient/failed first request.
    }
  }
  return null;
}

/** Reject a numeric scheme-code hit when MFAPI returned a different scheme. */
export function navMatchesSchemeName(schemeName: string, quote: NavQuote): boolean {
  const target = new Set(tokens(schemeName));
  const candidate = new Set(tokens(quote.schemeName));
  let overlap = 0;
  for (const token of target) if (candidate.has(token)) overlap++;
  if (overlap < 2) return false;

  const expected = schemeName.toLowerCase();
  const actual = quote.schemeName.toLowerCase();
  if (expected.includes('direct') && actual.includes('regular')) return false;
  if ((expected.includes('regular') || !expected.includes('direct')) && actual.includes('direct')) return false;
  if ((expected.includes('growth') || !expected.includes('idcw')) &&
      (actual.includes('idcw') || actual.includes('dividend'))) return false;
  if ((expected.includes('idcw') || expected.includes('dividend')) &&
      actual.includes('growth')) return false;
  return true;
}

export async function latestNavForName(schemeName: string): Promise<NavQuote | null> {
  const key = schemeName.trim().toLowerCase();
  if (!key) return null;
  const cached = nameCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.quote;

  let pending = codeLookups.get(key);
  if (!pending) {
    pending = searchSchemeCode(schemeName);
    codeLookups.set(key, pending);
  }
  let code: number | null;
  try { code = await pending; } finally { codeLookups.delete(key); }
  if (code == null) return null;

  const quote = await latestNav(code);
  if (quote) nameCache.set(key, { quote, fetchedAt: Date.now() });
  return quote;
}
