import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { get as httpGet, createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, inflateSync } from 'node:zlib';
import { runInNewContext } from 'node:vm';
import { buildIpk, writeRelease, iconPng, hasAudioTrack } from '../build.mjs';
import { createHash, X509Certificate } from 'node:crypto';

// Loaded as the TV browser loads it: a classic script defining a global.
const browser = {};
runInNewContext(readFileSync(new URL('../app/nav.js', import.meta.url), 'utf8'), browser);
const { Nav } = browser;

function readAr(buffer) {
  assert.equal(buffer.subarray(0, 8).toString('ascii'), '!<arch>\n');
  const members = [];
  let offset = 8;
  while (offset < buffer.length) {
    const header = buffer.subarray(offset, offset + 60).toString('ascii');
    assert.equal(header.slice(58, 60), '`\n', 'ar member header terminator');
    const name = header.slice(0, 16).trim();
    const size = Number(header.slice(48, 58).trim());
    const start = offset + 60;
    members.push({ name, data: buffer.subarray(start, start + size) });
    offset = start + size + (size % 2);
  }
  return members;
}

function readTarGz(buffer) {
  const tar = gunzipSync(buffer);
  const entries = new Map();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(header.subarray(124, 136).toString('ascii'), 8);
    const stored = parseInt(header.subarray(148, 156).toString('ascii'), 8);
    const copy = Buffer.from(header);
    copy.fill(0x20, 148, 156);
    assert.equal(copy.reduce((s, b) => s + b, 0), stored, `tar checksum of ${name}`);
    entries.set(name, tar.subarray(offset + 512, offset + 512 + size));
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

test('the ipk has the webOS layout for the app, its root service and packageinfo', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'lgtv-'));
  try {
    const { path, appId, serviceId } = buildIpk({ outDir, mtime: 1700000000 });
    const members = readAr(readFileSync(path));
    assert.deepEqual(members.map((m) => m.name), ['debian-binary', 'control.tar.gz', 'data.tar.gz']);
    assert.equal(members[0].data.toString(), '2.0\n');

    const control = readTarGz(members[1].data).get('./control').toString();
    assert.match(control, new RegExp(`^Package: ${appId}$`, 'm'));
    assert.match(control, /^Architecture: all$/m);

    const data = readTarGz(members[2].data);
    const app = `./usr/palm/applications/${appId}/`;
    for (const file of ['appinfo.json', 'index.html', 'app.js', 'nav.js', 'tiles.js', 'theme.js', 'custom.js', 'qr.js', 'clock.js', 'config.js', 'style.css',
      'themes/diablo4/theme.js', 'themes/noite/theme.js', 'icon.png', 'largeIcon.png']) {
      assert.ok(data.has(app + file), `missing ${file}`);
    }
    const appinfo = JSON.parse(data.get(app + 'appinfo.json'));
    assert.equal(appinfo.id, appId);

    const service = `./usr/palm/services/${serviceId}/`;
    assert.ok(serviceId.startsWith(appId + '.'));
    for (const file of ['service.js', 'server.js', 'update.js', 'net.js', 'album.js', 'weather.js', 'ssap.js', 'clock.js', 'signal.js', 'ssap-pairing.json', 'ssap-pairing.LICENSE', 'certs.pem']) {
      assert.ok(data.has(service + file), file);
    }
    // The updater installs the boot script from the package.
    assert.deepEqual(data.get(service + 'autostart.sh'), readFileSync(new URL('../tv/autostart.sh', import.meta.url)));
    assert.equal(JSON.parse(data.get(service + 'services.json')).services[0].name, serviceId);

    const info = JSON.parse(data.get(`./usr/palm/packages/${appId}/packageinfo.json`));
    assert.equal(info.app, appId);
    assert.deepEqual(info.services, [serviceId]);
    assert.equal(info.version, appinfo.version);

    // Parent directories come before their files.
    const names = [...data.keys()];
    for (const name of names) {
      const parent = name.replace(/[^/]+\/?$/, '');
      if (parent !== './') assert.ok(names.indexOf(parent) < names.indexOf(name), `${parent} before ${name}`);
    }
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('generated icons are valid RGBA PNGs of the requested size', () => {
  for (const size of [80, 130]) {
    const png = iconPng(size);
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    const idatLength = png.readUInt32BE(33);
    assert.equal(png.subarray(37, 41).toString('ascii'), 'IDAT');
    const raw = inflateSync(png.subarray(41, 41 + idatLength));
    assert.equal(raw.length, (size * 4 + 1) * size);
  }
});

// Two rows: a favorites row of 3 wide tiles, then a grid of 5 per row.
function layout() {
  const rects = [];
  for (let i = 0; i < 3; i++) rects.push({ left: 100 + i * 344, top: 100, width: 320, height: 220 });
  for (let i = 0; i < 8; i++) {
    rects.push({ left: 100 + (i % 5) * 288, top: 400 + Math.floor(i / 5) * 210, width: 264, height: 190 });
  }
  return rects;
}

test('arrows move within a row and stop at its ends', () => {
  const rects = layout();
  assert.equal(Nav.pick(rects, 0, 'right'), 1);
  assert.equal(Nav.pick(rects, 1, 'left'), 0);
  assert.equal(Nav.pick(rects, 0, 'left'), -1);
  assert.equal(Nav.pick(rects, 0, 'up'), -1);
  assert.equal(Nav.pick(rects, 7, 'right'), -1);
  // No apps listed yet (e.g. the service failed): arrows do nothing.
  assert.equal(Nav.pick([], 0, 'right'), -1);
});

test('up and down go to the closest tile in the next row', () => {
  const rects = layout();
  // Favorite 2 (center x 868): grid column 2 (x 808) beats column 3 (x 1096).
  assert.equal(Nav.pick(rects, 2, 'down'), 5);
  assert.equal(Nav.pick(rects, 3, 'down'), 8); // first grid tile -> first of second grid row
  assert.equal(Nav.pick(rects, 8, 'up'), 3);
  assert.equal(Nav.pick(rects, 3, 'up'), 0);
  // Last row has 3 tiles: from grid tile 4 (column 1) down goes to column 1.
  assert.equal(Nav.pick(rects, 4, 'down'), 9);
});

test('every theme folder is valid, loaded by index.html, and the default theme exists', () => {
  const appDir = new URL('../app/', import.meta.url);
  const errors = [];
  const browser = { console: { error: (m) => errors.push(m) } };
  runInNewContext(readFileSync(new URL('theme.js', appDir), 'utf8'), browser);
  runInNewContext(readFileSync(new URL('config.js', appDir), 'utf8'), browser);
  const html = readFileSync(new URL('index.html', appDir), 'utf8');

  const folders = readdirSync(new URL('themes/', appDir));
  assert.ok(folders.length >= 2);
  for (const folder of folders) {
    const script = `themes/${folder}/theme.js`;
    assert.ok(html.includes(`<script src="${script}"></script>`), `index.html must load ${script}`);
    runInNewContext(readFileSync(new URL(script, appDir), 'utf8'), browser);
  }
  assert.deepEqual(errors, []);
  // Array.from: the list comes from the vm context, with its own Array.
  const ids = Array.from(browser.Themes.list(), (t) => t.id);
  assert.deepEqual(ids.slice().sort(), folders.slice().sort(), 'theme id must match its folder');
  assert.ok(browser.Themes.find(browser.CONFIG.theme), `CONFIG.theme ${browser.CONFIG.theme} must exist`);
});

test('a theme missing tokens is rejected with the reasons', () => {
  const errors = [];
  const browser = { console: { error: (m) => errors.push(m) } };
  runInNewContext(readFileSync(new URL('../app/theme.js', import.meta.url), 'utf8'), browser);
  browser.registerTheme({ id: 'quebrado', name: 'Quebrado', hero: { title: 'x' }, font: {}, backdrop: '#000',
    colors: { background: '#000' } });
  assert.equal(browser.Themes.list().length, 0);
  assert.match(errors[0], /quebrado.*colors\.text/);
});

test('backgrounds: local videos, then local images before online ones', () => {
  const browser = { console };
  runInNewContext(readFileSync(new URL('../app/theme.js', import.meta.url), 'utf8'), browser);
  const theme = { id: 'x', images: ['https://example.invalid/a.jpg'] };
  const { videos, images } = browser.Themes.backgroundCandidates(theme);
  assert.deepEqual(Array.from(videos), ['themes/x/fundo.mp4', 'themes/x/fundo.webm']);
  assert.deepEqual(Array.from(images), [
    'themes/x/fundo.gif', 'themes/x/fundo.jpg', 'themes/x/fundo.jpeg', 'themes/x/fundo.png',
    'https://example.invalid/a.jpg',
  ]);
});

test('themes list only online images; the local fundo.* file is found by the engine', () => {
  const appDir = new URL('../app/themes/', import.meta.url);
  for (const folder of readdirSync(appDir)) {
    const source = readFileSync(new URL(`${folder}/theme.js`, appDir), 'utf8');
    assert.doesNotMatch(source, /['"][^'"]*fundo\.[a-z0-9]+['"]/, `${folder} should not list its own fundo file`);
  }
});

// Minimal track-handler boxes: size, 'hdlr', version/flags, pre_defined, type.
function hdlr(type) {
  return Buffer.concat([Buffer.from([0, 0, 0, 33]), Buffer.from('hdlr'), Buffer.alloc(8), Buffer.from(type), Buffer.alloc(13)]);
}

test('background videos with an audio track are detected (they would still play muted)', () => {
  assert.equal(hasAudioTrack(Buffer.concat([hdlr('vide'), hdlr('soun')]), 'mp4'), true);
  assert.equal(hasAudioTrack(hdlr('vide'), 'mp4'), false);
  // 'soun' elsewhere in the file is not an audio track.
  assert.equal(hasAudioTrack(Buffer.concat([hdlr('vide'), Buffer.from('soun')]), 'mp4'), false);
  assert.equal(hasAudioTrack(Buffer.from('\x86V_VP9\x86A_OPUS', 'latin1'), 'webm'), true);
  assert.equal(hasAudioTrack(Buffer.from('\x86V_VP9', 'latin1'), 'webm'), false);
  assert.equal(hasAudioTrack(Buffer.from('A_OPUS'), 'gif'), false);
});

test('backgrounds: CONFIG.background picks a specific file per theme', () => {
  const browser = { console, CONFIG: { background: { x: 'escolhido.mp4', y: 'arte.jpg' } } };
  runInNewContext(readFileSync(new URL('../app/theme.js', import.meta.url), 'utf8'), browser);
  assert.equal(browser.Themes.backgroundCandidates({ id: 'x' }).videos[0], 'themes/x/escolhido.mp4');
  assert.equal(browser.Themes.backgroundCandidates({ id: 'y' }).images[0], 'themes/y/arte.jpg');
  // A theme with no entry keeps the fundo.* convention.
  assert.equal(browser.Themes.backgroundCandidates({ id: 'z' }).videos[0], 'themes/z/fundo.mp4');
});

test('backgrounds: an explicit pick wins and "none" means drawn only', () => {
  const browser = { console, CONFIG: { background: { x: 'padrao.mp4' } } };
  runInNewContext(readFileSync(new URL('../app/theme.js', import.meta.url), 'utf8'), browser);
  // The on-TV choice (2nd arg) beats the config default.
  assert.equal(browser.Themes.backgroundCandidates({ id: 'x' }, 'escolhido.mp4').videos[0], 'themes/x/escolhido.mp4');
  // 'none' clears every candidate, leaving the drawn backdrop.
  const none = browser.Themes.backgroundCandidates({ id: 'x' }, 'none');
  assert.equal(none.videos.length, 0);
  assert.equal(none.images.length, 0);
  // No choice: the config default still applies.
  assert.equal(browser.Themes.backgroundCandidates({ id: 'x' }).videos[0], 'themes/x/padrao.mp4');
});

test('themes with videos declare matching wallpaper options', () => {
  const browser = { console };
  runInNewContext(readFileSync(new URL('../app/theme.js', import.meta.url), 'utf8'), browser);
  for (const folder of ['diablo4', 'duna']) {
    runInNewContext(readFileSync(new URL(`../app/themes/${folder}/theme.js`, import.meta.url), 'utf8'), browser);
  }
  for (const theme of browser.Themes.list()) {
    if (!theme.wallpapers) continue;
    for (const w of theme.wallpapers) {
      assert.ok(typeof w.file === 'string' && /\.(mp4|webm)$/.test(w.file), `${theme.id}: ${w.file}`);
      assert.ok(typeof w.name === 'string' && w.name.length, `${theme.id}: name`);
    }
  }
});

// Runs lgtv/tv/home.sh off the TV against a fake luna-send that keeps the
// defaultApps.home setting in a file, like the TV's settings service.
function homeSandbox(initialHome) {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-home-'));
  const bin = join(dir, 'bin');
  const apps = join(dir, 'apps');
  mkdirSync(bin);
  mkdirSync(apps);
  const store = join(dir, 'store');
  writeFileSync(store, initialHome);
  const auto = join(dir, 'auto');
  writeFileSync(auto, 'off');
  writeFileSync(join(bin, 'luna-send'), `#!/bin/sh
case "$3" in
  */getSystemSettings)
    case "$4" in
      *homeAutoLaunch*) printf '{"returnValue":true,"settings":{"homeAutoLaunch":"%s"}}\\n' "$(cat "${auto}")" ;;
      *) printf '{"returnValue":true,"settings":{"defaultApps":{"home":"%s"}}}\\n' "$(cat "${store}")" ;;
    esac ;;
  */setSystemSettings)
    case "$4" in
      *homeAutoLaunch*)
        printf '%s' "$4" | sed -n 's/.*"homeAutoLaunch":"\\([^"]*\\)".*/\\1/p' > "${auto}"
        echo '{"returnValue":true}'; exit 0 ;;
    esac
    v=$(printf '%s' "$4" | sed -n 's/.*"home":"\\([^"]*\\)".*/\\1/p')
    # stuck: claims success but keeps the old value.
    if [ "$STUB_SET_MODE" = stuck ]; then echo '{"returnValue":true}'; exit 0; fi
    printf '%s' "$v" > "${store}"
    # silent: stores the value but prints nothing, as the real TV did over SSH.
    [ "$STUB_SET_MODE" = silent ] || echo '{"returnValue":true}' ;;
esac
`);
  chmodSync(join(bin, 'luna-send'), 0o755);
  const saved = join(dir, 'saved', 'home.orig');
  const savedAuto = join(dir, 'saved', 'autolaunch.orig');
  const script = fileURLToPath(new URL('../tv/home.sh', import.meta.url));
  const run = (cmd, extraEnv = {}) => execFileSync('sh', [script, cmd], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, MINHA_TV_HOME_SAVED: saved, MINHA_TV_AUTOLAUNCH_SAVED: savedAuto, MINHA_TV_APPS_DIR: apps, ...extraEnv },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return {
    run,
    home: () => readFileSync(store, 'utf8'),
    auto: () => readFileSync(auto, 'utf8'),
    savedAuto: () => (existsSync(savedAuto) ? readFileSync(savedAuto, 'utf8').trim() : null),
    saved: () => (existsSync(saved) ? readFileSync(saved, 'utf8').trim() : null),
    addLgApp: (id) => mkdirSync(join(apps, id)),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('home.sh set saves the original once and restore puts it back', () => {
  const tv = homeSandbox('com.webos.app.fullhome');
  try {
    tv.run('set');
    assert.equal(tv.home(), 'io.github.marianovale.lgtv');
    assert.equal(tv.saved(), 'com.webos.app.fullhome');
    // A reinstall must not overwrite the original with our own id.
    tv.run('set');
    assert.equal(tv.saved(), 'com.webos.app.fullhome');
    assert.match(tv.run('restore'), /devolvido para com\.webos\.app\.fullhome/);
    assert.equal(tv.home(), 'com.webos.app.fullhome');
    assert.equal(tv.saved(), null);
    // Restoring again is harmless when Home is already LG's.
    assert.match(tv.run('restore'), /já é da LG/);
    assert.equal(tv.home(), 'com.webos.app.fullhome');
  } finally {
    tv.cleanup();
  }
});

test('home.sh restore without a saved value falls back to an LG home that exists', () => {
  const withFull = homeSandbox('io.github.marianovale.lgtv');
  const withoutFull = homeSandbox('io.github.marianovale.lgtv');
  try {
    withFull.addLgApp('com.webos.app.fullhome');
    withFull.run('restore');
    assert.equal(withFull.home(), 'com.webos.app.fullhome');
    withoutFull.run('restore');
    assert.equal(withoutFull.home(), 'com.webos.app.home');
  } finally {
    withFull.cleanup();
    withoutFull.cleanup();
  }
});

test('home.sh judges success by reading the setting back, not by the reply text', () => {
  const tv = homeSandbox('com.webos.app.fullhome');
  try {
    // The real TV answered with nothing over SSH; the value still changed.
    assert.match(tv.run('set', { STUB_SET_MODE: 'silent' }), /Botão Home -> Minha TV/);
    assert.equal(tv.home(), 'io.github.marianovale.lgtv');
  } finally {
    tv.cleanup();
  }
  const stuck = homeSandbox('com.webos.app.fullhome');
  try {
    // A reply that says true while the value did not change is a failure.
    assert.throws(() => stuck.run('set', { STUB_SET_MODE: 'stuck' }), (err) => {
      assert.equal(err.status, 1);
      assert.match(String(err.stderr), /não aceitou a mudança/);
      return true;
    });
    assert.equal(stuck.home(), 'com.webos.app.fullhome');
  } finally {
    stuck.cleanup();
  }
});

// Power events recorded on a real UM7520 (webOS 4.10.2): turned off with
// the remote, slept, and turned on with the remote ~15 s later.
const REAL_REMOTE_WAKE = [
  '{ "subscribed": true, "returnValue": true, "state": "Active" }',
  '{ "returnValue": true, "state": "Active", "processing": "Request Power Off" }',
  '{ "returnValue": true, "state": "Active", "processing": "Request Active Standby" }',
  '{ "returnValue": true, "state": "Active", "processing": "Prepare Active Standby" }',
  '{ "returnValue": true, "state": "Active Standby" }',
  '{ "returnValue": true, "state": "Active Standby", "processing": "Request Suspend" }',
  '{ "returnValue": true, "state": "Active Standby", "processing": "Prepare Suspend" }',
  '{ "returnValue": true, "state": "Suspend" }',
  '{ "returnValue": true, "state": "Suspend", "processing": "Prepare Resume" }',
  '{ "returnValue": true, "state": "Suspend", "processing": "LastInput Ready", "powerOnReason": "remoteKey" }',
  '{ "returnValue": true, "state": "Suspend", "processing": "Screen On" }',
  '{ "returnValue": true, "state": "Active" }',
].join('\n') + '\n';

// Loads lgtv/tv/autostart.sh's functions (without starting it) against a
// fake luna-send, feeds power events on stdin, and reports the launches.
function runAutostart(body, { events = '', auto = 'on', home = 'io.github.marianovale.lgtv', front = 'com.webos.app.hdmi3', launchWins = '1' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-auto-'));
  try {
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'front'), front);
    writeFileSync(join(dir, 'bin', 'luna-send'), `#!/bin/sh
d="${dir}"
case "$*" in
  *getForegroundAppInfo*) printf '{"appId":"%s","returnValue":true}\\n' "$(cat "$d/front")" ;;
  *applicationManager/launch*)
    echo launch >> "$d/launches"
    if [ "$STUB_LAUNCH_WINS" = 1 ]; then printf '%s' io.github.marianovale.lgtv > "$d/front"; fi
    echo '{"returnValue":true}' ;;
  *homeAutoLaunch*) printf '{"settings":{"homeAutoLaunch":"%s"},"returnValue":true}\\n' "$STUB_AUTO" ;;
  *defaultApps*) printf '{"settings":{"defaultApps":{"home":"%s"}},"returnValue":true}\\n' "$STUB_HOME" ;;
esac
`);
    chmodSync(join(dir, 'bin', 'luna-send'), 0o755);
    const script = fileURLToPath(new URL('../tv/autostart.sh', import.meta.url));
    const out = execFileSync('sh', ['-c', `. "${script}"; ${body}`], {
      input: events,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
        MINHA_TV_SOURCE_ONLY: '1',
        MINHA_TV_WAKE_SETTLE: '0',
        MINHA_TV_WAKE_RECHECK: '0',
        STUB_AUTO: auto,
        STUB_HOME: home,
        STUB_LAUNCH_WINS: launchWins,
      },
    });
    const launches = existsSync(join(dir, 'launches'))
      ? readFileSync(join(dir, 'launches'), 'utf8').trim().split('\n').length
      : 0;
    return { out, launches };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('autostart: the real remote wake is detected once, with its reason', () => {
  const { out } = runAutostart('on_wake() { echo "WAKE:$1"; }; detect_wakes', { events: REAL_REMOTE_WAKE });
  // Power-off steps report "Active" too; only Suspend -> Active is a wake.
  assert.equal(out.trim(), 'WAKE:remoteKey');
});

test('autostart: a remote wake opens Minha TV, again if the resumed input won', () => {
  assert.equal(runAutostart('detect_wakes', { events: REAL_REMOTE_WAKE }).launches, 1);
  assert.equal(runAutostart('detect_wakes', { events: REAL_REMOTE_WAKE, launchWins: '0' }).launches, 2);
});

test('autostart: no takeover when home auto launch is off, home is LG, or CEC woke the TV', () => {
  assert.equal(runAutostart('detect_wakes', { events: REAL_REMOTE_WAKE, auto: 'off' }).launches, 0);
  assert.equal(runAutostart('detect_wakes', { events: REAL_REMOTE_WAKE, home: 'com.webos.app.fullhome' }).launches, 0);
  const cecWake = REAL_REMOTE_WAKE.replace('"remoteKey"', '"cecPowerOn"');
  assert.equal(runAutostart('detect_wakes', { events: cecWake }).launches, 0);
});

test('home.sh set turns on home auto launch and restore puts the original back', () => {
  const tv = homeSandbox('com.webos.app.fullhome');
  try {
    assert.match(tv.run('set'), /início automático ligado; antes: off/);
    assert.equal(tv.auto(), 'on');
    assert.equal(tv.savedAuto(), 'off');
    tv.run('set'); // reinstall keeps the first original
    assert.equal(tv.savedAuto(), 'off');
    tv.run('restore');
    assert.equal(tv.auto(), 'off');
    assert.equal(tv.savedAuto(), null);
    assert.equal(tv.home(), 'com.webos.app.fullhome');
  } finally {
    tv.cleanup();
  }
});

// The input manager's devices as read on a real UM7520 (webOS 4.10.2),
// trimmed to the fields that matter: first with the Xbox off, then on.
const EIM_XBOX_OFF = [
  { id: 'AV_1', label: 'AV', activate: false, connected: true, appId: 'com.webos.app.externalinput.av1', icon: 'av.png' },
  { id: 'COMP_1', label: 'Componente', activate: false, connected: false, appId: 'com.webos.app.externalinput.component', icon: 'component.png' },
  { id: 'HDMI_1', label: 'HDMI 1', activate: false, connected: true, appId: 'com.webos.app.hdmi1', icon: 'HDMI_1.png', lastUniqueId: 255, hdmiPlugIn: false },
  { id: 'HDMI_2', label: 'Vivo TV Fibra-IPTV(Minas Gerais)', activate: false, connected: true, appId: 'com.webos.app.hdmi2', icon: 'settopbox.png', lastUniqueId: 255, hdmiPlugIn: false },
  { id: 'HDMI_3', label: 'XBOX', activate: true, connected: true, appId: 'com.webos.app.hdmi3', icon: 'gameconsole.png', lastUniqueId: 255, hdmiPlugIn: true },
  { id: 'HDMI_4', label: 'HDMI 4', activate: true, connected: true, appId: 'com.webos.app.hdmi4', icon: 'HDMI_4.png', lastUniqueId: 255, hdmiPlugIn: true },
];
const EIM_XBOX_ON = EIM_XBOX_OFF.map((d) => (d.id === 'HDMI_3'
  ? { ...d, spdProductDescription: 'Xbox', spdVendorName: 'MSFT', spdSourceDeviceInfo: 'GAME', lastUniqueId: 4 }
  : d));

function loadTiles() {
  const browser = {};
  runInNewContext(readFileSync(new URL('../app/tiles.js', import.meta.url), 'utf8'), browser);
  return browser.Tiles;
}

test('inputs: the TV input list becomes named tiles; unconnected inputs are left out', () => {
  const tiles = Array.from(loadTiles().inputPoints(EIM_XBOX_OFF), (p) => ({ ...p }));
  assert.deepEqual(tiles.map((p) => p.title), ['AV', 'HDMI 1', 'Vivo TV Fibra-IPTV(Minas Gerais)', 'XBOX', 'HDMI 4']);
  assert.deepEqual(tiles.map((p) => p.glyph), ['input', 'input', 'box', 'game', 'input']);
  assert.equal(tiles[3].id, 'com.webos.app.hdmi3');
});

test('inputs: only an input sending a picture is live (SPD or CEC), not a cable alone', () => {
  const Tiles = loadTiles();
  // Off: HDMI 3 and 4 have hdmiPlugIn true, yet no picture.
  assert.deepEqual(Array.from(Tiles.inputPoints(EIM_XBOX_OFF), (p) => p.live), [false, false, false, false, false]);
  const on = Array.from(Tiles.inputPoints(EIM_XBOX_ON), (p) => [p.title, p.live]);
  assert.deepEqual(on.filter(([, live]) => live), [['XBOX', true]]);
});

test('tiles: each kind of app gets a line icon, streaming apps the play icon', () => {
  const Tiles = loadTiles();
  const glyph = (id, title = '') => Tiles.glyphFor({ id, title });
  assert.equal(glyph('com.webos.app.livetv', 'TV ao vivo'), 'tv');
  assert.equal(glyph('com.webos.app.hdmi1', 'HDMI 1'), 'input');
  assert.equal(glyph('com.webos.app.hdmi3', 'XBOX'), 'game');
  assert.equal(glyph('spotify-beehive', 'Spotify'), 'music');
  assert.equal(glyph('com.webos.app.browser', 'Navegador'), 'globe');
  assert.equal(glyph('com.palm.app.settings', 'Configurações'), 'gear');
  assert.equal(glyph('netflix', 'Netflix'), 'play');
  assert.equal(glyph('youtube.leanback.v4', 'YouTube'), 'play');
  // Every icon is valid SVG markup with no external references.
  for (const name of Tiles.glyphs) {
    const markup = Tiles.svg(name);
    assert.match(markup, /^<svg [^>]*viewBox="0 0 24 24"[^>]*>.*<\/svg>$/s);
    assert.doesNotMatch(markup, /href|url\(|<script/i);
  }
});

// ---- Phone settings (lgtv/service/common.js and server.js) -----------------

const requireCjs = createRequire(import.meta.url);
const APP_DIR_IN_REPO = fileURLToPath(new URL('../app/', import.meta.url));

// common.js reads its folders from the environment when it loads.
function loadCommon(dataDir) {
  const modulePath = requireCjs.resolve('../service/common.js');
  delete requireCjs.cache[modulePath];
  const saved = { data: process.env.MINHA_TV_DATA_DIR, app: process.env.MINHA_TV_APP_DIR };
  process.env.MINHA_TV_DATA_DIR = dataDir;
  process.env.MINHA_TV_APP_DIR = APP_DIR_IN_REPO;
  try {
    return requireCjs(modulePath);
  } finally {
    for (const [key, name] of [['data', 'MINHA_TV_DATA_DIR'], ['app', 'MINHA_TV_APP_DIR']]) {
      if (saved[key] === undefined) delete process.env[name];
      else process.env[name] = saved[key];
    }
  }
}

test('phone settings: the app\'s own themes, wallpapers and defaults are the choices', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-common-'));
  try {
    const common = loadCommon(dir);
    const app = common.loadApp();
    const themes = Array.from(common.themeChoices(app), (t) => ({ ...t, wallpapers: Array.from(t.wallpapers, (w) => ({ ...w })) }));
    assert.deepEqual(themes.map((t) => t.id).sort(), ['diablo4', 'duna', 'noite', 'vangogh']);
    assert.equal(themes.find((t) => t.id === 'diablo4').wallpapers.length, 5);
    assert.equal(common.defaults(app).theme, 'diablo4');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('phone settings: changes are validated against what the app offers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-common-'));
  try {
    const common = loadCommon(dir);
    const themes = common.themeChoices(common.loadApp());
    const ok = common.validate({
      theme: 'duna',
      wallpaper: { duna: 'dune-film-2021-1080.mp4', diablo4: 'none', noite: null },
      favorites: ['netflix', 'com.webos.app.hdmi3', 'netflix'],
      idleSeconds: 60,
      idlePhotos: false,
      photoSeconds: 60,
      somethingElse: true,
    }, themes);
    assert.deepEqual(Array.from(ok.errors), []);
    assert.deepEqual(JSON.parse(JSON.stringify(ok.settings)), {
      theme: 'duna',
      wallpaper: { duna: 'dune-film-2021-1080.mp4', diablo4: 'none', noite: null },
      favorites: ['netflix', 'com.webos.app.hdmi3'], // duplicates dropped
      idleSeconds: 60,
      idlePhotos: false,
      photoSeconds: 60,
    });
    const bad = common.validate({
      theme: 'nope',
      wallpaper: { duna: '../../etc/passwd', nope: 'x.mp4' },
      favorites: ['ok', 'not ok!'],
      idleSeconds: 99999,
      idlePhotos: 'sim',
      photoSeconds: 2,
    }, themes);
    assert.equal(bad.errors.length, 7);
    assert.equal(bad.settings.theme, undefined);
    assert.equal(bad.settings.favorites, undefined);
    // The UniTV box: an input id, and its remote's link kept as given.
    const link = 'http://192.168.15.40:8787/#t=0a1b2c3d4e5f60718293a4b5';
    assert.deepEqual({ ...common.validate({ box: { input: 'com.webos.app.hdmi2', link } }, themes).settings.box },
      { input: 'com.webos.app.hdmi2', link });
    assert.deepEqual({ ...common.validate({ box: { input: 'com.webos.app.hdmi2' } }, themes).settings.box },
      { input: 'com.webos.app.hdmi2' });
    assert.equal(common.validate({ box: null }, themes).settings.box, null);
    for (const box of [{ input: 'hdmi 2' }, { input: 'com.webos.app.hdmi2', link: 'javascript:alert(1)' },
      { input: 'com.webos.app.hdmi2', link: 'file:///etc/passwd' }, 'hdmi2']) {
      assert.deepEqual(Array.from(common.validate({ box }, themes).errors), ['box inválido (entrada ou link do controle)']);
    }
    // null puts a theme's wallpaper back to its default.
    const merged = common.merge({ wallpaper: { duna: 'a.mp4', diablo4: 'b.mp4' } }, { wallpaper: { duna: null } });
    assert.deepEqual(merged, { wallpaper: { diablo4: 'b.mp4' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('phone settings: the access code is created once, readable only by its owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-common-'));
  try {
    const common = loadCommon(join(dir, 'minha-tv'));
    const first = common.token();
    assert.match(first, /^[0-9a-f]{24}$/);
    assert.equal(common.token(), first);
    assert.equal(statSync(join(dir, 'minha-tv', 'token')).mode & 0o777, 0o600);
    assert.equal(common.sameToken(first), true);
    assert.equal(common.sameToken(''), false);
    assert.equal(common.sameToken(undefined), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Starts the real server against a fake luna-send; returns helpers to call it.
async function startPhoneServer({ dir = mkdtempSync(join(tmpdir(), 'lgtv-server-')), lunaSend, env = {} } = {}) {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(join(dir, 'bin', 'luna-send'), lunaSend || `#!/bin/sh
case "$3" in
  *listLaunchPoints) echo '${JSON.stringify({ returnValue: true, launchPoints: [
    { id: 'netflix', title: 'Netflix' }, { id: 'youtube.leanback.v4', title: 'YouTube' },
    { id: 'io.github.marianovale.lgtv', title: 'Minha TV' }] })}' ;;
  *getAllInputStatus) echo '${JSON.stringify({ returnValue: true, devices: EIM_XBOX_ON })}' ;;
esac
`);
  chmodSync(join(dir, 'bin', 'luna-send'), 0o755);
  const child = spawn(process.execPath, [fileURLToPath(new URL('../service/server.js', import.meta.url))], {
    env: {
      ...process.env,
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      MINHA_TV_DATA_DIR: join(dir, 'data'),
      MINHA_TV_APP_DIR: APP_DIR_IN_REPO,
      MINHA_TV_PORT: '0',
      MINHA_TV_NOSIGNAL: 'off', // the input watcher runs where a test asks for it
      // No test reaches the real weather sources.
      ...Object.fromEntries(['WEATHER', 'GEOCODING', 'INMET', 'IBGE', 'CPTEC', 'METAR']
        .map((k) => [`MINHA_TV_${k}_URL`, `http://127.0.0.1:9/${k.toLowerCase()}`])),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      const m = /listening on (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    child.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
  const code = readFileSync(join(dir, 'data', 'token'), 'utf8').trim();
  const base = `http://127.0.0.1:${port}`;
  return {
    dir,
    code,
    base,
    call: (route, { method = 'GET', body, token = code } = {}) => fetch(base + route, {
      method,
      headers: { ...(token ? { 'X-Token': token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
    }),
    stop: ({ keep = false } = {}) => { child.kill(); if (!keep) rmSync(dir, { recursive: true, force: true }); },
  };
}

// Reads Server-Sent Events of one kind until `want` returns true.
function readEvents(url, want, kind = 'settings', timeout = 5000) {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, (res) => {
      let buffer = '';
      const seen = [];
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let at;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const data = /^data: (.*)$/m.exec(frame);
          if (new RegExp(`^event: ${kind}$`, 'm').test(frame) && data) {
            seen.push(JSON.parse(data[1]));
            if (want(seen)) { req.destroy(); resolve(seen); }
          }
        }
      });
    });
    req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
    setTimeout(() => { req.destroy(); reject(new Error('no event')); }, timeout);
  });
}

test('phone server: page is public, the API needs the access code', async () => {
  const s = await startPhoneServer();
  try {
    const page = await s.call('/', { token: null });
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Minha TV/);
    assert.equal((await s.call('/tiles.js', { token: null })).status, 200);
    assert.equal((await s.call('/api/settings', { token: null })).status, 401);
    assert.equal((await s.call('/api/settings', { token: 'f'.repeat(24) })).status, 401);
    const settings = await (await s.call('/api/settings')).json();
    assert.equal(settings.saved, false);
    assert.equal(settings.defaults.theme, 'diablo4');
  } finally {
    s.stop();
  }
});

test('phone server: a valid change is saved and pushed live; a bad one changes nothing', async () => {
  const s = await startPhoneServer();
  try {
    const bad = await s.call('/api/settings', { method: 'POST', body: { theme: 'nope' } });
    assert.equal(bad.status, 400);
    assert.equal(existsSync(join(s.dir, 'data', 'settings.json')), false);

    const pushed = readEvents(`${s.base}/api/events?t=${s.code}`, (seen) => seen.some((x) => x.theme === 'duna'));
    await new Promise((r) => setTimeout(r, 200)); // let the listener connect
    const change = { theme: 'duna', favorites: ['netflix', 'com.webos.app.hdmi3'], wallpaper: { duna: 'dune-film-2021-1080.mp4' } };
    const ok = await s.call('/api/settings', { method: 'POST', body: change });
    assert.equal(ok.status, 200);
    const frames = await pushed;
    assert.deepEqual(frames[frames.length - 1], change);

    const stored = await (await s.call('/api/settings')).json();
    assert.equal(stored.saved, true);
    assert.deepEqual(stored.settings, change);
    assert.deepEqual(JSON.parse(readFileSync(join(s.dir, 'data', 'settings.json'), 'utf8')), change);

    // Oversized bodies are refused.
    const huge = await s.call('/api/settings', { method: 'POST', body: '{"x":"' + 'a'.repeat(70 * 1024) + '"}' }).catch(() => ({ status: 413 }));
    assert.equal(huge.status, 413);
  } finally {
    s.stop();
  }
});

test('phone server: the catalog lists themes, apps (minus hidden) and named inputs', async () => {
  const s = await startPhoneServer();
  try {
    const catalog = await (await s.call('/api/catalog')).json();
    assert.deepEqual(catalog.themes.map((t) => t.id).sort(), ['diablo4', 'duna', 'noite', 'vangogh']);
    assert.deepEqual(catalog.apps.map((a) => a.id), ['netflix', 'youtube.leanback.v4']);
    assert.deepEqual(catalog.inputs.map((i) => i.title), ['AV', 'HDMI 1', 'Vivo TV Fibra-IPTV(Minas Gerais)', 'XBOX', 'HDMI 4']);
    assert.equal(catalog.inputs.find((i) => i.title === 'XBOX').live, true);
  } finally {
    s.stop();
  }
});

// ---- Themes made on the phone ----------------------------------------------

// Minimal MP4 boxes: what inspectMedia reads (brand, track size, codec tag).
function mp4Box(type, payload) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, payload]);
}
function fakeMp4({ width = 1920, height = 1080, brand = 'isom', codec = 'avc1' } = {}) {
  const tkhd = Buffer.alloc(4 + 20 + 52 + 8); // version 0: flags, times/ids, layer…matrix, size
  tkhd.writeUInt32BE(width * 65536, 76);
  tkhd.writeUInt32BE(height * 65536, 80);
  return Buffer.concat([
    mp4Box('ftyp', Buffer.from(brand.padEnd(4) + '\0\0\0\0isom', 'latin1')),
    mp4Box('moov', Buffer.concat([mp4Box('trak', mp4Box('tkhd', tkhd)), mp4Box('stsd', Buffer.from(codec))])),
  ]);
}
const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

test('custom themes: a name, color and font become a valid theme for the engine', () => {
  const browser = { console };
  runInNewContext(readFileSync(new URL('../app/theme.js', import.meta.url), 'utf8'), browser);
  runInNewContext(readFileSync(new URL('../app/custom.js', import.meta.url), 'utf8'), browser);
  const theme = browser.CustomThemes.build(
    { id: 'custom-praia-1a2b3c', name: 'Praia', accent: '#e8a33d', font: 'classica',
      wallpapers: [{ file: '0123456789abcdef.mp4', name: 'Mar' }, { file: 'fedcba9876543210.jpg', name: 'Areia', fit: 'fit' }] },
    { base: 'http://127.0.0.1:8787/media/custom-praia-1a2b3c/', query: '?t=abc' });
  assert.deepEqual(Array.from(browser.Themes.problems(theme)), []);
  assert.equal(theme.colors.accent, 'rgb(232, 163, 61)');
  assert.equal(theme.colors.onAccent, '#111114'); // light accent -> dark text
  assert.match(theme.font.display, /Cormorant/);
  // Its uploads come from the server: the chosen one, else the first; its
  // first photo makes the preview; "none" leaves the drawn backdrop.
  const first = browser.Themes.backgroundCandidates(theme);
  assert.deepEqual(Array.from(first.videos), ['http://127.0.0.1:8787/media/custom-praia-1a2b3c/0123456789abcdef.mp4?t=abc']);
  assert.deepEqual(Array.from(first.images), ['http://127.0.0.1:8787/media/custom-praia-1a2b3c/fedcba9876543210.jpg?t=abc']);
  // Each file keeps its framing: the video fills, the photo under it shows whole.
  assert.equal(first.videoFit, 'fill');
  assert.equal(first.imageFit, 'fit');
  const photo = browser.Themes.backgroundCandidates(theme, 'fedcba9876543210.jpg');
  assert.equal(photo.videos.length, 0);
  assert.equal(photo.images[0], 'http://127.0.0.1:8787/media/custom-praia-1a2b3c/fedcba9876543210.jpg?t=abc');
  assert.equal(photo.imageFit, 'fit');
  assert.equal(browser.Themes.backgroundCandidates(theme, 'none').images.length, 0);
  // Registering it again replaces it.
  assert.equal(browser.registerTheme(theme), true);
  assert.equal(browser.registerTheme({ ...theme, name: 'Praia 2' }), true);
  assert.deepEqual(Array.from(browser.Themes.list(), (t) => t.name), ['Praia 2']);
});

test('custom themes: uploads are checked by their bytes (format, codec, size)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-media-'));
  try {
    const common = loadCommon(join(dir, 'data'));
    const check = (name, bytes) => {
      const file = join(dir, name);
      writeFileSync(file, bytes);
      return { ...common.inspectMedia(file) };
    };
    assert.deepEqual(check('a', FAKE_JPEG), { ext: 'jpg', kind: 'image' });
    assert.deepEqual(check('b', Buffer.from('\x89PNG\r\n\x1a\n', 'latin1')), { ext: 'png', kind: 'image' });
    assert.deepEqual(check('c', fakeMp4()), { ext: 'mp4', kind: 'video', width: 1920, height: 1080 });
    assert.match(check('d', fakeMp4({ width: 3840, height: 2160 })).error, /3840×2160/);
    assert.match(check('e', fakeMp4({ codec: 'hvc1' })).error, /HEVC/);
    assert.match(check('f', fakeMp4({ brand: 'qt' })).error, /\.MOV/);
    assert.match(check('g', Buffer.from('not media at all')).error, /Formato não suportado/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('custom themes: create, add and remove files, delete; settings forget what is gone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-custom-'));
  try {
    const common = loadCommon(join(dir, 'data'));
    const app = common.loadApp();
    const bad = common.createCustom({ name: '  ', accent: 'red', font: 'comic' }, app);
    assert.deepEqual(Array.from(bad.errors), ['falta o nome do tema', 'cor inválida', 'fonte inválida']);
    const { theme } = common.createCustom({ name: 'Praia à Noite', accent: '#E8A33D', font: 'serifa' }, app);
    assert.match(theme.id, /^custom-praia-a-noite-[0-9a-f]{6}$/);
    assert.equal(theme.accent, '#e8a33d');

    const upload = (bytes, name, fit) => {
      const tmp = join(dir, 'data', 'upload-test');
      writeFileSync(tmp, bytes);
      return common.addMedia(theme.id, tmp, name, fit);
    };
    const video = upload(fakeMp4(), 'Mar');
    assert.match(video.file, /^[0-9a-f]{16}\.mp4$/);
    const refused = upload(fakeMp4({ width: 3840, height: 2160 }), 'Grande');
    assert.match(refused.error, /1080p/);
    assert.equal(existsSync(join(dir, 'data', 'upload-test')), false); // temp file consumed either way
    const photo = upload(FAKE_JPEG, 'Areia', 'fit');
    assert.deepEqual(common.listCustom()[0].wallpapers.map((w) => [w.name, w.fit]), [['Mar', 'fill'], ['Areia', 'fit']]);
    // Framing can change later; only known values and files are accepted.
    assert.equal(common.setFit(theme.id, video.file, 'fit'), true);
    assert.equal(common.listCustom()[0].wallpapers[0].fit, 'fit');
    assert.equal(common.setFit(theme.id, video.file, 'stretch'), false);
    assert.equal(common.setFit(theme.id, 'missing.jpg', 'fill'), false);

    // Its files are valid wallpaper choices for the settings.
    const choices = common.allThemeChoices(app);
    const ok = common.validate({ theme: theme.id, wallpaper: { [theme.id]: photo.file } }, choices);
    assert.deepEqual(Array.from(ok.errors), []);
    common.writeSettings(common.merge({}, ok.settings));

    assert.equal(common.removeMedia(theme.id, photo.file), true);
    assert.equal(common.readSettings().settings.wallpaper[theme.id], undefined); // forgotten
    assert.equal(common.readSettings().settings.theme, theme.id);
    assert.equal(common.removeMedia(theme.id, '../../token'), false);
    assert.equal(common.mediaPath(theme.id, '../theme.json'), null);

    assert.equal(common.deleteCustom(theme.id), true);
    assert.equal(common.readSettings().settings.theme, undefined); // back to the default theme
    assert.equal(existsSync(join(dir, 'data', 'themes', theme.id)), false);
    assert.equal(common.deleteCustom('custom-x/../..'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('phone server: create a theme, upload, serve with byte ranges, delete', async () => {
  const s = await startPhoneServer();
  try {
    const pushed = readEvents(`${s.base}/api/events?t=${s.code}`, (seen) => seen.length >= 2);
    const created = await (await s.call('/api/themes', { method: 'POST', body: { name: 'Praia', accent: '#e8a33d', font: 'simples' } })).json();
    const id = created.theme.id;

    const put = (bytes, name, token = s.code) => fetch(`${s.base}/api/themes/${id}/media?name=${encodeURIComponent(name)}&fit=fit`, {
      method: 'PUT', headers: token ? { 'X-Token': token } : {}, body: bytes,
    });
    assert.equal((await put(fakeMp4(), 'Mar', null)).status, 401);
    const big = await put(fakeMp4({ width: 3840, height: 2160 }), 'Grande');
    assert.equal(big.status, 400);
    assert.match((await big.json()).error, /1080p/);
    const ok = await (await put(fakeMp4(), 'Mar')).json();
    assert.match(ok.file, /^[0-9a-f]{16}\.mp4$/);
    await pushed; // settings + themes frames were pushed

    const listed = await (await s.call('/api/themes')).json();
    assert.deepEqual(listed.themes[0].wallpapers.map((w) => [w.name, w.fit]), [['Mar', 'fit']]);
    const refit = (fit) => s.call(`/api/themes/${id}/media/${ok.file}`, { method: 'POST', body: { fit } });
    assert.equal((await refit('fill')).status, 200);
    assert.equal((await refit('zoom')).status, 400);
    assert.equal((await (await s.call('/api/themes')).json()).themes[0].wallpapers[0].fit, 'fill');
    const catalog = await (await s.call('/api/catalog')).json();
    assert.ok(catalog.themes.some((t) => t.id === id && t.custom));
    assert.deepEqual(catalog.fonts.map((f) => f.id), ['simples', 'serifa', 'classica', 'geometrica']);

    const media = `/media/${id}/${ok.file}`;
    assert.equal((await s.call(media, { token: null })).status, 401);
    const whole = await s.call(media);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get('content-type'), 'video/mp4');
    assert.equal(Buffer.from(await whole.arrayBuffer()).length, fakeMp4().length);
    const part = await fetch(`${s.base}${media}?t=${s.code}`, { headers: { Range: 'bytes=4-11' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 4-11/${fakeMp4().length}`);
    assert.equal(Buffer.from(await part.arrayBuffer()).toString('latin1'), 'ftypisom');

    assert.equal((await s.call(`/api/themes/${id}/media/${ok.file}`, { method: 'DELETE' })).status, 200);
    assert.equal((await s.call(media)).status, 404);
    assert.equal((await s.call(`/api/themes/${id}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual((await (await s.call('/api/themes')).json()).themes, []);
  } finally {
    s.stop();
  }
});

const FAKE_JPG = Buffer.concat([Buffer.from('ffd8ffe000104a464946', 'hex'), Buffer.alloc(64)]);

test('phone server: the idle album takes photos only, serves, refits and removes them', async () => {
  const s = await startPhoneServer();
  try {
    const put = (bytes, name) => fetch(`${s.base}/api/photos?name=${encodeURIComponent(name)}&fit=fit`, {
      method: 'PUT', headers: { 'X-Token': s.code }, body: bytes,
    });
    assert.deepEqual(await (await s.call('/api/photos')).json(), { photos: [] });
    const video = await put(fakeMp4(), 'Vídeo');
    assert.equal(video.status, 400);
    assert.match((await video.json()).error, /só de fotos/);

    const pushed = readEvents(`${s.base}/api/events?t=${s.code}`, (seen) => seen.some((x) => x.length === 1), 'photos');
    await new Promise((r) => setTimeout(r, 200)); // let the listener connect
    const ok = await (await put(FAKE_JPG, '  Praia   2024 ')).json();
    assert.match(ok.file, /^[0-9a-f]{16}\.jpg$/);
    assert.deepEqual((await pushed).pop(), [{ file: ok.file, name: 'Praia 2024', fit: 'fit' }]);

    const media = `/media/album/${ok.file}`;
    assert.equal((await s.call(media, { token: null })).status, 401);
    const got = await s.call(media);
    assert.equal(got.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), FAKE_JPG);
    assert.equal((await s.call('/media/album/..%2Fsettings.json')).status, 404);

    assert.equal((await s.call(`/api/photos/${ok.file}`, { method: 'POST', body: { fit: 'fill' } })).status, 200);
    assert.equal((await s.call(`/api/photos/${ok.file}`, { method: 'POST', body: { fit: 'zoom' } })).status, 400);
    assert.equal((await (await s.call('/api/photos')).json()).photos[0].fit, 'fill');

    assert.equal((await s.call(`/api/photos/${ok.file}`, { method: 'DELETE' })).status, 200);
    assert.equal((await s.call(`/api/photos/${ok.file}`, { method: 'DELETE' })).status, 404);
    assert.equal((await s.call(media)).status, 404);
    assert.deepEqual(await (await s.call('/api/photos')).json(), { photos: [] });
  } finally {
    s.stop();
  }
});

// QR modules from python-qrcode (error level M, byte mode, same mask), one
// hex number per row. The encoder was also compared with it for versions
// 1–40 and its codes decoded with OpenCV; these keep that result.
const QR_REFERENCE = [
  { text: 'http://192.168.15.19:8787/#t=0123456789abcdef01234567', version: 4, mask: 2, rows: [
    '1fc842f7f', '104b38541', '175672a5d', '175b0715d', '175d7e65d', '105504841', '1fd55557f', '1917800',
    '17ce9d07c', 'abcabef', '450e9854', '906bc99f', '1cc873198', 'a12666f', '262b9526', '5ab618b4', '15dfd039',
    '79e92fef', '46775914', '83b00e9d', '1b7665398', '113dbae6d', '13cac485e', '17a3d5f86', '14e04d1fa', '14cad17',
    '1fccf8354', '105a1f916', '1757931f8', '1751e6c3f', '1757b9de0', '104a22c34', '1fdd2c37a',
  ] },
  { text: 'http://192.168.100.200:8787/#t=ffffffffffffffffffffffff&theme=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx', version: 9, mask: 2, rows: [
    '1fcb3cade8a47f', '104e060436f641', '175695ee31525d', '175c84234e0d5d', '1750cfffc82c5d', '105df4d19e7c41',
    '1fd5555555557f', '1f84912e9100', '17cc8f1f4b4f7c', 'b25d041e1a689', '4c05cec8478c4', '19a590babe7d2a',
    '1b515d1f2b03f7', '1ba24d4581be15', '3e798e054c0c0', '102a48baf851ea', 'df0501fa325bf', '17b6a74748be15',
    'ede788293c940', '8bac739d852ea', '777538ded07bf', '93dfe3469ac15', '17d5d432a5fa40', 'c9eb1d831d0ca',
    '1dfaa43f4d47ff', '11521d1d12f1b', '15269d594fb50', 'd17ee910e951b', '1df5673f7b41fc', '4bcc76ed1a4bb',
    '1be7e7d1b47304', '98bd9987e7f7b', '19689122eb0066', '61e1b6b41bc55', '1a4a49d9d4c390', '9a932903453da',
    '25d57226f242f', '2a71e6f448cf5', '1265ac559bea10', '189da6d09a53ca', '1cdeea7ae904ef', '12be07afc9afb5',
    '1bcabec795f910', 'c10588232124a', '247a13f4b85ff', '1b6e51c12f1b', '1fcbc5958cfb50', '105b23312e9b1b',
    '1750dfbf4b43fc', '175b5709e1a7eb', '175f1aec847ab7', '104aae66be7c1a', '1fd257b12b0144',
  ] },
];

test('the phone link QR code matches a reference encoder, module for module', () => {
  const browser = {};
  runInNewContext(readFileSync(new URL('../app/qr.js', import.meta.url), 'utf8'), browser);
  for (const ref of QR_REFERENCE) {
    const code = browser.QR.encode(ref.text, { mask: ref.mask });
    assert.equal(code.version, ref.version);
    const rows = Array.from(code.dark, (row) => BigInt('0b' + Array.from(row, (d) => (d ? '1' : '0')).join('')).toString(16));
    assert.deepEqual(rows, ref.rows, `version ${ref.version}`);
  }
  // Without a forced mask one is chosen by penalty; the TV draws it as SVG
  // with a white quiet zone of four modules.
  const auto = browser.QR.encode(QR_REFERENCE[0].text);
  assert.equal(auto.size, 33);
  assert.ok(auto.mask >= 0 && auto.mask < 8);
  assert.match(browser.QR.svg(QR_REFERENCE[0].text, 6), /^<svg [^>]*viewBox="0 0 41 41" width="246" height="246"/);
  assert.equal(browser.QR.encode('x'.repeat(3000)), null); // over version 40
});

test('clock: the TV\'s zone, without the daylight saving Brazil abolished in 2019', () => {
  const browser = {};
  runInNewContext(readFileSync(new URL('../app/clock.js', import.meta.url), 'utf8'), browser);
  const { offsetFrom, parts } = browser.TvClock;
  // São Paulo, 28 Nov 2026 22:30 (UTC−3, no daylight saving since 2019): an
  // engine with the old rules would say 23:30. getSystemTime gives UTC
  // seconds and the same moment as local wall time.
  const utc = Date.UTC(2026, 10, 29, 1, 30, 7) / 1000;
  const answer = { returnValue: true, utc, localtime: { year: 2026, month: 11, day: 28, hour: 22, minute: 30, second: 7 } };
  assert.equal(offsetFrom(answer), -3 * 3600000);
  assert.deepEqual({ ...parts(utc * 1000, offsetFrom(answer)) }, { hours: 22, minutes: 30, weekday: 6, day: 28, month: 10 });
  // A second ticking over between the two fields still gives whole minutes.
  assert.equal(offsetFrom({ ...answer, localtime: { ...answer.localtime, second: 8 } }), -3 * 3600000);
  // Half-hour zones and milliseconds are fine.
  assert.equal(offsetFrom({ returnValue: true, utc: utc * 1000, localtime: { year: 2026, month: 11, day: 29, hour: 7, minute: 0 } }), 5.5 * 3600000);
  // The owner's UM7520 (webOS 4.10) on 28 Nov 2026 at 19:18 in São Paulo:
  // its own zone data still applies daylight saving and says 20:18 (UTC−2).
  const real = {
    timezone: 'America/Sao_Paulo', returnValue: true, utc: 1795904315,
    localtime: { month: 11, day: 28, hour: 20, minute: 18, year: 2026, second: 35 },
    timeValid: true, TZ: '-02', systemTimeSource: 'sdp', offset: -120, isDST: true,
  };
  assert.equal(offsetFrom(real), -3 * 3600000);
  assert.deepEqual({ ...parts(real.utc * 1000, offsetFrom(real)) }, { hours: 19, minutes: 18, weekday: 6, day: 28, month: 10 });
  // Only known abolished rules are undone: before 2019, or another zone.
  const before = Date.UTC(2018, 10, 28, 22, 18, 35) / 1000;
  assert.equal(offsetFrom({ ...real, utc: before, localtime: { ...real.localtime, year: 2018 } }), -2 * 3600000);
  assert.equal(offsetFrom({ ...real, timezone: 'America/Santiago' }), -2 * 3600000);
  // Answers that cannot be trusted keep the engine's own time.
  assert.equal(offsetFrom({ returnValue: false }), null);
  assert.equal(offsetFrom({ returnValue: true, utc }), null);
  assert.equal(offsetFrom({ ...answer, localtime: { ...answer.localtime, month: 10 } }), null); // a month off
  const engine = new Date(utc * 1000);
  assert.equal(parts(utc * 1000, null).hours, engine.getHours());
});

// ---- Updating from GitHub on the TV -----------------------------------------

const updateModule = () => requireCjs('../service/update.js');

// Follows the server's update events; resolves once the stream is open
// (its first frame has arrived), so no later event is missed.
function followUpdates(s) {
  return new Promise((resolve, reject) => {
    const seen = [];
    const waiting = [];
    const req = httpGet(`${s.base}/api/events?t=${s.code}`, (res) => {
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        let at;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const data = /^data: (.*)$/m.exec(frame);
          if (!/^event: update$/m.test(frame) || !data) continue;
          seen.push(JSON.parse(data[1]));
          if (seen.length === 1) resolve(api);
          for (const w of waiting.splice(0)) if (!w(seen)) waiting.push(w);
        }
      });
    });
    req.on('error', (e) => { if (e.code !== 'ECONNRESET') reject(e); });
    const api = {
      seen,
      until: (want, ms = 15000) => new Promise((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`no such update event: ${JSON.stringify(seen)}`)), ms);
        const check = (list) => { if (!want(list[list.length - 1])) return false; clearTimeout(timer); done(list); return true; };
        if (!check(seen)) waiting.push(check);
      }),
      close: () => req.destroy(),
    };
  });
}

test('update: only a newer x.y.z counts, and version.json is checked', () => {
  const { newer, parseInfo } = updateModule();
  assert.equal(newer('1.14.0', '1.13.2'), true);
  assert.equal(newer('1.13.10', '1.13.9'), true);
  assert.equal(newer('2.0.0', '10.0.0'), false);
  assert.equal(newer('1.13.2', '1.13.2'), false);
  assert.equal(newer('1.14', '1.13.2'), false);
  const good = { version: '1.14.0', size: 10, sha256: 'a'.repeat(64), appFiles: ['appinfo.json', 'themes/noite/theme.js'] };
  assert.deepEqual(parseInfo(JSON.stringify(good)).info, good);
  for (const bad of ['{', 'null', { ...good, version: 'v1' }, { ...good, sha256: 'x' }, { ...good, size: 0 },
    { ...good, size: 1e9 }, { ...good, appFiles: [] }, { ...good, appFiles: ['../etc/passwd'] }]) {
    assert.ok(parseInfo(typeof bad === 'string' ? bad : JSON.stringify(bad)).error, JSON.stringify(bad));
  }
});

test('update: files the package lacks are set aside and put back; kept while the app is missing', () => {
  const { setAside, putBack } = updateModule();
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-keep-'));
  try {
    const app = join(dir, 'app');
    const keep = join(dir, 'keep');
    mkdirSync(join(app, 'themes', 'duna'), { recursive: true });
    writeFileSync(join(app, 'appinfo.json'), '{}');
    writeFileSync(join(app, 'themes', 'duna', 'theme.js'), 'old');
    writeFileSync(join(app, 'themes', 'duna', 'fundo.mp4'), 'video');
    assert.deepEqual(setAside(app, keep, ['appinfo.json', 'themes/duna/theme.js']), ['themes/duna/fundo.mp4']);
    assert.equal(existsSync(join(app, 'themes', 'duna', 'fundo.mp4')), false);

    rmSync(app, { recursive: true }); // the installer removed the app and failed
    assert.equal(putBack(app, keep), null);
    assert.equal(readFileSync(join(keep, 'themes', 'duna', 'fundo.mp4'), 'utf8'), 'video');

    mkdirSync(join(app, 'themes', 'duna'), { recursive: true });
    writeFileSync(join(app, 'appinfo.json'), '{}');
    assert.equal(putBack(app, keep), 1);
    assert.equal(readFileSync(join(app, 'themes', 'duna', 'fundo.mp4'), 'utf8'), 'video');
    assert.equal(existsSync(keep), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A fake appInstallService: like the real one, it replaces the whole app
// with the package's files, so local backgrounds would be lost.
const FAKE_INSTALLER = `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const [, uri, payload] = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LUNA_LOG, uri + ' ' + (payload || '') + '\\n');
if (uri.endsWith('/dev/install')) {
  const ipk = fs.readFileSync(JSON.parse(payload).ipkUrl);
  let data;
  for (let at = 8; at < ipk.length;) {
    const size = parseInt(ipk.toString('ascii', at + 48, at + 58), 10);
    if (ipk.toString('ascii', at, at + 16).startsWith('data.tar.gz')) data = ipk.subarray(at + 60, at + 60 + size);
    at += 60 + size + (size % 2);
  }
  const tar = zlib.gunzipSync(data);
  const app = process.env.MINHA_TV_APP_DIR;
  const prefix = './usr/palm/applications/io.github.marianovale.lgtv/';
  fs.rmSync(app, { recursive: true, force: true });
  for (let at = 0; at + 512 <= tar.length;) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.toString('utf8', 0, 100).replace(/\\0.*$/s, '');
    const size = parseInt(h.toString('ascii', 124, 136), 8);
    if (name.startsWith(prefix) && !name.endsWith('/')) {
      const out = path.join(app, name.slice(prefix.length));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, tar.subarray(at + 512, at + 512 + size));
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  console.log('{"returnValue": true, "subscribed": true}');
  console.log('{"details": {"state": "installing"}}');
  console.log('{"details": {"state": "installed"}}');
  setTimeout(() => {}, 60000); // luna-send -i keeps listening until killed
}
`;

// The release as GitHub serves it: each download redirects to a file host.
async function startRelease(files, tlsOptions) {
  const scheme = tlsOptions ? 'https' : 'http';
  const handler = (req, res) => {
    const name = req.url.replace(/^\/releases\/download\/lgtv-latest\//, '');
    if (name !== req.url) {
      res.writeHead(302, { Location: `${scheme}://127.0.0.1:${server.address().port}/assets/${name}` });
      res.end();
      return;
    }
    const body = files[req.url.replace(/^\/assets\//, '')];
    res.writeHead(body ? 200 : 404);
    res.end(body);
  };
  const server = tlsOptions ? createHttpsServer(tlsOptions, handler) : createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `${scheme}://127.0.0.1:${server.address().port}/releases/download/lgtv-latest/`, close: () => server.close() };
}

// An installed Minha TV (an older version, with a local background) and a
// release of the current one.
async function updateFixture({ corrupt = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-update-'));
  const app = join(dir, 'app');
  cpSync(APP_DIR_IN_REPO, app, { recursive: true });
  const appinfo = JSON.parse(readFileSync(join(app, 'appinfo.json'), 'utf8'));
  writeFileSync(join(app, 'appinfo.json'), JSON.stringify({ ...appinfo, version: '1.13.2' }));
  writeFileSync(join(app, 'themes', 'diablo4', 'teste-fundo.mp4'), 'my background');

  const build = buildIpk({ outDir: join(dir, 'dist'), mtime: 1700000000 });
  const info = writeRelease(build, join(dir, 'release'));
  const ipk = readFileSync(join(dir, 'release', 'minha-tv.ipk'));
  if (corrupt) ipk[ipk.length - 1] ^= 1;
  const release = await startRelease({ 'version.json': readFileSync(join(dir, 'release', 'version.json')), 'minha-tv.ipk': ipk });

  writeFileSync(join(dir, 'elevate'), `#!/bin/sh\necho "$@" >> '${join(dir, 'elevated')}'\n`);
  chmodSync(join(dir, 'elevate'), 0o755);
  writeFileSync(join(dir, 'initd'), `#!/bin/sh\necho restarted > '${join(dir, 'restarted')}'\n`);
  const env = {
    MINHA_TV_APP_DIR: app,
    MINHA_TV_RELEASE: release.url,
    MINHA_TV_ELEVATE: join(dir, 'elevate'),
    MINHA_TV_INITD: join(dir, 'initd'),
    FAKE_LUNA_LOG: join(dir, 'luna.log'),
  };
  return { dir, app, info, release, env, version: appinfo.version };
}

async function waitFor(check, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    if (await check()) return;
  }
  assert.fail('timed out');
}

test('update: from the phone, the TV installs the release, keeps its backgrounds, gets root and restarts', async () => {
  const f = await updateFixture();
  let s = await startPhoneServer({ dir: f.dir, lunaSend: FAKE_INSTALLER, env: f.env });
  try {
    assert.deepEqual(await (await s.call('/api/update')).json(), { state: 'idle', message: '', installed: '1.13.2' });
    const events = await followUpdates(s);
    const started = await s.call('/api/update', { method: 'POST' });
    assert.equal(started.status, 202);
    assert.equal((await s.call('/api/update', { method: 'POST' })).status, 409); // one at a time
    const seen = (await events.until((e) => ['restarting', 'failed'].includes(e.state))).map((e) => e.state);
    events.close();
    assert.deepEqual(seen, ['idle', 'checking', 'downloading', 'installing', 'restarting']);

    assert.equal(JSON.parse(readFileSync(join(f.app, 'appinfo.json'), 'utf8')).version, f.version);
    assert.equal(readFileSync(join(f.app, 'themes', 'diablo4', 'teste-fundo.mp4'), 'utf8'), 'my background');
    assert.equal(existsSync(join(f.dir, 'data', 'update-keep')), false);
    assert.equal(existsSync(join(f.dir, 'data', 'update.ipk')), false);
    assert.equal(readFileSync(join(f.dir, 'elevated'), 'utf8').trim(), 'io.github.marianovale.lgtv.service');
    assert.match(readFileSync(join(f.dir, 'luna.log'), 'utf8'), /dev\/install .*"ipkUrl":"[^"]*update\.ipk"/);
    await waitFor(() => existsSync(join(f.dir, 'restarted')));

    // The restarted server tells the phone how it went; a second try finds nothing newer.
    s.stop({ keep: true });
    s = await startPhoneServer({ dir: f.dir, lunaSend: FAKE_INSTALLER, env: f.env });
    const after = await (await s.call('/api/update')).json();
    assert.equal(after.state, 'updated');
    assert.equal(after.installed, f.version);
    assert.match(after.message, new RegExp(`1\\.13\\.2 para a ${f.version.replace(/\./g, '\\.')}`));
    const events2 = await followUpdates(s);
    assert.equal((await s.call('/api/update', { method: 'POST' })).status, 202);
    const again = await events2.until((e) => e.state === 'current' || e.state === 'failed');
    events2.close();
    assert.match(again.pop().message, /mais nova/);
  } finally {
    s.stop();
    f.release.close();
  }
});

test('update: a package that does not match version.json is never installed', async () => {
  const f = await updateFixture({ corrupt: true });
  const s = await startPhoneServer({ dir: f.dir, lunaSend: FAKE_INSTALLER, env: f.env });
  try {
    const events = await followUpdates(s);
    assert.equal((await s.call('/api/update', { method: 'POST' })).status, 202);
    const failed = (await events.until((e) => e.state === 'failed' || e.state === 'restarting')).pop();
    events.close();
    assert.match(failed.message, /SHA-256/);
    assert.equal(failed.installed, '1.13.2');
    assert.equal(existsSync(join(f.dir, 'luna.log')) && /dev\/install/.test(readFileSync(join(f.dir, 'luna.log'), 'utf8')), false);
    assert.equal(readFileSync(join(f.app, 'themes', 'diablo4', 'teste-fundo.mp4'), 'utf8'), 'my background');
    assert.equal(existsSync(join(f.dir, 'data', 'update.ipk')), false);
  } finally {
    s.stop();
    f.release.close();
  }
});

test('update: the bundled root certificates are valid CAs, for years to come', () => {
  const pem = readFileSync(new URL('../service/certs.pem', import.meta.url), 'utf8');
  const certs = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g).map((c) => new X509Certificate(c));
  const names = certs.map((c) => /CN=([^\n]+)/.exec(c.subject)[1]);
  for (const name of ['USERTrust ECC Certification Authority', 'USERTrust RSA Certification Authority',
    'Sectigo Public Server Authentication Root E46', 'Sectigo Public Server Authentication Root R46',
    'DigiCert Global Root G2', 'ISRG Root X1']) {
    assert.ok(names.includes(name), `missing ${name}`);
  }
  for (const cert of certs) {
    assert.ok(cert.ca, `${cert.subject} is a CA`);
    assert.equal(cert.subject, cert.issuer, 'a root signs itself');
    assert.ok(cert.verify(cert.publicKey), 'self-signature holds');
    assert.ok(new Date(cert.validTo) > new Date('2035-01-01'), `${cert.subject} lasts`);
  }
  // Each one is named and fingerprinted above its block.
  for (const cert of certs) assert.ok(pem.includes(`# SHA-256 ${cert.fingerprint256}`), cert.subject);
});

// A test CA and a certificate for 127.0.0.1 it signed, made with openssl.
function testCertificates(dir) {
  const run = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '2', '-subj', '/CN=Minha TV test CA');
  run('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'host.key', '-out', 'host.csr', '-subj', '/CN=127.0.0.1');
  writeFileSync(join(dir, 'ext'), 'subjectAltName=IP:127.0.0.1\n');
  run('x509', '-req', '-in', 'host.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'host.pem', '-days', '2', '-extfile', 'ext');
  return { key: readFileSync(join(dir, 'host.key')), cert: readFileSync(join(dir, 'host.pem')), ca: join(dir, 'ca.pem') };
}

let hasOpenssl = true;
try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); } catch { hasOpenssl = false; }

test('update: HTTPS to the release trusts the roots the updater loads, not only Node\'s', { skip: !hasOpenssl && 'needs openssl' }, async () => {
  const f = await updateFixture();
  f.release.close();
  const certs = testCertificates(f.dir);
  const info = readFileSync(join(f.dir, 'release', 'version.json'));
  const release = await startRelease({ 'version.json': info }, { key: certs.key, cert: certs.cert });
  const check = async (caFiles) => {
    const s = await startPhoneServer({ dir: f.dir, lunaSend: FAKE_INSTALLER,
      env: { ...f.env, MINHA_TV_RELEASE: release.url, MINHA_TV_CA_FILES: caFiles } });
    try {
      const events = await followUpdates(s);
      assert.equal((await s.call('/api/update', { method: 'POST' })).status, 202);
      const last = (await events.until((e) => ['current', 'failed', 'downloading'].includes(e.state))).pop();
      events.close();
      return last;
    } finally {
      s.stop({ keep: true });
    }
  };
  try {
    // The TV's roots without the one that signed the host: the TV's error.
    const untrusted = await check(fileURLToPath(new URL('../service/certs.pem', import.meta.url)));
    assert.equal(untrusted.state, 'failed');
    assert.match(untrusted.message, /não consegui falar com 127\.0\.0\.1 \((UNABLE_TO_GET_ISSUER_CERT_LOCALLY|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\)/);
    // With it among the loaded roots, the check and the redirect go through.
    const trusted = await check(`${fileURLToPath(new URL('../service/certs.pem', import.meta.url))}:${certs.ca}`);
    assert.equal(trusted.state, 'downloading');
  } finally {
    release.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test('update: the daily look tells of a newer version and installs nothing', async () => {
  const f = await updateFixture();
  const s = await startPhoneServer({ dir: f.dir, lunaSend: FAKE_INSTALLER, env: { ...f.env, MINHA_TV_CHECK_DELAY: '300' } });
  try {
    const events = await followUpdates(s);
    const told = (await events.until((e) => e.available !== undefined, 5000)).pop();
    events.close();
    assert.deepEqual(told, { state: 'idle', message: '', installed: '1.13.2', available: f.version });
    assert.deepEqual(await (await s.call('/api/update')).json(), told);
    assert.equal(existsSync(join(f.dir, 'luna.log')), false, 'nothing was installed');
    assert.equal(JSON.parse(readFileSync(join(f.app, 'appinfo.json'), 'utf8')).version, '1.13.2');
  } finally {
    s.stop();
    f.release.close();
  }
});

// Replies shaped like Open-Meteo's (see open-meteo.com/en/docs and
// open-meteo.com/en/docs/geocoding-api).
const OPEN_METEO_FORECAST = {
  latitude: -23.5, longitude: -46.625, utc_offset_seconds: -10800, timezone: 'America/Sao_Paulo',
  current_units: { time: 'iso8601', interval: 'seconds', temperature_2m: '°C', weather_code: 'wmo code', is_day: '' },
  current: { time: '2027-01-02T10:00', interval: 900, temperature_2m: 24.6, weather_code: 61, is_day: 1 },
  daily_units: { time: 'iso8601', temperature_2m_max: '°C', temperature_2m_min: '°C' },
  daily: { time: ['2027-01-02'], temperature_2m_max: [28.4], temperature_2m_min: [18.5] },
};
const OPEN_METEO_PLACES = {
  results: [
    { id: 3448439, name: 'São Paulo', latitude: -23.5475, longitude: -46.63611, country_code: 'BR',
      timezone: 'America/Sao_Paulo', country: 'Brasil', admin1: 'São Paulo' },
    { id: 1, name: 'São Paulo de Olivença', latitude: -3.37833, longitude: -68.8725, country: 'Brasil', admin1: 'Amazonas' },
    { id: 2, name: 'Sem coordenadas', country: 'Brasil' },
  ],
  generationtime_ms: 1.2,
};
const DIAMANTINA = { name: 'Diamantina', latitude: -18.2469, longitude: -43.6034, region: 'Minas Gerais, Brasil', state: 'Minas Gerais', country: 'BR' };

// INMET's "estação próxima" reply as the TV got it for Diamantina (values
// as text, the hour in UTC), for an hour `hoursAgo` before now.
function inmetReply(hoursAgo = 0, data = {}) {
  const at = new Date(Date.now() - hoursAgo * 3600000);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    estacao: { UF: 'MG', CODIGO: 'A537', LONGITUDE: '-43.648269', REGIAO: 'SE', DISTANCIA_EM_KM: '27', NOME: 'DIAMANTINA', LATITUDE: '-18.231052', GEOCODE: '3121605' },
    dados: {
      DC_NOME: 'DIAMANTINA', CD_ESTACAO: 'A537', UF: 'MG', TEM_INS: '21.6', TEM_MAX: '22.9', TEM_MIN: '20.6',
      UMD_INS: '60', CHUVA: '0', RAD_GLO: null, VEN_VEL: '3.9', VEN_DIR: null,
      DT_MEDICAO: `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`,
      HR_MEDICAO: `${pad(at.getUTCHours())}00`,
      ...data,
    },
  };
}
// IBGE's municipality lookup, trimmed to what is read.
const IBGE_DIAMANTINA = { id: 3121605, nome: 'Diamantina', microrregiao: { id: 31010, nome: 'Diamantina', mesorregiao: { id: 3103, nome: 'Jequitinhonha', UF: { id: 31, sigla: 'MG', nome: 'Minas Gerais' } } } };
// BrasilAPI's CPTEC replies.
const CPTEC_CITIES = [{ nome: 'Diamantina', id: 1774, estado: 'MG' }, { nome: 'Diamantino', id: 1775, estado: 'MT' }];
const cptecForecast = (today) => ({
  cidade: 'Diamantina', estado: 'MG', atualizado_em: today,
  clima: [{ data: today, condicao: 'pn', condicao_desc: 'Parcialmente Nublado', min: 17, max: 27, indice_uv: 12 }],
});
const todayAt = (lon) => new Date(Date.now() + Math.round(lon / 15) * 3600000).toISOString().slice(0, 10);

// One stand-in for every weather source, by path; `replies` overrides one.
async function weatherSources(replies = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.url);
    const path = req.url.split('?')[0];
    const reply = Object.entries(replies).find(([prefix]) => path.startsWith(prefix));
    const body = reply ? reply[1]
      : path.startsWith('/search') ? OPEN_METEO_PLACES
      : path.startsWith('/forecast') ? OPEN_METEO_FORECAST
      : path === '/ibge/diamantina' ? IBGE_DIAMANTINA
      : path === '/inmet/3121605' ? inmetReply(0)
      : path === '/cptec/cidade/diamantina' ? CPTEC_CITIES
      : path === '/cptec/clima/previsao/1774' ? cptecForecast(todayAt(DIAMANTINA.longitude))
      : path.startsWith('/metar') ? []
      : null;
    if (body === null) { res.writeHead(404); res.end('{}'); return; }
    if (typeof body === 'number') { res.writeHead(body, { 'Content-Type': 'application/json' }); res.end('{"error":true}'); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${server.address().port}`;
  return {
    seen,
    close: () => server.close(),
    env: {
      MINHA_TV_WEATHER_URL: `${at}/forecast`, MINHA_TV_GEOCODING_URL: `${at}/search`,
      MINHA_TV_INMET_URL: `${at}/inmet`, MINHA_TV_IBGE_URL: `${at}/ibge`,
      MINHA_TV_CPTEC_URL: `${at}/cptec`, MINHA_TV_METAR_URL: `${at}/metar`,
    },
  };
}

async function weatherFor(place, replies) {
  const src = await weatherSources(replies);
  const s = await startPhoneServer({ env: src.env });
  try {
    const pushed = readEvents(`${s.base}/api/events?t=${s.code}`, (w) => w.some((x) => x && (x.temp !== undefined || x.error)), 'weather');
    await new Promise((r) => setTimeout(r, 200)); // let the listener connect
    assert.equal((await s.call('/api/settings', { method: 'POST', body: { weather: place } })).status, 200);
    return { weather: (await pushed).pop(), seen: src.seen };
  } finally {
    s.stop();
    src.close();
  }
}

test('weather: each source\'s reply becomes the facts the TV shows', () => {
  const weather = requireCjs(fileURLToPath(new URL('../service/weather.js', import.meta.url)));
  assert.deepEqual({ ...weather.parseForecast(OPEN_METEO_FORECAST) },
    { temp: 25, kind: 'rain', text: 'Chuva', day: true, max: 28, min: 19 });
  // What Open-Meteo leaves out stays out; no temperature means nothing to show.
  assert.deepEqual({ ...weather.parseForecast({ current: { temperature_2m: -0.4, weather_code: 42 } }) }, { temp: 0 });
  assert.equal(weather.parseForecast({ current: { temperature_2m: 20, weather_code: 53 } }).kind, 'drizzle');
  assert.equal(weather.parseForecast({ current: {} }), null);
  assert.equal(weather.parseForecast({ error: true, reason: 'x' }), null);
  assert.deepEqual(JSON.parse(JSON.stringify(weather.parsePlaces(OPEN_METEO_PLACES))), [
    { name: 'São Paulo', latitude: -23.5475, longitude: -46.6361, region: 'São Paulo, Brasil', state: 'São Paulo', country: 'BR' },
    { name: 'São Paulo de Olivença', latitude: -3.3783, longitude: -68.8725, region: 'Amazonas, Brasil', state: 'Amazonas' },
  ]);
  assert.deepEqual(Array.from(weather.parsePlaces({ generationtime_ms: 1 })), []); // no match: no results key
  assert.equal(weather.cleanPlace({ name: 'X', latitude: 91, longitude: 0 }), null);
  assert.equal(weather.cleanPlace({ name: '', latitude: 0, longitude: 0 }), null);

  // The state in Brazil, also for places saved before it was kept.
  assert.equal(weather.brazilState(DIAMANTINA), 'MG');
  assert.equal(weather.brazilState({ name: 'Diamantina', region: 'Minas Gerais, Brasil' }), 'MG');
  assert.equal(weather.brazilState({ name: 'Lisboa', region: 'Lisboa, Portugal', country: 'PT' }), null);

  // INMET: text values, the hour in UTC; an empty hour is no reading.
  const hour = weather.parseInmet(inmetReply(0, { DT_MEDICAO: '2027-01-02', HR_MEDICAO: '1400', TEM_INS: '24.1', RAD_GLO: '3434.4' }));
  assert.deepEqual(JSON.parse(JSON.stringify(hour)), {
    temp: 24.1, station: { code: 'A537', name: 'DIAMANTINA', latitude: -18.231052, longitude: -43.648269 },
    at: Date.UTC(2027, 0, 2, 14), rain: 0, humidity: 60, radiation: 3434.4,
  });
  assert.equal(weather.parseInmet(inmetReply(0, { TEM_INS: null })), null);
  assert.equal(weather.parseInmet({ estacao: {}, dados: null }), null);
  // That hour (11:00 in Diamantina) had full sun: a clear sky; 20% of it is cloud.
  assert.equal(weather.skyFromSun(3434.4, hour.at, hour.station.latitude, hour.station.longitude), 'clear');
  assert.equal(weather.skyFromSun(700, hour.at, hour.station.latitude, hour.station.longitude), 'cloud');
  assert.equal(weather.skyFromSun(0, Date.UTC(2027, 0, 2, 4), -18.23, -43.65), null, 'no estimate at night');

  // A METAR from aviationweather.gov.
  const metar = weather.parseMetar({ icaoId: 'SBMT', name: 'Sao Paulo/Campo de Marte Arpt, SP, BR', lat: -23.509, lon: -46.637,
    obsTime: 1798898400, temp: 26, wxString: '-RA', clouds: [{ cover: 'BKN', base: 3000 }] });
  assert.deepEqual({ ...metar, station: { ...metar.station } }, {
    temp: 26, kind: 'drizzle', text: 'Chuva fraca', at: 1798898400000, source: 'metar',
    station: { code: 'SBMT', name: 'Campo de Marte', latitude: -23.509, longitude: -46.637 },
  });
  assert.equal(weather.parseMetar({ icaoId: 'SBSP', lat: -23.6, lon: -46.6, obsTime: 1, temp: 20, clouds: [{ cover: 'SCT' }] }).kind, 'partly');

  // CPTEC: the day asked for, its codes in the TV's kinds.
  assert.deepEqual({ ...weather.parseCptec(cptecForecast('2027-01-02'), '2027-01-02') },
    { max: 27, min: 17, kind: 'partly', text: 'Parcialmente Nublado' });
  assert.equal(weather.parseCptec({ clima: [{ data: '2027-01-02', condicao: 'c', min: 18, max: 24 }] }, '2027-01-02').kind, 'rain');
  assert.equal(weather.parseCptec({ clima: [] }, '2027-01-02'), null);
  assert.equal(weather.pickCptecCity(CPTEC_CITIES, 'Diamantina', 'MG'), 1774);
  assert.equal(weather.pickCptecCity(CPTEC_CITIES, 'Diamantina', 'MT'), null);
  assert.equal(weather.pickIbge(IBGE_DIAMANTINA, 'MG'), 3121605);
  assert.equal(weather.pickIbge([{ id: 1, microrregiao: { mesorregiao: { UF: { sigla: 'PI' } } } }, { ...IBGE_DIAMANTINA }], 'MG'), 3121605);
});

test('weather: in Brazil, the station\'s hour and CPTEC\'s day, and Open-Meteo is not asked', async () => {
  const { weather: w, seen } = await weatherFor(DIAMANTINA);
  assert.equal(w.place, 'Diamantina');
  assert.equal(w.temp, 22); // 21.6 measured
  assert.equal(w.max, 27);
  assert.equal(w.min, 17);
  assert.equal(w.forecast, 'Parcialmente Nublado');
  assert.equal(w.humidity, 60);
  assert.equal(w.rain, 0);
  assert.equal(typeof w.day, 'boolean');
  assert.equal(w.sources.now.kind, 'inmet');
  assert.equal(w.sources.now.code, 'A537');
  assert.equal(w.sources.now.name, 'DIAMANTINA');
  assert.equal(typeof w.sources.now.at, 'number');
  assert.deepEqual(w.sources.day, { kind: 'cptec' });
  assert.deepEqual(seen.filter((u) => !u.startsWith('/search')).sort(),
    ['/cptec/cidade/diamantina', '/cptec/clima/previsao/1774', '/ibge/diamantina', '/inmet/3121605']);
});

test('weather: an old or empty station hour falls to the airport, then to Open-Meteo', async () => {
  // Three hours old: not a reading of now; the nearest METAR instead.
  const metar = [{ icaoId: 'SNDT', name: 'Diamantina Arpt, MG, BR', lat: -18.232, lon: -43.65, obsTime: Math.floor(Date.now() / 1000) - 1800, temp: 23.4, clouds: [{ cover: 'FEW' }] },
    { icaoId: 'XXXX', name: 'Longe, MG, BR', lat: -18.5, lon: -43.9, obsTime: Math.floor(Date.now() / 1000), temp: 30 }];
  let r = await weatherFor(DIAMANTINA, { '/inmet': inmetReply(3), '/metar': metar });
  assert.equal(r.weather.temp, 23);
  assert.equal(r.weather.kind, 'clear');
  assert.deepEqual({ ...r.weather.sources.now, at: 0 }, { kind: 'metar', code: 'SNDT', name: 'Diamantina', at: 0 });
  assert.match(r.seen.find((u) => u.startsWith('/metar')), /^\/metar\?bbox=-18\.547,-43\.903,-17\.947,-43\.303&format=json$/);

  // Nothing measured near: the model's temperature, CPTEC's day still.
  r = await weatherFor(DIAMANTINA, { '/inmet': inmetReply(0, { TEM_INS: null }) });
  assert.equal(r.weather.temp, 25);
  assert.equal(r.weather.max, 27);
  assert.deepEqual(r.weather.sources, { now: { kind: 'open-meteo' }, day: { kind: 'cptec' } });

  // CPTEC down too: all from Open-Meteo.
  r = await weatherFor(DIAMANTINA, { '/inmet': 503, '/cptec': 503 });
  assert.deepEqual({ ...r.weather, at: 0, day: true }, { temp: 25, kind: 'rain', text: 'Chuva', max: 28, min: 19, day: true,
    sources: { now: { kind: 'open-meteo' }, day: { kind: 'open-meteo' } }, place: 'Diamantina', at: 0 });
});

test('weather: outside Brazil only the airport and Open-Meteo are asked', async () => {
  const { weather: w, seen } = await weatherFor({ name: 'Lisboa', latitude: 38.7167, longitude: -9.1333, region: 'Lisboa, Portugal', state: 'Lisboa', country: 'PT' });
  assert.equal(w.temp, 25);
  assert.deepEqual(w.sources, { now: { kind: 'open-meteo' }, day: { kind: 'open-meteo' } });
  assert.deepEqual(seen.map((u) => u.split('?')[0]).sort(), ['/forecast', '/metar']);
});

test('weather: the chosen place is searched, pushed live and turned off', async () => {
  const src = await weatherSources();
  const s = await startPhoneServer({ env: src.env });
  try {
    const found = await (await s.call('/api/places?q=' + encodeURIComponent('São Paulo'))).json();
    assert.equal(found.places[0].name, 'São Paulo');
    assert.equal(found.places[0].country, 'BR');
    assert.match(src.seen[0], /^\/search\?name=S%C3%A3o%20Paulo&count=8&language=pt&format=json$/);
    assert.deepEqual(await (await s.call('/api/places?q=a')).json(), { places: [] });

    const pushed = readEvents(`${s.base}/api/events?t=${s.code}`, (w) => w.some((x) => x && x.temp !== undefined), 'weather');
    await new Promise((r) => setTimeout(r, 200)); // let the listener connect
    assert.equal((await s.call('/api/settings', { method: 'POST', body: { weather: { name: 'Lá', latitude: 100, longitude: 0 } } })).status, 400);
    assert.equal((await s.call('/api/settings', { method: 'POST', body: { weather: found.places[0] } })).status, 200);
    const live = (await pushed).pop();
    assert.equal(live.place, 'São Paulo');
    assert.equal(live.temp, 25);
    assert.ok(src.seen.some((u) => /^\/forecast\?latitude=-23.5475&longitude=-46.6361&current=temperature_2m,weather_code,is_day&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1$/.test(u)));
    assert.equal((await (await s.call('/api/weather')).json()).weather.temp, 25);
    assert.equal((await (await s.call('/api/settings')).json()).settings.weather.state, 'São Paulo');

    assert.equal((await s.call('/api/settings', { method: 'POST', body: { weather: null } })).status, 200);
    assert.deepEqual(await (await s.call('/api/weather')).json(), { weather: null });
  } finally {
    s.stop();
    src.close();
  }
});

test('weather: Open-Meteo\'s request limit (HTTP 429) is told as such', async () => {
  const src = await weatherSources({ '/search': 429, '/forecast': 429 });
  const s = await startPhoneServer({ env: src.env });
  try {
    const search = await s.call('/api/places?q=Rio');
    assert.equal(search.status, 502);
    assert.match((await search.json()).error, /limite de pedidos/);
  } finally {
    s.stop();
    src.close();
  }
  const { weather: w } = await weatherFor({ name: 'Rio', latitude: -22.9, longitude: -43.2 }, { '/forecast': 429 });
  assert.match(w.error, /limite de pedidos/);
});

test('weather: a TV without internet gets a reason, not a temperature', async () => {
  const s = await startPhoneServer();
  try {
    const pushed = readEvents(`${s.base}/api/events?t=${s.code}`, (w) => w.some((x) => x && x.error), 'weather');
    await new Promise((r) => setTimeout(r, 200));
    await s.call('/api/settings', { method: 'POST', body: { weather: DIAMANTINA } });
    const w = (await pushed).pop();
    assert.equal(w.place, 'Diamantina');
    assert.match(w.error, /não consegui falar com 127\.0\.0\.1 \(ECONNREFUSED\)/);
  } finally {
    s.stop();
  }
});

// Lines as LG's input app writes them to /var/log/inputcommon (trimmed).
const INPUT_LOG = [
  '[2027-01-02T11:20:01.000Z:100.1] Debug (com.webos.app.hdmi3) - onResponseGetVideoState:[VideoStateService]onResponseGetVideoState:OldXboxSession1',
  '[2027-01-02T11:35:06.048Z:33379.6] Debug (com.webos.app.hdmi1) - onResponseGetVideoState:[VideoStateService]onResponseGetVideoState:eb71F14e0EcdAE60b2BC94B6091B1FC',
  '[2027-01-02T11:35:07.619Z:33381.2] Debug (com.webos.app.hdmi1) - triggered:[NoSignalPhoto]DelayTimer onTriggered:true',
  '[2027-01-02T11:40:00.000Z:33600.0] Debug (com.webos.app.hdmi1) - onResponseGetVideoState:[VideoStateService]onResponseGetVideoState:BFEA52AFf0CEFC9ecf6B34A9b9fE0Eb',
].join('\n');

test('no signal: the input session and its signal are read as LG\'s app leaves them', () => {
  const signal = requireCjs(fileURLToPath(new URL('../service/signal.js', import.meta.url)));
  assert.equal(signal.sessionFrom(INPUT_LOG, 'com.webos.app.hdmi1'), 'BFEA52AFf0CEFC9ecf6B34A9b9fE0Eb', 'the newest session of that app');
  assert.equal(signal.sessionFrom(INPUT_LOG, 'com.webos.app.hdmi3'), 'OldXboxSession1');
  assert.equal(signal.sessionFrom(INPUT_LOG, 'com.webos.app.hdmi4'), null);
  assert.equal(signal.sessionFrom('', 'com.webos.app.hdmi1'), null);
  // Replies seen on the TV: HDMI 1 with nothing plugged in, and a wrong id.
  assert.equal(signal.noSignal({ returnValue: true, externalInputId: 'BFEA52AFf0CEFC9ecf6B34A9b9fE0Eb',
    signalState: { videoSignalState: 'bad', screensaverType: 'NO_SIGNAL' } }), true);
  assert.equal(signal.noSignal({ returnValue: true, signalState: { videoSignalState: 'good', screensaverType: '' } }), false);
  // A device still waking (seen on the Xbox before NO_SIGNAL): not yet.
  assert.equal(signal.noSignal({ returnValue: true, signalState: { videoSignalState: 'bad', screensaverType: 'NO_SCREEN_SAVER' } }), false);
  assert.equal(signal.noSignal({ returnValue: false, errorCode: 'EXTERNALINPUT_ERROR_1001', errorText: 'Not applicable state' }), null);
  assert.equal(signal.isInputApp('com.webos.app.hdmi4'), true);
  assert.equal(signal.isInputApp('com.webos.app.externalinput.av1'), true);
  assert.equal(signal.isInputApp('com.webos.app.livetv'), false);
  assert.equal(signal.isInputApp('youtube.leanback.v4'), false);
});

// A luna-send that plays the TV's subscriptions (-i): the TV box comes to
// the front; its session first answers "Not applicable" (the app's old
// session), then the new one has no signal. Plain calls are logged.
function fakeInputTv(dir, { signalReplies }) {
  writeFileSync(join(dir, 'inputcommon'), INPUT_LOG.replace(/hdmi1/g, 'hdmi4'));
  return `#!/bin/sh
if [ "$1" = "-i" ]; then
  case "$2" in
    *getForegroundAppInfo)
      echo '{"appId":"io.github.marianovale.lgtv","returnValue":true}'
      sleep 0.2
      echo '{"appId":"com.webos.app.hdmi4","returnValue":true}'
      sleep 5 ;;
    *getSignalState)
      echo "$2 $3" >> "${dir}/signal.log"
      case "$3" in
${signalReplies.map(([id, reply]) => `        *${id}*) echo '${JSON.stringify(reply)}' ;;`).join('\n')}
      esac
      sleep 5 ;;
  esac
  exit 0
fi
echo "$3 $4" >> "${dir}/luna.log"
echo '{"returnValue":true}'
`;
}

test('no signal: an input left without a picture brings Minha TV back, with the input named', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-nosignal-'));
  const lunaSend = fakeInputTv(dir, { signalReplies: [
    ['BFEA52AFf0CEFC9ecf6B34A9b9fE0Eb', { returnValue: true, signalState: { videoSignalState: 'bad', screensaverType: 'NO_SIGNAL' } }],
  ] });
  const s = await startPhoneServer({ dir, lunaSend, env: {
    MINHA_TV_NOSIGNAL: 'on', MINHA_TV_NOSIGNAL_GRACE: '300', MINHA_TV_NOSIGNAL_POLL: '50', MINHA_TV_INPUT_LOG: join(dir, 'inputcommon'),
  } });
  try {
    await waitFor(() => existsSync(join(dir, 'luna.log')) && /launch/.test(readFileSync(join(dir, 'luna.log'), 'utf8')), 5000);
    const launches = readFileSync(join(dir, 'luna.log'), 'utf8').split('\n').filter((l) => /applicationManager\/launch/.test(l));
    assert.equal(launches.length, 1);
    assert.deepEqual(JSON.parse(launches[0].split(' ').slice(1).join(' ')), { id: 'io.github.marianovale.lgtv', params: { noSignal: 'com.webos.app.hdmi4' } });
    assert.match(readFileSync(join(dir, 'signal.log'), 'utf8'),
      /getSignalState \{"externalInputId":"BFEA52AFf0CEFC9ecf6B34A9b9fE0Eb","subscribe":true\}/);
  } finally {
    s.stop();
  }
});

test('no signal: an input with a picture, or without a known session, is left alone', async () => {
  for (const reply of [{ returnValue: true, signalState: { videoSignalState: 'good', screensaverType: '' } },
    { returnValue: false, errorCode: 'EXTERNALINPUT_ERROR_1001', errorText: 'Not applicable state' }]) {
    const dir = mkdtempSync(join(tmpdir(), 'lgtv-nosignal-'));
    const lunaSend = fakeInputTv(dir, { signalReplies: [['BFEA52AFf0CEFC9ecf6B34A9b9fE0Eb', reply]] });
    const s = await startPhoneServer({ dir, lunaSend, env: {
      MINHA_TV_NOSIGNAL: 'on', MINHA_TV_NOSIGNAL_GRACE: '0', MINHA_TV_NOSIGNAL_POLL: '50', MINHA_TV_INPUT_LOG: join(dir, 'inputcommon'),
    } });
    try {
      await waitFor(() => existsSync(join(dir, 'signal.log')), 5000);
      await new Promise((r) => setTimeout(r, 800));
      const log = existsSync(join(dir, 'luna.log')) ? readFileSync(join(dir, 'luna.log'), 'utf8') : '';
      assert.doesNotMatch(log, /applicationManager\/launch/);
    } finally {
      s.stop();
    }
  }
});

// A stand-in for the TV's SSAP WebSocket (port 3000): a minimal RFC 6455
// server that pairs like webOS (a PROMPT answer, then "registered" with a
// key), names a button socket and records what arrives.
async function startFakeSsap({ decline = false } = {}) {
  const { createHash } = await import('node:crypto');
  const seen = { registers: [], requests: [], buttons: [], pongs: 0 };
  const server = createServer();
  const frame = (text, opcode = 1) => {
    const body = Buffer.from(text);
    const n = body.length;
    const head = n < 126 ? Buffer.from([0x80 | opcode, n])
      : Buffer.from([0x80 | opcode, 126, n >> 8, n & 0xff]);
    return Buffer.concat([head, body]);
  };
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const pointerSocket = req.url.endsWith('netinput.pointer.sock');
    const send = (obj) => socket.write(frame(JSON.stringify(obj)));
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        let len = buffer[1] & 0x7f;
        let at = 2;
        if (len === 126) { len = buffer.readUInt16BE(2); at = 4; }
        assert.ok(buffer[1] & 0x80, 'client frames are masked');
        if (buffer.length < at + 4 + len) return;
        const mask = buffer.subarray(at, at + 4);
        const body = Buffer.from(buffer.subarray(at + 4, at + 4 + len)).map((b, i) => b ^ mask[i & 3]);
        const opcode = buffer[0] & 0x0f;
        buffer = buffer.subarray(at + 4 + len);
        if (opcode === 10) { seen.pongs++; continue; }
        const text = Buffer.from(body).toString('utf8');
        if (pointerSocket) { seen.buttons.push(text); continue; }
        const m = JSON.parse(text);
        if (m.type === 'register') {
          seen.registers.push(m.payload);
          if (decline) { send({ type: 'error', id: m.id, error: '403 User rejected pairing' }); continue; }
          if (m.payload['client-key'] === 'c0ffee00c0ffee00') {
            send({ type: 'registered', id: m.id, payload: { 'client-key': 'c0ffee00c0ffee00' } });
          } else {
            send({ type: 'response', id: m.id, payload: { pairingType: 'PROMPT', returnValue: true } });
            setTimeout(() => send({ type: 'registered', id: m.id, payload: { 'client-key': 'c0ffee00c0ffee00' } }), 150);
          }
          socket.write(frame('hi', 9)); // a ping the client must answer
        } else if (m.uri === 'ssap://com.webos.service.networkinput/getPointerInputSocket') {
          // Long enough for a 16-bit length frame.
          send({ type: 'response', id: m.id, payload: { returnValue: true, note: 'x'.repeat(300),
            socketPath: `ws://127.0.0.1:${server.address().port}/resources/0a1b/netinput.pointer.sock` } });
        } else {
          seen.requests.push({ uri: m.uri, payload: m.payload });
          send({ type: 'response', id: m.id, payload: { returnValue: true } });
        }
      }
    });
    socket.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen, close: () => { server.closeAllConnections?.(); server.close(); } };
}

test('remote: the phone pairs once with the TV, then sends buttons and text', async () => {
  const tv = await startFakeSsap();
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-server-'));
  const env = { MINHA_TV_SSAP_PORT: String(tv.port) };
  let s = await startPhoneServer({ dir, env });
  try {
    assert.deepEqual(await (await s.call('/api/remote')).json(), { state: 'idle', message: '', paired: false });
    const prompt = readEvents(`${s.base}/api/events?t=${s.code}`, (r) => r.some((x) => x.state === 'pairing'), 'remote');
    await new Promise((r) => setTimeout(r, 200));
    const press = (body) => s.call('/api/remote', { method: 'POST', body });
    assert.equal((await press({ button: 'UP' })).status, 200);
    assert.match((await prompt).pop().message, /Aceite o pedido na tela da TV/);
    assert.equal(tv.seen.registers[0].manifest.signed.appId, 'com.lge.test');
    assert.equal(tv.seen.registers[0]['client-key'], undefined);
    assert.equal(readFileSync(join(dir, 'data', 'ssap-key'), 'utf8').trim(), 'c0ffee00c0ffee00');
    assert.equal(statSync(join(dir, 'data', 'ssap-key')).mode & 0o777, 0o600);

    assert.equal((await press({ button: 'ENTER' })).status, 200);
    assert.equal((await press({ text: 'olá mundo', replace: true })).status, 200);
    assert.equal((await press({ erase: 2 })).status, 200);
    assert.equal((await press({ enter: true })).status, 200);
    assert.equal((await press({ button: 'REBOOT' })).status, 400);
    assert.equal((await press({ erase: 0 })).status, 400);
    await waitFor(() => tv.seen.buttons.length === 2);
    assert.deepEqual(tv.seen.buttons, ['type:button\nname:UP\n\n', 'type:button\nname:ENTER\n\n']);
    assert.deepEqual(tv.seen.requests, [
      { uri: 'ssap://com.webos.service.ime/insertText', payload: { text: 'olá mundo', replace: 1 } },
      { uri: 'ssap://com.webos.service.ime/deleteCharacters', payload: { count: 2 } },
      { uri: 'ssap://com.webos.service.ime/sendEnterKey', payload: {} },
    ]);
    assert.ok(tv.seen.pongs >= 1, 'the ping was answered');
    assert.equal((await (await s.call('/api/remote')).json()).paired, true);

    // After a restart the saved key is sent and no prompt shows.
    s.stop({ keep: true });
    s = await startPhoneServer({ dir, env });
    assert.equal((await s.call('/api/remote', { method: 'POST', body: { button: 'BACK' } })).status, 200);
    assert.equal(tv.seen.registers[1]['client-key'], 'c0ffee00c0ffee00');
    await waitFor(() => tv.seen.buttons.length === 3);
    assert.equal(tv.seen.buttons[2], 'type:button\nname:BACK\n\n');
  } finally {
    s.stop();
    tv.close();
  }
});

test('remote: a refused prompt or a TV without LG Connect Apps gets a reason', async () => {
  const tv = await startFakeSsap({ decline: true });
  let s = await startPhoneServer({ env: { MINHA_TV_SSAP_PORT: String(tv.port) } });
  try {
    const refused = await s.call('/api/remote', { method: 'POST', body: { button: 'UP' } });
    assert.equal(refused.status, 502);
    const body = await refused.json();
    assert.match(body.error, /recusado na TV/);
    assert.equal(body.status.state, 'failed');
    assert.equal(existsSync(join(s.dir, 'data', 'ssap-key')), false);
  } finally {
    s.stop();
    tv.close();
  }
  s = await startPhoneServer({ env: { MINHA_TV_SSAP_PORT: '9' } });
  try {
    const off = await s.call('/api/remote', { method: 'POST', body: { button: 'UP' } });
    assert.equal(off.status, 502);
    assert.match((await off.json()).error, /LG Connect Apps/);
  } finally {
    s.stop();
  }
});

// A luna-send that keeps the time zone preference in a file, like the
// system service does, and answers getSystemTime from it.
function zoneLuna(dir, { refuse = false } = {}) {
  return `#!/bin/sh
Z=${join(dir, 'zone.json')}
case "$3" in
  *getPreferences) printf '{"returnValue":true,"timeZone":%s}' "$(cat "$Z")" ;;
  *setPreferences)
    ${refuse ? `echo '{"returnValue":false,"errorText":"denied"}'` : `node -e 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).timeZone))' "$4" > "$Z"; echo '{"returnValue":true}'`} ;;
  *getSystemTime) node -e 'const z=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(JSON.stringify({returnValue:true,timezone:z.ZoneID}))' "$Z" ;;
esac
`;
}

const SAO_PAULO = { offsetFromUTC: -180, City: 'São Paulo', supportsDST: 1, CountryCode: 'BR', Description: 'Brasilia Time', Country: 'Brazil', ZoneID: 'America/Sao_Paulo', preferred: true };
const BELEM = { City: 'Belém', Description: 'Brasilia Time', CountryCode: 'BR', Country: 'Brazil', supportsDST: 0, ZoneID: 'America/Belem', offsetFromUTC: -180 };

function zonesFile(dir, list = [SAO_PAULO, BELEM]) {
  const file = join(dir, 'ext-timezones.json');
  writeFileSync(file, JSON.stringify({ syszones: [], timeZone: list }));
  return file;
}

test('clock: São Paulo becomes the TV\'s own Belém entry, and turning it off puts São Paulo back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-server-'));
  writeFileSync(join(dir, 'zone.json'), JSON.stringify(SAO_PAULO));
  const env = { MINHA_TV_CLOCK_DELAY: '0', MINHA_TV_ZONES_FILE: zonesFile(dir) };
  let s = await startPhoneServer({ dir, env, lunaSend: zoneLuna(dir) });
  try {
    await waitFor(async () => (await (await s.call('/api/clock')).json()).state === 'fixed');
    const fixed = await (await s.call('/api/clock')).json();
    assert.equal(fixed.zone, 'America/Belem');
    assert.equal(fixed.original, 'America/Sao_Paulo');
    assert.match(fixed.message, /Belém.*São Paulo/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'zone.json'), 'utf8')), BELEM);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'data', 'clock.json'), 'utf8')).original, SAO_PAULO);

    // A restart finds its own change and leaves it.
    s.stop({ keep: true });
    s = await startPhoneServer({ dir, env, lunaSend: zoneLuna(dir) });
    await waitFor(async () => (await (await s.call('/api/clock')).json()).state === 'fixed');

    assert.equal((await s.call('/api/settings', { method: 'POST', body: { fixClock: false } })).status, 200);
    await waitFor(async () => (await (await s.call('/api/clock')).json()).state === 'off');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'zone.json'), 'utf8')), SAO_PAULO);
    assert.equal(existsSync(join(dir, 'data', 'clock.json')), false);
    assert.equal((await s.call('/api/settings', { method: 'POST', body: { fixClock: 'sim' } })).status, 400);
  } finally {
    s.stop();
  }
});

test('clock: another zone is left alone, and a refused change gets a reason', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lgtv-server-'));
  const lisbon = { City: 'Lisbon', ZoneID: 'Europe/Lisbon', supportsDST: 1, offsetFromUTC: 0 };
  writeFileSync(join(dir, 'zone.json'), JSON.stringify(lisbon));
  let s = await startPhoneServer({ dir, env: { MINHA_TV_CLOCK_DELAY: '0', MINHA_TV_ZONES_FILE: zonesFile(dir) }, lunaSend: zoneLuna(dir) });
  try {
    await waitFor(async () => (await (await s.call('/api/clock')).json()).state === 'not-needed');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'zone.json'), 'utf8')), lisbon);
  } finally {
    s.stop({ keep: true });
  }
  writeFileSync(join(dir, 'zone.json'), JSON.stringify(SAO_PAULO));
  s = await startPhoneServer({ dir, env: { MINHA_TV_CLOCK_DELAY: '0', MINHA_TV_ZONES_FILE: zonesFile(dir) }, lunaSend: zoneLuna(dir, { refuse: true }) });
  try {
    await waitFor(async () => (await (await s.call('/api/clock')).json()).state === 'failed');
    assert.match((await (await s.call('/api/clock')).json()).message, /denied/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'zone.json'), 'utf8')), SAO_PAULO);
  } finally {
    s.stop({ keep: true });
  }
  // A TV list without the replacement zone changes nothing.
  s = await startPhoneServer({ dir, env: { MINHA_TV_CLOCK_DELAY: '0', MINHA_TV_ZONES_FILE: zonesFile(dir, [SAO_PAULO]) }, lunaSend: zoneLuna(dir) });
  try {
    await waitFor(async () => (await (await s.call('/api/clock')).json()).state === 'failed');
    assert.match((await (await s.call('/api/clock')).json()).message, /não tem America\/Belem/);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'zone.json'), 'utf8')), SAO_PAULO);
  } finally {
    s.stop();
  }
});
