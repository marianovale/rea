// The weather by the clock: the temperature now and the day's high and low
// for the place chosen on the phone. Each number comes from the best source
// that has it, and says which one:
//
//   now  1. the nearest INMET automatic station (Brazil), what it MEASURED in
//           its last hour: apiprevmet3.inmet.gov.br/estacao/proxima/{IBGE
//           code}, the reply the INMET site uses (no key; not a documented
//           API; it answers only from Brazil). Diamantina's is A537, at the
//           airport.
//        2. the nearest airport's METAR (aviationweather.gov), also measured;
//        3. Open-Meteo's model, a forecast, when no measurement is near and
//           recent.
//   day  CPTEC/INPE's forecast for the city (Brazil, through BrasilAPI);
//        Open-Meteo's elsewhere or when CPTEC does not answer.
//
// A measurement counts only within MAX_KM of the place and MAX_AGE old.
// This module owns those formats: the TV and the phone get only the parsed
// facts. ES5 and core modules only (the TV runs Node.js 0.12).
var net = require('./net');

var FORECAST = process.env.MINHA_TV_WEATHER_URL || 'https://api.open-meteo.com/v1/forecast';
var GEOCODING = process.env.MINHA_TV_GEOCODING_URL || 'https://geocoding-api.open-meteo.com/v1/search';
var INMET = process.env.MINHA_TV_INMET_URL || 'https://apiprevmet3.inmet.gov.br/estacao/proxima';
var IBGE = process.env.MINHA_TV_IBGE_URL || 'https://servicodados.ibge.gov.br/api/v1/localidades/municipios';
var CPTEC = process.env.MINHA_TV_CPTEC_URL || 'https://brasilapi.com.br/api/cptec/v1';
var METAR = process.env.MINHA_TV_METAR_URL || 'https://aviationweather.gov/api/data/metar';
var MAX_REPLY = 256 * 1024;
var REFRESH = 30 * 60 * 1000;
var RETRY = 5 * 60 * 1000;
var MAX_KM = 30;
var MAX_AGE = 2 * 60 * 60 * 1000;
var HOUR = 60 * 60 * 1000;

// WMO weather codes, as Open-Meteo documents them, in a few kinds the TV
// has icons for: clear, partly, cloud, fog, drizzle (light rain), rain,
// snow, storm.
var CODES = [
  [[0], 'clear', 'Céu limpo'],
  [[1], 'clear', 'Poucas nuvens'],
  [[2], 'partly', 'Parcialmente nublado'],
  [[3], 'cloud', 'Nublado'],
  [[45, 48], 'fog', 'Neblina'],
  [[51, 53, 55, 56, 57], 'drizzle', 'Garoa'],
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

// CPTEC's condition codes (the legend of its forecast), in the same kinds.
var CPTEC_KINDS = {
  cl: 'clear', ps: 'clear', g: 'clear',
  pn: 'partly', vn: 'partly',
  n: 'cloud', e: 'cloud',
  nv: 'fog',
  ne: 'snow',
  t: 'storm'
};
var CPTEC_RAIN = ['ec', 'ci', 'c', 'in', 'pp', 'cm', 'cn', 'pt', 'pm', 'np', 'pc', 'cv', 'ch', 'pnt',
  'psc', 'pcm', 'pct', 'pcn', 'npt', 'npn', 'ncn', 'nct', 'ncm', 'npm', 'npp', 'ct', 'ppn', 'ppt', 'ppm'];

function cptecKind(code) {
  if (CPTEC_KINDS[code]) return CPTEC_KINDS[code];
  return CPTEC_RAIN.indexOf(code) >= 0 ? 'rain' : null;
}

var KIND_TEXT = { clear: 'Céu limpo', partly: 'Parcialmente nublado', cloud: 'Nublado', fog: 'Neblina',
  drizzle: 'Garoa', rain: 'Chuva', snow: 'Neve', storm: 'Tempestade' };

// Brazil's states by the name Open-Meteo gives (language=pt).
var UF = {
  'acre': 'AC', 'alagoas': 'AL', 'amapa': 'AP', 'amazonas': 'AM', 'bahia': 'BA', 'ceara': 'CE',
  'distrito federal': 'DF', 'espirito santo': 'ES', 'goias': 'GO', 'maranhao': 'MA',
  'mato grosso': 'MT', 'mato grosso do sul': 'MS', 'minas gerais': 'MG', 'para': 'PA',
  'paraiba': 'PB', 'parana': 'PR', 'pernambuco': 'PE', 'piaui': 'PI', 'rio de janeiro': 'RJ',
  'rio grande do norte': 'RN', 'rio grande do sul': 'RS', 'rondonia': 'RO', 'roraima': 'RR',
  'santa catarina': 'SC', 'sao paulo': 'SP', 'sergipe': 'SE', 'tocantins': 'TO'
};

function finite(value) {
  return typeof value === 'number' && isFinite(value);
}

// A number from a reply that sends them as text ("24.1"); null if absent.
function num(value) {
  if (finite(value)) return value;
  if (typeof value !== 'string' || !/^\s*-?\d+(\.\d+)?\s*$/.test(value)) return null;
  return Number(value);
}

// Whole degrees; -0.4 is 0°, not "-0°".
function degrees(value) {
  return Math.round(value) || 0;
}

// Lower case without accents, for comparing names ("São Paulo" = "sao paulo").
var ACCENTS = { 'á': 'a', 'à': 'a', 'â': 'a', 'ã': 'a', 'ä': 'a', 'é': 'e', 'ê': 'e', 'è': 'e', 'ë': 'e',
  'í': 'i', 'î': 'i', 'ì': 'i', 'ï': 'i', 'ó': 'o', 'ô': 'o', 'õ': 'o', 'ò': 'o', 'ö': 'o',
  'ú': 'u', 'û': 'u', 'ù': 'u', 'ü': 'u', 'ç': 'c', 'ñ': 'n' };
function plain(text) {
  return String(text || '').toLowerCase().replace(/[^\u0000-\u007f]/g, function (c) { return ACCENTS[c] || c; })
    .replace(/\s+/g, ' ').trim();
}

function km(lat1, lon1, lat2, lon2) {
  var r = Math.PI / 180;
  var a = Math.sin((lat2 - lat1) * r / 2);
  var b = Math.sin((lon2 - lon1) * r / 2);
  var h = a * a + Math.cos(lat1 * r) * Math.cos(lat2 * r) * b * b;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// The sun's height over the horizon, in degrees, at an instant and place
// (the usual low-precision formulas; good to a fraction of a degree).
function sunElevation(ms, lat, lon) {
  var r = Math.PI / 180;
  var d = (ms - Date.UTC(2000, 0, 1, 12)) / 86400000;
  var g = (357.529 + 0.98560028 * d) * r;
  var q = 280.459 + 0.98564736 * d;
  var l = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * r;
  var e = (23.439 - 0.00000036 * d) * r;
  var ra = Math.atan2(Math.cos(e) * Math.sin(l), Math.cos(l));
  var dec = Math.asin(Math.sin(e) * Math.sin(l));
  var gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  var hourAngle = (gmst * 15 + lon) * r - ra;
  return Math.asin(Math.sin(lat * r) * Math.sin(dec) + Math.cos(lat * r) * Math.cos(dec) * Math.cos(hourAngle)) / r;
}

// A place as the settings keep it: { name, region?, state?, country?,
// latitude, longitude }; null when it is not one.
function cleanPlace(p) {
  if (!p || typeof p !== 'object' || typeof p.name !== 'string') return null;
  var name = p.name.trim();
  if (!name || name.length > 80) return null;
  if (!finite(p.latitude) || p.latitude < -90 || p.latitude > 90) return null;
  if (!finite(p.longitude) || p.longitude < -180 || p.longitude > 180) return null;
  var out = { name: name, latitude: p.latitude, longitude: p.longitude };
  if (typeof p.region === 'string' && p.region.trim()) out.region = p.region.trim().slice(0, 120);
  if (typeof p.state === 'string' && p.state.trim()) out.state = p.state.trim().slice(0, 80);
  if (typeof p.country === 'string' && /^[A-Z]{2}$/.test(p.country)) out.country = p.country;
  return out;
}

// The state's two letters when the place is in Brazil, else null. Places
// saved before the state and country were kept have them in the region
// ("Minas Gerais, Brasil").
function brazilState(place) {
  var state = place.state;
  var country = place.country;
  if (!country && place.region) {
    var parts = place.region.split(',');
    if (parts.length >= 2 && plain(parts[parts.length - 1]) === 'brasil') {
      country = 'BR';
      state = state || parts[0];
    }
  }
  return country === 'BR' && state ? UF[plain(state)] || null : null;
}

// ---- Replies -> facts ------------------------------------------------------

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
    if (typeof r.admin1 === 'string' && r.admin1) place.state = r.admin1;
    if (typeof r.country_code === 'string') place.country = r.country_code.toUpperCase();
    place = cleanPlace(place);
    if (place) out.push(place);
  });
  return out;
}

// INMET's "estação próxima" reply -> what the station measured in its last
// hour, or null. Its values are text, the hour is UTC ("1400" is the hour
// that ended at 14:00 UTC) and an empty hour has nulls.
//   { temp, rain (mm), humidity, radiation, station: { code, name, latitude, longitude }, at }
function parseInmet(reply) {
  var s = reply && reply.estacao;
  var d = reply && reply.dados;
  if (!s || !d) return null;
  var temp = num(d.TEM_INS);
  var lat = num(s.LATITUDE);
  var lon = num(s.LONGITUDE);
  var date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d.DT_MEDICAO || ''));
  var hour = /^(\d{2})(\d{2})$/.exec(String(d.HR_MEDICAO || ''));
  if (temp === null || lat === null || lon === null || !date || !hour) return null;
  var out = {
    temp: temp,
    station: { code: String(s.CODIGO || d.CD_ESTACAO || ''), name: String(s.NOME || d.DC_NOME || ''), latitude: lat, longitude: lon },
    at: Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]), Number(hour[1]), Number(hour[2]))
  };
  var rain = num(d.CHUVA);
  if (rain !== null && rain >= 0) out.rain = rain;
  var humidity = num(d.UMD_INS);
  if (humidity !== null) out.humidity = Math.round(humidity);
  var radiation = num(d.RAD_GLO);
  if (radiation !== null) out.radiation = radiation; // kJ/m² in that hour
  return out;
}

// The sky over an hour from the sun the station measured against the sun a
// clear sky would give (Haurwitz's clear-sky model), or null with the sun
// low. An estimate: the station has no sky sensor.
function skyFromSun(radiation, at, lat, lon) {
  if (radiation === undefined || radiation === null) return null;
  var elevation = sunElevation(at - HOUR / 2, lat, lon);
  if (elevation < 10) return null;
  var cos = Math.sin(elevation * Math.PI / 180);
  var clear = 1098 * cos * Math.exp(-0.057 / cos) * 3.6; // kJ/m² in an hour
  var ratio = radiation / clear;
  return ratio >= 0.7 ? 'clear' : ratio >= 0.35 ? 'partly' : 'cloud';
}

// A short name for an airport from aviationweather.gov's station names
// ("Sao Paulo/Congonhas Arpt, SP, BR" -> "Congonhas").
function airportName(name) {
  var first = String(name || '').split(',')[0];
  var slash = first.lastIndexOf('/');
  if (slash >= 0) first = first.slice(slash + 1);
  return first.replace(/\s+(Intl|Arpt|Airport|Aeroporto|Airfield|AB|Apt)\b.*$/i, '').trim();
}

// A METAR (aviationweather.gov's JSON) -> { temp, kind, text, station, at }.
function parseMetar(m) {
  if (!m || !finite(m.temp) || !finite(m.lat) || !finite(m.lon) || !finite(m.obsTime)) return null;
  var wx = String(m.wxString || '');
  var kind = null;
  var text = null;
  if (/TS/.test(wx)) { kind = 'storm'; text = 'Trovoada'; }
  else if (/SN/.test(wx)) { kind = 'snow'; text = 'Neve'; }
  else if (/DZ/.test(wx)) { kind = 'drizzle'; text = 'Garoa'; }
  else if (/RA|SH/.test(wx)) {
    if (/^-/.test(wx)) { kind = 'drizzle'; text = 'Chuva fraca'; }
    else { kind = 'rain'; text = 'Chuva'; }
  }
  else if (/FG/.test(wx)) { kind = 'fog'; text = 'Neblina'; }
  else {
    var covers = (m.clouds || []).map(function (c) { return c && c.cover; }).concat([m.cover]);
    if (covers.indexOf('OVC') >= 0 || covers.indexOf('BKN') >= 0) { kind = 'cloud'; text = 'Nublado'; }
    else if (covers.indexOf('SCT') >= 0) { kind = 'partly'; text = 'Parcialmente nublado'; }
    else if (covers.indexOf('FEW') >= 0) { kind = 'clear'; text = 'Poucas nuvens'; }
    else if (/CLR|SKC|CAVOK|NSC/.test(covers.join(' '))) { kind = 'clear'; text = 'Céu limpo'; }
  }
  var out = {
    temp: m.temp,
    station: { code: String(m.icaoId || ''), name: airportName(m.name), latitude: m.lat, longitude: m.lon },
    at: m.obsTime * 1000,
    source: 'metar'
  };
  if (kind) { out.kind = kind; out.text = text; }
  return out;
}

// CPTEC's forecast (BrasilAPI) -> the day's { max, min, kind, text }, for
// the day of `today` ("2027-01-02"), else its first day.
function parseCptec(reply, today) {
  var days = reply && Array.isArray(reply.clima) ? reply.clima : [];
  var day = null;
  for (var i = 0; i < days.length; i++) {
    if (days[i] && days[i].data === today) { day = days[i]; break; }
  }
  day = day || days[0];
  if (!day || !finite(day.max) || !finite(day.min)) return null;
  var out = { max: degrees(day.max), min: degrees(day.min) };
  var kind = cptecKind(day.condicao);
  if (kind) out.kind = kind;
  if (typeof day.condicao_desc === 'string' && day.condicao_desc && day.condicao_desc !== 'undefined') {
    out.text = day.condicao_desc;
  } else if (kind) {
    out.text = KIND_TEXT[kind];
  }
  return out;
}

// CPTEC's city search -> the id of the city of that name in that state.
function pickCptecCity(list, name, uf) {
  var want = plain(name);
  var match = null;
  (Array.isArray(list) ? list : []).forEach(function (c) {
    if (match === null && c && plain(c.nome) === want && c.estado === uf && finite(c.id)) match = c.id;
  });
  return match;
}

// IBGE's municipality lookup (an object, or a list for shared names) -> the
// 7-digit code of the one in that state.
function pickIbge(reply, uf) {
  var list = Array.isArray(reply) ? reply : [reply];
  for (var i = 0; i < list.length; i++) {
    var m = list[i];
    var sigla = m && m.microrregiao && m.microrregiao.mesorregiao && m.microrregiao.mesorregiao.UF &&
      m.microrregiao.mesorregiao.UF.sigla;
    if (m && finite(m.id) && sigla === uf) return m.id;
  }
  return null;
}

function slug(name) {
  return plain(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// ---- Fetching ----------------------------------------------------------------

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

function forecastUrl(place) {
  return FORECAST + '?latitude=' + place.latitude + '&longitude=' + place.longitude +
    '&current=temperature_2m,weather_code,is_day&daily=temperature_2m_max,temperature_2m_min' +
    '&timezone=auto&forecast_days=1';
}

// The ids each place needs at CPTEC and IBGE, found once per place.
var ids = {};

function idsFor(place) {
  var key = place.name + '|' + place.latitude + '|' + place.longitude;
  ids[key] = ids[key] || {};
  return ids[key];
}

function ibgeCode(place, uf, done) {
  var cache = idsFor(place);
  if (cache.ibge !== undefined) { done(cache.ibge); return; }
  net.getJson(IBGE + '/' + slug(place.name), MAX_REPLY, function (err, reply) {
    if (err) { done(null); return; } // asked again at the next refresh
    cache.ibge = pickIbge(reply, uf);
    done(cache.ibge);
  });
}

function cptecCity(place, uf, done) {
  var cache = idsFor(place);
  if (cache.cptec !== undefined) { done(cache.cptec); return; }
  net.getJson(CPTEC + '/cidade/' + encodeURIComponent(plain(place.name)), MAX_REPLY, function (err, reply) {
    if (err) { done(null); return; }
    cache.cptec = pickCptecCity(reply, place.name, uf);
    done(cache.cptec);
  });
}

function fresh(reading, place, now) {
  return !!reading && now - reading.at <= MAX_AGE && reading.at - now <= HOUR &&
    km(place.latitude, place.longitude, reading.station.latitude, reading.station.longitude) <= MAX_KM;
}

// What an INMET station near the place measured, or null.
function fromInmet(place, uf, done) {
  if (!uf) { done(null); return; }
  ibgeCode(place, uf, function (code) {
    if (!code) { done(null); return; }
    net.getJson(INMET + '/' + code, MAX_REPLY, function (err, reply) {
      var r = err ? null : parseInmet(reply);
      if (r) r.source = 'inmet';
      done(fresh(r, place, Date.now()) ? r : null);
    });
  });
}

// The nearest airport's METAR, or null.
function fromMetar(place, done) {
  var d = 0.3; // about 33 km
  var box = [place.latitude - d, place.longitude - d, place.latitude + d, place.longitude + d]
    .map(function (v) { return Math.round(v * 1000) / 1000; }).join(',');
  net.getJson(METAR + '?bbox=' + box + '&format=json', MAX_REPLY, function (err, reply) {
    var now = Date.now();
    var best = null;
    var bestKm = Infinity;
    (err || !Array.isArray(reply) ? [] : reply).forEach(function (m) {
      var r = parseMetar(m);
      if (!fresh(r, place, now)) return;
      var dist = km(place.latitude, place.longitude, r.station.latitude, r.station.longitude);
      if (dist < bestKm) { best = r; bestKm = dist; }
    });
    done(best);
  });
}

// The date at the place, as CPTEC writes it. Brazil's zones are UTC−2 to
// UTC−5; the longitude gives a close enough offset for "which day".
function localDate(ms, lon) {
  var d = new Date(ms + Math.round(lon / 15) * HOUR);
  function two(n) { return (n < 10 ? '0' : '') + n; }
  return d.getUTCFullYear() + '-' + two(d.getUTCMonth() + 1) + '-' + two(d.getUTCDate());
}

function fromCptec(place, uf, done) {
  if (!uf) { done(null); return; }
  cptecCity(place, uf, function (id) {
    if (!id) { done(null); return; }
    net.getJson(CPTEC + '/clima/previsao/' + id, MAX_REPLY, function (err, reply) {
      done(err ? null : parseCptec(reply, localDate(Date.now(), place.longitude)));
    });
  });
}

// Everything for one place: done(err, facts). The measured hour wins for
// "now"; CPTEC for the day; Open-Meteo fills what is missing.
//   { temp, kind?, text?, day, max?, min?, forecast?, forecastKind?,
//     humidity?, rain?, sources: { now: {...}, day?: {...} } }
function gather(place, done) {
  var uf = brazilState(place);
  var measured = null;
  var day = null;
  var pending = 2;
  function step() {
    if (--pending > 0) return;
    if (measured && day) { finish(null, null); return; }
    net.getJson(forecastUrl(place), MAX_REPLY, function (err, reply) { finish(err, err ? null : parseForecast(reply)); });
  }
  function finish(err, model) {
    var out = {};
    var sources = {};
    if (measured) {
      out.temp = degrees(measured.temp);
      var kind = measured.kind || null;
      var text = measured.text || null;
      if (!kind && measured.rain > 0) {
        // Under 0.5 mm in the hour is light rain (the usual threshold).
        kind = measured.rain < 0.5 ? 'drizzle' : 'rain';
        text = measured.rain < 0.5 ? 'Chuva fraca' : 'Chuva';
      }
      if (!kind) {
        kind = skyFromSun(measured.radiation, measured.at, measured.station.latitude, measured.station.longitude);
        text = kind ? KIND_TEXT[kind] : null;
      }
      if (kind) { out.kind = kind; out.text = text; }
      if (measured.humidity !== undefined) out.humidity = measured.humidity;
      if (measured.rain !== undefined) out.rain = measured.rain;
      sources.now = { kind: measured.source, code: measured.station.code, name: measured.station.name, at: measured.at };
    } else if (model) {
      out.temp = model.temp;
      if (model.kind) { out.kind = model.kind; out.text = model.text; }
      sources.now = { kind: 'open-meteo' };
    }
    if (out.temp === undefined) {
      done(err || new Error('nenhuma fonte deu a temperatura'));
      return;
    }
    if (day) {
      out.max = day.max;
      out.min = day.min;
      if (day.kind) out.forecastKind = day.kind;
      if (day.text) out.forecast = day.text;
      sources.day = { kind: 'cptec' };
    } else if (model && model.max !== undefined && model.min !== undefined) {
      out.max = model.max;
      out.min = model.min;
      sources.day = { kind: 'open-meteo' };
    }
    // Without a sky for the hour (the sun too low for the estimate), the
    // day's forecast gives the icon, but never rain the station did not see.
    var wet = day && (day.kind === 'rain' || day.kind === 'drizzle' || day.kind === 'storm');
    if (!out.kind && day && day.kind && !(wet && measured && measured.rain === 0)) {
      out.kind = day.kind;
      out.text = KIND_TEXT[day.kind];
    }
    out.day = sunElevation(Date.now(), place.latitude, place.longitude) > -0.833;
    out.sources = sources;
    done(null, out);
  }
  fromInmet(place, uf, function (r) {
    if (r) { measured = r; step(); return; }
    fromMetar(place, function (m) { measured = m; step(); });
  });
  fromCptec(place, uf, function (d) { day = d; step(); });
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
  gather(p, function (err, facts) {
    if (mine !== asked) return;
    if (facts) {
      facts.place = p.name;
      facts.at = Date.now();
      now = facts;
    } else if (!now || now.place !== p.name || now.error) {
      // Keeps the last reading for the same place through a short outage.
      now = { place: p.name, error: failure(err).message };
    }
    listener(now);
    timer = setTimeout(refresh, facts ? REFRESH : RETRY);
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
  brazilState: brazilState,
  parseForecast: parseForecast,
  parsePlaces: parsePlaces,
  parseInmet: parseInmet,
  parseMetar: parseMetar,
  parseCptec: parseCptec,
  pickCptecCity: pickCptecCity,
  pickIbge: pickIbge,
  airportName: airportName,
  sunElevation: sunElevation,
  skyFromSun: skyFromSun,
  localDate: localDate,
  search: search,
  use: use,
  watch: watch,
  refresh: refresh,
  current: current
};
