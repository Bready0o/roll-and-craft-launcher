import https from "node:https";

/**
 * Some networks block Cloudflare's pages.dev anycast range (172.66.x) even though
 * other Cloudflare edge IPs serve the exact same hostname. Cloudflare validates the
 * certificate against the server name, so connecting to another edge IP with SNI
 * set to the real hostname is a valid way to reach the site.
 *
 * Only used for pages.dev, and only after an IP attempt; the normal fetch remains
 * the last resort.
 */
const CLOUDFLARE_EDGE_IPS = [
  "172.67.72.38",
  "172.67.72.39",
  "172.67.72.40",
  "104.21.0.1",
  "104.21.1.1",
  "162.159.135.42",
];

function httpsViaIp(target, ip, options = {}) {
  return new Promise((resolve, reject) => {
    const headers = { ...(options.headers ?? {}), host: target.host };
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(6000)])
      : AbortSignal.timeout(6000);

    const req = https.request(
      {
        host: ip,
        port: target.port || 443,
        path: target.pathname + target.search,
        method: options.method || "GET",
        headers,
        servername: target.hostname,
        signal,
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, target);
          httpsViaIp(next, ip, options).then(resolve, reject);
          return;
        }

        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks);
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            headers: {
              get: (name) => res.headers[String(name).toLowerCase()] ?? null,
            },
            text: async () => body.toString("utf8"),
            json: async () => JSON.parse(body.toString("utf8")),
            arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
          });
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

/** fetch(), with a Cloudflare edge-IP fallback for pages.dev hosts. */
export async function safeFetch(url, options = {}) {
  let target;
  try {
    target = new URL(String(url));
  } catch {
    return fetch(url, options);
  }

  if (/(^|\.)pages\.dev$/i.test(target.hostname)) {
    for (const ip of CLOUDFLARE_EDGE_IPS) {
      try {
        return await httpsViaIp(target, ip, options);
      } catch {
        /* try the next edge */
      }
    }
  }
  return fetch(url, options);
}
