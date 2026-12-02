// The "middleman": visitors' pages ask this site for FEC data at /api/fec/..., and this code
// adds the site owner's API key (stored privately in Netlify as FEC_API_KEY) before asking the FEC.
// Visitors never see the key. Answers are saved by Netlify for 6 hours, so repeat searches
// don't use up the key's hourly limit.
const FEC = "https://api.open.fec.gov/v1";
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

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
  const res = await fetch(`${FEC}${path}?${params}`, { headers: { "X-Api-Key": key } });
  const body = await res.text();
  return new Response(body, {
    status: res.status,
    headers: {
      "content-type": "application/json",
      // Saved answers: 6 hours on Netlify's servers, 10 minutes in the visitor's browser
      "Netlify-CDN-Cache-Control": res.ok ? "public, s-maxage=21600, durable" : "no-store",
      "Netlify-Vary": "query",
      "Cache-Control": res.ok ? "public, max-age=600" : "no-store",
    },
  });
};

export const config = { path: "/api/fec/*" };
