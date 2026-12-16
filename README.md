# GPU & Mac Studio Tracker

Daily price and availability tracker for parts for a local LLM machine:
GeForce RTX 5090, RTX PRO 6000 Blackwell (96 GB) and Mac Studio (with caveats for 256 GB RAM or more).

**Dashboard:** https://grollie.github.io/gpu-tracker/

## How it works

- `fetch.js` (Node 18+, no dependencies) searches the sources below and writes `data.js`.
- `index.html` is the dashboard. It reads `data.js`, so it works from GitHub Pages or straight from disk.
- `config.json` holds the products, search terms, price floors, caveats and the Craigslist city list.
- A scheduled task runs `node fetch.js` once a day. With `"publish": true` in `config.json`, each run commits and pushes the new `data.js`.

## Sources

NVIDIA store finder, NowInStock, Bing Shopping (which carries offers from eBay, Amazon, Newegg, B&H and others),
Walmart, Best Buy, Central Computers, Apple, Craigslist (41 US metro areas), Reddit swap forums and Slickdeals.

eBay's own search needs a free developer key. Put it in `ebay.local.json` (ignored by git), never in `config.json`:

```json
{ "clientId": "YOUR-APP-ID", "clientSecret": "YOUR-CERT-ID" }
```

## Reading the dashboard

- **In stock** means a store confirmed it is buyable. **Listed** means an active ad or offer whose stock is not confirmed.
- Listings priced at or under the floors in `config.json` get a low-price warning. That is a pattern, not proof of anything.
- Second-hand listings are unverified. Confirm the serial number with the manufacturer before paying.

## Run it yourself

```
node fetch.js                  # full run
node fetch.js --only=walmart   # test one source, writes nothing
node serve.js                  # optional viewer at http://localhost:4174
```
