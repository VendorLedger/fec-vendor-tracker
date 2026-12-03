// The "middleman": visitors' pages ask this site for FEC data at /api/fec/..., and this code
// adds the site owner's API key (stored privately in Netlify as FEC_API_KEY) before asking the FEC.
// Visitors never see the key.
//
// Saving answers, so repeat searches don't use up the key's hourly limit:
//   1. Netlify's servers keep each answer (6 hours for the current cycle, 30 days for past cycles).
//      Netlify forgets these whenever new files are uploaded, so there is also:
//   2. A saved copy in Netlify Blobs (the site's own storage), which survives uploads.
//      Same time limits. If the FEC refuses because the hourly limit is used up (or is down),
//      an older saved copy is sent instead of an error.
// Loaded carefully: if Netlify hasn't installed the storage helper (it comes from package.json),
// the middleman still works, just without the saved copies.
let getStore = null;
try { ({ getStore } = await import("@netlify/blobs")); } catch { getStore = null; }

const FEC = "https://api.open.fec.gov/v1";
const HOUR = 3600, DAY = 24 * HOUR;
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

// Past cycles hardly change, so their answers can be kept much longer
function keepFor(params) {
  const y = new Date().getUTCFullYear();
  const current = y % 2 ? y + 1 : y;
  const cycles = ["cycle", "two_year_transaction_period", "election_year", "fec_election_year"]
    .flatMap(k => params.getAll(k)).map(Number).filter(Boolean);
  return cycles.length && cycles.every(c => c < current) ? 30 * DAY : 6 * HOUR;
}

const answer = (body, status, seconds, note) => new Response(body, {
  status,
  headers: {
    "content-type": "application/json",
    "Netlify-CDN-Cache-Control": status === 200 ? `public, s-maxage=${seconds}, durable` : "no-store",
    "Netlify-Vary": "query",
    "Cache-Control": status === 200 ? "public, max-age=600" : "no-store",
    ...(note ? { "X-Saved-Copy": note } : {}),
  },
});

export default async (req) => {
  const key = Netlify.env.get("FEC_API_KEY");
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/fec/, "");

  // The page checks this to learn whether the site has a key built in
  if (path === "/_status" || path === "/_status/") return json({ shared: !!key });
  if (!key) return json({ error: "This site has no FEC_API_KEY set." }, 503);
  // Only pass through ordinary FEC lookups
  if (req.method !== "GET" || !/^\/[a-z0-9_\/-]+$/i.test(path)) return json({ error: "Not allowed" }, 400);

  const params = new URLSearchParams(url.search);
  params.delete("api_key");
  params.sort(); // same search in a different order still reuses the saved answer
  const seconds = keepFor(params);
  const name = `${path}?${params}`;

  // 1. A saved copy that's still fresh: no FEC lookup at all
  let store = null, saved = null;
  try {
    store = getStore ? getStore("fec-answers") : null;
    saved = store ? await store.getWithMetadata(name, { type: "text" }) : null;
    if (saved && Date.now() - (saved.metadata?.at || 0) < seconds * 1000) return answer(saved.data, 200, seconds, "fresh");
  } catch { store = null; saved = null; }   // storage trouble never stops a search

  // 2. Ask the FEC
  let res = null, body = "";
  try {
    res = await fetch(`${FEC}${path}?${params}`, { headers: { "X-Api-Key": key } });
    body = await res.text();
  } catch { res = null; }
  if (res && res.ok) {
    if (store) { try { await store.set(name, body, { metadata: { at: Date.now() } }); } catch {} }
    return answer(body, 200, seconds);
  }

  // 3. The FEC said no (hourly limit used up, or it's down): an older saved copy beats an error
  if (saved?.data) return answer(saved.data, 200, 600, "older");
  return answer(body || JSON.stringify({ error: "The FEC didn't answer." }), res ? res.status : 502, 0);
};

export const config = { path: "/api/fec/*" };
