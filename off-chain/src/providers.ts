// Provider addresses and reads shared by the CLI and the console.

import { BlockfrostProvider, type IFetcher, resolveTxHash, type UTxO } from "@meshsdk/core";

/** Demeter's Blockfrost-compatible API, authenticated by the key in the hostname. */
export function demeterUrl(network: "preview" | "preprod" | "mainnet", apiKey: string): string {
  return `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;
}

/**
 * BLOCKFROST_URL as an absolute https:// base URL, or an error. Mesh reads
 * any text not starting with "http" or "/" as a blockfrost.io project id,
 * and plain HTTP would carry the key in the clear.
 */
export function httpsBaseUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("BLOCKFROST_URL must be an absolute https:// address");
  }
  if (parsed.protocol !== "https:") throw new Error("BLOCKFROST_URL must be an absolute https:// address");
  return parsed.href.replace(/\/$/, "");
}

/**
 * A Blockfrost-compatible API at its own base URL, such as a Demeter port,
 * which takes its key in the dmtr-api-key header. Mesh sends no key for a
 * base URL, so the header is set on its HTTP client here.
 */
export function blockfrostAt(url: string, key: string, maxPerSecond = DEFAULT_PER_SECOND): BlockfrostProvider {
  const base = httpsBaseUrl(url);
  const provider = new BlockfrostProvider(base);
  const http = (provider as unknown as { _axiosInstance: AxiosLike })._axiosInstance;
  http.defaults.headers.common["dmtr-api-key"] = key;
  paceRequests(http, base, maxPerSecond);
  // A redirect would carry the key to wherever it points: Node's redirect
  // follower and the browser both keep custom headers across hosts. The
  // fetch adapter refuses every redirect, in Node and in the browser alike.
  http.defaults.adapter = "fetch";
  http.defaults.fetchOptions = { redirect: "error" };
  http.defaults.maxRedirects = 0;
  return provider;
}

/**
 * Mesh's BlockfrostProvider for Demeter by key, whose URL holds the key,
 * paced and waiting out 429s as blockfrostAt is: the same Demeter limit
 * applies to it.
 */
export function pacedBlockfrost(url: string, maxPerSecond: number): BlockfrostProvider {
  const provider = new BlockfrostProvider(url);
  const http = (provider as unknown as { _axiosInstance: AxiosLike })._axiosInstance;
  paceRequests(http, http.defaults.baseURL, maxPerSecond);
  return provider;
}

type AxiosConfig = { _retries?: number; _once?: boolean; method?: string; url?: string; data?: unknown };
type AxiosLike = {
  defaults: { baseURL: string; headers: { common: Record<string, string> }; adapter: unknown; fetchOptions: unknown; maxRedirects: number };
  interceptors: {
    request: { use(f: (c: AxiosConfig) => Promise<AxiosConfig>): void };
    response: {
      use(ok: (r: unknown) => unknown, fail: (e: { config?: AxiosConfig; response?: { status?: number; headers?: Record<string, string> } }) => unknown): void;
    };
  };
  request(c: AxiosConfig): Promise<unknown>;
};

// A Demeter key allows 5 requests a second across everything using it. Each
// process sends at most `maxPerSecond` to an endpoint, on one schedule however
// many providers it makes; processes and browser tabs do not share a
// schedule, so the key's total is the sum of their rates (see the README).
// Requests leave one at a time: each no sooner than one gap after the previous
// one actually left, so a paused tab or a stalled loop never sends a burst.
// A 429 holds every request of the process until its Retry-After (seconds or
// a date) has passed. A refused read is sent again. A refused submit (POST) is
// not: a 429 does not prove the transaction was not received, so its caller
// reconciles by the transaction's hash.
type Schedule = { turn: Promise<void>; lastSent: number; holdUntil: number };
const schedules = new Map<string, Schedule>();
const RETRIES_ON_429 = 6;
// A longer Retry-After is a spent quota, not a busy second: the read fails
// with the 429 at once, and the process's other requests are not held for it.
const LONGEST_RETRY_AFTER_MS = 60_000;

/**
 * Requests a second for one process when BLOCKFROST_MAX_RPS is not set: under
 * a Demeter key's limit of 5 a second.
 */
export const DEFAULT_PER_SECOND = 4;

/**
 * Requests a second for one process: above 0 and at most a Demeter key's 5.
 * Processes and pages each keep their own schedule, so a key's total is the
 * sum of their rates.
 */
export function requestRate(value: string | number | undefined, fallback: number): number {
  if (value === undefined || String(value).trim() === "") return fallback;
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate <= 0 || rate > 5) throw new Error(`BLOCKFROST_MAX_RPS must be a number above 0 and at most 5, not "${value}"`);
  return rate;
}

/** How long a 429's Retry-After asks to wait, in ms; null when it says nothing usable. */
export function retryAfterMs(header: string | undefined, now: number): number | null {
  const text = (header ?? "").trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return text === "" || Number.isNaN(at) ? null : Math.max(0, at - now);
}

function paceRequests(http: AxiosLike, endpoint: string, maxPerSecond: number): void {
  // A tenth wider than an even split: requests can arrive a little closer
  // together than they left, and one more in a second is over the limit.
  const gapMs = 1100 / requestRate(maxPerSecond, DEFAULT_PER_SECOND);
  const schedule = schedules.get(endpoint) ?? { turn: Promise.resolve(), lastSent: Number.NEGATIVE_INFINITY, holdUntil: 0 };
  schedules.set(endpoint, schedule);
  http.interceptors.request.use((config) => {
    const mine = schedule.turn.then(async () => {
      // Re-read after each wait: a 429 answered meanwhile moves holdUntil.
      for (let wait; (wait = Math.max(schedule.lastSent + gapMs, schedule.holdUntil) - Date.now()) > 0; ) {
        await new Promise((r) => setTimeout(r, wait));
      }
      schedule.lastSent = Date.now();
    });
    schedule.turn = mine;
    return mine.then(() => config);
  });
  http.interceptors.response.use(
    (r) => r,
    async (err) => {
      const config = err.config;
      if (err.response?.status !== 429 || !config) throw err;
      const tries = config._retries ?? 0;
      const asked = retryAfterMs(err.response.headers?.["retry-after"], Date.now());
      const spentQuota = asked !== null && asked > LONGEST_RETRY_AFTER_MS;
      if (!spentQuota) schedule.holdUntil = Math.max(schedule.holdUntil, Date.now() + (asked ?? 1000 * 2 ** tries));
      // A refused submit is reconciled whatever the Retry-After said: its hash
      // is the only way to tell whether the transaction went through.
      if ((config.method ?? "get").toLowerCase() === "post" && String(config.url).endsWith("tx/submit")) return reconcileSubmit(http, config);
      if (spentQuota || config._once || (config.method ?? "get").toLowerCase() !== "get" || tries >= RETRIES_ON_429) throw err;
      config._retries = tries + 1;
      return http.request(config);
    },
  );
}

// A submit answered 429 is never sent again: it may have been received. Its
// hash, worked out from the signed bytes, is looked up once (a paced read):
// found, the submit stands as done; not found, the outcome is unknown and the
// error names the hash to check. Mesh turns a thrown Error into "{}", so the
// error is a plain object that keeps its fields when Mesh serializes it.
async function reconcileSubmit(http: AxiosLike, config: AxiosConfig): Promise<unknown> {
  const data = config.data;
  let txHash = "";
  try {
    txHash = resolveTxHash(typeof data === "string" ? data : Buffer.from(data as Uint8Array).toString("hex"));
  } catch {
    // unreadable bytes: no hash to look up
  }
  if (txHash) {
    try {
      // One request: its own 429 is not sent again, and as a first try it
      // holds the process only for the usual wait. Found only when the record
      // names this very transaction.
      const found = (await http.request({ method: "get", url: `txs/${txHash}`, _once: true })) as { data?: { hash?: unknown } };
      if (found?.data?.hash === txHash) return { status: 200, data: txHash, headers: {}, config };
    } catch {
      // not found (or not readable): unknown, below
    }
  }
  throw {
    status: 429,
    outcome: "unknown",
    txHash,
    message: unknownSubmitMessage(txHash || "(hash unreadable)"),
  };
}

/** What a refused submit's one lookup establishes, and no more. */
function unknownSubmitMessage(txHash: string): string {
  return `the provider answered 429 to the submit and could not confirm transaction ${txHash}; its outcome is unknown`;
}

/** A Mesh provider error as an object: Mesh throws provider errors as JSON text. */
function parsedError(e: unknown): unknown {
  if (typeof e !== "string") return e;
  try {
    return JSON.parse(e);
  } catch {
    return e;
  }
}

/**
 * The hash of a submit whose outcome is unknown (see reconcileSubmit), found
 * in the error or the errors it wraps: Mesh's provider throws it as JSON text,
 * and BuiltTx.submit wraps that in a TxPlanError and keeps it as `cause`.
 * Fields are read, never the whole error serialized: Mesh's errors can carry
 * BigInt details, which JSON.stringify refuses. Null otherwise.
 */
export function unknownSubmitHash(err: unknown): string | null {
  for (let e: unknown = err, depth = 0; e != null && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    const o = parsedError(e) as { outcome?: unknown; txHash?: unknown } | null;
    if (o && typeof o === "object" && o.outcome === "unknown" && typeof o.txHash === "string" && /^[0-9a-f]{64}$/.test(o.txHash)) return o.txHash;
  }
  return null;
}

/**
 * An error as a person reads it. A submit whose outcome is unknown reads the
 * same however it arrives, as the provider's text or inside Mesh's submit
 * wrapper: the wrapper's own words are about calling submit() again on the
 * same object, which repeating a command, a tool call or a console action
 * does not do. Any other error keeps its own message.
 */
export function failureText(err: unknown): string {
  const hash = unknownSubmitHash(err);
  if (hash) return unknownSubmitMessage(hash);
  const o = parsedError(err) as { message?: unknown } | null;
  return o && typeof o === "object" && typeof o.message === "string" ? o.message : String(err);
}

/**
 * Whether a Blockfrost URL configured for `configured` (blank: unstated) may
 * serve `network`: a key for one network must not read another.
 */
export function blockfrostUrlServes(configured: string, network: string): boolean {
  return configured === "" || configured === network;
}

/**
 * Every UTxO at an address, failing closed. Mesh's providers answer [] when
 * the request fails, which reads as an empty address: a vault that looks
 * closed, a float that looks empty, no drip locks. An empty answer is
 * confirmed by a request that throws on failure before anything is decided
 * from it.
 */
export async function readAddressUTxOs(provider: IFetcher, address: string): Promise<UTxO[]> {
  const utxos = await provider.fetchAddressUTxOs(address);
  if (utxos.length > 0) return utxos;
  const p = provider as unknown as {
    _axiosInstance?: { defaults?: { baseURL?: string } };
    post(url: string, body: unknown): Promise<unknown>;
    get(url: string): Promise<unknown>;
  };
  // Koios reads addresses by POST; Blockfrost, Demeter and Yaci Store by GET.
  const koios = String(p._axiosInstance?.defaults?.baseURL ?? "").includes("koios");
  // Only an answer that is about this address and well formed can say it is
  // empty; anything else is a failed read.
  let held = Number.NaN;
  try {
    if (koios) {
      // Koios lists nothing for an address that has never held anything.
      const info = await p.post("address_info", { _addresses: [address] });
      if (Array.isArray(info) && info.every((i) => i?.address === address && Array.isArray(i.utxo_set))) {
        held = info.reduce((n: number, i: { utxo_set: unknown[] }) => n + i.utxo_set.length, 0);
      }
    } else {
      const page = await p.get(`addresses/${address}/utxos?page=1`);
      if (Array.isArray(page) && page.every((u) => u?.address === address)) held = page.length;
    }
  } catch (e) {
    // Blockfrost answers 404 for an address that has never held anything.
    if (!koios && httpStatusOf(e) === 404) return [];
    throw new Error(`Could not read ${address} from the chain provider, so nothing is decided from it: ${String(e).slice(0, 200)}`);
  }
  if (Number.isNaN(held)) throw new Error(`Could not read ${address} from the chain provider: its answer was not an address listing`);
  if (held !== 0) throw new Error(`The chain provider gave two different answers for ${address}; try again`);
  return [];
}

/** The HTTP status of a Mesh provider's error, which carries it as JSON text: {"data":…,"status":404}. */
function httpStatusOf(e: unknown): number | undefined {
  const text = e instanceof Error ? e.message : typeof e === "string" ? e : undefined;
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as { status?: unknown };
    return typeof parsed.status === "number" ? parsed.status : undefined;
  } catch {
    return undefined;
  }
}
