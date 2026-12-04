// The nonprofit "middleman": the page asks this site for nonprofit (Form 990) summaries at /api/npo/...,
// and this code asks ProPublica's free Nonprofit Explorer (https://projects.propublica.org/nonprofits/api/).
// ProPublica doesn't let web pages ask it directly, so the request goes through here.
// Only two kinds of question are passed on, and only the parts the page shows are sent back:
//   /api/npo/search?q=sixteen thirty    nonprofits whose name matches
//   /api/npo/org/264486735              one nonprofit's details and its yearly 990 figures (by its EIN)
// Netlify keeps each answer for a day, so repeat searches don't ask ProPublica again.
// ProPublica's terms ask that the data is credited to them, which the page does.
// The sign-in check (netlify/edge-functions/require-login.js) runs before this, so only signed-in people can use it.

const PP = "https://projects.propublica.org/nonprofits/api/v2";
const UA = { "User-Agent": "where-the-money-goes" };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status,
  headers: {
    "content-type": "application/json",
    "Netlify-CDN-Cache-Control": status === 200 ? "public, s-maxage=86400, durable" : "no-store",
    "Netlify-Vary": "query",
    "Cache-Control": status === 200 ? "public, max-age=3600" : "no-store",
  },
});

const pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o?.[k] ?? null]));
const YEAR_FIELDS = ["tax_prd", "tax_prd_yr", "formtype", "totrevenue", "totcntrbgfts", "totfuncexpns", "compnsatncurrofcr",
  "othrsalwages", "profndraising", "totassetsend", "totliabend", "totnetassetend", "pdf_url"];

async function ask(url) {
  const res = await fetch(url, { headers: UA });
  if (res.status === 404) return { missing: true };
  if (!res.ok) throw new Error(`ProPublica answered ${res.status}`);
  return res.json();
}

export default async req => {
  const url = new URL(req.url);
  const rest = url.pathname.replace(/^\/api\/npo\//, "");
  try {
    if (rest === "search") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
      if (q.length < 2) return json({ organizations: [] });
      const d = await ask(`${PP}/search.json?q=${encodeURIComponent(q)}`);
      return json({
        total: d.total_results || 0,
        organizations: (d.organizations || []).slice(0, 10).map(o => pick(o, ["ein", "name", "sub_name", "city", "state", "subseccd", "ntee_code", "have_filings"])),
      });
    }
    const m = rest.match(/^org\/(\d{9})$/);
    if (m) {
      const d = await ask(`${PP}/organizations/${m[1]}.json`);
      if (d.missing) return json({ missing: true }, 404);
      return json({
        organization: pick(d.organization, ["ein", "name", "careofname", "city", "state", "subsection_code", "ntee_code", "ruling_date",
          "revenue_amount", "asset_amount", "tax_period", "filing_requirement_code"]),
        years: (d.filings_with_data || []).map(f => pick(f, YEAR_FIELDS)),
        pdfOnly: (d.filings_without_data || []).map(f => pick(f, ["tax_prd", "tax_prd_yr", "formtype", "formtype_str", "pdf_url"])),
      });
    }
    return json({ error: "Unknown request" }, 404);
  } catch (e) {
    return json({ error: "The nonprofit data (ProPublica) didn't answer. Try again in a moment." }, 502);
  }
};

export const config = { path: "/api/npo/*" };
