# Outside Spending Lookup

Search FEC and IRS (527) data for what campaigns, outside groups and parties pay vendors.

- `public/` is the website (`index.html` plus the IRS 527 data in `irs-data/`).
- `netlify/functions/fec.mjs` passes lookups to the FEC with the site's API key, which is stored
  privately in Netlify as `FEC_API_KEY` and never appears in these files.
