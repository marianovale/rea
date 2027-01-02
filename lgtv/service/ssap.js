// The phone as the TV's remote and keyboard. webOS has its own API for
// remote apps (LG Connect Apps, "SSAP"): a WebSocket on port 3000 of the TV,
// the one LG's phone app uses. The phone server talks to it on 127.0.0.1:
//
//   1. register with a manifest (ssap-pairing.json, from lgtv2, MIT; see
//      ssap-pairing.LICENSE). The first time the TV asks the owner to allow
//      it; the key it then gives is kept in the data folder, and later
//      connections need no prompt.
//   2. buttons (arrows, OK, Back, Home, volume…) go through the socket that
//      ssap://com.webos.service.networkinput/getPointerInputSocket names, as
//      "type:button\nname:UP\n\n" messages;
//   3. text goes to the field on screen with ssap://com.webos.service.ime/
//      insertText, deleteCharacters and sendEnterKey.
//
// This module owns that protocol: the server only asks for a button or
// text and gets back a status { state, message }. ES5 and core modules only;
// a small WebSocket client (RFC 6455, text frames) is included for that.
var fs = require('fs');
var path = require('path');
var net = require('net');
var url = require('url');
var crypto = require('crypto');
var common = require('./common');

var HOST = process.env.MINHA_TV_SSAP_HOST || '127.0.0.1';
var PORT = process.env.MINHA_TV_SSAP_PORT !== undefined ? Number(process.env.MINHA_TV_SSAP_PORT) : 3000;
var KEY_FILE = path.join(common.DATA_DIR, 'ssap-key');
var PAIRING = path.join(__dirname, 'ssap-pairing.json');
var CONNECT_TIMEOUT = 10000;
var REQUEST_TIMEOUT = 10000;
// The owner has this long to answer the TV's "allow?" prompt.
var PROMPT_TIMEOUT = 60000;
// Sockets close after this long without a command, and open again on the next.
var IDLE = 5 * 60 * 1000;
var MAX_MESSAGE = 1024 * 1024;
var MAX_TEXT = 500;

// The buttons the phone page offers, by the pointer socket's names.
var BUTTONS = ['UP', 'DOWN', 'LEFT', 'RIGHT', 'ENTER', 'BACK', 'HOME', 'EXIT', 'MENU', 'INFO',
  'VOLUMEUP', 'VOLUMEDOWN', 'MUTE', 'CHANNELUP', 'CHANNELDOWN', 'PLAY', 'PAUSE', 'STOP',
  'REWIND', 'FASTFORWARD', 'RED', 'GREEN', 'YELLOW', 'BLUE',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

function bytes(text) {
  return Buffer.from && Buffer.from !== Uint8Array.from ? Buffer.from(text) : new Buffer(text);
}

// ---- WebSocket client (RFC 6455) -------------------------------------------

var GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// Opens ws://host:port/path; done(err, ws) once. ws.send(text), ws.close();
// set ws.onmessage(text) and ws.onclose(err) to hear from it.
function wsOpen(address, done) {
  var u = url.parse(address);
  if (u.protocol !== 'ws:' || !u.hostname) {
    done(new Error('a TV deu um endereço que não sei abrir: ' + address));
    return;
  }
  var key = crypto.randomBytes(16).toString('base64');
  var expected = crypto.createHash('sha1').update(key + GUID).digest('base64');
  var socket = net.connect(Number(u.port) || 80, u.hostname);
  var buffer = bytes('');
  var parts = [];
  var open = false;
  var closed = false;
  var answered = false;
  var ws = {
    onmessage: function () {},
    onclose: function () {},
    send: function (text) { frame(1, bytes(text)); },
    close: function () { finish(null); }
  };

  function reply(err) {
    if (answered) return;
    answered = true;
    done(err, err ? null : ws);
  }

  function finish(err) {
    if (closed) return;
    closed = true;
    socket.destroy();
    if (!open) reply(err || new Error('a conexão fechou'));
    else ws.onclose(err);
  }

  function frame(opcode, payload) {
    if (closed) return;
    var head;
    var n = payload.length;
    if (n < 126) {
      head = bytes([0x80 | opcode, 0x80 | n]);
    } else if (n < 65536) {
      head = bytes([0x80 | opcode, 0x80 | 126, n >> 8, n & 0xff]);
    } else {
      head = bytes([0x80 | opcode, 0x80 | 127, 0, 0, 0, 0, (n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
    }
    // Client frames are always masked.
    var mask = crypto.randomBytes(4);
    var body = bytes(payload);
    for (var i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
    socket.write(Buffer.concat([head, mask, body]));
  }

  function handshake() {
    var text = buffer.toString('binary');
    var end = text.indexOf('\r\n\r\n');
    if (end < 0) {
      if (buffer.length > 16384) finish(new Error('resposta inválida da TV'));
      return false;
    }
    var lines = text.slice(0, end).split('\r\n');
    var accept = null;
    for (var i = 1; i < lines.length; i++) {
      var m = /^sec-websocket-accept:\s*(\S+)/i.exec(lines[i]);
      if (m) accept = m[1];
    }
    if (!/^HTTP\/1\.1 101/.test(lines[0]) || accept !== expected) {
      finish(new Error('a TV recusou a conexão (' + lines[0] + ')'));
      return false;
    }
    buffer = buffer.slice(end + 4);
    open = true;
    socket.setTimeout(0);
    reply(null);
    return true;
  }

  function frames() {
    while (!closed && buffer.length >= 2) {
      var b0 = buffer[0];
      var b1 = buffer[1];
      var len = b1 & 0x7f;
      var at = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        len = buffer.readUInt32BE(2) * 4294967296 + buffer.readUInt32BE(6);
        at = 10;
      }
      if (len > MAX_MESSAGE) { finish(new Error('mensagem grande demais da TV')); return; }
      var mask = null;
      if (b1 & 0x80) {
        if (buffer.length < at + 4) return;
        mask = buffer.slice(at, at + 4);
        at += 4;
      }
      if (buffer.length < at + len) return;
      var payload = bytes(buffer.slice(at, at + len));
      if (mask) for (var i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buffer = buffer.slice(at + len);
      var opcode = b0 & 0x0f;
      if (opcode === 8) { finish(null); return; }
      if (opcode === 9) { frame(10, payload); continue; }
      if (opcode === 10) continue;
      parts.push(payload);
      if (b0 & 0x80) {
        var message = Buffer.concat(parts).toString('utf8');
        parts = [];
        ws.onmessage(message);
      }
    }
  }

  socket.setTimeout(CONNECT_TIMEOUT, function () { finish(new Error('a TV não respondeu a tempo')); });
  socket.on('connect', function () {
    socket.write('GET ' + (u.path || '/') + ' HTTP/1.1\r\n' +
      'Host: ' + u.host + '\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Key: ' + key + '\r\n' +
      'Sec-WebSocket-Version: 13\r\n\r\n');
  });
  socket.on('data', function (chunk) {
    buffer = Buffer.concat([buffer, chunk]);
    if (!open && !handshake()) return;
    frames();
  });
  socket.on('error', function (e) {
    finish(e.code === 'ECONNREFUSED'
      ? new Error('a TV não aceitou a conexão na porta ' + (u.port || 80) +
        ' (ligue "LG Connect Apps" nas configurações de rede da TV)')
      : e);
  });
  socket.on('close', function () { finish(null); });
}

// ---- The SSAP session --------------------------------------------------------

var status = { state: 'idle', message: '' };
var listener = function () {};
var main = null;      // the registered SSAP socket
var pointer = null;   // the button socket
var waiting = [];     // callbacks waiting for the session
var starting = false;
var pending = {};     // request id -> callback
var counter = 0;
var idleTimer = null;

function set(state, message) {
  if (status.state === state && status.message === message) return;
  status = { state: state, message: message };
  listener(current());
}

function current() {
  return { state: status.state, message: status.message, paired: !!readKey() };
}

function readKey() {
  try {
    var key = fs.readFileSync(KEY_FILE, 'utf8').trim();
    return /^[A-Za-z0-9+/=_-]{8,256}$/.test(key) ? key : null;
  } catch (e) {
    return null;
  }
}

function saveKey(key) {
  common.mkdirp(common.DATA_DIR);
  fs.writeFileSync(KEY_FILE + '.tmp', key + '\n', { mode: 384 });
  fs.renameSync(KEY_FILE + '.tmp', KEY_FILE);
}

function closeAll(err) {
  clearTimeout(idleTimer);
  var m = main;
  var p = pointer;
  main = null;
  pointer = null;
  if (m) m.close();
  if (p) p.close();
  var calls = pending;
  pending = {};
  Object.keys(calls).forEach(function (id) { calls[id](err || new Error('a conexão com a TV fechou')); });
}

function touch() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(function () {
    closeAll(null);
    if (status.state === 'ready') set('idle', '');
  }, IDLE);
}

function send(ws, type, uri, payload, done, timeout) {
  var id = type + '_' + (++counter);
  var timer = setTimeout(function () {
    if (!pending[id]) return;
    delete pending[id];
    done(new Error('a TV não respondeu'));
  }, timeout || REQUEST_TIMEOUT);
  pending[id] = function (err, message) {
    if (message && message.type === 'response' && type === 'register') return false; // the prompt is showing
    clearTimeout(timer);
    delete pending[id];
    done(err, message);
    return true;
  };
  var message = { type: type, id: id };
  if (uri) message.uri = uri;
  if (payload) message.payload = payload;
  ws.send(JSON.stringify(message));
  return id;
}

function onMessage(text) {
  var message;
  try { message = JSON.parse(text); } catch (e) { return; }
  var cb = message && pending[message.id];
  if (!cb) return;
  if (message.type === 'error') { cb(new Error(message.error || 'erro da TV')); return; }
  if (message.type === 'response' && message.payload && message.payload.pairingType === 'PROMPT') {
    set('pairing', 'Aceite o pedido na tela da TV para o celular virar controle.');
  }
  cb(null, message);
}

function register(ws, unsigned, done) {
  var pairing;
  try { pairing = JSON.parse(fs.readFileSync(PAIRING, 'utf8')); } catch (e) { done(new Error('faltou o ssap-pairing.json')); return; }
  if (unsigned) {
    // What lgtv2 sends when a TV refuses the signed manifest.
    delete pairing.manifest.signed;
    pairing.manifest.appVersion = '1.0';
    pairing.manifest.permissions.push('CONTROL_INPUT_TEXT', 'CONTROL_MOUSE_AND_KEYBOARD', 'READ_INSTALLED_APPS');
  }
  var key = readKey();
  if (key) pairing['client-key'] = key;
  send(ws, 'register', null, pairing, function (err, message) {
    if (err) {
      if (!unsigned && /blacklisted certificate/i.test(err.message)) { register(ws, true, done); return; }
      done(/403|cancel|denied|rejected/i.test(err.message) ? new Error('o pedido foi recusado na TV') : err);
      return;
    }
    var given = message.payload && message.payload['client-key'];
    if (typeof given === 'string' && given) {
      if (given !== key) saveKey(given);
      done(null);
    } else {
      done(new Error('a TV não deu a chave de acesso'));
    }
  }, PROMPT_TIMEOUT);
}

// Calls done(err) once the session is ready (connected, registered, with
// the button socket open).
function ready(done) {
  if (main && pointer) { touch(); done(null); return; }
  waiting.push(done);
  if (starting) return;
  starting = true;
  set('connecting', 'Conectando à TV…');
  function end(err) {
    starting = false;
    if (err) {
      closeAll(err);
      set('failed', 'Não deu para usar o controle: ' + err.message + '.');
    } else {
      touch();
      set('ready', '');
    }
    var calls = waiting;
    waiting = [];
    calls.forEach(function (cb) { cb(err); });
  }
  wsOpen('ws://' + HOST + ':' + PORT + '/', function (err, ws) {
    if (err) { end(err); return; }
    main = ws;
    ws.onmessage = onMessage;
    ws.onclose = function (e) { if (main === ws) { main = null; closeAll(e); } };
    register(ws, false, function (err) {
      if (err) { end(err); return; }
      send(ws, 'request', 'ssap://com.webos.service.networkinput/getPointerInputSocket', {}, function (err, message) {
        var socketPath = !err && message.payload && message.payload.socketPath;
        if (err || !socketPath) { end(err || new Error('a TV não deu o canal dos botões')); return; }
        wsOpen(socketPath, function (err, p) {
          if (err) { end(err); return; }
          pointer = p;
          p.onclose = function (e) { if (pointer === p) { pointer = null; closeAll(e); } };
          end(null);
        });
      });
    });
  });
}

function request(uri, payload, done) {
  ready(function (err) {
    if (err) { done(err); return; }
    send(main, 'request', uri, payload, function (err, message) {
      if (!err && message.payload && message.payload.returnValue === false) {
        err = new Error(message.payload.errorText || 'a TV recusou');
      }
      done(err);
    });
  });
}

// ---- What the server asks for ----------------------------------------------

// A request the phone got wrong (the server answers 400), not a TV failure.
function invalid(message) {
  var err = new Error(message);
  err.status = 400;
  return err;
}

function press(name, done) {
  if (BUTTONS.indexOf(name) < 0) { done(invalid('botão desconhecido')); return; }
  ready(function (err) {
    if (err) { done(err); return; }
    pointer.send('type:button\nname:' + name + '\n\n');
    done(null);
  });
}

// Puts text into the field on the TV's screen (replace: the whole field).
function type(text, replace, done) {
  if (typeof text !== 'string' || text.length > MAX_TEXT) { done(invalid('texto inválido')); return; }
  request('ssap://com.webos.service.ime/insertText', { text: text, replace: replace ? 1 : 0 }, done);
}

function erase(count, done) {
  if (typeof count !== 'number' || count % 1 !== 0 || count < 1 || count > MAX_TEXT) { done(invalid('quantidade inválida')); return; }
  request('ssap://com.webos.service.ime/deleteCharacters', { count: count }, done);
}

function enter(done) {
  request('ssap://com.webos.service.ime/sendEnterKey', {}, done);
}

function watch(onChange) {
  listener = onChange || function () {};
}

module.exports = {
  BUTTONS: BUTTONS,
  wsOpen: wsOpen,
  press: press,
  type: type,
  erase: erase,
  enter: enter,
  status: current,
  watch: watch,
  close: closeAll
};
