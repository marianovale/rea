// The TV's local time, as the TV's own clock shows it.
//
// The web engine converts UTC to local time with its own copy of the time
// zone rules, which on older webOS predates rule changes (Brazil ended
// daylight saving time in 2019, so a 2019 engine shows Brazilian time one
// hour ahead from November to February). The TV's system service knows the
// zone the owner set, so this file takes the offset from it:
// luna://com.palm.systemservice/time/getSystemTime answers with the UTC
// time and the same moment as local wall time; their difference is the
// offset. Without that answer, the engine's own local time is used.
// Plain ES5 (webOS 3+). Defines the global TvClock.
(function (root) {
  var MINUTE = 60000;
  var MAX_OFFSET = 14 * 60 * MINUTE; // UTC−12 to UTC+14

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
    return Math.abs(offset) <= MAX_OFFSET ? offset : null;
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
