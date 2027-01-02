// An input with no signal (the TV box or the Xbox switched off) brings
// Minha TV back, instead of leaving LG's "Sem sinal" screen in front.
//
// How the TV tells it (webOS 4, seen on the 65UM7520):
//   - the front app comes from applicationManager/getForegroundAppInfo;
//     each input has its own LG app (com.webos.app.hdmi1 …);
//   - that app opens an input session and asks
//     com.webos.service.tv.externaldevice/input/getSignalState for it, which
//     answers { signalState: { screensaverType: "NO_SIGNAL",
//     videoSignalState: "bad" } }. The call answers only for the session's
//     own id (any other id is "Not applicable state"), and the one place
//     that id shows is the input app's log (/var/log/inputcommon):
//     "… (com.webos.app.hdmi1) - …onResponseGetVideoState:<id>".
//
// Only NO_SIGNAL counts: while a device is waking the state is first
// "bad" with NO_SCREEN_SAVER (seen on the Xbox: 3.1 s, then NO_SIGNAL at
// 4.4 s), so LG has already waited for the HDMI handshake when it says
// NO_SIGNAL. LG then draws its screen about 1.5 s later; coming back at
// once (GRACE 0) gets there first. Without a session id (the log changed), nothing happens: LG's own
// screen stays, as before. ES5 and core modules only (Node.js 0.12).
var childProcess = require('child_process');
var fs = require('fs');
var common = require('./common');

var FOREGROUND = 'luna://com.webos.applicationManager/getForegroundAppInfo';
var SIGNAL = 'luna://com.webos.service.tv.externaldevice/input/getSignalState';
var LAUNCH = 'luna://com.webos.applicationManager/launch';
var LOG = process.env.MINHA_TV_INPUT_LOG || '/var/log/inputcommon';
var GRACE = Number(process.env.MINHA_TV_NOSIGNAL_GRACE || 0);
var FIND_EVERY = Number(process.env.MINHA_TV_NOSIGNAL_POLL || 1000);
var FIND_TRIES = 15;
var RESTART = 5000;
var MAX_LOG = 512 * 1024; // the log's tail, where the newest session is
var INPUT_APP = /^com\.webos\.app\.(hdmi\d+|externalinput\.[a-z0-9]+)$/;

// ---- Facts from the TV's replies and log ---------------------------------

function isInputApp(appId) {
  return typeof appId === 'string' && INPUT_APP.test(appId);
}

// The newest input session an input app logged, or null.
function sessionFrom(logText, appId) {
  var tag = '(' + appId + ') - ';
  var mark = 'onResponseGetVideoState:';
  var lines = String(logText || '').split('\n');
  for (var i = lines.length - 1; i >= 0; i--) {
    var line = lines[i];
    var at = line.indexOf(tag);
    if (at < 0) continue;
    var m = line.lastIndexOf(mark);
    if (m < at) continue;
    var id = /^[A-Za-z0-9_]+/.exec(line.slice(m + mark.length));
    if (id) return id[0];
  }
  return null;
}

// getSignalState's reply -> true (no signal), false (a picture) or null
// (the call did not answer for this session).
function noSignal(reply) {
  if (!reply || reply.returnValue === false || !reply.signalState) return null;
  var s = reply.signalState;
  return s.screensaverType === 'NO_SIGNAL';
}

function readTail(file) {
  try {
    var size = fs.statSync(file).size;
    var start = Math.max(0, size - MAX_LOG);
    var fd = fs.openSync(file, 'r');
    var buf = new Buffer(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch (e) {
    return '';
  }
}

// ---- Subscriptions ---------------------------------------------------------

// A luna subscription through luna-send -i: each reply is one JSON line.
function subscribe(uri, payload, onReply, onEnd) {
  var child = childProcess.spawn('luna-send', ['-i', uri, JSON.stringify(payload)], { stdio: ['ignore', 'pipe', 'ignore'] });
  var rest = '';
  var ended = false;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', function (chunk) {
    var lines = (rest + chunk).split('\n');
    rest = lines.pop();
    lines.forEach(function (line) {
      if (!line.trim()) return;
      var reply;
      try { reply = JSON.parse(line); } catch (e) { return; }
      onReply(reply);
    });
  });
  function end() {
    if (ended) return;
    ended = true;
    if (onEnd) onEnd();
  }
  child.on('error', end);
  child.on('exit', end);
  return {
    stop: function () {
      ended = true;
      try { child.kill(); } catch (e) { /* already gone */ }
    }
  };
}

// ---- The watcher -----------------------------------------------------------

var front = null;      // the app in front
var watching = null;   // { appId, since, find, sub, timer }
var foreground = null;
var stopped = true;

function stopInput() {
  if (!watching) return;
  clearTimeout(watching.find);
  clearTimeout(watching.timer);
  if (watching.sub) watching.sub.stop();
  watching = null;
}

function bringBack(appId) {
  stopInput();
  common.luna(LAUNCH, { id: common.APP_ID, params: { noSignal: appId } }, function (err) {
    if (err) console.error('sem sinal: não consegui abrir a Minha TV: ' + err.message);
  });
}

function watchSignal(w, session) {
  w.sub = subscribe(SIGNAL, { externalInputId: session, subscribe: true }, function (reply) {
    if (watching !== w) return;
    var none = noSignal(reply);
    if (none === null) {
      // Not this session (a newer one may not be logged yet): look again.
      w.sub.stop();
      w.sub = null;
      w.tries++;
      if (w.tries < FIND_TRIES) w.find = setTimeout(function () { findSession(w); }, FIND_EVERY);
      return;
    }
    clearTimeout(w.timer);
    if (none) {
      w.timer = setTimeout(function () {
        if (watching === w) bringBack(w.appId);
      }, Math.max(0, w.since + GRACE - Date.now()));
    }
  });
}

function findSession(w) {
  if (watching !== w) return;
  var session = sessionFrom(readTail(LOG), w.appId);
  if (session) { watchSignal(w, session); return; }
  w.tries++;
  if (w.tries < FIND_TRIES) w.find = setTimeout(function () { findSession(w); }, FIND_EVERY);
}

function onFront(appId) {
  if (appId === front) return;
  front = appId;
  stopInput();
  if (!isInputApp(appId)) return;
  watching = { appId: appId, since: Date.now(), tries: 0, find: null, sub: null, timer: null };
  var w = watching;
  // The app logs its session a moment after it comes to the front.
  w.find = setTimeout(function () { findSession(w); }, FIND_EVERY);
}

function start() {
  if (!stopped) return;
  stopped = false;
  // The subscriptions are luna-send children: they go with the server.
  process.on('exit', stop);
  (function follow() {
    if (stopped) return;
    foreground = subscribe(FOREGROUND, { subscribe: true }, function (reply) {
      if (reply && typeof reply.appId === 'string') onFront(reply.appId);
    }, function () {
      foreground = null;
      if (!stopped) setTimeout(follow, RESTART);
    });
  })();
}

function stop() {
  stopped = true;
  stopInput();
  if (foreground) foreground.stop();
  foreground = null;
  front = null;
}

module.exports = {
  isInputApp: isInputApp,
  sessionFrom: sessionFrom,
  noSignal: noSignal,
  start: start,
  stop: stop
};
