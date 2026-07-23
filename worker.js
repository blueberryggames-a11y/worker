/**
 * AnimePahe proxy — Cloudflare Workers
 *
 * Deploy via:
 *   wrangler deploy
 * or paste into Cloudflare Dashboard → Workers & Pages → Create → Quick Edit
 *
 * Usage:
 *   GET <worker-url>?url=<encoded-target>&referer=<encoded-referer>
 *   GET <worker-url>?url=<encoded-target>&referer=<encoded-referer>&mode=redirect
 *   GET <worker-url>?health=1
 *   GET <worker-url>?debug=1&url=<encoded-target>
 *
 * mode=redirect (BANDWIDTH SAVER):
 *   For video segments, the Worker follows the redirect chain to the real CDN URL
 *   and sends a 302 back to the browser. The browser then downloads the
 *   segment directly from the CDN — zero bytes flow through Cloudflare.
 *   Falls back to full proxy if the CDN rejects the HEAD probe.
 *   Use for: .ts segments, .mp4 fragments, any large binary content.
 *   Do NOT use for: m3u8 manifests (must be rewritten), key files if CDN
 *   checks Referer strictly (though most don't — redirect still works).
 */

const CHROME_VERSION = "136";
const UA    = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_VERSION}.0.0.0 Safari/537.36`;
const CH_UA = `"Chromium";v="${CHROME_VERSION}", "Google Chrome";v="${CHROME_VERSION}", "Not.A/Brand";v="99"`;

const MIRRORS = [
  "https://animepahe.pw",
  "https://animepahe.ru",
  "https://animepahe.org",
  "https://animepahe.com",
];

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin":   "*",
    "Access-Control-Allow-Methods":  "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers":  "Range, Content-Type",
    "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges",
  };
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}

function buildUpstreamHeaders(targetUrl, referer) {
  const refOrigin = (() => { try { return new URL(referer).origin; } catch { return "https://animepahe.pw"; } })();
  const isApi = targetUrl.pathname.includes("/api") || targetUrl.search.includes("m=");

  const headers = {
    "Referer":            referer,
    "Origin":             refOrigin,
    "User-Agent":         UA,
    "Accept-Language":    "en-US,en;q=0.9",
    "Accept-Encoding":    "gzip, deflate, br",
    "sec-ch-ua":          CH_UA,
    "sec-ch-ua-mobile":   "?0",
    "sec-ch-ua-platform": '"Windows"',
    "Cookie":             "__ddg1_=;__ddg2_=",
  };

  if (isApi) {
    headers["Accept"]           = "application/json, text/javascript, */*; q=0.01";
    headers["X-Requested-With"] = "XMLHttpRequest";
    headers["Sec-Fetch-Dest"]   = "empty";
    headers["Sec-Fetch-Mode"]   = "cors";
    headers["Sec-Fetch-Site"]   = "same-origin";
  } else {
    headers["Accept"]                    = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";
    headers["Sec-Fetch-Dest"]            = "document";
    headers["Sec-Fetch-Mode"]            = "navigate";
    headers["Sec-Fetch-Site"]            = "same-origin";
    headers["Upgrade-Insecure-Requests"] = "1";
  }

  return headers;
}

async function proxyFetch(target, referer) {
  const targetUrl = new URL(target);
  const headers = buildUpstreamHeaders(targetUrl, referer);

  const RETRY_ON = new Set([429, 503]);
  let upstream;

  for (let attempt = 0; attempt <= 3; attempt++) {
    upstream = await fetch(target, { method: "GET", headers, redirect: "follow" });
    if (!RETRY_ON.has(upstream.status) || attempt >= 3) break;
    await upstream.arrayBuffer().catch(() => {});
    await new Promise(r => setTimeout(r, 600 * Math.pow(2, attempt)));
  }

  return upstream;
}

/**
 * Redirect mode: resolve the final CDN URL via a HEAD request and 302 the
 * browser directly there. The browser downloads segment bytes from the CDN
 * with no Cloudflare involvement — eliminates ~95% of bandwidth for video playback.
 *
 * Falls back to full proxy if:
 *   - HEAD returns a non-2xx/206 status (CDN rejected headers)
 *   - The final URL doesn't look like a media segment (safety check)
 *   - Network error during HEAD probe
 */
async function redirectMode(target, referer, rangeParam) {
  const targetUrl = new URL(target);
  const headers = buildUpstreamHeaders(targetUrl, referer);

  try {
    const probe = await fetch(target, {
      method: "HEAD",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(5000),
    });

    const ct = probe.headers.get("content-type") || "";
    const finalUrl = probe.url || target;

    const looksLikeMedia =
      ct.includes("mp2t") ||
      ct.includes("video") ||
      ct.includes("audio") ||
      ct.includes("octet") ||
      finalUrl.includes(".ts") ||
      finalUrl.includes(".mp4") ||
      finalUrl.includes(".m4s") ||
      finalUrl.includes(".aac") ||
      /\/seg\d+|\/chunk|\/frag|\/hls/i.test(finalUrl);

    if ((probe.ok || probe.status === 206) && looksLikeMedia) {
      // Browser goes straight to CDN — Worker handled 0 bytes of content
      return new Response(null, {
        status: 302,
        headers: {
          "Location": finalUrl,
          "Cache-Control": "no-store",
          ...corsHeaders(),
        },
      });
    }
    // HEAD succeeded but didn't look like media, or CDN rejected — fall through
  } catch {
    // HEAD timed out or network error — fall through to full proxy
  }

  // Fallback: full proxy (same as default mode)
  return proxyFullStream(target, referer, rangeParam);
}

/**
 * Full proxy: stream the upstream response body back to the client.
 * Used for: m3u8 manifests, animepahe HTML/JSON, Kwik embed pages,
 * and any segment where redirect mode fell back.
 */
async function proxyFullStream(target, referer, rangeParam) {
  const targetUrl = new URL(target);
  const headers = buildUpstreamHeaders(targetUrl, referer);
  if (rangeParam) headers["Range"] = rangeParam;

  const RETRY_ON = new Set([429, 503]);
  let upstream;

  for (let attempt = 0; attempt <= 3; attempt++) {
    upstream = await fetch(target, { method: "GET", headers, redirect: "follow" });
    if (!RETRY_ON.has(upstream.status) || attempt >= 3) break;
    await upstream.arrayBuffer().catch(() => {});
    await new Promise(r => setTimeout(r, 600 * Math.pow(2, attempt)));
  }

  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.set("Access-Control-Allow-Origin", "*");
  responseHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  responseHeaders.set("Access-Control-Allow-Headers", "Range, Content-Type");
  responseHeaders.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");

  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

// ── Cloudflare Worker entry point ──────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // CORS preflight
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const target     = url.searchParams.get("url");
    const referer    = url.searchParams.get("referer") || "https://animepahe.pw/";
    const rangeParam = url.searchParams.get("range");
    const mode       = url.searchParams.get("mode");
    const isDebug    = url.searchParams.has("debug");

    // Health check (no ?url param and no ?health)
    if (!target && !url.searchParams.has("health")) {
      return jsonResponse({
        status: "Cloudflare proxy is alive! Pass ?url= to proxy. Add &mode=redirect for segments.",
      });
    }

    // Deep health check — uses lightweight airing endpoint (tiny JSON, not a full search)
    if (url.searchParams.has("health")) {
      const results = await Promise.all(MIRRORS.map(async (mirror) => {
        const probeUrl = `${mirror}/api?m=airing&page=1`;
        const start = Date.now();
        try {
          const headers = buildUpstreamHeaders(new URL(probeUrl), `${mirror}/`);
          const r = await fetch(probeUrl, {
            headers,
            redirect: "follow",
            signal: AbortSignal.timeout(10000),
          });
          const ms = Date.now() - start;
          const body = await r.text().catch(() => "");
          const isDdosGuard = /ddos-guard|checking your browser|just a moment|turnstile/i.test(body);
          const isJson = body.trimStart().startsWith("{") || body.trimStart().startsWith("[");
          let preview;
          if (isJson) {
            try {
              const parsed = JSON.parse(body);
              preview = Array.isArray(parsed)
                ? `[array of ${parsed.length}]`
                : { keys: Object.keys(parsed), total: parsed.total ?? "?" };
            } catch { preview = body.slice(0, 200); }
          } else {
            preview = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
          }
          return { mirror, status: r.status, ok: r.status === 200 && isJson, ddos_guard: isDdosGuard, ms, preview };
        } catch (e) {
          return { mirror, status: "error", ok: false, error: e.message, ms: Date.now() - start };
        }
      }));

      const anyOk = results.some(r => r.ok);
      return jsonResponse({
        runtime: "cloudflare",
        chrome_version: CHROME_VERSION,
        upstream_reachable: anyOk,
        mirrors: results,
      }, anyOk ? 200 : 503);
    }

    // Validate target URL
    let targetUrl;
    try {
      targetUrl = new URL(target);
    } catch {
      return jsonResponse({ error: "Invalid ?url parameter" }, 400);
    }

    try {
      // ── Redirect mode ──────────────────────────────────────────────────────
      if (mode === "redirect") {
        return await redirectMode(targetUrl.toString(), referer, rangeParam);
      }

      // ── Full proxy mode ────────────────────────────────────────────────────
      const upstream = await proxyFetch(targetUrl.toString(), referer);

      // Debug mode — show raw upstream response
      if (isDebug) {
        const bodyText = await upstream.text().catch(() => "(failed to read body)");
        const headersObj = {};
        upstream.headers.forEach((v, k) => { headersObj[k] = v; });
        return new Response(
          `<!-- CLOUDFLARE PROXY DEBUG -->\n<!-- Status: ${upstream.status} ${upstream.statusText} -->\n<!-- Headers: ${JSON.stringify(headersObj, null, 2)} -->\n\n${bodyText}`,
          { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", ...corsHeaders() } }
        );
      }

      // 403 — structured JSON with upstream_status
      if (upstream.status === 403) {
        const bodyText = await upstream.text().catch(() => "");
        const isDdosGuard = /ddos-guard|checking your browser|just a moment|turnstile/i.test(bodyText);
        return jsonResponse({
          error: isDdosGuard
            ? "DDoS-Guard JS challenge — Cloudflare IPs may be blocked by upstream"
            : "Upstream returned 403 Forbidden",
          upstream_status: 403,
          ddos_guard: isDdosGuard,
        }, 403);
      }

      // Pass through with CORS headers
      const responseHeaders = new Headers(upstream.headers);
      responseHeaders.set("Access-Control-Allow-Origin", "*");
      responseHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      responseHeaders.set("Access-Control-Allow-Headers", "Range, Content-Type");
      responseHeaders.set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");

      return new Response(upstream.body, {
        status: upstream.status,
        headers: responseHeaders,
      });
    } catch (err) {
      return jsonResponse({ error: err.message, target }, 500);
    }
  }
};
