const { getSheetsClient, loadCredentials } = require('./sheetsClient');

/**
 * Next-3-days availability for the Master dashboard (Team Today's Activity).
 *
 * Reads the team roster Google Sheet (read-only). Layout it expects, on the
 * tab named by ROSTER_TAB_NAME (default "Attendance 2026"):
 *   column A = date (e.g. 11/21/2026)
 *   column B = the people available that day, separated by " | "
 *              e.g. "Prashant | Gaurav | Nilanjali"
 *   "#N/A"   = holiday (nobody available)
 *   blank / "#REF!" / any other error = not filled in yet (unknown)
 *
 * Switched on only when ROSTER_SHEET_ID is set. This module never throws to
 * its callers: if the sheet cannot be read, availability simply comes back
 * as "unknown", and nothing else on the dashboard is affected.
 */

const FRESH_MS = 5 * 60 * 1000; // reuse a fetched roster for 5 minutes
const STALE_OK_MS = 6 * 60 * 60 * 1000; // if Google is failing, keep using the last good copy for up to 6 hours
const FETCH_TIMEOUT_MS = 8000;

let cache = null; // { byDate: Map, tokens: Set, fetchedAt }
let inflight = null;

function rosterConfig() {
  return {
    sheetId: (process.env.ROSTER_SHEET_ID || '').trim(),
    tab: (process.env.ROSTER_TAB_NAME || 'Attendance 2026').trim()
  };
}

// On when ROSTER_SHEET_ID is set AND the Google service-account key file is
// available. It deliberately does NOT depend on GOOGLE_SHEET_ID (the CRM's
// own sync sheet), so a test copy of the CRM can read the roster without
// being connected to the live CRM sheet at all.
function isEnabled() {
  if (!rosterConfig().sheetId) return false;
  try {
    loadCredentials();
    return true;
  } catch (err) {
    return false;
  }
}

const normName = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

// ---------- parsing ----------

function isRealDay(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

// Google Sheets stores dates as a day count since 30 Dec 1899.
function serialToKey(serial) {
  const ms = Date.UTC(1899, 11, 30) + Math.round(serial) * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

function parseDateCell(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return serialToKey(value);
  if (typeof value !== 'string') return '';
  const text = value.trim();
  const us = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); // MM/DD/YYYY, as in the roster
  if (us) {
    const [m, d, y] = [Number(us[1]), Number(us[2]), Number(us[3])];
    return isRealDay(y, m, d) ? `${y}-${pad(m)}-${pad(d)}` : '';
  }
  const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso && isRealDay(Number(iso[1]), Number(iso[2]), Number(iso[3]))) return text;
  return '';
}

function parseNamesCell(value) {
  if (value === undefined || value === null) return { type: 'unknown' };
  const text = String(value).trim();
  if (!text) return { type: 'unknown' };
  if (text.toUpperCase() === '#N/A') return { type: 'holiday' };
  if (text.startsWith('#')) return { type: 'unknown' }; // #REF!, #VALUE! ... not filled in
  const names = text.split('|').map(normName).filter(Boolean);
  return names.length ? { type: 'people', names: new Set(names) } : { type: 'unknown' };
}

function parseRosterRows(rows) {
  const byDate = new Map();
  const tokens = new Set();
  for (const row of rows || []) {
    const key = parseDateCell(row && row[0]);
    if (!key) continue; // header row, blank rows, anything that is not a date
    const entry = parseNamesCell(row[1]);
    byDate.set(key, entry);
    if (entry.type === 'people') entry.names.forEach((n) => tokens.add(n));
  }
  return { byDate, tokens, fetchedAt: Date.now() };
}

// ---------- fetching (cached, never throws) ----------

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Roster request timed out')), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

async function fetchRoster() {
  const { sheetId, tab } = rosterConfig();
  const sheets = await getSheetsClient();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: sheetId,
    range: `'${tab.replace(/'/g, "''")}'!A:B`,
    valueRenderOption: 'UNFORMATTED_VALUE',
    dateTimeRenderOption: 'SERIAL_NUMBER'
  });
  return parseRosterRows(res.data.values);
}

function refreshRoster() {
  if (!inflight) {
    inflight = withTimeout(fetchRoster(), FETCH_TIMEOUT_MS)
      .then((data) => {
        cache = data;
        return data;
      })
      .catch((err) => {
        console.error('Roster refresh failed:', err && err.message);
        return null;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

async function getRoster() {
  const age = cache ? Date.now() - cache.fetchedAt : Infinity;
  if (cache && age < FRESH_MS) return cache;
  if (cache && age < STALE_OK_MS) {
    refreshRoster(); // refresh in the background; answer instantly from the last good copy
    return cache;
  }
  return refreshRoster(); // null if it could not be read
}

// ---------- matching CRM users to roster names ----------

function readNameMap() {
  const raw = (process.env.ROSTER_NAME_MAP || '').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    const out = {};
    Object.keys(parsed || {}).forEach((k) => {
      out[normName(k)] = normName(parsed[k]);
    });
    return out;
  } catch (err) {
    console.error('ROSTER_NAME_MAP is not valid JSON, ignoring it.');
    return {};
  }
}

const firstWord = (s) => s.split(' ')[0];
const lastWord = (s) => {
  const parts = s.split(' ');
  return parts[parts.length - 1];
};

/**
 * Works out which roster name belongs to which CRM user, in this order,
 * and NEVER guesses when it is ambiguous (that user then shows grey):
 *   1. an explicit ROSTER_NAME_MAP entry  (username -> roster name)
 *   2. the roster name equals the CRM full name or username
 *   3. "First X" in the roster (X = one letter) = CRM user whose first name
 *      is First and whose last name starts with X   (e.g. "Prashant R")
 *   4. a single first name = the one remaining CRM user with that first name
 * Returns Map(userId -> normalised roster name).
 */
function matchUsersToRoster(users, tokens, overrides = {}) {
  const people = users.map((u) => ({ id: u.id, full: normName(u.full_name), uname: normName(u.username) }));
  const userToken = new Map();
  const tokenUser = new Map();
  const assign = (u, token) => {
    if (!userToken.has(u.id) && !tokenUser.has(token)) {
      userToken.set(u.id, token);
      tokenUser.set(token, u.id);
    }
  };
  const free = () => people.filter((u) => !userToken.has(u.id));

  people.forEach((u) => {
    const wanted = overrides[u.uname];
    if (wanted && tokens.has(wanted)) assign(u, wanted);
  });

  tokens.forEach((token) => {
    if (tokenUser.has(token)) return;
    const hits = free().filter((u) => u.full === token || u.uname === token);
    if (hits.length === 1) assign(hits[0], token);
  });

  tokens.forEach((token) => {
    if (tokenUser.has(token)) return;
    const parts = token.split(' ');
    if (parts.length !== 2 || parts[1].length !== 1) return;
    const hits = free().filter(
      (u) => u.full.includes(' ') && firstWord(u.full) === parts[0] && lastWord(u.full).startsWith(parts[1])
    );
    if (hits.length === 1) assign(hits[0], token);
  });

  tokens.forEach((token) => {
    if (tokenUser.has(token) || token.includes(' ')) return;
    const hits = free().filter((u) => firstWord(u.full) === token);
    if (hits.length === 1) assign(hits[0], token);
  });

  return userToken;
}

// ---------- public ----------

/** The next `count` calendar days after `todayKey` ("YYYY-MM-DD"), tomorrow first. */
function upcomingDayKeys(todayKey, count = 3) {
  const out = [];
  for (let i = 1; i <= count; i += 1) {
    const d = new Date(`${todayKey}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + i);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/**
 * users: [{ id, full_name, username }], dayKeys: ["YYYY-MM-DD", ...]
 * Returns null when the roster is not switched on (the dashboard then shows
 * no dots), otherwise Map(userId -> [{ date, status, reason }]) where status
 * is "available", "unavailable" or "unknown". Never throws.
 */
async function getAvailability(users, dayKeys) {
  try {
    if (!isEnabled()) return null;
    const roster = await getRoster();
    const result = new Map();

    if (!roster) {
      users.forEach((u) =>
        result.set(
          u.id,
          dayKeys.map((date) => ({ date, status: 'unknown', reason: 'roster-unavailable' }))
        )
      );
      return result;
    }

    const userToken = matchUsersToRoster(users, roster.tokens, readNameMap());
    users.forEach((u) => {
      const token = userToken.get(u.id);
      result.set(
        u.id,
        dayKeys.map((date) => {
          const entry = roster.byDate.get(date);
          if (!entry || entry.type === 'unknown') return { date, status: 'unknown', reason: 'not-in-roster-yet' };
          if (entry.type === 'holiday') return { date, status: 'unavailable', reason: 'holiday' };
          if (!token) return { date, status: 'unknown', reason: 'name-not-matched' };
          return entry.names.has(token)
            ? { date, status: 'available', reason: 'listed' }
            : { date, status: 'unavailable', reason: 'not-listed' };
        })
      );
    });
    return result;
  } catch (err) {
    console.error('Roster availability failed:', err && err.message);
    return null;
  }
}

function resetCacheForTests() {
  cache = null;
  inflight = null;
}

module.exports = {
  getAvailability,
  upcomingDayKeys,
  isEnabled,
  _internals: { parseDateCell, parseNamesCell, parseRosterRows, matchUsersToRoster, resetCacheForTests }
};