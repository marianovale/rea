// HTTPS downloads for the phone server: the update from GitHub (update.js)
// and the weather (weather.js). ES5 and core modules only.
//
// Root certificates: the TV's Node.js carries the roots of its release year,
// without the ones GitHub and its file host use now (seen on a UM7520:
// UNABLE_TO_GET_ISSUER_CERT_LOCALLY). Giving `ca` replaces Node's list, so
// requests get certs.pem (shipped with the package), the TV system's store,
// and Node's own list where Node can tell it (12.3 and later).
var fs = require('fs');
var path = require('path');
var url = require('url');
var http = require('http');
var https = require('https');
var tls = require('tls');

var MAX_REDIRECTS = 5;
var TIMEOUT = 30000;
var CA_FILES = process.env.MINHA_TV_CA_FILES !== undefined
  ? process.env.MINHA_TV_CA_FILES.split(':').filter(Boolean)
  : [path.join(__dirname, 'certs.pem'), '/etc/ssl/certs/ca-certificates.crt'];
var PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
var caList = null;

function roots() {
  if (caList) return caList;
  caList = [];
  CA_FILES.forEach(function (file) {
    var text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return; }
    caList = caList.concat(text.match(PEM) || []);
  });
  if (caList.length && tls.rootCertificates) caList = caList.concat(tls.rootCertificates);
  return caList;
}

function netError(e, host) {
  var code = e && e.code;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'ENETUNREACH') {
    return new Error('a TV está sem internet');
  }
  return new Error('não consegui falar com ' + host + ' (' + (code || (e && e.message) || e) + ')');
}

// GETs address, following redirects (GitHub sends release files to its file
// host), and hands the body to onData in chunks; done(err) once, at the end.
// An HTTP error carries its code in err.status.
function get(address, limit, onData, done, hops) {
  var parsed = url.parse(address);
  var client = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
  var finished = false;
  function finish(err) {
    if (finished) return;
    finished = true;
    done(err);
  }
  if (!client) { finish(new Error('endereço inválido: ' + address)); return; }
  var options = {
    protocol: parsed.protocol,
    hostname: parsed.hostname,
    port: parsed.port,
    path: parsed.path,
    headers: { 'User-Agent': 'minha-tv', Accept: '*/*' }
  };
  if (client === https && roots().length) options.ca = roots();
  var req = client.get(options, function (res) {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      if ((hops || 0) >= MAX_REDIRECTS) { finish(new Error(parsed.hostname + ' redirecionou demais')); return; }
      finished = true;
      get(url.resolve(address, res.headers.location), limit, onData, done, (hops || 0) + 1);
      return;
    }
    if (res.statusCode !== 200) {
      res.resume();
      var err = new Error(parsed.hostname + ' respondeu HTTP ' + res.statusCode);
      err.status = res.statusCode;
      finish(err);
      return;
    }
    var received = 0;
    res.on('data', function (chunk) {
      if (finished) return;
      received += chunk.length;
      if (received > limit) {
        finish(new Error('arquivo maior que o esperado'));
        req.abort();
        return;
      }
      onData(chunk);
    });
    res.on('end', function () { finish(null); });
    res.on('error', function (e) { finish(netError(e, parsed.hostname)); });
  });
  req.setTimeout(TIMEOUT, function () {
    finish(new Error('a conexão com ' + parsed.hostname + ' parou'));
    req.abort();
  });
  req.on('error', function (e) { finish(netError(e, parsed.hostname)); });
}

function getText(address, limit, done) {
  var chunks = [];
  get(address, limit, function (chunk) { chunks.push(chunk); }, function (err) {
    done(err, err ? null : Buffer.concat(chunks).toString('utf8'));
  });
}

// JSON from address; done(err, value).
function getJson(address, limit, done) {
  getText(address, limit, function (err, text) {
    if (err) { done(err); return; }
    var value;
    try { value = JSON.parse(text); } catch (e) { done(new Error('resposta inválida de ' + url.parse(address).hostname)); return; }
    done(null, value);
  });
}

module.exports = { get: get, getText: getText, getJson: getJson };
