// Fixes the LG system clock itself, not only the one Minha TV draws.
//
// Brazil ended daylight saving time in 2019, but the firmware's zone data
// is older and still moves America/Sao_Paulo (and Campo Grande, Cuiabá)
// one hour ahead from November to February: the LG menus, the guide and
// every app show the wrong hour. That data is read-only, so the fix is the
// one an owner could make in the LG menu: pick another zone of the TV's own
// list with the same standard time and no daylight saving at all, e.g.
// Belém (UTC−3) for São Paulo.
//
// The zone is the system service's "timeZone" preference, which owns
// /etc/localtime (luna://com.palm.systemservice getPreferences and
// setPreferences). The entry sent is the TV's own, read from
// /usr/palm/ext-timezones.json. The zone found before the change is kept in
// clock.json so that turning the fix off puts it back.
//
// ES5 and core modules only.
var fs = require('fs');
var path = require('path');
var common = require('./common');

var ZONES_FILE = process.env.MINHA_TV_ZONES_FILE || '/usr/palm/ext-timezones.json';
var STATE_FILE = path.join(common.DATA_DIR, 'clock.json');

// Zones whose daylight saving time was abolished after the firmware's zone
// data was made, and the TV's zone with the same standard time that never
// had it in the years that matter (Belém: none since 1988; Manaus: since 1994).
var REPLACEMENT = {
  'America/Sao_Paulo': 'America/Belem',
  'America/Campo_Grande': 'America/Manaus',
  'America/Cuiaba': 'America/Manaus'
};

var status = { state: 'unknown', message: '' };
var listener = function () {};
var busy = false;
var again = null;

function set(next) {
  status = next;
  listener(current());
}

function current() {
  return JSON.parse(JSON.stringify(status));
}

function watch(onChange) {
  listener = onChange || function () {};
}

function readState() {
  try {
    var s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (s && s.original && typeof s.original.ZoneID === 'string' && typeof s.replaced === 'string') return s;
  } catch (e) {}
  return null;
}

function writeState(s) {
  common.mkdirp(common.DATA_DIR);
  fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(s, null, 2) + '\n');
  fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
}

function dropState() {
  try { fs.unlinkSync(STATE_FILE); } catch (e) {}
}

// The TV's own entry for a zone id, or null.
function zoneEntry(id) {
  var list;
  try { list = JSON.parse(fs.readFileSync(ZONES_FILE, 'utf8')).timeZone; } catch (e) { return null; }
  if (!Array.isArray(list)) return null;
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].ZoneID === id) return list[i];
  }
  return null;
}

function label(zone) {
  return (zone && (String(zone.City || '').trim() || zone.ZoneID)) || '?';
}

function readZone(done) {
  common.luna('luna://com.palm.systemservice/getPreferences', { keys: ['timeZone'] }, function (err, r) {
    var zone = !err && r && r.timeZone;
    if (!zone || typeof zone.ZoneID !== 'string') {
      done(err || new Error('a TV não disse o fuso'));
      return;
    }
    done(null, zone);
  });
}

function writeZone(zone, done) {
  common.luna('luna://com.palm.systemservice/setPreferences', { timeZone: zone }, function (err) {
    if (err) { done(err); return; }
    // The system answers with the zone it now uses.
    common.luna('luna://com.palm.systemservice/time/getSystemTime', {}, function (err2, r) {
      if (err2) { done(err2); return; }
      if (!r || r.timezone !== zone.ZoneID) {
        done(new Error('a TV continuou no fuso ' + ((r && r.timezone) || '?')));
        return;
      }
      done(null, r);
    });
  });
}

// Brings the TV's zone in line with the owner's choice; done(status).
function apply(enabled, done) {
  done = done || function () {};
  if (busy) { again = { enabled: enabled, done: done }; return; }
  busy = true;
  function end(next) {
    busy = false;
    set(next);
    done(current());
    if (again) {
      var a = again;
      again = null;
      apply(a.enabled, a.done);
    }
  }
  function failed(err) {
    end({ state: 'failed', message: 'Não deu para acertar o relógio da LG: ' + err.message + '.' });
  }
  readZone(function (err, zone) {
    if (err) { failed(err); return; }
    var saved = readState();
    if (!enabled) {
      if (saved && zone.ZoneID === saved.replaced) {
        writeZone(saved.original, function (err) {
          if (err) { failed(err); return; }
          dropState();
          end({ state: 'off', zone: saved.original.ZoneID, message: 'O fuso voltou para ' + label(saved.original) + ', como a LG deixou.' });
        });
        return;
      }
      // The owner picked another zone in the LG menu since: nothing to undo.
      dropState();
      end({ state: 'off', zone: zone.ZoneID, message: '' });
      return;
    }
    if (saved && zone.ZoneID === saved.replaced) {
      end({ state: 'fixed', zone: zone.ZoneID, original: saved.original.ZoneID,
        message: 'Fuso da LG: ' + label(zone) + ' (mesmo horário de ' + label(saved.original) + ', sem horário de verão).' });
      return;
    }
    var target = REPLACEMENT[zone.ZoneID];
    if (!target) {
      dropState();
      end({ state: 'not-needed', zone: zone.ZoneID, message: 'O fuso da TV (' + label(zone) + ') não precisa de correção.' });
      return;
    }
    var entry = zoneEntry(target);
    if (!entry) { failed(new Error('a lista de fusos da TV não tem ' + target)); return; }
    // Kept first, so the original can always be put back.
    writeState({ original: zone, replaced: target });
    writeZone(entry, function (err) {
      if (err) { failed(err); return; }
      end({ state: 'fixed', zone: target, original: zone.ZoneID,
        message: 'Fuso da LG: ' + label(entry) + ' (mesmo horário de ' + label(zone) + ', sem horário de verão).' });
    });
  });
}

module.exports = {
  REPLACEMENT: REPLACEMENT,
  apply: apply,
  status: current,
  watch: watch
};
