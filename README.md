# Rural Property Scout

A GitHub Pages app for sizing up land listings before you get attached to them. Paste a Zillow,
Redfin, or Realtor.com link (or a typed address) and it finds the actual parcel in the county's GIS
and reports:

- **the parcel**: APN, acres, size, and its outline on a satellite map
- **terrain**: elevation, median and steepest grades, how much of the lot is under 15%, which way it faces
- **flood zones**: the share of the lot in FEMA's 1% annual chance floodplain and in a regulatory
  floodway, drawn on the map
- **water, roads, zoning**: the nearest stream (and whether it crosses the lot), the nearest mapped
  road, the county zoning district, and whether 1 m lidar covers it
- **red flags**, worst first: floodways, floodplains, steep lots, creeks across the lot, no road access
- **distance to town**: the drive time to the nearest grocery store, school, hospital, airport, or
  anything, and a read on whether that is in a city or the boonies

**Batch** mode takes a pasted list (links with their acreage, or columns copied from a spreadsheet),
scouts them three at a time, sorts them best first, and exports a CSV.

Live: https://sampanes.github.io/rural-scout/

## How it finds the parcel

The same rules as [compound-designer](https://github.com/sampanes/compound-designer)'s
`scout_parcel.py` (see its [docs/scouting.md](https://github.com/sampanes/compound-designer/blob/main/docs/scouting.md)),
ported to the browser:

1. The listing link is parsed: tracking parameters dropped, unit markers removed, and a street number
   that is missing or all zeros (`000 Quiet Hawk Trl`) read as vacant land with no address.
   Route-numbered roads (`County Road 5`, `Highway 89A`) keep their number.
2. Google geocodes it (full line, then without the ZIP, then the city, then the ZIP), and the card
   says when the pin is only the street or the town.
3. The county comes from the FCC area API, for the pin and eight points 12 km around it (towns sit
   near county lines). Each county's parcel layer is found on ArcGIS Online and remembered in the
   browser.
4. The parcel is matched by APN when given, by street address when the listing has a number, or for
   vacant land by acreage among the parcels on that street. A match made only near the geocoded point
   is never called "found"; you pick from the candidates instead, on the map or in a table.
5. The report sections run in parallel against USGS 3DEP, FEMA flood zones (Esri's public mirror),
   USGS NHD, Census TIGER, and the county zoning layer. A service that fails marks its section
   "unverified" instead of sinking the report.

Parcel queries ask only for the ID and situs-address fields, never owner names.

The rules are shared with compound-designer through `tests/fixtures/scout_cases.json`: both repos
run the same cases (listing parsing, street and APN matching, flags, candidate ranking), and CI
checks that this copy matches compound-designer's. A found parcel's card has the
`scout_parcel.py init` command that starts a Blender parcel folder for it.

## The Google Sheet

"Save to favorites" appends the listing to the favorites tab of the linked Sheet through its Apps
Script, with the parcel facts and flags in the comment column. The Sheet's axolotl and 2A tabs show
as small badges for the listing's state.

## Code

No build step and no dependencies: plain ES modules served as they are.

| file | what |
| --- | --- |
| `js/listing.js` | listing links and addresses -> parts, geocoder queries, street and APN matching, batch lines |
| `js/geo.js` | lon/lat geometry, grade statistics, flood shares, triage flags (port of `scout_geo.py`) |
| `js/scout.js` | the lookups: county, parcel layer, parcel, and the report (port of `scout_parcel.py`) |
| `js/gmaps.js` | Google geocoding, drive time to town, and the map; Nominatim fallback without a key |
| `js/sheet.js` | the Sheet: state notes and favorites |
| `js/results.js`, `js/view.js` | summary rows, CSV, sort order, and the HTML for cards and tables |
| `js/app.js` | the page |

## Tests

```
node --test
```

Node 20 or later, no installs, no network. `tests/sync.test.js` compares the shared cases with
compound-designer's copy when `SYNC_CHECK=1` (CI) or `COMPOUND_DESIGNER_DIR=<checkout>` is set.

## Running it locally

The modules do not load from `file://`, so serve the folder (cmd):

```
serve-local.bat
```

That serves http://localhost:8123/ from a minimized window titled `rural-scout-dev`. `stop-local.bat`
stops it; `netstat -ano | findstr :8123` shows whether it is running.

Without a Maps key the page still scouts parcels (geocoding falls back to OpenStreetMap Nominatim) but
has no map or drive time. For those, copy `template.fill-local-key.sh` to `fill-local-key.sh` (git
ignores it), put a dev key in it, and run it in Git Bash; run `revert-local-key.sh` before committing.

## Deploying your own

1. Fork or clone, and enable Pages from the `gh-pages` branch.
2. Add a repository secret `GOOGLE_MAPS_API_KEY` with the Maps JavaScript, Geocoding, Places, and
   Distance Matrix APIs enabled, restricted to your Pages domain.
3. Push to `main`. `deploy.yml` swaps the key into the `%%MAPS_SCRIPT_URL%%` placeholder in
   `index.html` and publishes. Never commit a key.

A first look, not a survey: county parcel lines, flood maps, and zoning layers all have errors and lag.
