// The lock: only signed-in people can use the FEC and nonprofit middlemen (/api/fec/..., /api/npo/...) and the data files (/irs-data/...).
// It runs at Netlify's edge, before anything else, so it also covers answers Netlify has saved.
//
// Each request carries the person's Clerk sign-in token (sent by the page in X-Signin-Token, or in Clerk's __session cookie).
// The token is checked against Clerk's public key for vendorledger.org, so no secret key is needed here.
// If it's valid, the request goes on, tagged with the person's Clerk user ID (used for their lookup limit).
// If not, the answer is "please sign in" (401).

const CLERK = "https://clerk.vendorledger.org";
const ALLOWED = ["https://vendorledger.org", "https://www.vendorledger.org"];   // pages allowed to ask
const LEEWAY = 10;   // seconds of clock difference allowed

let keys = null, keysAt = 0;
async function publicKey(kid) {
  if (!keys || !keys[kid] || Date.now() - keysAt > 3600e3) {
    const res = await fetch(`${CLERK}/.well-known/jwks.json`);
    if (!res.ok) throw new Error("Clerk keys unavailable");
    const found = {};
    for (const jwk of (await res.json()).keys || []) {
      if (jwk.kty !== "RSA") continue;
      found[jwk.kid] = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    }
    keys = found; keysAt = Date.now();
  }
  return keys[kid];
}

const fromB64 = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const readJson = s => JSON.parse(new TextDecoder().decode(fromB64(s)));

// Returns the person's user ID if the token is genuine and current, otherwise null
export async function checkToken(token, getKey = publicKey, now = Date.now() / 1000) {
  try {
    const [h, p, sig] = String(token).split(".");
    if (!sig) return null;
    const head = readJson(h), body = readJson(p);
    if (head.alg !== "RS256") return null;
    const key = await getKey(head.kid);
    if (!key) return null;
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, fromB64(sig), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) return null;
    if (typeof body.exp !== "number" || body.exp + LEEWAY < now) return null;   // expired
    if (typeof body.nbf === "number" && body.nbf - LEEWAY > now) return null;   // not valid yet
    if (body.iss && body.iss !== CLERK) return null;                            // made for another site
    if (body.azp && !ALLOWED.includes(body.azp)) return null;                   // asked for by another site
    return typeof body.sub === "string" && body.sub ? body.sub : null;
  } catch {
    return null;
  }
}

export default async (req, context) => {
  const tokens = [];
  if (req.headers.get("x-signin-token")) tokens.push(req.headers.get("x-signin-token"));   // sent by the page
  for (const m of (req.headers.get("cookie") || "").matchAll(/(?:^|;\s*)__session(?:_[\w-]+)?=([^;]+)/g)) tokens.push(m[1]);

  let user = null;
  for (const t of tokens) if ((user = await checkToken(t))) break;
  if (!user) {
    return new Response(JSON.stringify({ error: "Please sign in to use this app. If you're signed in, reload the page." }), {
      status: 401,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  // Pass the request on, tagged with who it's from (replacing anything the visitor sent in this header)
  const headers = new Headers(req.headers);
  headers.set("x-signed-in-user", user);
  return context.next(new Request(req, { headers }));
};

export const config = { path: ["/api/fec/*", "/api/npo/*", "/irs-data/*"] };
