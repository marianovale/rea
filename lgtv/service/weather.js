// The weather by the clock: the current temperature and the day's high and
// low for the place chosen on the phone, from Open-Meteo (free, no key).
// This module owns Open-Meteo's formats: the TV and the phone get only the
// parsed facts below. ES5 and core modules only.
var net = require('./net');

var FORECAST = process.env.MINHA_TV_WEATHER_URL || 'https://api.open-meteo.com/v1/forecast';
var GEOCODING = process.env.MINHA_TV_GEOCODING_URL || 'https://geocoding-api.open-meteo.com/v1/search';
var MAX_REPLY = 256 * 1024;
var REFRESH = 30 * 60 * 1000;
var RETRY = 5 * 60 * 1000;

// WMO weather codes, as Open-Meteo documents them, in a few kinds the TV
// has icons for.
var CODES = [
  [[0], 'clear', 'Céu limpo'],
  [[1], 'clear', 'Poucas nuvens'],
  [[2], 'partly', 'Parcialmente nublado'],
  [[3], 'cloud', 'Nublado'],
  [[45, 48], 'fog', 'Neblina'],
  [[51, 53, 55, 56, 57], 'rain', 'Garoa'],
  [[61, 63, 65, 66, 67], 'rain', 'Chuva'],
  [[80, 81, 82], 'rain', 'Pancadas de chuva'],
  [[71, 73, 75, 77, 85, 86], 'snow', 'Neve'],
  [[95, 96, 99], 'storm', 'Tempestade']
];

function describe(code) {
  for (var i = 0; i < CODES.length; i++) {
    if (CODES[i][0].indexOf(code) >= 0) return { kind: CODES[i][1], text: CODES[i][2] };
  }
  return null;
}

function finite(value) {
  return typeof value === 'number' && isFinite(value);
}

// Whole degrees; -0.4 is 0°, not "-0°".
function degrees(value) {
  return Math.round(value) || 0;
}

// A place as the settings keep it: { name, region?, latitude, longitude };
// null when it is not one.
function cleanPlace(p) {
  if (!p || typeof p !== 'object' || typeof p.name !== 'string') return null;
  var name = p.name.trim();
  if (!name || name.length > 80) return null;
  if (!finite(p.latitude) || p.latitude < -90 || p.latitude > 90) return null;
  if (!finite(p.longitude) || p.longitude < -180 || p.longitude > 180) return null;
  var out = { name: name, latitude: p.latitude, longitude: p.longitude };
  if (typeof p.region === 'string' && p.region.trim()) out.region = p.region.trim().slice(0, 120);
  return out;
}

function forecastUrl(place) {
  return FORECAST + '?latitude=' + place.latitude + '&longitude=' + place.longitude +
    '&current=temperature_2m,weather_code,is_day&daily=temperature_2m_max,temperature_2m_min' +
    '&timezone=auto&forecast_days=1';
}

// Open-Meteo's forecast reply -> { temp, kind, text, day, max, min }, the
// temperatures rounded to whole degrees. Values it left out stay out.
function parseForecast(reply) {
  var current = reply && reply.current;
  if (!current || !finite(current.temperature_2m)) return null;
  var out = { temp: degrees(current.temperature_2m) };
  var what = finite(current.weather_code) ? describe(current.weather_code) : null;
  if (what) {
    out.kind = what.kind;
    out.text = what.text;
  }
  if (current.is_day === 0 || current.is_day === 1) out.day = current.is_day === 1;
  var daily = reply.daily || {};
  var max = daily.temperature_2m_max && daily.temperature_2m_max[0];
  var min = daily.temperature_2m_min && daily.temperature_2m_min[0];
  if (finite(max)) out.max = degrees(max);
  if (finite(min)) out.min = degrees(min);
  return out;
}

// Open-Meteo's geocoding reply -> places to pick from, with the state and
// country so two towns of the same name can be told apart.
function parsePlaces(reply) {
  var results = reply && Array.isArray(reply.results) ? reply.results : [];
  var out = [];
  results.forEach(function (r) {
    if (!r || typeof r.name !== 'string' || !finite(r.latitude) || !finite(r.longitude)) return;
    var where = [r.admin1, r.country].filter(function (x) { return typeof x === 'string' && x; });
    var place = {
      name: r.name.slice(0, 80),
      latitude: Math.round(r.latitude * 10000) / 10000,
      longitude: Math.round(r.longitude * 10000) / 10000
    };
    if (where.length) place.region = where.join(', ');
    place = cleanPlace(place);
    if (place) out.push(place);
  });
  return out;
}

// Open-Meteo answers 429 when an address used up its daily requests (seen
// as {"error":true,"reason":"Daily API request limit exceeded…"}).
function failure(err) {
  return err.status === 429 ? new Error('o Open-Meteo atingiu o limite de pedidos; tento de novo mais tarde') : err;
}

function search(query, done) {
  var q = typeof query === 'string' ? query.trim().slice(0, 80) : '';
  if (q.length < 2) { done(null, []); return; }
  net.getJson(GEOCODING + '?name=' + encodeURIComponent(q) + '&count=8&language=pt&format=json', MAX_REPLY,
    function (err, reply) { done(err && failure(err), err ? null : parsePlaces(reply)); });
}

// ---- The weather now, refreshed for the chosen place ---------------------

var place = null;
var now = null; // { place, at, temp, ... } or { place, error }
var timer = null;
var listener = function () {};
var asked = 0; // ignores a reply for a place that is no longer chosen

function current() {
  return now;
}

function refresh() {
  clearTimeout(timer);
  if (!place) return;
  var mine = ++asked;
  var p = place;
  net.getJson(forecastUrl(p), MAX_REPLY, function (err, reply) {
    if (mine !== asked) return;
    var parsed = err ? null : parseForecast(reply);
    if (parsed) {
      parsed.place = p.name;
      parsed.at = Date.now();
      now = parsed;
    } else if (!now || now.place !== p.name || now.error) {
      // Keeps the last reading for the same place through a short outage.
      now = { place: p.name, error: err ? failure(err).message : 'resposta sem a temperatura' };
    }
    listener(now);
    timer = setTimeout(refresh, parsed ? REFRESH : RETRY);
  });
}

// The place from the settings (or null to turn the weather off).
function use(next) {
  next = cleanPlace(next);
  if (JSON.stringify(next) === JSON.stringify(place)) return;
  place = next;
  asked++;
  clearTimeout(timer);
  now = null;
  listener(now);
  refresh();
}

function watch(onChange) {
  listener = onChange || function () {};
}

module.exports = {
  describe: describe,
  cleanPlace: cleanPlace,
  parseForecast: parseForecast,
  parsePlaces: parsePlaces,
  search: search,
  use: use,
  watch: watch,
  refresh: refresh,
  current: current
};
