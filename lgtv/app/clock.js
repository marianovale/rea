// The local time for the zone the owner set on the TV.
//
// The TV's time zone rules are older than some rule changes: Brazil ended
// daylight saving time in 2019, but both the web engine and the system of
// a 2019 webOS still apply it, so from November to February they show
// Brazilian time one hour ahead. The system answer says which zone and
// whether it applied daylight saving, so that one known case is undone
// here. luna://com.palm.systemservice/time/getSystemTime answers with the
// UTC time and the same moment as local wall time; their difference is
// the TV's offset. The firmware's zone data is read-only, so it is
// corrected here rather than at its source. Without a usable answer, the
// engine's own local time is used.
// Plain ES5 (webOS 3+). Defines the global TvClock.
(function (root) {
  var MINUTE = 60000;
  var MAX_OFFSET = 14 * 60 * MINUTE; // UTC−12 to UTC+14

  // Zones whose daylight saving time was abolished after the firmware's
  // zone data was made, and from when a "DST" answer is stale. Brazil's
  // last period ended on 17 Feb 2019 (Decree 9.772 of April 2019).
  var DST_ABOLISHED = {
    'America/Sao_Paulo': Date.UTC(2019, 2, 1),
    'America/Campo_Grande': Date.UTC(2019, 2, 1),
    'America/Cuiaba': Date.UTC(2019, 2, 1),
    'Brazil/East': Date.UTC(2019, 2, 1)
  };

  function number(value) { return typeof value === 'number' && isFinite(value); }

  // The local-minus-UTC offset in ms from a getSystemTime answer, or null
  // when the answer cannot be trusted (missing fields, out of range).
  function offsetFrom(answer) {
    if (!answer || answer.returnValue === false) return null;
    var lt = answer.localtime;
    var utc = answer.utc;
    if (!lt || !number(utc) || !number(lt.year) || !number(lt.month) || !number(lt.day) ||
        !number(lt.hour) || !number(lt.minute)) return null;
    var utcMs = utc > 1e12 ? utc : utc * 1000; // seconds on webOS; ms tolerated
    var wall = Date.UTC(lt.year, lt.month - 1, lt.day, lt.hour, lt.minute, number(lt.second) ? lt.second : 0);
    // Both describe the same instant, so the difference is whole minutes
    // up to the second the answer was built in.
    var offset = Math.round((wall - utcMs) / MINUTE) * MINUTE;
    if (Math.abs(offset) > MAX_OFFSET) return null;
    // Daylight saving that no longer exists: the zone's standard time.
    var abolished = DST_ABOLISHED[answer.timezone];
    if (answer.isDST === true && abolished !== undefined && utcMs >= abolished) offset -= 60 * MINUTE;
    return offset;
  }

  // Wall-clock fields for an instant: with a known offset, the UTC fields
  // of the shifted instant; otherwise the engine's local fields.
  function parts(nowMs, offset) {
    var d;
    if (offset === null || offset === undefined) {
      d = new Date(nowMs);
      return { hours: d.getHours(), minutes: d.getMinutes(), weekday: d.getDay(), day: d.getDate(), month: d.getMonth() };
    }
    d = new Date(nowMs + offset);
    return { hours: d.getUTCHours(), minutes: d.getUTCMinutes(), weekday: d.getUTCDay(), day: d.getUTCDate(), month: d.getUTCMonth() };
  }

  root.TvClock = { offsetFrom: offsetFrom, parts: parts };
})(this);
