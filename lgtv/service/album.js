// The photo album for the idle screen: photos sent from the phone, shown one
// after another while nobody uses the remote. Kept on /var next to the
// settings, so updates and reinstalls leave them. ES5 and core modules only.
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var common = require('./common');

var DIR = path.join(common.DATA_DIR, 'album');
var LIST = path.join(DIR, 'album.json');
var FILE = /^[0-9a-f]{16}\.(jpg|png|gif)$/;
var MAX_PHOTOS = 300;

// [{ file, name, fit }], in the order they were sent.
function list() {
  try {
    var photos = JSON.parse(fs.readFileSync(LIST, 'utf8')).photos;
    return Array.isArray(photos) ? photos.filter(function (p) { return p && FILE.test(p.file); }) : [];
  } catch (e) {
    return [];
  }
}

function write(photos) {
  common.mkdirp(DIR);
  fs.writeFileSync(LIST + '.tmp', JSON.stringify({ photos: photos }, null, 2) + '\n');
  fs.renameSync(LIST + '.tmp', LIST);
}

// Takes an uploaded temp file into the album. Returns { photos, file } or
// { error }; the temp file is always consumed.
function add(tmpFile, displayName, fit) {
  try {
    var photos = list();
    if (photos.length >= MAX_PHOTOS) return { error: 'o álbum já tem ' + MAX_PHOTOS + ' fotos' };
    var info = common.inspectMedia(tmpFile);
    if (info.error) return { error: info.error };
    if (info.kind !== 'image') return { error: 'O álbum do descanso é só de fotos (JPG, PNG ou GIF).' };
    var file = crypto.randomBytes(8).toString('hex') + '.' + info.ext;
    common.mkdirp(DIR);
    fs.renameSync(tmpFile, path.join(DIR, file));
    photos.push({ file: file, name: common.cleanName(displayName, 60) || 'Foto', fit: common.cleanFit(fit) });
    write(photos);
    return { photos: photos, file: file };
  } finally {
    try { fs.unlinkSync(tmpFile); } catch (e) { /* moved or never written */ }
  }
}

function remove(file) {
  var photos = list();
  var rest = photos.filter(function (p) { return p.file !== file; });
  if (rest.length === photos.length) return false;
  try { fs.unlinkSync(path.join(DIR, file)); } catch (e) { /* already gone */ }
  write(rest);
  return true;
}

function setFit(file, fit) {
  if (fit !== 'fit' && fit !== 'fill') return false;
  var photos = list();
  var found = false;
  photos.forEach(function (p) {
    if (p.file === file) { p.fit = fit; found = true; }
  });
  if (found) write(photos);
  return found;
}

function mediaPath(file) {
  if (!FILE.test(file)) return null;
  var full = path.join(DIR, file);
  return fs.existsSync(full) ? full : null;
}

module.exports = { list: list, add: add, remove: remove, setFit: setFit, mediaPath: mediaPath };
