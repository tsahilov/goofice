const OFFICE_TIME_ZONE = "Europe/Moscow";
const MEMBERS = Object.freeze([
  Object.freeze({ id: "alan", name: "Алан", color: "#ff39b6" }),
  Object.freeze({ id: "denis", name: "Денис", color: "#ff791a" }),
  Object.freeze({ id: "anya", name: "Аня", color: "#20c6a6" }),
  Object.freeze({ id: "dasha", name: "Даша", color: "#2400ff" }),
]);
const officeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: OFFICE_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

function officeParts(now) {
  return Object.fromEntries(officeFormatter.formatToParts(now).filter(part => part.type !== "literal").map(part => [part.type, Number(part.value)]));
}
function dateId(now = new Date()) {
  const p = officeParts(now);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}
function dayNumber(key) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return NaN;
  const [year, month, day] = key.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return NaN;
  return date.getTime() / 86400000;
}
function calendarDates(now = new Date()) {
  const p = officeParts(now);
  // UTC здесь только для календарной арифметики; текущий день определён в часовом поясе офиса.
  const monday = new Date(Date.UTC(p.year, p.month - 1, p.day, 12));
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  return Array.from({ length: 14 }, (_, offset) => new Date(monday.getTime() + offset * 86400000));
}
function isPast(key, now = new Date()) {
  return dayNumber(key) < dayNumber(dateId(now));
}
function canEdit(key, now = new Date()) {
  return dayNumber(key) > dayNumber(dateId(now)) && calendarDates(now).some(date => dateId(date) === key);
}
function nextDayDelay(now = new Date()) {
  const p = officeParts(now);
  const nextWallMidnight = Date.UTC(p.year, p.month - 1, p.day + 1);
  let midnight = nextWallMidnight;
  // Находим реальный момент следующей полуночи через смещение часового пояса.
  for (let i = 0; i < 3; i += 1) {
    const q = officeParts(new Date(midnight));
    const offset = Date.UTC(q.year, q.month - 1, q.day, q.hour, q.minute, q.second) - midnight;
    midnight = nextWallMidnight - offset;
  }
  return Math.max(1, midnight - now.getTime() + 25);
}


export { OFFICE_TIME_ZONE, MEMBERS, dateId, calendarDates, isPast, canEdit, nextDayDelay };
