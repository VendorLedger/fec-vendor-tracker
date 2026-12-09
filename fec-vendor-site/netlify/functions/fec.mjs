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
// Each signed-in person can make up to PER_PERSON new FEC lookups an hour (saved answers don't count), so one
// person can't use up the key for everyone. The sign-in check (netlify/edge-functions/require-login.js) runs first
// and tells this code who is asking.
// The storage helper comes from package.json. netlify.toml tells Netlify to bundle it into this file;
// if it were ever missing, the deploy would fail and Netlify would keep the last working version live.
import { getStore } from "@netlify/blobs";

const FEC = "https://api.open.fec.gov/v1";
const HOUR = 3600, DAY = 24 * HOUR;
const PER_PERSON = 300;   // new FEC lookups per person per hour
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

// Past cycles hardly change, so their answers can be kept much longer
function keepFor(params) {
  const y = new Date().getUTCFullYear();
  const current = y % 2 ? y + 1 : y;
  const cycles = ["cycle", "two_year_transaction_period", "election_year", "fec_election_year"]
    .flatMap(k => params.getAll(k)).map(Number).filter(Boolean);
  if (!cycles.length || cycles.some(c => c >= current)) return 6 * HOUR;   // current cycle: new reports arrive all the time
  // Older cycles barely change: the one just finished still gets the odd correction, so it's kept 90 days;
  // anything before that is kept a year.
  return cycles.every(c => c < current - 2) ? 365 * DAY : 90 * DAY;
}

const answer = (body, status, seconds, note, store) => new Response(body, {
  status,
  headers: {
    "content-type": "application/json",
    "Netlify-CDN-Cache-Control": status === 200 ? `public, s-maxage=${seconds}, durable` : "no-store",
    "Netlify-Vary": "query",
    "Cache-Control": status === 200 ? "public, max-age=600" : "no-store",
    ...(note ? { "X-Saved-Copy": note } : {}),
    ...(store ? { "X-Store": store } : {}),   // what the saved-copy storage did (for checking it works)
  },
});

// ---------- Usage counts, so we know how close the site comes to the FEC's limit ----------
// Each lookup leaves one tiny note in the "fec-usage" storage. Everything is in the note's name (hour, what happened,
// and the key's limit and "remaining" figure, which the FEC sends with every answer), so there's nothing to read back
// and add to: a page sends about 18 lookups at once, and separate notes can't overwrite each other's counts.
// Answers Netlify's servers hand out from their own copies never reach this code, so they aren't counted.
// The site owner can see the last 7 days at /api/fec/_usage: only the sign-in account whose ID is in the Netlify
// setting USAGE_VIEWER (a Clerk user ID like user_2abc...). Anyone else gets "Not found", and so does everyone if it isn't set.
const hourOf = (t = Date.now()) => new Date(t).toISOString().slice(0, 13);   // e.g. 2026-12-09T15 (UTC)
async function tally(event, res) {
  try {
    const limit = res?.headers.get("x-ratelimit-limit") ?? "", left = res?.headers.get("x-ratelimit-remaining") ?? "";
    const clean = v => String(v).replace(/[^0-9]/g, "").slice(0, 9);
    const name = `ev/${hourOf()}/${event}/${clean(limit)}-${clean(left)}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await getStore("fec-usage").set(name, "1");
  } catch { /* counting trouble never stops a search */ }
}
async function usageReport() {
  const usage = getStore({ name: "fec-usage", consistency: "strong" });
  const since = hourOf(Date.now() - 7 * 24 * HOUR * 1000), byHour = new Map(), old = [];
  const { blobs } = await usage.list({ prefix: "ev/" });
  for (const { key } of blobs) {
    const [, hour, event, lim] = key.split("/");
    if (hour < since) { old.push(key); continue; }
    const r = byHour.get(hour) || { hour: hour + ":00 UTC" };
    r[event] = (r[event] || 0) + 1;
    const [limit, left] = (lim || "").split("-");
    if (limit) r.keyLimit = Number(limit);
    if (left !== undefined && left !== "") r.lowestLeft = Math.min(r.lowestLeft ?? Number(left), Number(left));
    byHour.set(hour, r);
  }
  await Promise.all(old.slice(0, 500).map(k => usage.delete(k).catch(() => {})));   // tidy up notes over 7 days old
  return json({
    about: "Per hour (UTC): fec = new lookups sent to the FEC; saved = answered from a saved copy; refused = the FEC said no " +
      "(usually its limit); older = an older saved copy sent because the FEC said no; personCap = someone hit the " +
      "per-person limit; keyLimit = the key's limit as the FEC reports it; lowestLeft = fewest lookups the key had left that hour.",
    hours: [...byHour.values()].sort((a, b) => b.hour.localeCompare(a.hour)),
  });
}

export default async (req) => {
  const key = Netlify.env.get("FEC_API_KEY");
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/fec/, "");

  // The page checks this to learn whether the site has a key built in
  if (path === "/_status" || path === "/_status/") return json({ shared: !!key });
  if (path === "/_usage" || path === "/_usage/") {
    const owner = Netlify.env.get("USAGE_VIEWER"), user = req.headers.get("x-signed-in-user");
    return owner && user && user === owner ? usageReport() : json({ error: "Not found" }, 404);
  }
  if (!key) return json({ error: "This site has no FEC_API_KEY set." }, 503);
  // Only pass through ordinary FEC lookups
  if (req.method !== "GET" || !/^\/[a-z0-9_\/-]+$/i.test(path)) return json({ error: "Not allowed" }, 400);

  const params = new URLSearchParams(url.search);
  params.delete("api_key");
  params.sort(); // same search in a different order still reuses the saved answer
  const seconds = keepFor(params);
  // Storage names can't start with "/" or be very long, so each lookup is saved under a short code made from it
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${path}?${params}`));
  const name = "v1-" + [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");

  // 1. A saved copy that's still fresh: no FEC lookup at all
  let store = null, saved = null, note = "";
  try {
    store = getStore("fec-answers");
    saved = await store.getWithMetadata(name, { type: "text" });
    if (saved && Date.now() - (saved.metadata?.at || 0) < seconds * 1000) { await tally("saved"); return answer(saved.data, 200, seconds, "fresh", "read"); }
    note = saved ? "old" : "none";
  } catch (e) { store = null; saved = null; note = "read-error " + String(e?.message || e).slice(0, 120); }   // storage trouble never stops a search

  // 2. Ask the FEC, if this person hasn't used up their share for the hour
  const user = req.headers.get("x-signed-in-user");
  if (user && store) {
    try {
      const counts = getStore("fec-lookups-per-person");
      const slot = `${user.replace(/[^\w-]/g, "")}-${Math.floor(Date.now() / (HOUR * 1000))}`;
      const used = Number(await counts.get(slot)) || 0;
      if (used >= PER_PERSON) {
        await tally("personCap");
        if (saved?.data) return answer(saved.data, 200, 600, "older", note + ", person-limit");
        return json({ error: `You've used your ${PER_PERSON} FEC lookups for this hour. Searches you've already run still work, and so do the 527, nonprofit and state results. Try new FEC searches again after the hour turns over.` }, 429);
      }
      await counts.set(slot, String(used + 1));
    } catch { /* counting trouble never stops a search */ }
  }
  let res = null, body = "";
  try {
    res = await fetch(`${FEC}${path}?${params}`, { headers: { "X-Api-Key": key } });
    body = await res.text();
  } catch { res = null; }
  await tally(res && res.ok ? "fec" : "refused", res);
  if (res && res.ok) {
    if (store) {
      try { await store.set(name, body, { metadata: { at: Date.now() } }); note += ", saved"; }
      catch (e) { note += ", save-error " + String(e?.message || e).slice(0, 120); }
    }
    return answer(body, 200, seconds, "", note);
  }

  // 3. The FEC said no (hourly limit used up, or it's down): an older saved copy beats an error
  if (saved?.data) { await tally("older"); return answer(saved.data, 200, 600, "older", note); }
  return answer(body || JSON.stringify({ error: "The FEC didn't answer." }), res ? res.status : 502, 0);
};

export const config = { path: "/api/fec/*" };
