/**
 * Web search and page contents: synchronous calls, results in the response (no job, no polling).
 *
 * Web search is in limited availability; accounts without access get a 404. Each call is quoted
 * first (free); the calls themselves are billed (the cost is printed).
 *
 * Usage:
 *   export DEAPI_API_KEY="sk-dp-<id>-<secret>"
 *   npx tsx examples/web_search.ts "open-source text-to-image models"
 */
import { DeapiClient, isWebUnavailable } from '../src/index.js';

const client = new DeapiClient({ apiKey: process.env.DEAPI_API_KEY });
const query = process.argv[2] ?? 'open-source text-to-image models';

try {
  // --- Search: links, titles, metadata, plus the most relevant passages ---
  const search = { query, mode: 'quick' as const, limit: 3, include: { excerpts: true } };
  console.log(`Search quote: $${(await client.web.searchPrice(search)).price}`);
  const found = await client.web.search(search);
  console.log(`Search cost: $${found.cost}`);
  for (const page of found.results) {
    console.log(`- ${page.title ?? '(no title)'}\n  ${page.url}`);
    if (page.excerpts?.[0]) console.log(`  "${page.excerpts[0].slice(0, 160)}..."`);
  }

  // --- Contents: read the first result as clean text ---
  const first = found.results[0];
  if (first) {
    const read = { urls: [first.url], text: { max_length: 1000 } };
    console.log(`\nContents quote: $${(await client.web.contentsPrice(read)).price}`);
    const pages = await client.web.contents(read);
    for (const page of pages.results) {
      // Pages that could not be read carry only url and status, and are not charged.
      console.log(`${page.status}: ${page.url}`);
      if (page.text) console.log(page.text.slice(0, 500));
    }
    console.log(`Contents cost: $${pages.cost}`);
  }
} catch (err) {
  if (isWebUnavailable(err)) {
    console.error('Web search is not available for this account.');
  } else {
    throw err;
  }
}
