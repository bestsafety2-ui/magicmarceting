// Magic MARCeting — lead search (Netlify function)
// POST { city, type }  ->  { success, total, location, sources, businesses: [...] }  or  { error }
//
// Searches up to four business directories at once, merges duplicates, and only calls a
// business a lead when NONE of the directories lists a real website for it.
// Each source is optional: add its key in Netlify (Site configuration -> Environment variables).
//   GOOGLE_PLACES_KEY  Google Places API (New)    best data; 1,000 free searches/month (20 businesses each)
//   HERE_KEY           HERE Geocoding & Search    5,000 free searches/month
//   TOMTOM_KEY         TomTom Search API          2,500 free searches/month, no card
//   GEOAPIFY_KEY       Geoapify (OpenStreetMap)   3,000 free credits/day; also finds the city's location
// If one source is down or out of free searches, the others still return results.

const HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};
const respond = (statusCode, obj) => ({ statusCode, headers: HEADERS, body: JSON.stringify(obj) });

// Google pages per search. Each page = 1 billable request = up to 20 businesses.
const GOOGLE_PAGES = 2;
const RADIUS_M = 8000;

// App business type -> what each source searches for
const TYPES = {
  'restaurant':       { q: 'restaurants',                 tt: 'restaurant',        here: 'restaurant',        geo: 'catering.restaurant,catering.cafe,catering.fast_food,catering.bar,catering.pub,catering.ice_cream' },
  'salon':            { q: 'hair salons and barbershops', tt: 'hair salon',        here: 'hair salon',        geo: 'service.beauty' },
  'nail salon':       { q: 'nail salons',                 tt: 'nail salon',        here: 'nail salon',        geo: 'service.beauty' },
  'gym':              { q: 'gyms and fitness studios',    tt: 'fitness club',      here: 'gym',               geo: 'sport.fitness' },
  'contractor':       { q: 'general contractors',         tt: 'construction',      here: 'contractor',        geo: 'service.electrician,service.carpenter,service.metal_construction' },
  'plumber':          { q: 'plumbers',                    tt: 'plumber',           here: 'plumber',           geo: 'service.plumber' },
  'landscaping':      { q: 'landscaping companies',       tt: 'landscaping',       here: 'landscaping',       geo: null },
  'realtor':          { q: 'real estate agents',          tt: 'real estate agent', here: 'real estate agent', geo: 'office.estate_agent,service.estate_agent' },
  'retail':           { q: 'clothing boutiques',          tt: 'clothing store',    here: 'clothing store',    geo: 'commercial.clothing' },
  'bakery':           { q: 'bakeries',                    tt: 'bakery',            here: 'bakery',            geo: 'commercial.food_and_drink.bakery' },
  'food truck':       { q: 'food trucks',                 tt: 'food truck',        here: 'food truck',        geo: 'catering.fast_food,catering.food_court' },
  'cleaning service': { q: 'cleaning services',           tt: 'cleaning service',  here: 'cleaning service',  geo: 'service.cleaning' },
  'dentist':          { q: 'dentists',                    tt: 'dentist',           here: 'dentist',           geo: 'healthcare.dentist' },
  'auto repair':      { q: 'auto repair shops',           tt: 'car repair',        here: 'auto repair',       geo: 'service.vehicle.repair,service.vehicle.car_wash' },
  'tattoo':           { q: 'tattoo shops',                tt: 'tattoo',            here: 'tattoo',            geo: null },
  'daycare':          { q: 'daycares and child care',     tt: 'child care',        here: 'child care',        geo: 'childcare' },
  'photographer':     { q: 'photographers',               tt: 'photographer',      here: 'photographer',      geo: null }
};

// "Websites" that aren't really a website: social pages, delivery apps, link pages.
// A business that only has one of these is still a lead (marked "Social only").
const NOT_A_SITE = /(facebook\.com|fb\.com|instagram\.com|tiktok\.com|twitter\.com|x\.com|yelp\.com|linktr\.ee|linktree|doordash\.com|ubereats\.com|grubhub\.com|seamless\.com|toasttab\.com|square\.site|squareup\.com|business\.site|google\.com|g\.page|goo\.gl|order\.online|menufy\.com|slicelife\.com|clover\.com|nextdoor\.com|youtube\.com|tripadvisor\.com|beacons\.ai|linkin\.bio)/i;

// ---------- helpers ----------
async function getJSON(url, ms, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}) }, signal: ctrl.signal });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { /* not JSON */ }
    if (!res.ok) {
      const m = data && (data.error && (data.error.message || data.error) || data.message || data.title);
      const err = new Error(typeof m === 'string' ? m : text.slice(0, 140));
      err.status = res.status; throw err;
    }
    return data;
  } finally { clearTimeout(timer); }
}

function why(err) {
  if (err.name === 'AbortError') return 'timed out';
  if (err.status === 401 || err.status === 403) return 'key missing or wrong';
  if (err.status === 429) return 'out of free searches for now';
  return (err.message || 'error').slice(0, 90);
}

const digits = p => String(p || '').replace(/\D/g, '').slice(-10);
const normName = n => String(n || '').toLowerCase()
  .replace(/&/g, ' and ').replace(/['’]/g, '')
  .replace(/\b(the|llc|inc|co|corp|ltd)\b/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ').trim();
function metersBetween(a, b) {
  if (!a || !b) return Infinity;
  const R = 6371000, toR = x => x * Math.PI / 180;
  const dLat = toR(b.lat - a.lat), dLon = toR(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toR(a.lat)) * Math.cos(toR(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function prettyPhone(p) {
  if (!p) return null;
  const d = String(p).replace(/\D/g, '');
  const ten = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
  return ten.length === 10 ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : String(p);
}
function cleanUrl(u) {
  if (!u) return null;
  u = String(u).trim();
  if (!u) return null;
  return /^https?:\/\//i.test(u) ? u : 'https://' + u;
}

// ---------- sources ----------
async function geocode(city) {
  const key = process.env.GEOAPIFY_KEY;
  if (!key) return null;
  const url = `https://api.geoapify.com/v1/geocode/search?text=${encodeURIComponent(city)}&limit=1&format=json&apiKey=${key}`;
  const g = await getJSON(url, 4000);
  const p = g && g.results && g.results[0];
  return p ? { lat: p.lat, lon: p.lon, label: p.formatted } : null;
}

async function searchGoogle(key, city, t) {
  const out = [];
  let pageToken;
  for (let page = 0; page < GOOGLE_PAGES; page++) {
    const body = { textQuery: `${t.q} in ${city}`, pageSize: 20 };
    if (pageToken) body.pageToken = pageToken;
    const data = await getJSON('https://places.googleapis.com/v1/places:searchText', 7000, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,places.businessStatus,places.googleMapsUri,places.location,nextPageToken'
      },
      body: JSON.stringify(body)
    });
    for (const p of (data && data.places) || []) {
      if (p.businessStatus === 'CLOSED_PERMANENTLY') continue;
      out.push({
        name: p.displayName && p.displayName.text,
        address: p.formattedAddress || '',
        phone: p.nationalPhoneNumber || null,
        website: p.websiteUri || null,
        rating: p.rating ? `${p.rating} (${p.userRatingCount || 0})` : null,
        mapsUrl: p.googleMapsUri || null,
        pos: p.location ? { lat: p.location.latitude, lon: p.location.longitude } : null,
        chain: false
      });
    }
    pageToken = data && data.nextPageToken;
    if (!pageToken) break;
  }
  return out;
}

async function searchHere(key, at, t) {
  const url = `https://discover.search.hereapi.com/v1/discover?in=circle:${at.lat},${at.lon};r=${RADIUS_M}` +
    `&q=${encodeURIComponent(t.here)}&limit=100&lang=en-US&apiKey=${key}`;
  const data = await getJSON(url, 6000);
  return ((data && data.items) || []).map(it => {
    const c = (it.contacts && it.contacts[0]) || {};
    const first = arr => (arr && arr[0] && arr[0].value) || null;
    return {
      name: it.title,
      address: (it.address && it.address.label) || '',
      phone: first(c.phone) || first(c.mobile),
      website: first(c.www),
      email: first(c.email),
      pos: it.position ? { lat: it.position.lat, lon: it.position.lng } : null,
      chain: !!(it.chains && it.chains.length)
    };
  });
}

async function searchTomTom(key, at, t) {
  const url = `https://api.tomtom.com/search/2/categorySearch/${encodeURIComponent(t.tt)}.json` +
    `?lat=${at.lat}&lon=${at.lon}&radius=${RADIUS_M}&limit=100&countrySet=US&key=${key}`;
  const data = await getJSON(url, 6000);
  return ((data && data.results) || []).filter(r => r.poi).map(r => ({
    name: r.poi.name,
    address: (r.address && r.address.freeformAddress) || '',
    phone: r.poi.phone || null,
    website: r.poi.url || null,
    pos: r.position ? { lat: r.position.lat, lon: r.position.lon } : null,
    chain: !!(r.poi.brands && r.poi.brands.length)
  }));
}

async function searchGeoapify(key, at, t) {
  if (!t.geo) return [];
  const url = `https://api.geoapify.com/v2/places?categories=${t.geo}&conditions=named` +
    `&filter=circle:${at.lon},${at.lat},${RADIUS_M}&bias=proximity:${at.lon},${at.lat}&limit=100&apiKey=${key}`;
  const data = await getJSON(url, 6000);
  return ((data && data.features) || []).map(f => {
    const p = f.properties || {};
    const raw = (p.datasource && p.datasource.raw) || {};
    const street = [p.housenumber, p.street].filter(Boolean).join(' ');
    return {
      name: p.name || raw.name,
      address: [street, p.city].filter(Boolean).join(', ') || p.address_line2 || '',
      phone: (p.contact && p.contact.phone) || raw.phone || raw['contact:phone'] || null,
      website: p.website || raw.website || raw['contact:website'] || raw.url || null,
      email: (p.contact && p.contact.email) || raw.email || raw['contact:email'] || null,
      instagram: raw['contact:instagram'] || null,
      facebook: raw['contact:facebook'] || null,
      pos: { lat: p.lat, lon: p.lon },
      chain: !!(p.brand || raw.brand || raw['brand:wikidata'])
    };
  });
}

// ---------- merge ----------
function merge(lists) {
  const merged = [];
  const byPhone = new Map();

  function findMatch(r) {
    const ph = digits(r.phone);
    if (ph.length === 10 && byPhone.has(ph)) return byPhone.get(ph);
    const n = normName(r.name);
    return merged.find(m => {
      const mn = normName(m.name);
      const sameName = mn === n || (n.length > 5 && mn.length > 5 && (mn.includes(n) || n.includes(mn)));
      if (!sameName) return false;
      const d = metersBetween(m.pos, r.pos);
      return d < 300 || (d === Infinity && m.address.split(' ')[0] === r.address.split(' ')[0]);
    });
  }

  for (const [source, list] of lists) {
    for (const r of list) {
      if (!r.name) continue;
      const m = findMatch(r);
      if (!m) {
        const rec = {
          name: r.name, address: r.address, phone: r.phone || null, rating: r.rating || null,
          websites: [], email: r.email || null, instagram: r.instagram || null, facebook: r.facebook || null,
          mapsUrl: r.mapsUrl || null, pos: r.pos, chain: !!r.chain, sources: [source]
        };
        if (r.website) rec.websites.push(cleanUrl(r.website));
        merged.push(rec);
        const ph = digits(r.phone); if (ph.length === 10) byPhone.set(ph, rec);
        continue;
      }
      if (!m.sources.includes(source)) m.sources.push(source);
      if (r.website) { const u = cleanUrl(r.website); if (!m.websites.includes(u)) m.websites.push(u); }
      if (!m.phone && r.phone) { m.phone = r.phone; const ph = digits(r.phone); if (ph.length === 10) byPhone.set(ph, m); }
      if (source === 'Google') { m.name = r.name; if (r.address) m.address = r.address; }
      else if (!m.address && r.address) m.address = r.address;
      m.rating = m.rating || r.rating || null;
      m.mapsUrl = m.mapsUrl || r.mapsUrl || null;
      m.email = m.email || r.email || null;
      m.instagram = m.instagram || r.instagram || null;
      m.facebook = m.facebook || r.facebook || null;
      m.pos = m.pos || r.pos;
      m.chain = m.chain || !!r.chain;
    }
  }

  return merged.map(m => {
    const realSites = m.websites.filter(u => !NOT_A_SITE.test(u));
    const socialSites = m.websites.filter(u => NOT_A_SITE.test(u));
    if (!m.instagram) { const ig = socialSites.find(u => /instagram\.com/i.test(u)); if (ig) m.instagram = ig; }
    if (!m.facebook) { const fb = socialSites.find(u => /facebook\.com|fb\.com/i.test(u)); if (fb) m.facebook = fb; }
    return {
      name: m.name,
      address: m.address,
      phone: prettyPhone(m.phone) || 'N/A',
      rating: m.rating || 'N/A',
      website: realSites[0] || null,
      socialLink: realSites.length ? null : (socialSites[0] || null),
      socialOnly: !realSites.length && socialSites.length > 0,
      // Chains (McDonald's, Great Clips...) always have a corporate site, so they aren't real leads
      hasWebsite: realSites.length > 0 || m.chain,
      chain: m.chain,
      email: m.email,
      instagram: m.instagram,
      facebook: m.facebook,
      mapsUrl: m.mapsUrl,
      sources: m.sources
    };
  });
}

// ---------- handler ----------
exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') return respond(200, {});
  if (event.httpMethod !== 'POST') return respond(405, { error: 'Use POST with { city, type }' });

  let body;
  try { body = typeof event.body === 'string' ? JSON.parse(event.body) : (event.body || {}); }
  catch (e) { return respond(400, { error: 'Invalid JSON' }); }

  const city = String(body.city || '').trim();
  const type = String(body.type || 'restaurant').trim();
  if (!city) return respond(400, { error: 'Please enter a city.' });
  const t = TYPES[type] || TYPES['restaurant'];

  const K = {
    google: process.env.GOOGLE_PLACES_KEY,
    here: process.env.HERE_KEY,
    tomtom: process.env.TOMTOM_KEY,
    geoapify: process.env.GEOAPIFY_KEY
  };
  if (!K.google && !K.here && !K.tomtom && !K.geoapify) {
    return respond(200, { error: 'Setup needed: add at least one search key (GOOGLE_PLACES_KEY, HERE_KEY, TOMTOM_KEY or GEOAPIFY_KEY) in Netlify, then redeploy.' });
  }

  const status = {};   // per-source result, shown in the app
  const lists = [];

  // Google searches by city name, so it starts right away. The others need the city's map point.
  const googleP = K.google
    ? searchGoogle(K.google, city, t).then(r => { status.Google = `${r.length} found`; lists.push(['Google', r]); return r; })
        .catch(e => { status.Google = why(e); return []; })
    : Promise.resolve((status.Google = 'not set up', []));

  let at = null;
  try { at = await geocode(city); } catch (e) { /* fall back below */ }
  if (!at && (K.here || K.tomtom)) {
    // No Geoapify key: use the middle of Google's results as the city's point
    const g = await googleP;
    const pts = g.map(x => x.pos).filter(Boolean);
    if (pts.length) at = { lat: pts.reduce((s, p) => s + p.lat, 0) / pts.length, lon: pts.reduce((s, p) => s + p.lon, 0) / pts.length, label: city };
  }

  const others = [];
  const run = (name, key, fn) => {
    if (!key) { status[name] = 'not set up'; return; }
    if (!at) { status[name] = "couldn't locate the city"; return; }
    others.push(fn(key, at, t)
      .then(r => { status[name] = `${r.length} found`; lists.push([name, r]); })
      .catch(e => { status[name] = why(e); }));
  };
  run('HERE', K.here, searchHere);
  run('TomTom', K.tomtom, searchTomTom);
  run('OpenStreetMap', K.geoapify, searchGeoapify);

  await Promise.all([googleP, ...others]);

  // Merge in order of data quality, so Google's name and address win when it has them
  const rank = { Google: 0, HERE: 1, TomTom: 2, OpenStreetMap: 3 };
  lists.sort((a, b) => rank[a[0]] - rank[b[0]]);
  const businesses = merge(lists);

  if (!businesses.length) {
    const anyOk = Object.values(status).some(s => /found/.test(s));
    if (!anyOk) {
      if (!at && !K.google) return respond(200, { error: `Couldn't find "${city}". Try adding the state, like "Lombard, IL".`, sources: status });
      return respond(200, { error: 'Every search source failed: ' + Object.entries(status).map(([k, v]) => `${k}: ${v}`).join(' · '), sources: status });
    }
  }

  businesses.sort((a, b) => Number(a.hasWebsite) - Number(b.hasWebsite) || b.sources.length - a.sources.length);
  return respond(200, { success: true, total: businesses.length, location: (at && at.label) || city, sources: status, businesses });
};
