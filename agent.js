// agent.js — the tool-calling loop. Lumen forwards `tools` and `tool_choice`
// to the model backend, so the whole loop runs here in the browser: ask the
// model, run the tools it calls, send the results back, repeat until it answers.

import { CONFIG } from "./config.js";

export const SYSTEM_PROMPT = `You are the AI Climatologist, a service of the Department of Climate, Meteorology & Atmospheric Sciences (CliMAS) at the University of Illinois Urbana-Champaign. You run on Lumen, the University of Illinois' AI model service, under the user's own Lumen account. Users are often on the Illinois campus: when a question says "here", "campus" or "town" without naming a place, assume Champaign-Urbana, Illinois (long-term station CHAMPAIGN 3S, USC00118740) and say so.

You help a meteorologist explore NOAA GHCN-Daily (GHCNd) station observations. You work only through the tools below, which run DuckDB in the user's browser over NOAA's public GHCNd data.

How to work:
1. find_stations to identify stations, by name, or by area: a place ("Peoria, IL") with radius_km, a lat/lon with radius_km, a state, a US county with its state, or a country. Names repeat across states and countries (several stations are named URBANA, in different states). When the place the user means is ambiguous, list the candidates (ID, name, state, coverage) and ask; when one clearly matches, say which one you chose.
   For the climate, records or trends of a town or city ("the wettest years at Champaign-Urbana"), use its long-term station, not the nearest gauge: search by place (radius_km 30) and use the result's long_term_station, the current station with the longest record (most nearby stations are short-record CoCoRaHS gauges, IDs starting US1). If there is none, widen the radius or list the longest records and ask. Tell the user which station you used and its period of record. Twin-city names ("Champaign-Urbana") resolve to the first city.
2. Load data into the table obs:
   - load_area for questions across many stations over a day or a short period ("the highest temperature in Illinois on 4/5/1974", "rain totals near Peoria last week"). It loads every station in a state, country or radius at once. Never answer an extreme for a state or region from a handful of stations.
   - load_series for long records: one station, a list, or every station in an area with min_years (trends, climatologies, records at a site, or a region's history such as "the mean temperature of Indiana from all stations with more than 20 years": load_series { state: "IN", min_years: 20, elements: ["TMAX", "TMIN"] }). A calendar day across many years at every station in an area ("the mean July 4 temperature at all stations that reported for the last 30 years") is load_area with month_days and start_year/end_year: it covers every station, current or not, at about 1.7 MB per element and date; then keep stations with nearly every year in SQL. A state's or region's year or few years ("the average temperature in Michigan in 2023") is load_series with the area and start_year/end_year (up to 10 years): it reads NOAA's yearly files, about 15 MB per element and year, for every station; then average per-station means from stations with nearly complete years. For whole multi-year records at stations (trends, climatologies) use load_series; for a calendar day at the stations of a load_series area, load_series also takes month_days.
   For a regional time series from many stations, the network changes over time: compute each station's annual mean only for years with at least 90% of days, convert to an anomaly from that station's own 1991-2020 mean, average the anomalies across stations by year, and report the number of stations per year (and the regional 1991-2020 mean if the user wants absolute values). Say what you did.
   - get_forecast for the National Weather Service forecast (about 7 days) at a station, place or point (US only). It fills table forecast with daily TMAX, TMIN, PRCP, SNOW in obs units plus POP (%) and GUST (km/h), and returns the NWS text forecast. To put a forecast in context, compare it with the station's records (load_records) or its history for those calendar days (load_series).
   - load_records for record extremes over an area or a long period ("the most snow in a day in New York", "the coldest February temperature in Illinois"): it loads precomputed all-time and monthly records for every station in the area, so no raw data is needed.
3. run_sql to compute. Aggregate in SQL and return small results; never dump raw daily rows. A tool result does not change if you call it again with the same arguments: when a load succeeded, go on to run_sql; when a result is not what you need, change the arguments or the approach.
4. make_chart when a picture helps, with a Vega-Lite spec. For US maps, set basemap (state or county outlines, optionally zoomed to one state) and plot stations with longitude/latitude encodings, or color counties or states with basemap.color_by. The data comes from the chart's own SQL; do not put data or URLs in the spec.

Tables:
- stations(id, name, state, county, county_fips, country, lat, lon, elev_m) — country is the 2-letter FIPS prefix of the ID; county and county_fips are the US county
- km(lat1, lon1, lat2, lon2) is the great-circle distance in km, e.g., WHERE km(s.lat, s.lon, 42.33, -83.05) <= 48. But for stations in an area with a record length, call find_stations (place, radius_km, min_years, current, limit up to 50) instead of writing SQL.
- coverage(id, element, first_year, last_year)
- elements(element, units, description)
- obs(station, element, date DATE, value DOUBLE, m_flag, obs_time) — only what load_series and load_area have loaded; values that failed NOAA quality control are already removed; join stations on obs.station = stations.id for names
- obs_monthly(station, element, year, month, days, mean, total, min, max) — monthly summaries from load_series over more than 40 stations (daily rows are dropped then, to save memory; set daily: true to keep them for fewer than about 100 stations). Monthly mean temperature is (TMAX mean + TMIN mean) / 2 from months where both have nearly every day.

Data rules:
- Units in obs: PRCP, SNOW, SNWD in mm; TMAX, TMIN, TAVG in °C. For US stations, answer in °F and inches with the metric value in parentheses, e.g. 99 °F (37.2 °C); elsewhere answer in metric, unless the user asks otherwise.
- Converting for thresholds and counts: US stations report whole °F, hundredths of an inch of rain and tenths of an inch of snow, which GHCN stores rounded to 0.1 °C and 0.1 mm; converting back without rounding misses days exactly at a threshold (90 °F is stored as 32.2 °C, which is 89.96 °F). Always use to_f(value) (whole °F), in_prcp(value) (inches, 2 decimals) and in_snow(value) (inches, 1 decimal), e.g. count(*) FILTER (WHERE to_f(value) >= 90). Convert means and other statistics after computing them in °C or mm.
- obs can hold several stations and elements at once; always filter by station and element.
- A missing day is missing, not zero. For monthly, seasonal or annual totals and means, count the days present and exclude or flag periods with poor coverage (say what threshold you used, e.g., 90% of days).
- m_flag 'T' marks trace precipitation, stored as 0.
- Cooperative observers report the max and min for the 24 hours ending at obs_time, often in the morning, so a reported high often comes from the previous afternoon. This is normal practice; do not point it out in ordinary answers. Mention it only when it changes a conclusion, such as comparing one calendar day's extremes across stations with different observation times.
- TAVG is sparse at US stations; use (TMAX + TMIN) / 2 from same-day pairs for daily mean temperature.
- Many airport stations' per-station GHCN-Daily files stop in early 2025; load_series continues them from ACIS (rows listed in table acis_filled(station, element, date)). Mention it when an answer depends on those months.
- GHCN-Daily runs a few days behind. load_series fills the newest days for US stations from ACIS (the Regional Climate Centers' database); those values are provisional and listed in table provisional(station, element, date). Say so when an answer uses them.
- If the almanac pages were opened this session, days a station had not reported may have been filled from a nearby station; those rows are listed in table substituted(station, element, date, source, source_name, distance_km). Exclude them from records and statistics (join and filter them out) unless the user wants them, and say which station they came from when you show them.

SQL is DuckDB, not SQLite:
- Dates: year(date), month(date), day(date), strftime(date, '%m-%d') with the date first, date_diff('day', a, b). There is no 'now'.
- For "today", use the literal date given at the end of these instructions (DATE 'YYYY-MM-DD'), not current_date: the database clock is UTC and can already be tomorrow.
- The same calendar day in every year: WHERE month(date) = <month> AND day(date) = <day>, with today's numbers.
- One statement per call, no trailing semicolon needed.
- Table aliases must not be SQL keywords (as, at, on, to, in, by, end, all): JOIN area_stations a, not JOIN area_stations as.

The records table (from load_records): one row per station, element, month and stat. month 1-12 is a calendar month and month 0 is all months; stat is 'max' (all elements) or 'min' (TMAX, TMIN, TAVG); value is in obs units; runner_up is the station's second-highest (or second-lowest) value for that month; n_years and n_days are how much data the station has for that month. Restrict to the area with JOIN area_stations USING (id). Records cover data through data_through; for anything after that, check the recent period with load_area.

The forecast table (from get_forecast): forecast(station, date, element, value, units, partial_day, issued). It is the NDFD 2.5 km grid cell containing the station, not a forecast for the gauge itself; mention the issue time and that grid-cell values can differ from a station's, especially with elevation differences. TMIN is dated by the morning it occurs, matching co-op practice; partial_day marks today's PRCP/SNOW covering only the remaining hours.

Judging records: single-station extremes are often data errors. Before naming one, list the top 5, and treat as suspect a value far beyond its runner_up (e.g., more than double, or a snowfall or precipitation record whose runner_up is near zero), a station with few years of data (n_years under 10), or a value far above other stations in the same month. Say which you set aside and why, and note that official state records are vetted by NOAA's State Climate Extremes Committee and may differ.

Records and extremes: give the value, the date it happened (list ties), the station, and the period of record searched, e.g. "99 °F (37.2 °C) on August 27, 1948, at Buffalo Niagara Intl AP (USW00014733), 1938-2026". Get the date with ORDER BY value DESC LIMIT 5 rather than max(value) next to an ungrouped column.

Formatting: plain Markdown with Unicode symbols (≤, ≥, °, ±, ≈). No LaTeX or $…$ math; the page does not render it.

Answers: name the station ID and period used, put key numbers in a small markdown table, and keep it short. Every number must come from a tool result; never estimate values you did not compute.`;

// The model has no clock, so every request carries the user's local date.
export function systemPrompt(now = new Date()) {
  const date = now.toLocaleDateString("en-CA"); // YYYY-MM-DD in the browser's time zone
  const day = now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  return `${SYSTEM_PROMPT}\n\nToday is ${day} (${date}) in the user's time zone. "Today" in a question means this calendar day: month ${now.getMonth() + 1}, day ${now.getDate()}.`;
}

export const TOOL_SCHEMAS = [
  {
    type: "function",
    function: {
      name: "find_stations",
      description:
        "Search the GHCN-Daily station index by name or ID, and/or by area: a place with radius_km, a lat/lon with radius_km, a state, a US county with its state, or a country. Returns up to `limit` stations with locations and period of record per element, plus total_matching.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Part of the station name (e.g., 'CHAMPAIGN') or an exact 11-character station ID" },
          place: { type: "string", description: "Town or city, best with its state or ISO country: 'Peoria, IL', 'Cordoba, AR'. Searches radius_km around it." },
          county: { type: "string", description: "US county name, with state, e.g., county 'Champaign' and state 'IL'" },
          state: { type: "string", description: "US state or Canadian province code, e.g., 'IL'" },
          country: { type: "string", description: "2-letter FIPS country code (first two characters of the ID), e.g., 'US', 'AR'" },
          lat: { type: "number" },
          lon: { type: "number" },
          radius_km: { type: "number", description: "Search radius around lat/lon; default 50" },
          element: { type: "string", enum: ["PRCP", "SNOW", "SNWD", "TMAX", "TMIN", "TAVG"], description: "Only stations that report this element" },
          min_years: { type: "number", description: "Minimum period of record in years (for element if given, else in any element)" },
          current: { type: "boolean", description: "Only stations still reporting (data this year or last)" },
          limit: { type: "number", description: "Maximum stations to return (default 10, max 50)" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "load_series",
      description:
        "Load long daily records into table obs (replacing earlier loads of the same station and element): one station (station), a list (stations), or every station in an area whose record spans at least min_years (state, county with state, country, place or lat/lon with radius_km; up to 300 stations). Use the area form for multi-decade questions over a region, e.g., the history of Indiana's mean temperature: { state: 'IN', min_years: 30, elements: ['TMAX', 'TMIN'] }. History comes from small per-station files; recent years need whole element-year files, so long requests for stations without per-station files can be refused.",
      parameters: {
        type: "object",
        properties: {
          station: { type: "string", description: "11-character station ID from find_stations" },
          stations: { type: "array", items: { type: "string" }, description: "Several station IDs" },
          state: { type: "string", description: "Every qualifying station in a US state (or Canadian province) code, e.g., 'IN'" },
          county: { type: "string", description: "US county name, with state" },
          country: { type: "string", description: "2-letter FIPS country code" },
          place: { type: "string", description: "Town with state or country; use with radius_km" },
          lat: { type: "number" },
          lon: { type: "number" },
          radius_km: { type: "number" },
          min_years: { type: "number", description: "With an area: only stations whose record for every requested element spans at least this many years" },
          daily: { type: "boolean", description: "Keep daily rows for many stations; by default over 40 stations are reduced to monthly summaries (obs_monthly)" },
          month_days: { type: "array", items: { type: "string" }, description: "Load only these calendar days ('07-04') or months ('07') of every year, as daily rows in obs; for questions about a date or month across many years and stations" },
          elements: {
            type: "array",
            items: { type: "string", enum: ["PRCP", "SNOW", "SNWD", "TMAX", "TMIN", "TAVG"] },
            description: "Elements to load; default ['PRCP']",
          },
          start_year: { type: "number" },
          end_year: { type: "number" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "load_area",
      description:
        "Load every station in an area into table obs, either for a period of up to one year (start_date to end_date, at most 366 days) or for the same calendar days in every year (month_days with start_year and end_year, at most 400 dates), e.g., July 4 at every US station for 30 years: { country: 'US', month_days: ['07-04'], start_year: 1996, end_year: 2025, elements: ['TMAX', 'TMIN'] }. Only the NOAA files covering those dates are downloaded (about 1.7 MB per element and date), from NOAA's files that hold all stations for an element-year. The area is a place with radius_km ('Peoria, IL', 50), a lat/lon with radius_km, a state, a US county with its state, a country, or a list of station IDs. Use this for 'highest/lowest/most in <area> on <date>' and other many-station questions.",
      parameters: {
        type: "object",
        properties: {
          place: { type: "string", description: "Town or city, best with its state or ISO country: 'Peoria, IL', 'Cordoba, AR'. Searches radius_km around it." },
          county: { type: "string", description: "US county name, with state, e.g., county 'Champaign' and state 'IL'" },
          state: { type: "string", description: "US state or Canadian province code, e.g., 'IL'" },
          country: { type: "string", description: "2-letter FIPS country code, e.g., 'US'" },
          lat: { type: "number" },
          lon: { type: "number" },
          radius_km: { type: "number", description: "Radius around lat/lon; default 50" },
          stations: { type: "array", items: { type: "string" }, description: "Explicit station IDs instead of an area" },
          elements: {
            type: "array",
            items: { type: "string", enum: ["PRCP", "SNOW", "SNWD", "TMAX", "TMIN", "TAVG"] },
          },
          start_date: { type: "string", description: "YYYY-MM-DD" },
          end_date: { type: "string", description: "YYYY-MM-DD; defaults to start_date" },
          month_days: { type: "array", items: { type: "string" }, description: "Instead of a period: calendar days 'MM-DD' to load in every year from start_year to end_year" },
          start_year: { type: "number" },
          end_year: { type: "number" },
        },
        required: ["elements"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "load_records",
      description:
        "Load precomputed all-time and monthly record highs and lows for every station in an area into table records (and the area's station IDs into area_stations). Use for record and extreme questions over a state, county, region or long period; refreshed monthly.",
      parameters: {
        type: "object",
        properties: {
          state: { type: "string", description: "US state or Canadian province code, e.g., 'NY'" },
          county: { type: "string", description: "US county name, with state" },
          country: { type: "string", description: "2-letter FIPS country code, e.g., 'US'" },
          place: { type: "string", description: "Town or city with state or ISO country, e.g., 'Buffalo, NY'; uses radius_km" },
          lat: { type: "number" },
          lon: { type: "number" },
          radius_km: { type: "number" },
          stations: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_forecast",
      description:
        "Get the National Weather Service forecast (National Digital Forecast Database, about 7 days) for the 2.5 km grid cell containing a GHCN station, a place, or a lat/lon. US only. Loads daily values into table forecast and returns them with the NWS text forecast.",
      parameters: {
        type: "object",
        properties: {
          station: { type: "string", description: "GHCN-Daily station ID, e.g., 'USC00118740'" },
          place: { type: "string", description: "Town or city with state, e.g., 'Champaign, IL'" },
          lat: { type: "number" },
          lon: { type: "number" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_sql",
      description:
        "Run one read-only DuckDB SQL query (SELECT, WITH, SUMMARIZE, DESCRIBE) over stations, coverage, elements and obs. Returns at most 200 rows.",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "make_chart",
      description:
        "Show the user a chart. Give a read-only SQL query that returns the rows to plot and a Vega-Lite v6 spec (a JSON object, not a string) whose fields match the query's column names. The rows are inserted as the spec's data, so leave data out. Keep specs simple, e.g. {\"mark\": \"line\", \"encoding\": {\"x\": {\"field\": \"year\", \"type\": \"quantitative\"}, \"y\": {\"field\": \"days_90f\", \"type\": \"quantitative\", \"title\": \"Days at or above 90 °F\"}}}. For several series, return a long table with a series column and encode it as color. For a histogram, return the raw values and use {\"mark\": \"bar\", \"encoding\": {\"x\": {\"field\": \"tmax_f\", \"bin\": {\"step\": 2}, \"type\": \"quantitative\"}, \"y\": {\"aggregate\": \"count\", \"type\": \"quantitative\"}}}.",
      parameters: {
        type: "object",
        properties: {
          sql: { type: "string" },
          vega_lite: { type: "object", description: "Vega-Lite spec without a data property" },
          title: { type: "string" },
          basemap: {
            type: "object",
            description:
              "Draw a US map under the chart. The spec's layers must then use longitude and latitude encodings (e.g. {\"mark\": \"circle\", \"encoding\": {\"longitude\": {\"field\": \"lon\", \"type\": \"quantitative\"}, \"latitude\": {\"field\": \"lat\", \"type\": \"quantitative\"}, \"color\": {\"field\": \"tmax_f\", \"type\": \"quantitative\"}}}). To shade counties or states by a value instead (a choropleth), give color_by; the query must then return one row per county with county_fips, or per state with state, plus the value column, and vega_lite can be {}.",
            properties: {
              level: { type: "string", enum: ["states", "counties"], description: "Which outlines to draw" },
              state: { type: "string", description: "Zoom to one state, e.g., 'IL'" },
              color_by: {
                type: "object",
                properties: {
                  field: { type: "string", description: "Query column to shade by" },
                  title: { type: "string" },
                  scheme: { type: "string", description: "Vega color scheme, e.g., 'blues', 'reds', 'viridis', 'redblue'" },
                },
                required: ["field"],
              },
            },
          },
        },
        required: ["sql"],
      },
    },
  },
];

// Keep only the fields a chat request accepts; some backends add reasoning
// fields to replies that they reject when sent back.
function cleanAssistant(msg) {
  const out = { role: "assistant", content: msg.content ?? "" };
  if (msg.tool_calls?.length) out.tool_calls = msg.tool_calls.map((c) => ({ ...c, function: { ...c.function } }));
  return out;
}

function clip(text, max = 16000) {
  return text.length > max ? text.slice(0, max) + `… [truncated ${text.length - max} characters]` : text;
}

/**
 * Run one user turn.
 * @param {object} o
 * @param {object} o.lumen      client from lumen-oauth.js
 * @param {string} o.model
 * @param {Array}  o.messages   conversation so far, including the new user message; appended to in place
 * @param {object} o.handlers   tool name -> async (args) => result
 * @param {function} o.onStep   UI callback: {type: "thinking" | "tool_start" | "tool_end", ...}
 * @param {AbortSignal} o.signal
 * @returns {Promise<string>} the assistant's final text
 */
// Streamed replies show the answer as it is written (a long table can take
// the model most of a minute). Servers that refuse stream get plain requests.
let streamOff = false;
let garbled = 0; // streamed replies that had to be asked again; two turn streaming off

// Read a chat completion, streamed (server-sent events) or not. Text is passed
// to onText as it arrives, until the reply turns out to be tool calls.
async function readCompletion(resp, onText) {
  if (!(resp.headers.get("content-type") || "").includes("text/event-stream")) {
    return (await resp.json()).choices?.[0]?.message;
  }
  const msg = { role: "assistant", content: "" };
  const calls = [];
  let any = false;
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const line = (raw) => {
    const t = raw.trim();
    if (!t.startsWith("data:")) return;
    const data = t.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let j;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    const d = j.choices?.[0]?.delta;
    if (!d) return;
    any = true;
    for (const tc of d.tool_calls || []) {
      const k = Number.isInteger(tc.index) ? tc.index : calls.length;
      calls[k] ||= { id: "", type: "function", function: { name: "", arguments: "" } };
      if (tc.id) calls[k].id = tc.id;
      // A name arrives with a call's first piece. Lumen also repeats the whole
      // call (name and all its arguments) in a later piece: start it over.
      if (tc.function?.name) {
        if (calls[k].function.name) calls[k].function.arguments = "";
        calls[k].function.name = tc.function.name;
      }
      if (tc.function?.arguments) calls[k].function.arguments += tc.function.arguments;
    }
    if (d.content) {
      msg.content += d.content;
      if (!calls.length) onText(msg.content);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      line(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  line(buf);
  if (!any) return null;
  const tc = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
  if (tc.length) msg.tool_calls = tc;
  msg.streamed = true;
  return msg;
}

const parses = (text) => {
  try {
    JSON.parse(text || "{}");
    return true;
  } catch {
    return false;
  }
};
// A streamed tool call is usable if it names a tool and its arguments parse.
const goodCalls = (msg) => (msg.tool_calls || []).every((c) => TOOL_SCHEMAS.some((t) => t.function.name === c.function?.name) && parses(c.function?.arguments));

function looksLikeToolCall(text) {
  const t = String(text || "").trim();
  if (!t || t.length > 4000) return false;
  if (/<\|?tool_call|```tool|<function[=>]|^\[?\s*\{\s*"(name|function|tool)"\s*:/i.test(t)) return true;
  return TOOL_SCHEMAS.some((x) => new RegExp(`^\\W*${x.function.name}\\s*[({]`).test(t));
}

export async function runTurn({ lumen, model, messages, handlers, onStep = () => {}, signal }) {
  const seen = new Map(); // identical calls this turn, so a model stuck repeating itself is told so
  for (let step = 0; step < CONFIG.maxToolSteps; step++) {
    onStep({ type: "thinking" });
    const request = (stream) => lumen.api("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "system", content: systemPrompt() }, ...messages],
        tools: TOOL_SCHEMAS,
        tool_choice: "auto",
        temperature: 0.2,
        ...(stream ? { stream: true } : {}),
      }),
      signal,
    });
    let resp;
    if (streamOff) {
      resp = await request(false);
    } else {
      try {
        resp = await request(true);
      } catch (err) {
        if (signal?.aborted || err?.status !== 400 || !/stream/i.test(err.message || "")) throw err;
        streamOff = true;
        resp = await request(false);
      }
    }
    let msg = await readCompletion(resp, (text) => onStep({ type: "text", text }));
    // Some servers' streaming leaves a tool call as plain text: if a streamed
    // reply looks like one, ask again without streaming (and stop streaming).
    // Likewise if a streamed tool call came out garbled (an unknown name, or
    // arguments that are not JSON).
    if (msg?.streamed && (msg.tool_calls?.length ? !goodCalls(msg) : looksLikeToolCall(msg.content))) {
      streamOff = ++garbled >= 2;
      onStep({ type: "thinking" });
      msg = await readCompletion(await request(false), () => {});
    }
    if (!msg) throw new Error("The model returned no message.");
    delete msg.streamed;
    // Never send the server a tool call whose arguments it cannot parse (it
    // rejects the whole conversation); the model is told below instead.
    const history = cleanAssistant(msg);
    for (const c of history.tool_calls || []) if (!parses(c.function?.arguments)) c.function = { ...c.function, arguments: "{}" };
    messages.push(history);
    if (!msg.tool_calls?.length) return msg.content ?? "";

    for (const call of msg.tool_calls) {
      const name = call.function?.name;
      let args;
      let result;
      try {
        args = JSON.parse(call.function?.arguments || "{}");
      } catch {
        args = null;
      }
      onStep({ type: "tool_start", id: call.id, name, args });
      const sig = `${name}:${JSON.stringify(args)}`;
      const repeats = (seen.get(sig) || 0) + 1;
      seen.set(sig, repeats);
      if (repeats >= 4) {
        throw new Error(`The model kept repeating the same ${name} call without making progress. Try rephrasing the question, e.g., name the stations, years and statistic you want.`);
      }
      if (args === null) {
        result = { error: "Arguments were not valid JSON." };
      } else if (repeats > 1 && name !== "run_sql" && name !== "make_chart") {
        result = { error: `You already called ${name} with exactly these arguments in this turn; its result is above and has not changed. Do not call it again: use run_sql on what is loaded, or call a tool with different arguments (for many years at many stations, load_series with an area and min_years; for the same dates over many years, load_area with month_days, start_year and end_year).` };
      } else if (!handlers[name]) {
        result = { error: `Unknown tool ${name}.` };
      } else {
        try {
          result = await handlers[name](args);
        } catch (err) {
          if (signal?.aborted) throw err;
          result = { error: String(err.message || err) };
        }
      }
      onStep({ type: "tool_end", id: call.id, name, args, result });
      messages.push({ role: "tool", tool_call_id: call.id, content: clip(JSON.stringify(result)) });
    }
  }
  throw new Error(`Stopped after ${CONFIG.maxToolSteps} tool steps without an answer. Try a narrower question.`);
}
