// Updates Minha TV on the TV itself, without a computer. The "LG TV" workflow
// publishes each build of main as the fixed GitHub release lgtv-latest
// (minha-tv.ipk and version.json); this downloads the package, checks its
// size and SHA-256, installs it with the TV's own installer, applies root to
// the service again and restarts Minha TV's scripts.
//
// The background videos and images are not in git (see README), so the
// package from GitHub lacks them and the installer would delete them. Files
// under themes/ that the new package does not have are set aside in the data
// folder during the install and put back afterwards; if the server stops
// half way, the next start puts them back.
//
// Runs inside the phone server (root). ES5 and core modules only.
var fs = require('fs');
var path = require('path');
var url = require('url');
var http = require('http');
var https = require('https');
var tls = require('tls');
var crypto = require('crypto');
var childProcess = require('child_process');
var common = require('./common');

var RELEASE = process.env.MINHA_TV_RELEASE ||
  'https://github.com/marianovale/rea/releases/download/lgtv-latest/';
var SERVICE_ID = common.APP_ID + '.service';
var ELEVATE = process.env.MINHA_TV_ELEVATE ||
  '/media/developer/apps/usr/palm/services/org.webosbrew.hbchannel.service/elevate-service';
// Where install.sh --autostart puts tv/autostart.sh.
var INITD = process.env.MINHA_TV_INITD || '/var/lib/webosbrew/init.d/minha-tv';
var KEEP_DIR = path.join(common.DATA_DIR, 'update-keep');
var IPK_FILE = path.join(common.DATA_DIR, 'update.ipk');
var RESULT_FILE = path.join(common.DATA_DIR, 'update-result.json');
var RESTART_FILE = path.join(common.DATA_DIR, 'restart.sh');

var MAX_INFO = 64 * 1024;
// The package carries no videos; it is a few hundred KB.
var MAX_IPK = 32 * 1024 * 1024;
var MAX_REDIRECTS = 5;
var NET_TIMEOUT = 30000;
var INSTALL_TIMEOUT = 180000;

var VERSION = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/;
var APP_FILE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

// ---- Versions and the release description ----------------------------------

function parseVersion(value) {
  var m = typeof value === 'string' && VERSION.exec(value);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// Whether version a is newer than b (both "x.y.z").
function newer(a, b) {
  var x = parseVersion(a);
  var y = parseVersion(b);
  if (!x || !y) return false;
  for (var i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i];
  }
  return false;
}

// version.json from the release: { version, sha256, size, appFiles }, where
// appFiles are the package's files relative to the app folder.
function parseInfo(text) {
  var info;
  try { info = JSON.parse(text); } catch (e) { return { error: 'version.json não é JSON' }; }
  if (!info || typeof info !== 'object') return { error: 'version.json vazio' };
  if (!parseVersion(info.version)) return { error: 'version.json sem versão válida' };
  if (typeof info.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(info.sha256)) {
    return { error: 'version.json sem SHA-256 válido' };
  }
  if (typeof info.size !== 'number' || info.size % 1 !== 0 || info.size <= 0 || info.size > MAX_IPK) {
    return { error: 'version.json com tamanho inválido' };
  }
  if (!Array.isArray(info.appFiles) || !info.appFiles.length || !info.appFiles.every(function (f) {
    return typeof f === 'string' && APP_FILE.test(f) && f.split('/').indexOf('..') < 0;
  })) {
    return { error: 'version.json sem a lista de arquivos do app' };
  }
  return { info: { version: info.version, sha256: info.sha256, size: info.size, appFiles: info.appFiles } };
}

function installedVersion() {
  try {
    var version = JSON.parse(fs.readFileSync(path.join(common.APP_DIR, 'appinfo.json'), 'utf8')).version;
    return parseVersion(version) ? version : null;
  } catch (e) {
    return null;
  }
}

// ---- Downloads ---------------------------------------------------------------

// Root certificates for HTTPS. The TV's Node.js carries the roots of its
// release year, without the ones GitHub and its file host use now (seen on a
// UM7520: UNABLE_TO_GET_ISSUER_CERT_LOCALLY). Giving `ca` replaces Node's
// list, so it gets certs.pem (shipped with the package), the TV system's
// store, and Node's own list where Node can tell it (12.3 and later).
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

// GETs address, following GitHub's redirect to its file host, and hands the
// body to onData in chunks; done(err) once, at the end.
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
    headers: { 'User-Agent': 'minha-tv-updater', Accept: '*/*' }
  };
  if (client === https && roots().length) options.ca = roots();
  var req = client.get(options, function (res) {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      if ((hops || 0) >= MAX_REDIRECTS) { finish(new Error('o GitHub redirecionou demais')); return; }
      finished = true;
      get(url.resolve(address, res.headers.location), limit, onData, done, (hops || 0) + 1);
      return;
    }
    if (res.statusCode !== 200) {
      res.resume();
      finish(new Error(res.statusCode === 404
        ? 'o GitHub ainda não tem a versão para a TV (release lgtv-latest)'
        : 'o GitHub respondeu HTTP ' + res.statusCode));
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
  req.setTimeout(NET_TIMEOUT, function () {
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

// Downloads the package to file and checks it against version.json.
function download(address, file, info, done) {
  var out = fs.createWriteStream(file);
  var hash = crypto.createHash('sha256');
  var received = 0;
  var failed = null;
  out.on('error', function (e) { failed = failed || e; });
  get(address, info.size, function (chunk) {
    received += chunk.length;
    hash.update(chunk);
    out.write(chunk);
  }, function (err) {
    out.end(function () {
      err = err || (failed && new Error('não consegui gravar na TV'));
      if (!err && received !== info.size) err = new Error('download incompleto');
      if (!err && hash.digest('hex') !== info.sha256) err = new Error('o pacote baixado não confere (SHA-256)');
      done(err);
    });
  });
}

// ---- Files the package does not carry ----------------------------------------

function walk(dir, rel, out) {
  var names;
  try { names = fs.readdirSync(dir); } catch (e) { return out; }
  names.sort().forEach(function (name) {
    var full = path.join(dir, name);
    var relName = rel ? rel + '/' + name : name;
    if (fs.statSync(full).isDirectory()) walk(full, relName, out);
    else out.push(relName);
  });
  return out;
}

// Rename, or copy across file systems, in 1 MB chunks (videos are large).
function move(from, to) {
  common.mkdirp(path.dirname(to));
  try {
    fs.renameSync(from, to);
    return;
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
  }
  var buffer = Buffer.alloc ? Buffer.alloc(1024 * 1024) : new Buffer(1024 * 1024);
  var src = fs.openSync(from, 'r');
  var dst = fs.openSync(to, 'w');
  try {
    var n;
    while ((n = fs.readSync(src, buffer, 0, buffer.length, null)) > 0) fs.writeSync(dst, buffer, 0, n);
  } finally {
    fs.closeSync(src);
    fs.closeSync(dst);
  }
  fs.unlinkSync(from);
}

// Moves the app's theme files that the new package lacks (the local
// backgrounds) to keepDir. Returns their paths, relative to the app.
function setAside(appDir, keepDir, appFiles) {
  var wanted = {};
  appFiles.forEach(function (f) { wanted[f] = true; });
  var extra = walk(path.join(appDir, 'themes'), 'themes', []).filter(function (rel) { return !wanted[rel]; });
  extra.forEach(function (rel) { move(path.join(appDir, rel), path.join(keepDir, rel)); });
  return extra;
}

// Puts back what setAside kept, where the installed app has nothing of its
// own, and removes keepDir. Returns how many files came back, or null when
// the app is not installed (then keepDir stays, so nothing is lost).
function putBack(appDir, keepDir) {
  if (!fs.existsSync(keepDir)) return 0;
  if (!fs.existsSync(path.join(appDir, 'appinfo.json'))) return null;
  var restored = 0;
  walk(keepDir, '', []).forEach(function (rel) {
    var to = path.join(appDir, rel);
    if (fs.existsSync(to)) return; // the new version ships its own
    move(path.join(keepDir, rel), to);
    restored++;
  });
  common.rmrf(keepDir);
  return restored;
}

// ---- Install and restart -----------------------------------------------------

// The TV's installer answers several times while it works; wait for the
// final state (the same test as install.sh).
function install(ipk, done) {
  var child = childProcess.spawn('luna-send', ['-i', 'luna://com.webos.appInstallService/dev/install',
    JSON.stringify({ id: common.APP_ID, ipkUrl: ipk, subscribe: true })], { stdio: ['ignore', 'pipe', 'pipe'] });
  var out = '';
  var finished = false;
  var timer = setTimeout(function () { finish('demorou demais'); }, INSTALL_TIMEOUT);
  function finish(problem) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    try { child.kill(); } catch (e) { /* already gone */ }
    done(problem ? new Error('a instalação não terminou (' + problem + '): ' + out.slice(-300).trim()) : null);
  }
  function read(chunk) {
    out += chunk;
    if (/"state": ?"installed"/.test(out)) finish(null);
    else if (/fail|"returnValue": ?false/i.test(out)) finish('falhou');
  }
  child.stdout.on('data', read);
  child.stderr.on('data', read);
  child.on('error', function (e) { finish(e.message); });
  child.on('close', function () { finish('o instalador saiu'); });
}

// The installer resets the service's permissions; Homebrew Channel grants
// root again (install.sh does the same).
function elevate(done) {
  if (!fs.existsSync(ELEVATE)) { done(); return; }
  childProcess.execFile(ELEVATE, [SERVICE_ID], { timeout: 60000 }, function () { done(); });
}

// Restarts tv/autostart.sh as install.sh --autostart does: it applies root,
// runs the new server and reopens Minha TV, which the installer closed. The
// script runs from a file, detached, so the pkill patterns do not match its
// own command line and it outlives this server. Without the boot script
// (no --autostart) it only reopens Minha TV and returns false.
function restart() {
  if (!fs.existsSync(INITD)) {
    common.luna('luna://com.webos.applicationManager/launch', { id: common.APP_ID }, function () {});
    return false;
  }
  var fresh = path.join(__dirname, 'autostart.sh');
  if (fs.existsSync(fresh)) {
    fs.writeFileSync(INITD + '.new', fs.readFileSync(fresh), { mode: 493 });
    fs.chmodSync(INITD + '.new', 493);
    fs.renameSync(INITD + '.new', INITD);
  }
  fs.writeFileSync(RESTART_FILE, [
    'sleep 1',
    "pkill -f '[w]ebosbrew/init.d/minha-tv'",
    "pkill -f '[t]vpower/power/getPowerState'",
    "pkill -f '[i]o.github.marianovale.lgtv.service/server.js'",
    "nohup sh '" + INITD + "' >/dev/null 2>&1 </dev/null &",
    ''
  ].join('\n'));
  childProcess.spawn('sh', [RESTART_FILE], { detached: true, stdio: 'ignore' }).unref();
  return true;
}

// ---- The update, one at a time -----------------------------------------------

var BUSY = { checking: true, downloading: true, installing: true, restarting: true };
var status = { state: 'idle', message: '' };
var listener = function () {};

function current() {
  var s = { state: status.state, message: status.message, installed: installedVersion() };
  if (status.latest) s.latest = status.latest;
  return s;
}

function set(state, message, latest) {
  status = { state: state, message: message, latest: latest || status.latest };
  listener(current());
}

function cleanup() {
  try { fs.unlinkSync(IPK_FILE); } catch (e) { /* not downloaded */ }
}

function failed(err) {
  cleanup();
  var back = null;
  try { back = putBack(common.APP_DIR, KEEP_DIR); } catch (e) { /* reported below */ }
  var note = back === null && fs.existsSync(KEEP_DIR)
    ? ' Seus fundos estão guardados em ' + KEEP_DIR + '.'
    : '';
  set('failed', 'Não foi possível atualizar: ' + (err && err.message || err) + '.' + note);
}

// Starts an update; onChange gets each status. Returns false when one is
// already running.
function start(onChange) {
  if (BUSY[status.state]) return false;
  listener = onChange || function () {};
  var installed = installedVersion();
  status = { state: 'idle', message: '' };
  set('checking', 'Procurando atualização…');
  getText(RELEASE + 'version.json', MAX_INFO, function (err, text) {
    if (err) { failed(err); return; }
    var parsed = parseInfo(text);
    if (parsed.error) { failed(parsed.error); return; }
    var info = parsed.info;
    if (!installed) { failed('não achei a versão instalada'); return; }
    if (!newer(info.version, installed)) {
      set('current', 'Já está na versão mais nova (' + installed + ').', info.version);
      return;
    }
    var free = common.freeBytes();
    if (free !== null && free < info.size * 2 + 10 * 1024 * 1024) { failed('pouco espaço livre na TV'); return; }
    set('downloading', 'Baixando a versão ' + info.version + '…', info.version);
    download(RELEASE + 'minha-tv.ipk', IPK_FILE, info, function (err) {
      if (err) { failed(err); return; }
      set('installing', 'Instalando a versão ' + info.version + '. A Minha TV fecha e abre de novo.');
      try {
        putBack(common.APP_DIR, KEEP_DIR); // anything left by an update that stopped
        setAside(common.APP_DIR, KEEP_DIR, info.appFiles);
      } catch (e) {
        failed('não consegui guardar os fundos (' + e.message + ')');
        return;
      }
      install(IPK_FILE, function (err) {
        if (err) { failed(err); return; }
        cleanup();
        var back = putBack(common.APP_DIR, KEEP_DIR);
        if (back === null) { failed('o app sumiu depois da instalação'); return; }
        elevate(function () {
          fs.writeFileSync(RESULT_FILE, JSON.stringify({ from: installed, to: info.version }) + '\n');
          set('restarting', 'Versão ' + info.version + ' instalada. Reiniciando a Minha TV…');
          setTimeout(function () {
            try {
              if (restart()) return; // the new server reports the result
              fs.unlinkSync(RESULT_FILE);
              set('updated', 'Atualizada da versão ' + installed + ' para a ' + info.version + '.');
            } catch (e) {
              set('failed', 'Instalada, mas não reiniciou: ' + e.message + '. Desligue e ligue a TV.');
            }
          }, 300);
        });
      });
    });
  });
  return true;
}

// At server start: finish what an update that stopped half way left, and
// report the update that restarted this server.
function recover() {
  try { putBack(common.APP_DIR, KEEP_DIR); } catch (e) { /* tried again at the next update */ }
  cleanup();
  try {
    var result = JSON.parse(fs.readFileSync(RESULT_FILE, 'utf8'));
    fs.unlinkSync(RESULT_FILE);
    if (result.to === installedVersion()) {
      status = { state: 'updated', message: 'Atualizada da versão ' + result.from + ' para a ' + result.to + '.' };
    }
  } catch (e) { /* no update just happened */ }
}

module.exports = {
  newer: newer,
  parseInfo: parseInfo,
  setAside: setAside,
  putBack: putBack,
  start: start,
  status: current,
  recover: recover
};
