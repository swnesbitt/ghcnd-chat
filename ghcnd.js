// ghcnd.js — DuckDB-WASM over NOAA's GHCN-Daily parquet on S3, entirely in the browser.
//
// Data layout (s3://noaa-ghcn-pds/parquet/):
//   by_station/STATION=<id>/ELEMENT=<el>/*.parquet   small per-station files; when this
//                                                     was written some stations were
//                                                     refreshed daily and others had
//                                                     not changed since February 2025
//   by_year/YEAR=<y>/ELEMENT=<el>/*.parquet          all stations for one element-year;
//                                                     refreshed daily; no per-station
//                                                     statistics, so a station lookup
//                                                     reads every file of the element-year
// Files have hashed names, so they are found with S3 ListObjectsV2.
//
// load_series uses by_station for history and fills the remaining tail from
// by_year. The cutoff is read from the data, not hard-coded, so it adapts if
// NOAA refreshes by_station again. Downloaded files are kept in DuckDB's
// in-memory file system for the session, so a by_year element-year is fetched
// once no matter how many stations use it.

import * as duckdb from "https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/+esm";
import { CONFIG } from "./config.js";

// Elements carried in the station index, with the scale from GHCN-Daily
// integers to the units reported in obs.value.
export const ELEMENTS = {
  PRCP: { scale: 0.1, units: "mm", description: "Precipitation" },
  SNOW: { scale: 1, units: "mm", description: "Snowfall" },
  SNWD: { scale: 1, units: "mm", description: "Snow depth" },
  TMAX: { scale: 0.1, units: "degC", description: "Maximum temperature" },
  TMIN: { scale: 0.1, units: "degC", description: "Minimum temperature" },
  TAVG: { scale: 0.1, units: "degC", description: "Average temperature (sparse in the US)" },
};

// 11 characters; most are upper-case letters and digits, but some carry a
// hyphen (Brazil's BR00E3-0520) or lower case (Nebraska's US10adam002).
const STATION_RE = /^[A-Za-z0-9_-]{11}$/;

export class ToolError extends Error {}

// ---------------------------------------------------------------------------
// DuckDB setup

export async function openDatabase() {
  const bundle = await duckdb.selectBundle(duckdb.getJsDelivrBundles());
  // Workers must be same-origin, so the worker is a blob that imports the CDN script.
  const workerUrl = URL.createObjectURL(
    new Blob([`importScripts("${bundle.mainWorker}");`], { type: "text/javascript" })
  );
  const worker = new Worker(workerUrl);
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
  await db.instantiate(bundle.mainModule, bundle.pthreadWorker);
  URL.revokeObjectURL(workerUrl);
  await db.open({
    query: { castBigIntToDouble: true, castDecimalToDouble: true, castTimestampToDate: true },
  });
  return db;
}

// ---------------------------------------------------------------------------
// Arrow → plain JSON rows

function convertValue(v, type) {
  if (v === null || v === undefined) return null;
  const t = String(type);
  if (t.startsWith("Date")) {
    const d = v instanceof Date ? v : new Date(Number(v));
    return d.toISOString().slice(0, 10);
  }
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v.toJSON === "function") return v.toJSON();
  return String(v);
}

function toRows(table, limit = Infinity) {
  const fields = table.schema.fields;
  const rows = [];
  for (const row of table) {
    if (rows.length >= limit) break;
    const o = {};
    for (const f of fields) o[f.name] = convertValue(row[f.name], f.type);
    rows.push(o);
  }
  return rows;
}

const sqlString = (s) => `'${String(s).replace(/'/g, "''")}'`;

// ---------------------------------------------------------------------------
// The session: one database, one connection, a file cache and the loaded data.

export async function createGhcnd({ onActivity = () => {} } = {}) {
  const db = await openDatabase();
  const conn = await db.connect();
  const q = (sql) => conn.query(sql);

  const stats = { bytes: 0, files: 0 };
  const registered = new Map(); // S3 key -> Promise<registered file name>

  // Station index → stations (one row each) and coverage (one row per element).
  onActivity({ kind: "status", text: "Loading station index" });
  const indexResp = await fetch(new URL(CONFIG.stationIndexUrl, location.href));
  if (!indexResp.ok) throw new Error(`Station index not found (${indexResp.status})`);
  await db.registerFileBuffer("station_index.parquet", new Uint8Array(await indexResp.arrayBuffer()));
  await q(`
    CREATE TABLE coverage AS
      SELECT id, element, first_year, last_year FROM 'station_index.parquet';
    CREATE TABLE stations AS
      SELECT DISTINCT id, name, state, county, county_fips, substr(id, 1, 2) AS country,
             lat, lon, elev AS elev_m
      FROM 'station_index.parquet';
    CREATE TABLE obs (station VARCHAR, element VARCHAR, date DATE, value DOUBLE, m_flag VARCHAR, obs_time VARCHAR);
    CREATE TABLE provisional (station VARCHAR, element VARCHAR, date DATE);
    CREATE TABLE acis_filled (station VARCHAR, element VARCHAR, date DATE);
    CREATE TABLE obs_monthly (station VARCHAR, element VARCHAR, year INTEGER, month INTEGER, days INTEGER, mean DOUBLE, total DOUBLE, min DOUBLE, max DOUBLE);
    CREATE TABLE substituted (station VARCHAR, element VARCHAR, date DATE, source VARCHAR, source_name VARCHAR, distance_km DOUBLE);
    CREATE TABLE elements (element VARCHAR, units VARCHAR, description VARCHAR);
    CREATE MACRO to_f(c) AS round(c * 9 / 5 + 32);
    CREATE MACRO in_prcp(mm) AS round(mm / 25.4, 2);
    CREATE MACRO in_snow(mm) AS round(mm / 25.4, 1);
    CREATE MACRO km(lat1, lon1, lat2, lon2) AS
      2 * 6371 * asin(sqrt(pow(sin(radians(lat2 - lat1) / 2), 2) + cos(radians(lat1)) * cos(radians(lat2)) * pow(sin(radians(lon2 - lon1) / 2), 2)));
  `);
  for (const [el, e] of Object.entries(ELEMENTS)) {
    await q(`INSERT INTO elements VALUES (${sqlString(el)}, ${sqlString(e.units)}, ${sqlString(e.description)})`);
  }
  // IDs are matched without regard to case: the few with lower case, by their
  // upper-case form.
  const idCase = new Map(toRows(await q("SELECT DISTINCT id FROM stations WHERE id <> upper(id)")).map((r) => [r.id.toUpperCase(), r.id]));
  const canonId = (x) => {
    const u = String(x ?? "").trim().toUpperCase();
    return idCase.get(u) || u;
  };
  const loaded = new Map(); // "STATION/ELEMENT" -> summary, for the side rail

  // ---- S3 helpers ---------------------------------------------------------

  // Listings are cached for the session, so a station listed while prefetching
  // is not listed again when it loads.
  const listings = new Map();
  function listParquet(prefix) {
    if (!listings.has(prefix)) {
      const p = listParquetNow(prefix);
      listings.set(prefix, p);
      p.catch(() => listings.delete(prefix));
    }
    return listings.get(prefix);
  }
  async function listParquetNow(prefix) {
    const out = [];
    let token = null;
    do {
      const params = new URLSearchParams({ "list-type": "2", prefix });
      if (token) params.set("continuation-token", token);
      const resp = await fetch(`${CONFIG.bucket}/?${params}`);
      if (!resp.ok) throw new ToolError(`Listing ${prefix} failed: HTTP ${resp.status}`);
      const xml = new DOMParser().parseFromString(await resp.text(), "application/xml");
      for (const c of xml.getElementsByTagName("Contents")) {
        const key = c.getElementsByTagName("Key")[0].textContent;
        if (key.endsWith(".parquet")) {
          out.push({ key, size: Number(c.getElementsByTagName("Size")[0].textContent) });
        }
      }
      token = xml.getElementsByTagName("NextContinuationToken")[0]?.textContent ?? null;
    } while (token);
    return out;
  }

  function fetchFile(key) {
    if (!registered.has(key)) {
      const name = "s3_" + key.replace(/[^A-Za-z0-9._-]/g, "_");
      const p = (async () => {
        const resp = await fetch(`${CONFIG.bucket}/${key}`);
        if (!resp.ok) throw new ToolError(`Download of ${key} failed: HTTP ${resp.status}`);
        const buf = new Uint8Array(await resp.arrayBuffer());
        const size = buf.byteLength; // read before the buffer is transferred to the worker
        await db.registerFileBuffer(name, buf);
        stats.bytes += size;
        stats.files += 1;
        onActivity({ kind: "download", stats: { ...stats } });
        return name;
      })();
      p.catch(() => registered.delete(key)); // let a failed download be retried
      registered.set(key, p);
    }
    return registered.get(key);
  }

  // Lazy reads of by_year files. Each holds every station for about 40 days
  // (500,000 rows, sorted by date), so a question about a few dates needs only
  // the files that cover them. A file's date range comes from its footer and
  // its DATE column, fetched with HTTP range requests (a few kB): the bytes go
  // into an otherwise empty buffer of the file's size, which DuckDB reads
  // as a parquet file without touching the other columns. (The bucket answers
  // range requests but does not expose Content-Range to browsers, so DuckDB's
  // own HTTP reader would download whole files.)
  const dateRanges = new Map();
  async function rangeBytes(key, from, to) {
    const resp = await fetch(`${CONFIG.bucket}/${key}`, { headers: { Range: `bytes=${from}-${to}` } });
    if (resp.status !== 206) throw new Error(`range request returned ${resp.status}`);
    const buf = new Uint8Array(await resp.arrayBuffer());
    stats.bytes += buf.byteLength;
    return buf;
  }
  let lazySeq = 0;
  function fileDateRange(f) {
    if (registeredRange(f.key)) return registeredRange(f.key);
    if (!dateRanges.has(f.key)) {
      const p = (async () => {
        const size = f.size;
        const tailLen = Math.min(size, 65536);
        const buf = new Uint8Array(size);
        buf.set(await rangeBytes(f.key, size - tailLen, size - 1), size - tailLen);
        const footLen = new DataView(buf.buffer).getUint32(size - 8, true);
        if (footLen + 8 > tailLen) {
          const from = size - 8 - footLen;
          buf.set(await rangeBytes(f.key, from, size - tailLen - 1), from);
        }
        const name = `lazy_${++lazySeq}.parquet`;
        await db.registerFileBuffer(name, buf.slice());
        const chunks = toRows(await q(`
          SELECT data_page_offset AS d, dictionary_page_offset AS dict, total_compressed_size AS n
          FROM parquet_metadata('${name}') WHERE path_in_schema = 'DATE'`));
        for (const c of chunks) {
          const off = Math.min(c.d, c.dict ?? c.d);
          buf.set(await rangeBytes(f.key, off, off + c.n - 1), off);
        }
        await db.dropFile(name);
        await db.registerFileBuffer(name, buf);
        const r = toRows(await q(`SELECT min(DATE) AS lo, max(DATE) AS hi FROM read_parquet('${name}')`))[0];
        await db.dropFile(name);
        return { lo: r.lo, hi: r.hi };
      })();
      p.catch(() => dateRanges.delete(f.key));
      dateRanges.set(f.key, p);
    }
    return dateRanges.get(f.key);
  }
  // A file already downloaded whole can answer from its own data.
  function registeredRange(key) {
    if (!registered.has(key) || dateRanges.has(key)) return dateRanges.get(key) || null;
    const p = registered.get(key).then(async (name) => toRows(await q(`SELECT min(DATE) AS lo, max(DATE) AS hi FROM read_parquet('${name}')`))[0]);
    dateRanges.set(key, p);
    return p;
  }
  // The files among `files` whose dates overlap any of the [lo, hi] spans (YYYYMMDD).
  async function filesForDates(files, spans, limit = 8) {
    const keep = new Array(files.length).fill(true);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, files.length) }, async () => {
      while (next < files.length) {
        const i = next++;
        try {
          const r = await fileDateRange(files[i]);
          keep[i] = spans.some(([lo, hi]) => r.lo <= hi && r.hi >= lo);
        } catch {
          keep[i] = true; // could not read the footer: download it whole
        }
      }
    }));
    return files.filter((_, i) => keep[i]);
  }

  async function fetchAll(keys, limit = 4) {
    const names = new Array(keys.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, keys.length) }, async () => {
      while (next < keys.length) {
        const i = next++;
        names[i] = await fetchFile(keys[i]);
      }
    });
    await Promise.all(workers);
    return names;
  }

  const fileList = (names) => `[${names.map(sqlString).join(", ")}]`;
  const RAW_COLS = "ID, DATE, DATA_VALUE, M_FLAG, Q_FLAG, OBS_TIME";

  // ---- Tools --------------------------------------------------------------

  // ---- Areas: a state, a US county, a country, a radius around a place or
  // a point, or a list of stations. Shared by find_stations and load_area.

  let placesReady = null;
  function ensurePlaces() {
    placesReady ||= (async () => {
      const resp = await fetch(new URL(CONFIG.placesUrl, location.href));
      if (!resp.ok) throw new ToolError(`Place list not found (${resp.status}).`);
      await db.registerFileBuffer("places.parquet", new Uint8Array(await resp.arrayBuffer()));
      await q("CREATE TABLE places AS SELECT * FROM 'places.parquet'");
    })().catch((err) => {
      placesReady = null;
      throw err;
    });
    return placesReady;
  }

  // "Peoria", "Peoria, IL", "Cordoba, AR" (a US state or an ISO country code
  // after the comma), with state or country as separate hints.
  async function resolvePlace(place, state, country) {
    await ensurePlaces();
    let [name, region] = String(place).split(",").map((x) => x.trim());
    region = (region || state || "").toUpperCase();
    if (US_STATES[region]) region = US_STATES[region];
    // Twin-city names ("Champaign-Urbana", "Minneapolis/St. Paul") are not in the
    // gazetteer: fall back to the first city.
    const twin = name.split(/\s*[-/–]\s*|\s+and\s+/i);
    if (twin.length > 1) {
      const whole = toRows(await q(`SELECT 1 FROM places WHERE lower(name) = lower(${sqlString(name)}) LIMIT 1`));
      if (!whole.length) name = twin[0];
    }
    const iso = String(country || "").toUpperCase();
    const where = [`(lower(name) = lower(${sqlString(name)}) OR lower(asciiname) = lower(${sqlString(name)}))`];
    if (region.length === 2) where.push(`((country = 'US' AND admin1 = ${sqlString(region)}) OR country = ${sqlString(region)})`);
    else if (iso.length === 2) where.push(`country = ${sqlString(iso)}`);
    const rows = toRows(await q(`SELECT name, admin1, country, lat, lon, population FROM places
                                 WHERE ${where.join(" AND ")} ORDER BY population DESC LIMIT 8`));
    if (!rows.length) {
      throw new ToolError(`No populated place named "${place}" in the gazetteer (GeoNames, places of 1,000+ people). ` +
        "Give lat and lon instead, or a nearby larger town.");
    }
    // Same name in different states or countries, with no hint: ask rather than guess.
    const distinct = new Set(rows.map((r) => `${r.country}/${r.admin1}`));
    if (!region && !iso && distinct.size > 1) {
      const list = rows.map((r) => `${r.name}, ${r.country === "US" ? r.admin1 : r.country} (pop. ${r.population})`).join("; ");
      throw new ToolError(`"${name}" is ambiguous: ${list}. Call again with the state or country, e.g. place: "${name}, ${rows[0].country === "US" ? rows[0].admin1 : rows[0].country}".`);
    }
    return rows[0];
  }

  const US_STATES = Object.fromEntries(Object.entries({
    AL: "ALABAMA", AK: "ALASKA", AZ: "ARIZONA", AR: "ARKANSAS", CA: "CALIFORNIA", CO: "COLORADO", CT: "CONNECTICUT", DE: "DELAWARE",
    FL: "FLORIDA", GA: "GEORGIA", HI: "HAWAII", ID: "IDAHO", IL: "ILLINOIS", IN: "INDIANA", IA: "IOWA", KS: "KANSAS", KY: "KENTUCKY",
    LA: "LOUISIANA", ME: "MAINE", MD: "MARYLAND", MA: "MASSACHUSETTS", MI: "MICHIGAN", MN: "MINNESOTA", MS: "MISSISSIPPI", MO: "MISSOURI",
    MT: "MONTANA", NE: "NEBRASKA", NV: "NEVADA", NH: "NEW HAMPSHIRE", NJ: "NEW JERSEY", NM: "NEW MEXICO", NY: "NEW YORK",
    NC: "NORTH CAROLINA", ND: "NORTH DAKOTA", OH: "OHIO", OK: "OKLAHOMA", OR: "OREGON", PA: "PENNSYLVANIA", RI: "RHODE ISLAND",
    SC: "SOUTH CAROLINA", SD: "SOUTH DAKOTA", TN: "TENNESSEE", TX: "TEXAS", UT: "UTAH", VT: "VERMONT", VA: "VIRGINIA", WA: "WASHINGTON",
    WV: "WEST VIRGINIA", WI: "WISCONSIN", WY: "WYOMING", DC: "DISTRICT OF COLUMBIA", PR: "PUERTO RICO",
  }).map(([k, v]) => [v, k]));

  async function resolveArea({ state, country, county, place, lat, lon, radius_km, stations: ids } = {}) {
    const where = [];
    const labels = [];
    let point = null;
    let resolved = null;
    let st = state ? String(state).trim().toUpperCase() : "";
    let ctry = country ? String(country).trim().toUpperCase() : "";
    if (US_STATES[st]) st = US_STATES[st];
    // Puerto Rico by its postal or ISO code or name (its FIPS code is RQ, and
    // its stations carry state PR).
    if (["PR", "PUERTO RICO"].includes(ctry) && !st) {
      st = "PR";
      ctry = "";
    }

    if (place) {
      resolved = await resolvePlace(place, st, ctry);
      point = { lat: resolved.lat, lon: resolved.lon };
      labels.push(`${resolved.name}, ${resolved.country === "US" ? resolved.admin1 : resolved.country}`);
    } else if (Number.isFinite(lat) && Number.isFinite(lon)) {
      point = { lat, lon };
      labels.push(`${lat}, ${lon}`);
    }
    if (point) {
      const r = Number.isFinite(radius_km) && radius_km > 0 ? Math.min(radius_km, 1000) : 50;
      point.radius = r;
      where.push(`${distanceSql(point)} <= ${r}`);
      labels[labels.length - 1] = `within ${r} km of ${labels[labels.length - 1]}`;
    }
    if (county) {
      if (!st) {
        const states = toRows(await q(`SELECT DISTINCT state FROM stations WHERE lower(county) = lower(${sqlString(countyName(county))}) ORDER BY 1`));
        throw new ToolError(`County names repeat across states; give the state too.${states.length ? ` "${countyName(county)}" exists in ${states.map((r) => r.state).join(", ")}.` : ""}`);
      }
      where.push(`s.state = ${sqlString(st)} AND lower(s.county) = lower(${sqlString(countyName(county))})`);
      labels.push(`${countyName(county)} County, ${st}`);
    } else if (!place) {
      // With a place, state and country only pick which place is meant.
      if (st) {
        where.push(`s.state = ${sqlString(st)}`);
        labels.push(st);
      }
      if (ctry) {
        if (!toRows(await q(`SELECT 1 FROM stations WHERE country = ${sqlString(ctry)} LIMIT 1`)).length) {
          throw new ToolError(`No stations have country code ${ctry}. country is the FIPS code (the first two characters of station IDs), which often differs from ISO: e.g., Germany GM, United Kingdom UK, Spain SP, Portugal PO, Japan JA, China CH, Australia AS, Puerto Rico RQ (or state "PR"), US Virgin Islands VQ. If unsure, call find_stations with a place in that country and read the IDs.`);
        }
        where.push(`s.country = ${sqlString(ctry)}`);
        labels.push(ctry);
      }
    }
    if (Array.isArray(ids) && ids.length) {
      const list = ids.map(canonId).filter((x) => STATION_RE.test(x));
      if (!list.length) throw new ToolError("stations must be 11-character station IDs.");
      where.push(`s.id IN (${list.map(sqlString).join(", ")})`);
      labels.push(`${list.length} listed stations`);
    }
    return { where, label: labels.join(", "), point, place: resolved };
  }

  const countyName = (c) => String(c).trim().replace(/\s+(county|parish|borough|census area|municipality)$/i, "");

  // Haversine distance in km from a point to each station s.
  const distanceSql = (p) =>
    `2 * 6371 * asin(sqrt(pow(sin(radians(s.lat - ${p.lat}) / 2), 2) +
       cos(radians(${p.lat})) * cos(radians(s.lat)) * pow(sin(radians(s.lon - ${p.lon}) / 2), 2)))`;

  // ---- Tools --------------------------------------------------------------

  // Station names are terse and upper case ("CHAMPAIGN URBANA WILLARD AP"), so
  // a typed name is matched word by word, with common spellings mapped to
  // GHCN's abbreviations, in any order.
  const NAME_SYNONYMS = {
    AIRPORT: "AP", ARPT: "AP", AIRFIELD: "AP", AIRPT: "AP", INTERNATIONAL: "INTL", REGIONAL: "RGNL",
    MUNICIPAL: "MUNI", COUNTY: "CO", MOUNT: "MT", MOUNTAIN: "MTN", SAINT: "ST", FORT: "FT", LAKE: "LK",
    NUMBER: "NO", UNIVERSITY: "UNIV", EXPERIMENT: "EXP", AGRICULTURAL: "AG", STATION: null, WEATHER: null,
    THE: null, OF: null, AND: null, AT: null, CITY: null,
  };
  function nameTokens(text) {
    return String(text).toUpperCase().replace(/['’`.]/g, "").replace(/[^A-Z0-9 ]+/g, " ").split(/\s+/).filter(Boolean)
      .map((t) => (t in NAME_SYNONYMS ? NAME_SYNONYMS[t] : t)).filter(Boolean);
  }
  const nameClause = (tokens) => tokens.map((t) => `regexp_matches(s.name, ${sqlString(`(^|[^A-Z0-9])${t}`)})`).join(" AND ");

  // Stations whose names match typed words, e.g. "Willard airport, IL"; an
  // optional ", XX" narrows to a US state or a GHCN-Daily country code.
  async function searchStationNames(text, { limit = 10 } = {}) {
    const parts = String(text || "").split(",").map((x) => x.trim()).filter(Boolean);
    const region = parts.length > 1 && /^[A-Za-z]{2}$/.test(parts[parts.length - 1]) ? parts.pop().toUpperCase() : null;
    const tokens = nameTokens(parts.join(" "));
    if (!tokens.length) return [];
    const thisYear = new Date().getUTCFullYear();
    const run = (toks) => q(`
      WITH m AS (
        SELECT s.id, s.name, s.state, s.country, s.lat, s.lon FROM stations s
        WHERE ${nameClause(toks)} ${region ? `AND (s.state = ${sqlString(region)} OR s.country = ${sqlString(region)})` : ""}),
      c AS (SELECT id, max(last_year) AS last_y, max(last_year - first_year) AS span FROM coverage
            WHERE element IN ('TMAX', 'PRCP') AND id IN (SELECT id FROM m) GROUP BY id)
      SELECT m.*, c.last_y, c.span FROM m LEFT JOIN c USING (id)
      ORDER BY (c.last_y >= ${thisYear - 1}) DESC NULLS LAST, c.span DESC NULLS LAST LIMIT ${Math.min(50, limit)}`).then(toRows);
    let rows = await run(tokens);
    // "Willard airport" where the station is just "WILLARD": drop the generic words.
    const specific = tokens.filter((t) => !["AP", "INTL", "RGNL", "MUNI", "CO"].includes(t));
    if (!rows.length && specific.length && specific.length < tokens.length) rows = await run(specific);
    return rows;
  }

  async function findStations({ query, element, min_years, current, limit = 10, ...areaArgs } = {}) {
    const area = await resolveArea(areaArgs);
    const where = [...area.where];
    if (query) {
      const term = String(query).trim().toUpperCase();
      const toks = nameTokens(term);
      where.push(STATION_RE.test(term) && /\d/.test(term) ? `(upper(s.id) = ${sqlString(term)} OR s.name ILIKE ${sqlString("%" + term + "%")})`
        : toks.length ? `(s.name ILIKE ${sqlString("%" + term + "%")} OR (${nameClause(toks)}))` : `s.name ILIKE ${sqlString("%" + term + "%")}`);
    }
    if (element) {
      const el = String(element).toUpperCase();
      if (!ELEMENTS[el]) throw new ToolError(`Unknown element ${element}. Use one of ${Object.keys(ELEMENTS).join(", ")}.`);
      const minY = Number.isFinite(min_years) ? Math.max(0, Math.floor(min_years)) : 0;
      where.push(`EXISTS (SELECT 1 FROM coverage c WHERE c.id = s.id AND c.element = ${sqlString(el)}
                  AND c.last_year - c.first_year + 1 >= ${minY}${current ? ` AND c.last_year >= ${new Date().getUTCFullYear() - 1}` : ""})`);
    } else if (Number.isFinite(min_years) || current) {
      // Without an element: a record that long (or still reporting) in any element.
      const minY = Number.isFinite(min_years) ? Math.max(0, Math.floor(min_years)) : 0;
      where.push(`EXISTS (SELECT 1 FROM coverage c WHERE c.id = s.id AND c.last_year - c.first_year + 1 >= ${minY}${current ? ` AND c.last_year >= ${new Date().getUTCFullYear() - 1}` : ""})`);
    }
    if (!where.length) throw new ToolError("Give a name, station ID, state, county, country, place, or lat/lon.");
    const n = Math.min(Math.max(1, Math.floor(limit) || 10), 50);
    const sortEl = sqlString(element ? String(element).toUpperCase() : "PRCP");
    const dist = area.point ? distanceSql(area.point) : "NULL";

    const base = `SELECT s.*, ${dist} AS distance_km FROM stations s WHERE ${where.join(" AND ")}`;
    const total = toRows(await q(`SELECT count(*) AS n FROM (${base})`))[0].n;
    const rows = toRows(await q(`
      WITH s AS (${base})
      SELECT s.id, s.name, s.state, s.county, s.country, round(s.lat, 4) AS lat, round(s.lon, 4) AS lon,
             s.elev_m, round(s.distance_km, 1) AS distance_km,
             (SELECT string_agg(c.element || ' ' || c.first_year || '-' || c.last_year, ', ' ORDER BY c.element)
                FROM coverage c WHERE c.id = s.id) AS coverage
      FROM s
      ORDER BY ${area.point ? "s.distance_km," : ""}
               (SELECT max(c.last_year - c.first_year) FROM coverage c
                 WHERE c.id = s.id AND c.element = ${sortEl}) DESC NULLS LAST
      LIMIT ${n}`));
    // The long-term climate station for a place: among current stations with
    // 30+ years within 30 km (or all matches, without a point), the best score
    // of record length, less 1.5 years per km of distance, plus 40 for a station
    // named for the town (so Champaign gets CHAMPAIGN 3S, not PHILO 14 km away,
    // and Peoria its airport, not MACKINAW 24 km away). Usually what "the
    // climate of <town>" means.
    const thisYear = new Date().getUTCFullYear();
    const townToks = area.place?.name ? nameTokens(area.place.name) : [];
    const townMatch = townToks.length ? `(${nameClause(townToks)})` : "false";
    const longTerm = toRows(await q(`
      WITH s AS (${base}),
      c AS (SELECT id, min(first_year) AS first_year, max(last_year) AS last_year, max(last_year - first_year + 1) AS years
            FROM coverage WHERE element IN ('TMAX', 'PRCP') AND id IN (SELECT id FROM s) GROUP BY id)
      SELECT s.id, s.name, s.state, round(s.distance_km, 1) AS distance_km, c.first_year, c.last_year, c.years
      FROM s JOIN c USING (id)
      WHERE c.last_year >= ${thisYear - 1} AND c.years >= 30 ${area.point ? "AND s.distance_km <= 30" : ""}
      ORDER BY c.years - 1.5 * coalesce(s.distance_km, 0) + CASE WHEN ${townMatch} THEN 40 ELSE 0 END DESC, s.id LIMIT 1`))[0];
    return {
      area: area.label || undefined,
      place: area.place || undefined,
      total_matching: total,
      long_term_station: longTerm ? { ...longTerm, note: "The current station with the longest record here: use it for questions about this place's climate, records or trends unless the user names another." } : undefined,
      stations: rows,
      note: !rows.length ? "No stations matched."
        : total > rows.length ? `Showing ${rows.length} of ${total}. To analyze all of them on a day or period, use load_area with the same area.` : undefined,
    };
  }

  async function loadSeries({ station, elements, start_year, end_year, recent: fillRecentDays = true, tail_min_year: tailMin = -Infinity, month_days: monthDays = null } = {}) {
    // Only some calendar days ("07-04"), or whole months ("07"), in every year.
    const mdList = (Array.isArray(monthDays) ? monthDays : monthDays ? [monthDays] : [])
      .map((x) => String(x).trim()).filter((x) => /^\d{2}(-\d{2})?$/.test(x));
    const mdFilter = mdList.length
      ? `WHERE ${mdList.map((x) => (x.length === 2 ? `substr(DATE, 5, 2) = '${x}'` : `substr(DATE, 5, 4) = '${x.replace("-", "")}'`)).join(" OR ")}`
      : "";
    const id = canonId(station);
    if (!STATION_RE.test(id)) throw new ToolError(`"${station}" is not a GHCN-Daily station ID (11 characters).`);
    const els = (Array.isArray(elements) && elements.length ? elements : ["PRCP"]).map((e) => String(e).toUpperCase());
    for (const el of els) {
      if (!ELEMENTS[el]) throw new ToolError(`Unknown element ${el}. Use one of ${Object.keys(ELEMENTS).join(", ")}.`);
    }
    const cov = toRows(await q(`SELECT element, first_year, last_year FROM coverage WHERE id = ${sqlString(id)}`));
    if (!cov.length) throw new ToolError(`Station ${id} is not in the station index.`);
    const nowYear = new Date().getUTCFullYear();

    // Plan every element first so the download budget covers the whole call.
    const plans = [];
    for (const el of els) {
      const c = cov.find((r) => r.element === el);
      if (!c) {
        plans.push({ el, skip: `${id} has no ${el} record.` });
        continue;
      }
      const y0 = Math.max(c.first_year, Number.isFinite(start_year) ? start_year : c.first_year);
      const y1 = Math.min(c.last_year, nowYear, Number.isFinite(end_year) ? end_year : nowYear);
      if (y0 > y1) {
        plans.push({ el, skip: `${id} has ${el} only for ${c.first_year}-${c.last_year}.` });
        continue;
      }
      plans.push({ el, y0, y1, history: await listParquet(`parquet/by_station/STATION=${id}/ELEMENT=${el}/`) });
    }

    // History pass: by_station is small; read it to find where it ends.
    for (const p of plans) {
      if (p.skip || !p.history.length) continue;
      p.historyNames = await fetchAll(p.history.map((f) => f.key));
      const r = toRows(await q(`SELECT max(DATE) AS last FROM read_parquet(${fileList(p.historyNames)}, hive_partitioning = false)`));
      p.historyLast = r[0].last; // YYYYMMDD string
    }

    // Tail plan: by_year element-years after the history ends (or the whole
    // range when the station has no by_station files).
    // Some stations' by_station files are refreshed daily and others stopped in
    // February 2025; history ending within the last ten days needs no tail.
    const recent = new Date(Date.now() - 10 * 864e5).toISOString().slice(0, 10).replace(/-/g, "");
    let tailBytes = 0;
    for (const p of plans) {
      if (p.skip) continue;
      const fromYear = p.historyLast ? Math.max(p.y0, Number(p.historyLast.slice(0, 4))) : p.y0;
      p.tail = [];
      if (!p.historyLast || (p.historyLast < `${p.y1}1231` && p.historyLast < recent)) {
        // Per-station files that stopped within the last three years (many
        // airport stations' stop in February 2025) are continued from ACIS:
        // one small request instead of whole by_year element-years (about
        // 150 MB for four elements over 2025-26).
        if (p.historyLast && ACIS_ELEMS[p.el] && /^(US|RQ|VQ|AQ|GQ|CQ)/.test(id)
            && p.historyLast >= `${nowYear - 3}0101` && p.y1 >= nowYear - 1) {
          p.acisFrom = new Date(Date.parse(`${p.historyLast.replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3")}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
          continue;
        }
        // Loading many stations: each by_year element-year holds every station
        // (15-30 MB), so only the recent years that stale per-station files
        // miss are filled (shared by all stations); older gaps are left.
        if (p.y1 < tailMin) {
          p.tailSkipped = `${fromYear}-${p.y1} not loaded (per-station files end ${p.historyLast || "before"}; would need whole by_year files)`;
          continue;
        }
        if (fromYear < tailMin) p.tailSkipped = `${fromYear}-${tailMin - 1} not loaded (would need whole by_year files)`;
        for (let y = Math.max(fromYear, tailMin); y <= p.y1; y++) {
          const files = await listParquet(`parquet/by_year/YEAR=${y}/ELEMENT=${p.el}/`);
          const fresh = files.filter((f) => !registered.has(f.key));
          tailBytes += fresh.reduce((s, f) => s + f.size, 0);
          p.tail.push(...files);
        }
      }
    }
    const tailMB = tailBytes / 1e6;
    if (tailMB > CONFIG.maxDownloadMBPerCall) {
      throw new ToolError(
        `This request would download about ${Math.round(tailMB)} MB of by_year files ` +
          `(limit ${CONFIG.maxDownloadMBPerCall} MB per call), because by_year files hold every station. ` +
          `Ask for a shorter period, fewer elements, or recent years only.`
      );
    }

    const summaries = [];
    for (const p of plans) {
      if (p.skip) {
        summaries.push({ element: p.el, loaded: false, reason: p.skip });
        continue;
      }
      const parts = [];
      const lo = `${p.y0}0101`;
      const hi = `${p.y1}1231`;
      if (p.historyNames) {
        parts.push(`SELECT ${RAW_COLS} FROM read_parquet(${fileList(p.historyNames)}, hive_partitioning = false)
                    WHERE DATE BETWEEN '${lo}' AND '${hi}'`);
      }
      if (p.tail.length) {
        const names = await fetchAll(p.tail.map((f) => f.key));
        const after = p.historyLast ? `AND DATE > '${p.historyLast}'` : "";
        parts.push(`SELECT ${RAW_COLS} FROM read_parquet(${fileList(names)}, hive_partitioning = false)
                    WHERE ID = ${sqlString(id)} AND DATE BETWEEN '${lo}' AND '${hi}' ${after}`);
      }
      if (!parts.length) {
        summaries.push({ element: p.el, loaded: false, reason: p.tailSkipped || `${id} has no ${p.el} files` });
        continue;
      }
      const scale = ELEMENTS[p.el].scale;
      await q(`DELETE FROM obs WHERE station = ${sqlString(id)} AND element = ${sqlString(p.el)}`);
      await q(`DELETE FROM substituted WHERE station = ${sqlString(id)} AND element = ${sqlString(p.el)}`);
      await q(`DELETE FROM acis_filled WHERE station = ${sqlString(id)} AND element = ${sqlString(p.el)}`);
      await q(`
        CREATE OR REPLACE TEMP TABLE _raw AS SELECT * FROM (${parts.join(" UNION ALL ")}) ${mdFilter};
        INSERT INTO obs
          SELECT ID, ${sqlString(p.el)}, strptime(DATE, '%Y%m%d')::DATE, round(DATA_VALUE::DOUBLE * ${scale}, 1), M_FLAG, OBS_TIME
          FROM _raw WHERE Q_FLAG IS NULL;`);
      const s = toRows(await q(`
        SELECT count(*) FILTER (WHERE Q_FLAG IS NULL) AS days,
               count(*) FILTER (WHERE Q_FLAG IS NOT NULL) AS qc_removed,
               strftime(min(strptime(DATE, '%Y%m%d')), '%Y-%m-%d') AS first_date,
               strftime(max(strptime(DATE, '%Y%m%d')), '%Y-%m-%d') AS last_date
        FROM _raw`))[0];
      await q("DROP TABLE _raw");
      const span = s.first_date ? (Date.parse(s.last_date) - Date.parse(s.first_date)) / 864e5 + 1 : 0;
      const summary = {
        element: p.el,
        units: ELEMENTS[p.el].units,
        loaded: s.days > 0,
        days: s.days,
        first_date: s.first_date,
        last_date: s.last_date,
        days_present_pct: span ? Math.round((1000 * s.days) / span) / 10 : 0,
        qc_flagged_removed: s.qc_removed,
        source: [
          p.historyNames ? `by_station through ${p.historyLast.replace(/(\d{4})(\d\d)(\d\d)/, "$1-$2-$3")}` : null,
          p.tail.length ? `by_year ${Number((p.historyLast || lo).slice(0, 4))}-${p.y1}` : null,
          p.tailSkipped || null,
        ].filter(Boolean).join(" + "),
      };
      summaries.push(summary);
      if (summary.loaded) {
        const c = cov.find((r) => r.element === p.el);
        loaded.set(`${id}/${p.el}`, { station: id, ...summary, record_first: c.first_year, record_last: c.last_year });
      }
    }
    // Continue stale per-station files from ACIS (see the tail plan above).
    const acisPlans = plans.filter((p) => p.acisFrom && summaries.some((s) => s.element === p.el && s.loaded));
    if (acisPlans.length) {
      try {
        const added = await continueFromAcis(id, acisPlans);
        for (const sm of summaries) {
          const a = added[sm.element];
          if (!a) continue;
          sm.days += a.days;
          sm.last_date = a.last;
          sm.source += ` + ACIS ${a.first} to ${a.last}`;
          const k = `${id}/${sm.element}`;
          if (loaded.has(k)) Object.assign(loaded.get(k), { last_date: a.last, days: sm.days, source: sm.source });
        }
      } catch (err) {
        for (const sm of summaries) if (acisPlans.some((p) => p.el === sm.element)) sm.source += ` (ACIS unavailable for the months after: ${err.message})`;
      }
    }

    // GHCN-Daily runs a few days behind; fill the newest days from ACIS.
    let provisional = null;
    const wantsRecent = !Number.isFinite(end_year) || end_year >= nowYear;
    if (fillRecentDays && wantsRecent && /^(US|RQ|VQ|AQ|GQ|CQ)/.test(id)) {
      try {
        provisional = await fillRecent(id, plans.filter((p) => !p.skip).map((p) => p.el));
      } catch (err) {
        provisional = { error: `Could not reach ACIS for recent days: ${err.message}` };
      }
      if (provisional?.added) {
        for (const sm of summaries) {
          const days = provisional.by_element[sm.element];
          if (days) {
            sm.provisional_days = days;
            sm.last_date = provisional.last_date[sm.element];
            sm.source += ` + ACIS provisional through ${sm.last_date}`;
            const k = `${id}/${sm.element}`;
            if (loaded.has(k)) loaded.get(k).last_date = sm.last_date;
          }
        }
      }
    }

    const meta = toRows(await q(`SELECT name, state FROM stations WHERE id = ${sqlString(id)}`))[0];
    loaded.forEach((v) => {
      if (v.station === id) Object.assign(v, meta);
    });
    onActivity({ kind: "loaded", loaded: [...loaded.values()] });
    return {
      station: id,
      name: meta?.name,
      state: meta?.state,
      results: summaries,
      provisional: provisional?.added
        ? `${provisional.added} recent values (${provisional.first_date} to ${provisional.last_any}) are provisional reports from the NOAA Regional Climate Centers' ACIS, not yet in GHCN-Daily; they are listed in table provisional(station, element, date).`
        : provisional?.error,
      downloaded_mb_this_session: Math.round(stats.bytes / 1e5) / 10,
      table: "obs(station, element, date, value, m_flag, obs_time)",
    };
  }

  // ACIS (Applied Climate Information System, NOAA Regional Climate Centers)
  // carries the same co-op and first-order stations within about a day, and
  // accepts GHCN-Daily IDs. Values after a station's last GHCN-Daily date are
  // added to obs in GHCN units and listed in provisional.
  const ACIS = "https://data.rcc-acis.org/StnData";
  const ACIS_ELEMS = { TMAX: "maxt", TMIN: "mint", PRCP: "pcpn", SNOW: "snow", SNWD: "snwd" };

  // ACIS value (°F, inches, "T", "M") to GHCN-Daily units, or null.
  function acisToGhcn(el, raw) {
    const s = String(raw ?? "M").trim();
    if (s === "M" || s === "S" || s === "") return null;
    const trace = s === "T";
    const v = trace ? 0 : parseFloat(s);
    if (!Number.isFinite(v)) return null;
    const value = el === "TMAX" || el === "TMIN" ? Math.round(((v - 32) * 5) / 9 * 10) / 10
      : el === "PRCP" ? Math.round(v * 25.4 * 10) / 10 : Math.round(v * 25.4);
    return { value, trace };
  }

  // Months to years after a station's per-station file ends, from ACIS in one
  // request. Rows go into obs and table acis_filled; the last ten days are
  // also listed in provisional, as GHCN-Daily itself would still lag there.
  async function continueFromAcis(id, plans) {
    const today = new Date().toLocaleDateString("en-CA");
    const from = plans.map((p) => p.acisFrom).sort()[0];
    const yEnd = plans.map((p) => `${p.y1}-12-31`).sort().pop();
    const to = yEnd < today ? yEnd : today;
    const els = plans.map((p) => p.el);
    const params = new URLSearchParams({ sid: id, sdate: from, edate: to, elems: els.map((e) => ACIS_ELEMS[e]).join(","), output: "json" });
    const resp = await fetch(`${ACIS}?${params}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const body = await resp.json();
    if (body.error) throw new Error(body.error);
    const bounds = await tempBounds(id);
    const tCol = els.indexOf("TMAX") + 1;
    const nCol = els.indexOf("TMIN") + 1;
    const rows = [];
    for (const rec of body.data || []) {
      const date = rec[0];
      const hi = tCol ? parseFloat(rec[tCol]) : NaN;
      const lo = nCol ? parseFloat(rec[nCol]) : NaN;
      const badPair = Number.isFinite(hi) && Number.isFinite(lo) && (hi < lo || (hi === 0 && lo === 0));
      plans.forEach((p, i) => {
        if (date < p.acisFrom || date > `${p.y1}-12-31`) return;
        const v = acisToGhcn(p.el, rec[i + 1]);
        if (!v) return;
        if ((p.el === "TMAX" || p.el === "TMIN") && (badPair || !bounds.ok(p.el, date, v.value))) return;
        rows.push({ el: p.el, date, ...v });
      });
    }
    const out = {};
    if (!rows.length) return out;
    const recentCut = new Date(Date.now() - 10 * 864e5).toISOString().slice(0, 10);
    for (let i = 0; i < rows.length; i += 2000) {
      const part = rows.slice(i, i + 2000);
      await q(`INSERT INTO obs VALUES ${part.map((r) => `(${sqlString(id)}, ${sqlString(r.el)}, DATE '${r.date}', ${r.value}, ${r.trace ? "'T'" : "NULL"}, NULL)`).join(", ")}`);
      await q(`INSERT INTO acis_filled VALUES ${part.map((r) => `(${sqlString(id)}, ${sqlString(r.el)}, DATE '${r.date}')`).join(", ")}`);
    }
    const recentRows = rows.filter((r) => r.date >= recentCut);
    await q(`DELETE FROM provisional WHERE station = ${sqlString(id)}`);
    if (recentRows.length) await q(`INSERT INTO provisional VALUES ${recentRows.map((r) => `(${sqlString(id)}, ${sqlString(r.el)}, DATE '${r.date}')`).join(", ")}`);
    for (const r of rows) {
      const o = (out[r.el] ||= { days: 0, first: r.date, last: r.date });
      o.days++;
      if (r.date < o.first) o.first = r.date;
      if (r.date > o.last) o.last = r.date;
    }
    return out;
  }

  async function fillRecent(id, elements) {
    const els = elements.filter((e) => ACIS_ELEMS[e]);
    if (!els.length) return null;
    const last = Object.fromEntries(toRows(await q(`
      SELECT element, strftime(max(date), '%Y-%m-%d') AS d FROM obs
      WHERE station = ${sqlString(id)} AND element IN (${els.map(sqlString).join(", ")}) GROUP BY element`)).map((r) => [r.element, r.d]));
    const today = new Date().toLocaleDateString("en-CA");
    const starts = els.map((e) => last[e]).filter(Boolean).sort();
    if (!starts.length) return null;
    const from = new Date(Date.parse(`${starts[0]}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
    if (from > today) return null;
    const params = new URLSearchParams({ sid: id, sdate: from, edate: today, elems: els.map((e) => ACIS_ELEMS[e]).join(","), output: "json" });
    const resp = await fetch(`${ACIS}?${params}`);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const body = await resp.json();
    if (body.error) return null; // station not in ACIS
    // Provisional reports are unchecked, and some arrive as placeholders (a
    // day keyed as 0 for both high and low before the observer reports), so
    // temperatures are held to the station's own range for that month, with
    // 10 °F to spare, and to high ≥ low.
    const tCol = els.indexOf("TMAX") + 1;
    const nCol = els.indexOf("TMIN") + 1;
    const bounds = await tempBounds(id);
    const plausible = bounds.ok;
    const rows = [];
    const skipped = [];
    for (const rec of body.data || []) {
      const date = rec[0];
      const hiRaw = tCol ? String(rec[tCol] ?? "M").trim() : "M";
      const loRaw = nCol ? String(rec[nCol] ?? "M").trim() : "M";
      const hiF = parseFloat(hiRaw);
      const loF = parseFloat(loRaw);
      const badPair = Number.isFinite(hiF) && Number.isFinite(loF) && (hiF < loF || (hiF === 0 && loF === 0));
      els.forEach((el, i) => {
        if (!last[el] || date <= last[el]) return;
        const raw = String(rec[i + 1] ?? "M").trim();
        if (raw === "M" || raw === "S" || raw === "") return;
        const trace = raw === "T";
        const v = trace ? 0 : parseFloat(raw);
        if (!Number.isFinite(v)) return;
        // To GHCN-Daily units: degC, mm; snow and depth in whole mm.
        const value = el === "TMAX" || el === "TMIN" ? Math.round(((v - 32) * 5) / 9 * 10) / 10
          : el === "PRCP" ? Math.round(v * 25.4 * 10) / 10 : Math.round(v * 25.4);
        if ((el === "TMAX" || el === "TMIN") && (badPair || !plausible(el, date, value))) {
          skipped.push(`${date} ${el} ${raw}`);
          return;
        }
        rows.push({ el, date, value, trace });
      });
    }
    if (skipped.length) onActivity?.({ kind: "acis-skipped", skipped });
    if (!rows.length) return { added: 0 };
    await q(`INSERT INTO obs VALUES ${rows.map((r) =>
      `(${sqlString(id)}, ${sqlString(r.el)}, DATE '${r.date}', ${r.value}, ${r.trace ? "'T'" : "NULL"}, NULL)`).join(", ")}`);
    await q(`DELETE FROM provisional WHERE station = ${sqlString(id)}`);
    await q(`INSERT INTO provisional VALUES ${rows.map((r) => `(${sqlString(id)}, ${sqlString(r.el)}, DATE '${r.date}')`).join(", ")}`);
    const by = {};
    const lastDate = {};
    for (const r of rows) {
      by[r.el] = (by[r.el] || 0) + 1;
      if (!lastDate[r.el] || r.date > lastDate[r.el]) lastDate[r.el] = r.date;
    }
    const dates = rows.map((r) => r.date).sort();
    return { added: rows.length, by_element: by, last_date: lastDate, first_date: dates[0], last_any: dates[dates.length - 1] };
  }

  // Long records for many stations at once: a list of IDs, or every station in
  // an area (state, county, place or lat/lon with radius_km) whose record for
  // each requested element spans at least min_years and overlaps the years
  // asked for. Each station loads as load_series would (its small per-station
  // files, plus shared by_year files where those run out), without the ACIS
  // recent-day fill.
  const MAX_SERIES_STATIONS = 300;
  const MAX_SERIES_MB = 800;
  async function loadSeriesMany({ stations: ids, elements, start_year, end_year, min_years, daily, month_days, ...areaArgs } = {}) {
    const els = (Array.isArray(elements) && elements.length ? elements : ["PRCP"]).map((e) => String(e).toUpperCase());
    for (const el of els) if (!ELEMENTS[el]) throw new ToolError(`Unknown element ${el}. Use one of ${Object.keys(ELEMENTS).join(", ")}.`);
    let list = Array.isArray(ids) ? ids.map(canonId).filter((x) => STATION_RE.test(x)) : [];
    let label = `${list.length} listed stations`;
    if (!list.length) {
      const area = await resolveArea(areaArgs);
      if (!area.where.length) throw new ToolError("Give stations (a list of IDs) or an area: state, county with state, country, place with radius_km, or lat/lon with radius_km.");
      const minY = Number.isFinite(min_years) ? Math.max(0, Math.floor(min_years)) : 0;
      const yrs = [Number.isFinite(start_year) ? `AND c.last_year >= ${Math.floor(start_year)}` : "", Number.isFinite(end_year) ? `AND c.first_year <= ${Math.floor(end_year)}` : ""].join(" ");
      list = toRows(await q(`
        SELECT s.id FROM stations s WHERE ${area.where.join(" AND ")}
          ${els.map((el) => `AND EXISTS (SELECT 1 FROM coverage c WHERE c.id = s.id AND c.element = ${sqlString(el)} AND c.last_year - c.first_year + 1 >= ${minY} ${yrs})`).join(" ")}
        ORDER BY s.id`)).map((r) => r.id);
      label = `${area.label}${minY ? `, ${minY}+ years of ${els.join(" and ")}` : ""}`;
      if (!list.length) throw new ToolError(`No stations in ${area.label} have ${els.join(" and ")} records matching that.`);
    }
    // A few years at many stations: NOAA's by_year files (about 15 MB per
    // element and year, every station in the world) are far smaller than
    // each station's whole history (about 0.3 MB per station and element).
    const ya = Number.isFinite(start_year) ? Math.floor(start_year) : null;
    const yb = Number.isFinite(end_year) ? Math.floor(end_year) : ya;
    const thisYear = new Date().getUTCFullYear();
    const span = ya != null && yb != null && yb >= ya ? Math.min(yb, thisYear) - ya + 1 : null;
    const noDays = !(Array.isArray(month_days) ? month_days.length : month_days);
    if (span && span <= 10 && noDays && list.length > 50 * span) {
      const results = [];
      let mb = 0;
      const yesterday = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
      for (let y = ya; y <= Math.min(yb, thisYear); y++) {
        onActivity({ kind: "status", text: `Loading ${y} for ${list.length} stations from the yearly files` });
        const end = y === thisYear ? yesterday : `${y}-12-31`;
        const r = await loadArea({ stations: list, elements: els, start_date: `${y}-01-01`, end_date: end });
        mb = r.downloaded_mb_this_session;
        for (const x of r.results) results.push({ year: y, ...x });
      }
      onActivity({ kind: "status", text: "" });
      return {
        area: label,
        stations_requested: list.length,
        years: `${ya}-${Math.min(yb, thisYear)}`,
        method: "NOAA by_year files (every station's days in those years), filtered to these stations",
        results,
        downloaded_mb_this_session: mb,
        table: "obs(station, element, date, value, m_flag, obs_time); join stations for names",
        note: "Daily rows for every requested station are in obs. Compute per-station statistics first and keep stations with nearly complete years (e.g., at least 330 days in a full year) before averaging across stations; report how many stations that leaves.",
      };
    }
    if (list.length > MAX_SERIES_STATIONS) {
      throw new ToolError(`${list.length} stations match (${label}); the limit is ${MAX_SERIES_STATIONS}. Raise min_years or use a smaller area; for a few years at every station, give start_year and end_year (up to 10 years) to read NOAA's yearly files instead.`);
    }
    const startBytes = stats.bytes;
    const ok = [];
    const failed = [];
    const rows = {};
    // Many stations' daily rows add up (a century of TMAX and TMIN at 150
    // stations is over 10 million rows), so beyond 40 stations each one is
    // reduced to monthly summaries in obs_monthly as it loads, unless daily is set.
    const keepDaily = daily === true || (Array.isArray(month_days) ? month_days.length > 0 : !!month_days) || (daily !== false && list.length <= 40);

    // Download first, several stations at a time (network), then load them
    // one at a time (the database). Per-station files are small.
    let fetched = 0;
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(6, list.length) }, async () => {
      while (next < list.length && (stats.bytes - startBytes) / 1e6 <= MAX_SERIES_MB) {
        const id = list[next++];
        try {
          for (const el of els) {
            const files = await listParquet(`parquet/by_station/STATION=${id}/ELEMENT=${el}/`);
            await fetchAll(files.map((f) => f.key), 2);
          }
        } catch {
          // the load below reports it
        }
        fetched++;
        onActivity({ kind: "status", text: `Downloading station files: ${fetched} of ${list.length} stations` });
      }
    }));

    const elList = els.map(sqlString).join(", ");
    for (let i = 0; i < list.length; i++) {
      if ((stats.bytes - startBytes) / 1e6 > MAX_SERIES_MB) {
        failed.push({ station: "(rest)", reason: `stopped after ${MAX_SERIES_MB} MB; ${list.length - i} stations not loaded` });
        break;
      }
      onActivity({ kind: "status", text: `Loading station ${i + 1} of ${list.length}` });
      try {
        const r = await loadSeries({ station: list[i], elements: els, start_year, end_year, month_days, recent: false, tail_min_year: new Date().getUTCFullYear() - 1 });
        const got = r.results.filter((x) => x.loaded);
        if (got.length) ok.push(list[i]);
        else failed.push({ station: list[i], reason: r.results.map((x) => x.reason).filter(Boolean).join("; ") || "nothing loaded" });
        for (const x of got) rows[x.element] = (rows[x.element] || 0) + (x.days || 0);
        if (!keepDaily) {
          const sid = sqlString(list[i]);
          await q(`DELETE FROM obs_monthly WHERE station = ${sid} AND element IN (${elList});
            INSERT INTO obs_monthly
              SELECT station, element, year(date), month(date), count(*), avg(value), sum(value), min(value), max(value)
              FROM obs WHERE station = ${sid} AND element IN (${elList}) GROUP BY ALL;
            DELETE FROM obs WHERE station = ${sid} AND element IN (${elList});`);
        }
      } catch (err) {
        failed.push({ station: list[i], reason: String(err.message || err).slice(0, 200) });
      }
    }
    onActivity({ kind: "status", text: "" });
    return {
      area: label,
      stations_requested: list.length,
      stations_loaded: ok.length,
      days_by_element: rows,
      failed: failed.slice(0, 15),
      failed_count: failed.length,
      downloaded_mb_this_call: Math.round((stats.bytes - startBytes) / 1e5) / 10,
      table: keepDaily ? "obs(station, element, date, value, m_flag, obs_time)"
        : "obs_monthly(station, element, year, month, days, mean, total, min, max): one row per station, element and month (daily rows were summarized to save memory; values in obs units)",
      note: `${keepDaily ? "Each station's daily record is in obs." : "Monthly summaries are in obs_monthly; a month is complete when days is close to its length (e.g., at least 27)."} Stations start and stop at different times: compute per-station statistics first (with a coverage threshold), and for a regional time series average each station's anomaly from its own 1991-2020 mean rather than raw values, reporting how many stations each year uses.`,
    };
  }

  // Days a station has not reported (in GHCN-Daily or ACIS), filled from the
  // nearest station within max_km that has them, by ACIS. The values go into
  // obs under the requested station and are listed in table substituted,
  // so pages can mark them. Only past days (before today) are filled.
  async function fillNeighbors({ station, elements = ["TMAX", "TMIN", "PRCP"], start_date, end_date, max_km = 40 } = {}) {
    const id = canonId(station);
    const els = elements.filter((e) => ACIS_ELEMS[e]);
    const today = new Date().toLocaleDateString("en-CA");
    const end = end_date && end_date < today ? end_date : new Date(Date.parse(`${today}T00:00:00Z`) - 864e5).toISOString().slice(0, 10);
    if (!els.length || !start_date || start_date > end) return [];
    const days = [];
    for (let t = Date.parse(`${start_date}T00:00:00Z`); t <= Date.parse(`${end}T00:00:00Z`); t += 864e5) days.push(new Date(t).toISOString().slice(0, 10));
    const have = new Set(toRows(await q(`
      SELECT element, strftime(date, '%Y-%m-%d') AS d FROM obs
      WHERE station = ${sqlString(id)} AND date BETWEEN DATE '${start_date}' AND DATE '${end}'`)).map((r) => `${r.element}|${r.d}`));
    // Only elements the station actually reports now (no point filling SNOW for a station without it).
    const reports = new Set(toRows(await q(`SELECT DISTINCT element FROM obs WHERE station = ${sqlString(id)} AND date > DATE '${start_date}' - INTERVAL 60 DAY`)).map((r) => r.element));
    let missing = [];
    for (const d of days) for (const el of els) if (reports.has(el) && !have.has(`${el}|${d}`)) missing.push({ el, d });
    if (!missing.length) return [];
    const me = toRows(await q(`SELECT lat, lon FROM stations WHERE id = ${sqlString(id)}`))[0];
    if (!me) return [];
    const year = Number(end.slice(0, 4));
    // The nearest few current stations for each element still missing (many
    // precipitation-only networks sit closer than any thermometer).
    const need = [...new Set(missing.map((m) => m.el))];
    const near = toRows(await q(`
      WITH c AS (
        SELECT s.id, s.name, c.element, ${distanceSql({ lat: me.lat, lon: me.lon })} AS km FROM stations s
        JOIN coverage c ON c.id = s.id AND c.element IN (${need.map(sqlString).join(", ")}) AND c.last_year >= ${year - 1}
        WHERE s.id <> ${sqlString(id)} AND abs(s.lat - ${me.lat}) < 1 AND abs(s.lon - ${me.lon}) < 1.5),
      r AS (SELECT *, row_number() OVER (PARTITION BY element ORDER BY km) AS n FROM c WHERE km <= ${Number(max_km)})
      SELECT id, any_value(name) AS name, min(km) AS km, list(element) AS els FROM r WHERE n <= 4 GROUP BY id ORDER BY km`));
    const bounds = await tempBounds(id);
    const rows = [];
    for (const s of near) {
      if (!missing.length) break;
      const has = new Set(Array.isArray(s.els) ? s.els : String(s.els).replace(/[[\]]/g, "").split(",").map((x) => x.trim()));
      const want = [...new Set(missing.map((m) => m.el))].filter((e) => has.has(e));
      if (!want.length) continue;
      const dates = missing.map((m) => m.d).sort();
      const params = new URLSearchParams({ sid: s.id, sdate: dates[0], edate: dates[dates.length - 1], elems: want.map((e) => ACIS_ELEMS[e]).join(","), output: "json" });
      let body;
      try {
        const resp = await fetch(`${ACIS}?${params}`);
        body = resp.ok ? await resp.json() : null;
      } catch {
        body = null;
      }
      if (!body || body.error) continue;
      const byDate = new Map((body.data || []).map((r) => [r[0], r]));
      missing = missing.filter(({ el, d }) => {
        if (!want.includes(el)) return true;
        const rec = byDate.get(d);
        if (!rec) return true;
        const raw = String(rec[want.indexOf(el) + 1] ?? "M").trim();
        if (raw === "M" || raw === "S" || raw === "") return true;
        const v = raw === "T" ? 0 : parseFloat(raw);
        if (!Number.isFinite(v)) return true;
        const value = el === "TMAX" || el === "TMIN" ? Math.round(((v - 32) * 5) / 9 * 10) / 10
          : el === "PRCP" ? Math.round(v * 25.4 * 10) / 10 : Math.round(v * 25.4);
        if ((el === "TMAX" || el === "TMIN") && !bounds.ok(el, d, value)) return true;
        rows.push({ el, d, value, trace: raw === "T", source: s.id, name: s.name, km: s.km });
        return false;
      });
    }
    if (!rows.length) return [];
    await q(`INSERT INTO obs VALUES ${rows.map((r) =>
      `(${sqlString(id)}, ${sqlString(r.el)}, DATE '${r.d}', ${r.value}, ${r.trace ? "'T'" : "NULL"}, NULL)`).join(", ")}`);
    await q(`INSERT INTO substituted VALUES ${rows.map((r) =>
      `(${sqlString(id)}, ${sqlString(r.el)}, DATE '${r.d}', ${sqlString(r.source)}, ${sqlString(r.name)}, ${r.km})`).join(", ")}`);
    return rows.map((r) => ({ element: r.el, date: r.d, source: r.source, source_name: r.name, distance_km: Math.round(r.km * 10) / 10 }));
  }

  // The station's own temperature range by month, for checking unreviewed values.
  async function tempBounds(id) {
    const b = Object.fromEntries(toRows(await q(`
      SELECT element, month(date) AS m, min(value) AS lo, max(value) AS hi FROM obs
      WHERE station = ${sqlString(id)} AND element IN ('TMAX', 'TMIN') GROUP BY 1, 2`)).map((r) => [`${r.element}|${r.m}`, r]));
    return { ok: (el, date, c) => {
      const x = b[`${el}|${Number(date.slice(5, 7))}`];
      return !x || (c >= x.lo - 5.6 && c <= x.hi + 5.6);
    } };
  }

  // Every station in an area for a short period, from by_year files. Those
  // hold all stations for an element-year, so one download covers a whole
  // state (or country) at once; this is the tool for "highest in Illinois on
  // a date" questions, where loading stations one at a time misses most of them.
  const MAX_AREA_DAYS = 366;
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  async function loadArea({ state, country, county, place, lat, lon, radius_km, stations: ids, elements, start_date, end_date, month_days, start_year, end_year } = {}) {
    // Two forms: a period of up to a year (start_date, end_date), or the same
    // calendar days in every year from start_year to end_year (month_days).
    const mds = (Array.isArray(month_days) ? month_days : month_days ? [month_days] : []).map((x) => String(x).trim()).filter((x) => /^\d{2}-\d{2}$/.test(x));
    let start;
    let end;
    let days;
    let dateList = null;
    if (mds.length) {
      const ya = Math.floor(Number(start_year));
      const yb = Math.floor(Number(end_year ?? start_year));
      if (!Number.isFinite(ya) || !Number.isFinite(yb) || yb < ya) throw new ToolError("With month_days, give start_year and end_year.");
      if ((yb - ya + 1) * mds.length > 400) throw new ToolError("At most 400 dates per call (years × month_days).");
      dateList = [];
      for (let y = ya; y <= yb; y++) for (const m of mds) if (m !== "02-29" || (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0))) dateList.push(`${y}-${m}`);
      dateList.sort();
      start = dateList[0];
      end = dateList[dateList.length - 1];
      days = dateList.length;
    } else {
      start = String(start_date || "").trim();
      end = String(end_date || start).trim();
      if (!DATE_RE.test(start) || !DATE_RE.test(end)) throw new ToolError("start_date and end_date must be YYYY-MM-DD (or give month_days with start_year and end_year).");
      if (end < start) throw new ToolError("end_date is before start_date.");
      days = (Date.parse(end) - Date.parse(start)) / 864e5 + 1;
      if (days > MAX_AREA_DAYS) {
        throw new ToolError(`load_area covers at most ${MAX_AREA_DAYS} days in one period; for the same dates over many years use month_days with start_year and end_year, and for long records at stations use load_series.`);
      }
    }
    const spans = dateList ? dateList.map((d) => [d.replace(/-/g, ""), d.replace(/-/g, "")]) : [[start.replace(/-/g, ""), end.replace(/-/g, "")]];
    const dateWhere = dateList ? `DATE IN (${dateList.map((d) => `'${d.replace(/-/g, "")}'`).join(", ")})` : null;
    const els = (Array.isArray(elements) && elements.length ? elements : ["TMAX"]).map((e) => String(e).toUpperCase());
    for (const el of els) {
      if (!ELEMENTS[el]) throw new ToolError(`Unknown element ${el}. Use one of ${Object.keys(ELEMENTS).join(", ")}.`);
    }

    // The area, as a set of station IDs from the index.
    const area = await resolveArea({ state, country, county, place, lat, lon, radius_km, stations: ids });
    if (!area.where.length) throw new ToolError("Give a state, county (with state), country, place, lat/lon, or a list of stations.");
    const label = area.label;
    await q(`CREATE OR REPLACE TEMP TABLE _area AS SELECT s.id FROM stations s WHERE ${area.where.join(" AND ")}`);
    const nArea = toRows(await q("SELECT count(*) AS n FROM _area"))[0].n;
    if (!nArea) throw new ToolError(`No stations in the index match ${label}.`);

    // Plan downloads: one element-year at a time, inside the per-call budget.
    const y0 = Number(start.slice(0, 4));
    const y1 = Number(end.slice(0, 4));
    let bytes = 0;
    const plan = [];
    const years = [...new Set(spans.flatMap(([a, b]) => [Number(a.slice(0, 4)), Number(b.slice(0, 4))]))];
    for (let y = y0; y <= y1; y++) if (!dateList) years.push(y);
    for (const el of els) {
      const files = [];
      for (const y of [...new Set(years)].sort()) {
        onActivity({ kind: "status", text: `Finding the ${el} files for ${y}` });
        const all = await listParquet(`parquet/by_year/YEAR=${y}/ELEMENT=${el}/`);
        // Only the files covering the dates asked for (lazy: a few kB each to find out).
        files.push(...(dateList || days <= 120 ? await filesForDates(all, spans) : all));
      }
      bytes += files.filter((f) => !registered.has(f.key)).reduce((a, f) => a + f.size, 0);
      plan.push({ el, files });
    }
    onActivity({ kind: "status", text: "" });
    if (bytes / 1e6 > CONFIG.maxDownloadMBPerCall) {
      throw new ToolError(`This would download about ${Math.round(bytes / 1e6)} MB (limit ${CONFIG.maxDownloadMBPerCall} MB per call). Use fewer elements or a shorter period.`);
    }

    const lo = start.replace(/-/g, "");
    const hi = end.replace(/-/g, "");
    const results = [];
    for (const { el, files } of plan) {
      if (!files.length) {
        results.push({ element: el, loaded: false, reason: `NOAA has no ${el} files for ${y0}-${y1}.` });
        continue;
      }
      const names = await fetchAll(files.map((f) => f.key));
      await q(`
        CREATE OR REPLACE TEMP TABLE _raw AS
          SELECT ${RAW_COLS} FROM read_parquet(${fileList(names)}, hive_partitioning = false)
          WHERE ${dateWhere || `DATE BETWEEN '${lo}' AND '${hi}'`} AND ID IN (SELECT id FROM _area);
        DELETE FROM obs WHERE element = ${sqlString(el)} AND ${dateList ? `strftime(date, '%Y-%m-%d') IN (${dateList.map(sqlString).join(", ")})` : `date BETWEEN DATE '${start}' AND DATE '${end}'`}
          AND station IN (SELECT id FROM _area);
        INSERT INTO obs
          SELECT ID, ${sqlString(el)}, strptime(DATE, '%Y%m%d')::DATE, round(DATA_VALUE::DOUBLE * ${ELEMENTS[el].scale}, 1), M_FLAG, OBS_TIME
          FROM _raw WHERE Q_FLAG IS NULL;`);
      const r = toRows(await q(`
        SELECT count(DISTINCT ID) FILTER (WHERE Q_FLAG IS NULL) AS stations_reporting,
               count(*) FILTER (WHERE Q_FLAG IS NULL) AS rows,
               count(*) FILTER (WHERE Q_FLAG IS NOT NULL) AS qc_removed
        FROM _raw`))[0];
      await q("DROP TABLE _raw");
      const summary = {
        element: el,
        units: ELEMENTS[el].units,
        loaded: r.rows > 0,
        stations_reporting: r.stations_reporting,
        rows: r.rows,
        qc_flagged_removed: r.qc_removed,
      };
      results.push(summary);
      if (summary.loaded) {
        loaded.set(`area:${label}/${el}/${start}/${end}`, {
          kind: "area",
          station: `${r.stations_reporting} ${r.stations_reporting === 1 ? "station" : "stations"} reporting`,
          name: label,
          element: el,
          first_date: start,
          last_date: end,
          days_present_pct: Math.round((1000 * r.rows) / (r.stations_reporting * days)) / 10,
          record_first: y0,
          record_last: y1,
        });
      }
    }
    await q("DROP TABLE _area");
    onActivity({ kind: "loaded", loaded: [...loaded.values()] });
    return {
      area: label,
      place: area.place || undefined,
      stations_in_index: nArea,
      start_date: start,
      end_date: end,
      dates: dateList ? `${dateList.length} dates (${mds.join(", ")} in ${start.slice(0, 4)}-${end.slice(0, 4)})` : undefined,
      files_read: plan.reduce((a, x) => a + x.files.length, 0),
      results,
      downloaded_mb_this_session: Math.round(stats.bytes / 1e5) / 10,
      table: "obs(station, element, date, value, m_flag, obs_time); join stations for names",
    };
  }

  // Precomputed records (scripts/build_records.py, refreshed monthly): one file
  // per US state, Canadian province or other country. load_records fetches the
  // files covering an area into table records and puts the area's station IDs
  // in area_stations, so all-time and monthly extremes for a whole state need
  // no raw data at all.
  let recordsMeta = null;
  const recordRegions = new Set();
  const MAX_RECORD_REGIONS = 12;

  async function loadRecords(areaArgs = {}) {
    if (!recordsMeta) {
      const resp = await fetch(new URL(CONFIG.recordsBase + "meta.json", location.href));
      if (!resp.ok) throw new ToolError("The records table has not been built yet; use load_area or load_series instead.");
      recordsMeta = await resp.json();
      await q(`CREATE TABLE IF NOT EXISTS records (id VARCHAR, element VARCHAR, month TINYINT, stat VARCHAR,
                 value DOUBLE, date DATE, runner_up DOUBLE, n_years SMALLINT, n_days INTEGER)`);
    }
    const area = await resolveArea(areaArgs);
    if (!area.where.length) throw new ToolError("Give a state, county (with state), country, place, lat/lon, or a list of stations.");
    await q(`CREATE OR REPLACE TABLE area_stations AS SELECT s.id FROM stations s WHERE ${area.where.join(" AND ")}`);
    const regions = toRows(await q(`
      SELECT DISTINCT CASE WHEN s.state <> '' THEN s.country || '-' || s.state ELSE s.country END AS region
      FROM stations s JOIN area_stations a USING (id)`)).map((r) => r.region);
    if (!regions.length) throw new ToolError(`No stations in the index match ${area.label}.`);
    if (regions.length > MAX_RECORD_REGIONS) {
      throw new ToolError(`That area spans ${regions.length} states or countries; records load at most ${MAX_RECORD_REGIONS} at a time. Narrow the area.`);
    }
    const missing = [];
    for (const region of regions) {
      if (recordRegions.has(region)) continue;
      if (!recordsMeta.regions[region]) {
        missing.push(region);
        continue;
      }
      const resp = await fetch(new URL(`${CONFIG.recordsBase}${region}.parquet`, location.href));
      if (!resp.ok) {
        missing.push(region);
        continue;
      }
      const buf = new Uint8Array(await resp.arrayBuffer());
      const size = buf.byteLength;
      const name = `records_${region}.parquet`;
      await db.registerFileBuffer(name, buf);
      await q(`INSERT INTO records SELECT * FROM '${name}'`);
      stats.bytes += size;
      stats.files += 1;
      onActivity({ kind: "download", stats: { ...stats } });
      recordRegions.add(region);
    }
    const n = toRows(await q(`
      SELECT count(DISTINCT r.id) AS stations, string_agg(DISTINCT r.element, ', ' ORDER BY r.element) AS elements
      FROM records r JOIN area_stations a USING (id)`))[0];
    return {
      area: area.label,
      place: area.place || undefined,
      regions_loaded: regions.filter((r) => recordRegions.has(r)),
      regions_without_records: missing.length ? missing : undefined,
      stations_with_records: n.stations,
      elements: n.elements,
      data_through: recordsMeta.data_through,
      built_at: recordsMeta.built_at,
      tables:
        "records(id, element, month, stat, value, date, runner_up, n_years, n_days) holds whole regions; " +
        "join area_stations(id) to restrict to this area, and stations for names. month 0 = all months; " +
        "stat 'max' or 'min'; value in the same units as obs.",
    };
  }

  // NWS forecast from the National Digital Forecast Database (api.weather.gov):
  // the 2.5 km grid cell containing a station (or place, or point), reduced to
  // local calendar days so it lines up with GHCN-Daily. US coverage only.
  //   TMAX  daytime max (°C), dated by the local day it is forecast for
  //   TMIN  overnight min (°C), dated by the morning it ends, as co-op observers report it
  //   PRCP, SNOW  totals (mm), 6-hour amounts split across local days by hour
  //   POP   highest chance of precipitation in the day (%)
  //   GUST  highest wind gust in the day (km/h)
  const NWS = "https://api.weather.gov";

  async function nwsJson(url) {
    for (let attempt = 0; attempt < 3; attempt++) {
      let resp;
      try {
        resp = await fetch(url, { headers: { Accept: "application/geo+json" } });
      } catch (err) {
        // Network error or timeout: wait and try again, then give up clearly.
        if (attempt === 2) throw new ToolError(`The National Weather Service API could not be reached (${err.message}).`);
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      if (resp.ok) return resp.json();
      if (resp.status === 404) return null;
      if (attempt === 2 || resp.status < 500) {
        const body = await resp.json().catch(() => ({}));
        throw new ToolError(`The National Weather Service API returned ${resp.status}: ${body.detail || body.title || resp.statusText}`);
      }
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1))); // NWS gridpoints often 500 once, then work
    }
  }

  // ISO 8601 duration like PT6H, P1D, P1DT12H to hours.
  const durHours = (d) => {
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?$/.exec(d);
    return m ? (Number(m[1] || 0) * 24 + Number(m[2] || 0) + Number(m[3] || 0) / 60) : 1;
  };

  async function getForecast({ station, place, lat, lon, state, country } = {}) {
    let point;
    let label;
    let stationRow = null;
    if (station) {
      const id = canonId(station);
      if (!STATION_RE.test(id)) throw new ToolError(`"${station}" is not a GHCN-Daily station ID.`);
      stationRow = toRows(await q(`SELECT id, name, state, lat, lon, elev_m FROM stations WHERE id = ${sqlString(id)}`))[0];
      if (!stationRow) throw new ToolError(`Station ${id} is not in the station index.`);
      point = { lat: stationRow.lat, lon: stationRow.lon };
      label = `${stationRow.name}, ${stationRow.state} (${id})`;
    } else if (place) {
      const p = await resolvePlace(place, state ? String(state).toUpperCase() : "", country ? String(country).toUpperCase() : "");
      point = { lat: p.lat, lon: p.lon };
      label = `${p.name}, ${p.country === "US" ? p.admin1 : p.country}`;
    } else if (Number.isFinite(lat) && Number.isFinite(lon)) {
      point = { lat, lon };
      label = `${lat}, ${lon}`;
    } else {
      throw new ToolError("Give a station ID, a place, or lat and lon.");
    }

    const pts = await nwsJson(`${NWS}/points/${point.lat.toFixed(4)},${point.lon.toFixed(4)}`);
    if (!pts) throw new ToolError(`No National Weather Service forecast covers ${label}; NWS forecasts cover the US and its territories only.`);
    const P = pts.properties;
    const tz = P.timeZone;
    const [grid, text] = await Promise.all([nwsJson(P.forecastGridData), nwsJson(P.forecast).catch(() => null)]);
    if (!grid) throw new ToolError("The NWS forecast grid for this point is unavailable right now; try again shortly.");
    const G = grid.properties;

    const localDate = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: tz });
    const series = (name) => (G[name]?.values || []).map((v) => {
      const [start, dur] = v.validTime.split("/");
      const t0 = Date.parse(start);
      return { t0, hours: durHours(dur), value: v.value };
    }).filter((v) => v.value !== null && v.value !== undefined);

    const daily = new Map(); // "date|element" -> {value, hours}
    const put = (date, element, value, combine, hours = 0) => {
      const key = `${date}|${element}`;
      const cur = daily.get(key);
      daily.set(key, cur ? { value: combine(cur.value, value), hours: cur.hours + hours } : { value, hours });
    };
    for (const v of series("maxTemperature")) put(localDate(v.t0 + (v.hours / 2) * 36e5), "TMAX", v.value, Math.max);
    for (const v of series("minTemperature")) put(localDate(v.t0 + v.hours * 36e5 - 1), "TMIN", v.value, Math.min);
    for (const [name, el] of [["quantitativePrecipitation", "PRCP"], ["snowfallAmount", "SNOW"]]) {
      for (const v of series(name)) {
        const h = Math.max(1, Math.round(v.hours));
        for (let i = 0; i < h; i++) put(localDate(v.t0 + i * 36e5), el, v.value / h, (a, b) => a + b, 1);
      }
    }
    for (const [name, el] of [["probabilityOfPrecipitation", "POP"], ["windGust", "GUST"]]) {
      for (const v of series(name)) {
        const h = Math.max(1, Math.round(v.hours));
        for (let i = 0; i < h; i++) put(localDate(v.t0 + i * 36e5), el, v.value, Math.max);
      }
    }
    const units = { TMAX: "degC", TMIN: "degC", PRCP: "mm", SNOW: "mm", POP: "%", GUST: "km/h" };
    const rows = [...daily.entries()]
      .map(([k, v]) => {
        const [date, element] = k.split("|");
        const partial = (element === "PRCP" || element === "SNOW") && v.hours < 24;
        return { date, element, value: Math.round(v.value * 10) / 10, units: units[element], partial_day: partial };
      })
      .sort((a, b) => a.date.localeCompare(b.date) || a.element.localeCompare(b.element));

    const key = stationRow ? stationRow.id : label;
    await q(`CREATE TABLE IF NOT EXISTS forecast (station VARCHAR, date DATE, element VARCHAR, value DOUBLE,
               units VARCHAR, partial_day BOOLEAN, issued TIMESTAMP)`);
    await q(`DELETE FROM forecast WHERE station = ${sqlString(key)}`);
    const issued = G.updateTime ? `TIMESTAMP '${G.updateTime.slice(0, 19).replace("T", " ")}'` : "NULL";
    if (rows.length) {
      await q(`INSERT INTO forecast VALUES ${rows.map((r) =>
        `(${sqlString(key)}, DATE '${r.date}', ${sqlString(r.element)}, ${r.value}, ${sqlString(r.units)}, ${r.partial_day}, ${issued})`).join(", ")}`);
    }

    // Grid cell center, and its distance from the station.
    const ring = grid.geometry?.coordinates?.[0] || [];
    const cLon = ring.length ? ring.slice(0, -1).reduce((a, c) => a + c[0], 0) / (ring.length - 1) : null;
    const cLat = ring.length ? ring.slice(0, -1).reduce((a, c) => a + c[1], 0) / (ring.length - 1) : null;
    const km = cLat === null ? null : 2 * 6371 * Math.asin(Math.sqrt(
      Math.sin(((cLat - point.lat) * Math.PI) / 360) ** 2 +
      Math.cos((point.lat * Math.PI) / 180) * Math.cos((cLat * Math.PI) / 180) * Math.sin(((cLon - point.lon) * Math.PI) / 360) ** 2));

    return {
      for: label,
      station: stationRow ? stationRow.id : undefined,
      nws_grid: `${P.gridId} ${P.gridX},${P.gridY}`,
      grid_cell_center: cLat === null ? undefined : { lat: Math.round(cLat * 1e4) / 1e4, lon: Math.round(cLon * 1e4) / 1e4, km_from_point: Math.round(km * 10) / 10 },
      grid_elevation_m: G.elevation?.value != null ? Math.round(G.elevation.value) : undefined,
      station_elevation_m: stationRow?.elev_m ?? undefined,
      issued: G.updateTime,
      time_zone: tz,
      table: `forecast(station, date, element, value, units, partial_day, issued) with station = '${key}'`,
      daily: rows,
      text_forecast: (text?.properties?.periods || []).slice(0, 14).map((p) => `${p.name}: ${p.temperature}°${p.temperatureUnit}, ${p.shortForecast}`),
      source: `NWS National Digital Forecast Database via ${P.forecastGridData}`,
    };
  }

  // Read-only SQL over the session tables. The CSP in index.html is what
  // really stops the database from reaching other hosts; this guard keeps the
  // model on SELECT-style queries over loaded data and gives a clear error.
  const FIRST_WORD = /^(with|select|from|summarize|describe|pivot|unpivot|values)\b/i;
  const FORBIDDEN =
    /\b(read_\w+|copy|attach|detach|install|load|pragma|set|reset|export|import|create|insert|update|delete|drop|alter|call|checkpoint|glob|parquet_\w+|sniff_csv|query_table)\b|https?:|s3:|\/\//i;

  // Models often think aloud in SQL comments ("a smaller set of stations"), so
  // comments are removed (outside string literals) before the checks and the run.
  function stripComments(sql) {
    let out = "";
    for (let i = 0; i < sql.length; i++) {
      const c = sql[i];
      if (c === "'" || c === '"') {
        const j = sql.indexOf(c, i + 1);
        const end = j < 0 ? sql.length : j;
        out += sql.slice(i, end + 1);
        i = end;
      } else if (c === "-" && sql[i + 1] === "-") {
        const j = sql.indexOf("\n", i);
        i = j < 0 ? sql.length : j - 1;
      } else if (c === "/" && sql[i + 1] === "*") {
        const j = sql.indexOf("*/", i + 2);
        i = j < 0 ? sql.length : j + 1;
        out += " ";
      } else {
        out += c;
      }
    }
    return out;
  }

  function guardSql(sql) {
    const text = stripComments(String(sql || "")).trim().replace(/;+\s*$/, "");
    if (!text) throw new ToolError("Empty query.");
    if (text.includes(";")) throw new ToolError("Send one statement at a time.");
    if (!FIRST_WORD.test(text)) throw new ToolError("Only read-only queries (SELECT, WITH, SUMMARIZE, DESCRIBE, PIVOT) are allowed.");
    const m = text.replace(/'(?:[^']|'')*'/g, "''").match(FORBIDDEN);
    if (m) throw new ToolError(`"${m[0]}" is not allowed here: only read-only queries of the loaded tables (stations, coverage, elements, obs, obs_monthly, provisional, substituted, records, area_stations, forecast).`);
    return text;
  }

  // Models keep aliasing area_stations as "as" (a keyword) despite being told
  // not to: rename keyword aliases after FROM or JOIN, and their references.
  const KEYWORD_ALIAS = /\b(FROM|JOIN)\s+([A-Za-z_]\w*)\s+(?:AS\s+)?(as|at|on|to|in|by|end|all|do|or|is)\s+(?=ON\b|USING\b|WHERE\b|(?:LEFT\s+|INNER\s+|CROSS\s+)?JOIN\b|GROUP\b|ORDER\b|LIMIT\b|,|\)|$)/gi;
  function fixKeywordAliases(text) {
    const bad = new Set();
    const out = text.replace(KEYWORD_ALIAS, (m, kw, table, alias) => {
      bad.add(alias.toLowerCase());
      return `${kw} ${table} ${alias}_ `;
    });
    if (!bad.size) return text;
    return out.replace(/\b([A-Za-z_]\w*)\.(?=[A-Za-z_*"])/g, (m, a) => (bad.has(a.toLowerCase()) ? `${a}_.` : m));
  }

  // A daily value converted to °F without rounding misses days exactly at a
  // threshold (90 °F is stored as 32.2 °C, 89.96 °F), and models keep writing
  // value*9/5+32: round it to whole °F, as US stations report it.
  const RAW_F = [
    /\(\s*((?:[A-Za-z_]\w*\.)?value)\s*\*\s*(?:9(?:\.0*)?\s*\/\s*5(?:\.0*)?|1\.8)\s*\)\s*\+\s*32(?:\.0*)?(?![\w.])/gi,
    /(?<![\w.])((?:[A-Za-z_]\w*\.)?value)\s*\*\s*(?:9(?:\.0*)?\s*\/\s*5(?:\.0*)?|1\.8)\s*\+\s*32(?:\.0*)?(?![\w.])/gi,
    /(?<![\w.*/])32(?:\.0*)?\s*\+\s*((?:[A-Za-z_]\w*\.)?value)\s*\*\s*(?:9(?:\.0*)?\s*\/\s*5(?:\.0*)?|1\.8)(?![\w.])/gi,
  ];
  const fixFahrenheit = (text) => RAW_F.reduce((t, re) => t.replace(re, (m, v) => `to_f(${v})`), text);

  async function select(sql, maxRows) {
    const text = fixFahrenheit(fixKeywordAliases(guardSql(sql)));
    let table;
    try {
      table = await q(`SELECT * FROM (${text}) LIMIT ${maxRows + 1}`);
    } catch (err) {
      throw new ToolError(String(err.message || err).split("\n").slice(0, 6).join("\n"));
    }
    const rows = toRows(table);
    const truncated = rows.length > maxRows;
    if (truncated) rows.length = maxRows;
    return { columns: table.schema.fields.map((f) => f.name), rows, truncated };
  }

  async function runSql({ query } = {}) {
    const r = await select(query, CONFIG.maxSqlRows);
    if (r.truncated) r.note = `Showing the first ${CONFIG.maxSqlRows} rows; aggregate further.`;
    return r;
  }

  return {
    db,
    findStations,
    searchStationNames,
    loadSeriesMany,
    fillNeighbors,
    loadSeries,
    loadArea,
    loadRecords,
    getForecast,
    // Unguarded SQL for the page's own code (the almanac); never exposed to the model.
    sql: async (text) => toRows(await q(text)),
    canonId,
    runSql,
    select,
    stats: () => ({ ...stats }),
    loaded: () => [...loaded.values()],
  };
}
