/**
 * bio-static-page — static asset Worker with agentic request inspection.
 *
 * Each request is evaluated by the meepo-1 detection engine over a service
 * binding. High-confidence hits are rejected with 403; everything else falls
 * through to static assets.
 */

export interface Env {
  ASSETS: Fetcher;
  MEEPO_1?: DetectionEngine;
}

interface DetectionEngine {
  check(payload: RequestPayload): Promise<Hit[]>;
}

interface RequestPayload {
  method: string;
  path: string;
  query: string;
  host: string;
  headers: Record<string, string>;
  body: string;
  ip: string;
  port: number;
}

interface Hit {
  sid: string;
  msg: string;
  confidence: string;
  source?: string;
}

/** Max body forwarded to the engine. Matches invoker's own BODY_CAP. */
const BODY_CAP = 256 * 1024;

/** Set false to skip inspection of static subresources (css/js/img/font). */
const INSPECT_ASSETS = true;

const ASSET_EXT =
  /\.(?:css|js|mjs|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot)$/i;

function shouldInspect(request: Request, url: URL): boolean {
  if (INSPECT_ASSETS) return true;
  if (request.method !== "GET" && request.method !== "HEAD") return true;
  if (url.pathname.startsWith("/api/")) return true;
  return !ASSET_EXT.test(url.pathname);
}

async function readBody(request: Request): Promise<string> {
  if (request.method === "GET" || request.method === "HEAD") return "";

  // Reject oversized bodies from the header before buffering anything.
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > BODY_CAP) return "";

  try {
    const buf = await request.clone().arrayBuffer();
    if (buf.byteLength > BODY_CAP) return "";
    return new TextDecoder("utf-8", { fatal: false }).decode(buf);
  } catch {
    return "";
  }
}

function toHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

async function agenticHits(
  request: Request,
  env: Env,
  url: URL,
): Promise<Hit[]> {
  const engine = env.MEEPO_1;
  if (!engine?.check) return [];

  const payload: RequestPayload = {
    method: request.method,
    path: url.pathname,
    query: url.search.slice(1),
    host: url.hostname,
    headers: toHeaders(request.headers),
    body: await readBody(request),
    ip: request.headers.get("cf-connecting-ip") ?? "unknown",
    port: Number(url.port) || (url.protocol === "https:" ? 443 : 80),
  };

  const [result] = await Promise.allSettled([engine.check(payload)]);
  if (result.status === "rejected") {
    console.error("meepo-1 check failed", result.reason);
    return [];
  }
  return Array.isArray(result.value) ? (result.value as Hit[]) : [];
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (shouldInspect(request, url)) {
      try {
        const hits = await agenticHits(request, env, url);
        if (hits.some((h) => h.confidence === "high")) {
          return new Response("Forbidden", { status: 403 });
        }
      } catch (err) {
        // Never fail closed on engine errors — serve the asset.
        console.error("agentic inspection error", err);
      }
    }

    return env.ASSETS.fetch(request);
  },
};
