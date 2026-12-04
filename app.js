/* Stundenzettel App — Logik
   Speicherung: localStorage (Einträge lokal); Kundenstamm + Aufmaßnummern zusätzlich über Firebase
*/

// v42: Testversion läuft getrennt von der echten App (gleiche Domain grunzelthuine.github.io!):
// eigene Gerätedaten (Präfix), keine Cloud-Sicherung, keine Schreibzugriffe auf den gemeinsamen
// Kundenstamm / Aufmaß-Stunden / Admin. Gesteuert über window.APP_ENV in config.js.
const IS_TEST = !!(window.APP_ENV && window.APP_ENV.test);
const LS = IS_TEST ? {
  getItem: (k) => localStorage.getItem('sztest:' + k),
  setItem: (k, v) => localStorage.setItem('sztest:' + k, v),
  removeItem: (k) => localStorage.removeItem('sztest:' + k)
} : localStorage;

const STORE_KEY = 'stundenzettel_v1';

let state = loadState();
let adminUntil = 0;   // v34: Administrator-Modus aktiv bis (ms)
let adminCfg = undefined; // v34: { salt, hash, iter } | null = nicht festgelegt | undefined = unbekannt | 'denied'
const openDayCards = new Set(); // v35: aufgeklappte Tageskarten (bleiben beim Neuzeichnen offen)
const DRAFT_KEY = 'stundenzettel_draft_v1'; // v37: Entwurf des Formulars
let draftTimer = null;
let draftRestoring = false;
let selectedSite = null; // v32: gewählte Baustelle im Formular { key, id }

function loadState() {
  try {
    const raw = LS.getItem(STORE_KEY);
    if (raw) {
      const s = JSON.parse(raw);
      if (!s.archive) s.archive = []; // Migration für ältere gespeicherte Daten
      if (!s.customers) s.customers = {};
      if (!s.customerDeleted) s.customerDeleted = {}; // v27: gelöschte/umbenannte Kunden (Schlüssel -> Zeitpunkt)
      return s;
    }
  } catch (e) { /* ignore */ }
  return { entries: [], customers: {}, customerDeleted: {}, employeeName: '', archive: [] };
}

function saveState() {
  try { LS.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
  if (typeof scheduleAufmassStundenSync === 'function') scheduleAufmassStundenSync(); // v38
  try { if (cloud.user) { scheduleCloudBackup(); renderCloudBak(); } } catch (e) { /* beim Start evtl. noch nicht initialisiert */ } // v41
}

// ---------- Hilfsfunktionen ----------

function isoFromDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function todayISO(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return isoFromDate(d);
}

function shiftDateISO(iso, deltaDays) {
  const d = new Date(iso + 'T00:00:00');
  d.setDate(d.getDate() + deltaDays);
  return isoFromDate(d);
}

function parseHM(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function computeNetMinutes(entry) {
  let mins;
  if (entry.timeMode === 'range') {
    let s = parseHM(entry.start);
    let e = parseHM(entry.end);
    if (e < s) e += 24 * 60; // über Mitternacht
    mins = e - s;
  } else {
    mins = Math.round(entry.durationHours * 60);
  }
  mins += extraTimesMinutes(entry); // v36: weitere Zeiten zum selben Eintrag
  mins -= (entry.breakMinutes || 0);
  if (mins < 0) mins = 0;
  return mins;
}

function minutesToHoursDecimal(mins) {
  return mins / 60;
}

function formatHoursDE(hoursFloat) {
  // z.B. 4.25 -> "4,25" ; 2 -> "2" ; 2.5 -> "2,5"
  let rounded = Math.round(hoursFloat * 100) / 100;
  let s = rounded.toFixed(2);
  s = s.replace(/0+$/, '').replace(/\.$/, '');
  s = s.replace('.', ',');
  if (s === '' || s === '-0') s = '0';
  return s;
}

function formatDateShort(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.`;
}

function formatDateFileDE(iso) {
  // Für Dateinamen: "YYYY-MM-DD" -> "DD.MM.YYYY"
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
}

function formatDateLong(iso) {
  const d = new Date(iso + 'T00:00:00');
  const weekdays = ['So','Mo','Di','Mi','Do','Fr','Sa'];
  const [y, m, day] = iso.split('-');
  return `${weekdays[d.getDay()]} ${day}.${m}.${y}`;
}

const MONATE = ['Januar','Februar','März','April','Mai','Juni','Juli','August','September','Oktober','November','Dezember'];

function monthKey(iso) { return iso.slice(0, 7); } // YYYY-MM

function uid() { return 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// ---------- Urlaub: Feiertage Niedersachsen + Aufteilung in Wochen ----------

const URLAUB_STUNDEN_PRO_TAG = 8;

// v39: „isVacation“ = ganztägige Abwesenheit (Urlaub ODER Krankheit) – gleiche Logik, gleiche Darstellung im PDF
function isVacation(e) { return !!e && (e.type === 'urlaub' || e.type === 'krank'); }
const ABWESENHEIT = {
  urlaub: { kunde: 'Urlaub', text: 'Urlaub', tag: 'Urlaubstag', tage: 'Urlaubstage', icon: 'sun', farbe: 'var(--green)' },
  krank: { kunde: 'Krank', text: 'Krank', tag: 'Krankheitstag', tage: 'Krankheitstage', icon: 'thermo', farbe: 'var(--violet)' }
};
function absenceKind(e) { return e && e.type === 'krank' ? 'krank' : 'urlaub'; }
function absenceInfo(e) { return ABWESENHEIT[absenceKind(e)]; }
function absenceIcon(e, size) { const a = absenceInfo(e); return `<svg class="ic" aria-hidden="true" style="width:${size || 16}px;height:${size || 16}px;color:${a.farbe};margin:-2px 6px 0 0"><use href="#i-${a.icon}"/></svg>`; }

function easterSunday(year) {
  // Anonymer gregorianischer Algorithmus (Meeus/Jones/Butcher)
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

const _holidayCache = {};
function holidaysNds(year) {
  // Gesetzliche Feiertage in Niedersachsen: ISO-Datum -> Name
  if (_holidayCache[year]) return _holidayCache[year];
  const easter = easterSunday(year);
  const rel = (days) => { const d = new Date(easter); d.setDate(d.getDate() + days); return isoFromDate(d); };
  const map = {
    [`${year}-01-01`]: 'Neujahr',
    [rel(-2)]: 'Karfreitag',
    [rel(1)]: 'Ostermontag',
    [`${year}-05-01`]: 'Tag der Arbeit',
    [rel(39)]: 'Christi Himmelfahrt',
    [rel(50)]: 'Pfingstmontag',
    [`${year}-10-03`]: 'Tag der Deutschen Einheit',
    [`${year}-10-31`]: 'Reformationstag',
    [`${year}-12-25`]: '1. Weihnachtstag',
    [`${year}-12-26`]: '2. Weihnachtstag'
  };
  _holidayCache[year] = map;
  return map;
}

function holidayName(iso) { return holidaysNds(parseInt(iso.slice(0, 4), 10))[iso] || null; }

function isoWeekMonday(iso) {
  const d = new Date(iso + 'T00:00:00');
  const dow = (d.getDay() + 6) % 7; // Mo=0 … So=6
  d.setDate(d.getDate() - dow);
  return isoFromDate(d);
}

function isoWeekNumber(iso) {
  const d = new Date(iso + 'T00:00:00');
  d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7)); // Donnerstag derselben Woche
  const jan4 = new Date(d.getFullYear(), 0, 4);
  return 1 + Math.round(((d - jan4) / 86400000 - 3 + ((jan4.getDay() + 6) % 7)) / 7);
}

// Liefert für einen Zeitraum die Urlaubs-Blöcke: pro Kalenderwoche (und zusätzlich
// getrennt am Monatswechsel, da der Stundenzettel pro Monat ein eigenes Blatt hat)
// ein Block mit allen Werktagen Mo–Fr, die keine Feiertage sind.
function computeVacationChunks(fromISO, toISO) {
  const chunks = [];
  const skippedHolidays = [];
  if (!fromISO || !toISO || toISO < fromISO) return { chunks, skippedHolidays };
  let cur = fromISO;
  let chunk = null;
  let guard = 0;
  while (cur <= toISO && guard++ < 800) {
    const dow = new Date(cur + 'T00:00:00').getDay();
    const isWeekday = dow >= 1 && dow <= 5;
    const hol = isWeekday ? holidayName(cur) : null;
    if (hol) skippedHolidays.push({ date: cur, name: hol });
    if (isWeekday && !hol) {
      const key = isoWeekMonday(cur) + '|' + monthKey(cur);
      if (!chunk || chunk.key !== key) {
        chunk = { key, start: cur, end: cur, days: [] };
        chunks.push(chunk);
      }
      chunk.end = cur;
      chunk.days.push(cur);
    }
    cur = shiftDateISO(cur, 1);
  }
  return { chunks, skippedHolidays };
}

function vacationDesc(start, end, n, kind) {
  const range = start === end ? formatDateLong(start) : `${formatDateLong(start)} – ${formatDateLong(end)}`;
  return `${ABWESENHEIT[kind || 'urlaub'].text} ${range} (${n} ${n === 1 ? 'Tag' : 'Tage'} à ${URLAUB_STUNDEN_PRO_TAG} Std)`;
}

function buildVacationEntry(chunk, blockId, kind) {
  const n = chunk.days.length;
  kind = kind === 'krank' ? 'krank' : 'urlaub';
  return {
    id: uid(),
    type: kind,
    blockId,
    date: chunk.start,
    dateEnd: chunk.end,
    days: n,
    customer: ABWESENHEIT[kind].kunde,
    address: '',
    desc: vacationDesc(chunk.start, chunk.end, n, kind),
    aufmass: 'keins',
    timeMode: 'duration',
    durationHours: n * URLAUB_STUNDEN_PRO_TAG,
    breakMinutes: 0
  };
}

function allVacationEntries() {
  return [...state.entries, ...state.archive.flatMap(b => b.entries)].filter(isVacation);
}

function overlappingVacationDays(days, excludeId = null) {
  const daySet = new Set(days);
  const hits = [];
  allVacationEntries().forEach(e => {
    if (e.id === excludeId) return;
    let d = e.date;
    while (d <= (e.dateEnd || e.date)) { if (daySet.has(d)) hits.push(d); d = shiftDateISO(d, 1); }
  });
  return [...new Set(hits)].sort();
}

function entryDateLabel(e, long = false) {
  if (isVacation(e) && e.dateEnd && e.dateEnd !== e.date) {
    return long ? `${formatDateLong(e.date)} – ${formatDateLong(e.dateEnd)}` : `${formatDateShort(e.date)}–${formatDateShort(e.dateEnd)}`;
  }
  return long ? formatDateLong(e.date) : formatDateShort(e.date);
}

function entryTimeLabel(e) {
  if (isVacation(e)) { const a = absenceInfo(e); return `${e.days} ${e.days === 1 ? a.tag : a.tage} × ${URLAUB_STUNDEN_PRO_TAG} Std`; }
  const base = e.timeMode === 'range' ? `${e.start}–${e.end}` : `${formatHoursDE(e.durationHours)} Std`;
  return base + (Array.isArray(e.extraTimes) ? e.extraTimes.map(t => ' + ' + extraTimeLabel(t)).join('') : '');
}

// v42: „Per Satz erfassen“ entfernt (zu ungenau, wurde nicht genutzt).

// ---------- Formular-Logik ----------

const $ = (id) => document.getElementById(id);

let timeMode = 'range';
let breakMinutes = 0;
let aufmass = 'nein';

const QUARTER_MAX = 95; // Schieberegler-Index für 23:45 (letzter 15-Minuten-Schritt des Tages)

function quarterIndexToHHMM(idx) {
  const mins = idx * 15;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function hhmmToQuarterIndex(hhmm) {
  const mins = parseHM(hhmm);
  return Math.min(QUARTER_MAX, Math.max(0, Math.round(mins / 15)));
}

function roundUpToQuarterIndex(date) {
  const mins = date.getHours() * 60 + date.getMinutes();
  return Math.min(QUARTER_MAX, Math.ceil(mins / 15));
}

function lastEndTimeForDate(dateISO) {
  // Spätestes "Bis" aller Einträge dieses Datums mit Uhrzeit-von-bis – auch bereits exportierte
  // (Archiv), damit nach einem Export am selben Tag trotzdem lückenlos weitergemacht wird.
  let latest = null;
  [...state.entries, ...state.archive.flatMap(b => b.entries)].forEach(e => {
    if (e.date === dateISO && e.timeMode === 'range' && e.end && !isVacation(e)) {
      if (!latest || parseHM(e.end) > parseHM(latest)) latest = e.end;
    }
    if (e.date === dateISO && Array.isArray(e.extraTimes)) e.extraTimes.forEach(t => {
      if (t.timeMode === 'range' && t.end && (!latest || parseHM(t.end) > parseHM(latest))) latest = t.end;
    });
  });
  return latest;
}

function setStartSliderHHMM(hhmm) {
  const idx = hhmmToQuarterIndex(hhmm);
  hhmm = hhmm || quarterIndexToHHMM(idx);
  $('f-start').value = idx;
  setTP($('f-start-label'), hhmm);
}

function setEndSliderHHMM(hhmm) {
  const idx = hhmmToQuarterIndex(hhmm);
  hhmm = hhmm || quarterIndexToHHMM(idx);
  $('f-end').value = idx;
  setTP($('f-end-label'), hhmm);
}

// Verhindert, dass eine Berührung/Klick an einer beliebigen Stelle des Schiebereglers
// (außerhalb des Reglerknopfs) den Wert springen lässt — nur ein Ziehen am Knopf selbst
// soll die Uhrzeit verändern.
function isPointerOnThumb(inputEl, clientX) {
  const rect = inputEl.getBoundingClientRect();
  const min = parseFloat(inputEl.min) || 0;
  const max = parseFloat(inputEl.max) || 100;
  const val = parseFloat(inputEl.value);
  const thumbSize = 26; // an unsere CSS-Reglergröße angepasst
  const usableWidth = Math.max(0, rect.width - thumbSize);
  const fraction = max > min ? (val - min) / (max - min) : 0;
  const thumbCenterX = rect.left + thumbSize / 2 + fraction * usableWidth;
  const hitRadius = thumbSize / 2 + 10; // etwas Toleranz für ungenaues Antippen
  return Math.abs(clientX - thumbCenterX) <= hitRadius;
}

function restrictSliderToThumbDrag(inputEl) {
  // pointerdown reicht auf dem Desktop, aber manche Android-Browser übernehmen das
  // "auf Berührungsposition springen" für <input type=range> intern über den nativen
  // Touch-Pfad, bei dem preventDefault() auf pointerdown nicht zuverlässig greift —
  // deshalb zusätzlich touchstart (explizit non-passive) mit derselben Prüfung abfangen.
  const guard = (e) => {
    const clientX = e.clientX != null ? e.clientX : (e.touches && e.touches[0] ? e.touches[0].clientX : null);
    if (clientX == null) return;
    if (!isPointerOnThumb(inputEl, clientX)) {
      e.preventDefault();
    }
  };
  inputEl.addEventListener('pointerdown', guard, { passive: false });
  inputEl.addEventListener('touchstart', guard, { passive: false });
}

// Uhrzeit-Anzeige: sichtbarer Text (zuverlässig aktualisierbar, auch auf iOS) plus ein
// unsichtbares natives Zeitfeld darüber, das beim Antippen den Zeit-Picker öffnet.
// Prüft, dass "Von" vor "Bis" liegt (wie bei den Schiebern).
function startBeforeEndValidator(otherWrap, isStart) {
  return (hhmm) => {
    const other = getTP(otherWrap);
    if (!other) return null;
    const ok = isStart ? parseHM(hhmm) < parseHM(other) : parseHM(hhmm) > parseHM(other);
    return ok ? null : (isStart ? `„Von“ muss vor „Bis“ (${other}) liegen.` : `„Bis“ muss nach „Von“ (${other}) liegen.`);
  };
}

// "Von" später als (oder gleich) "Bis" -> "Bis" wandert mit und behält die bisherige Dauer
// (z. B. 08:00–12:00, Von auf 13:00 -> 13:00–17:00). Begrenzt auf 23:59.
function startPushesEndValidator(startWrap, endWrap, endSlider) {
  return (hhmm) => {
    const newStart = parseHM(hhmm);
    const end = parseHM(getTP(endWrap));
    if (newStart < end) return null;
    if (newStart >= 23 * 60 + 59) return '„Von“ muss vor 23:59 liegen.';
    const oldDur = end - parseHM(getTP(startWrap));
    const newEnd = Math.min(23 * 60 + 59, newStart + Math.max(15, oldDur));
    const newEndHHMM = `${String(Math.floor(newEnd / 60)).padStart(2, '0')}:${String(newEnd % 60).padStart(2, '0')}`;
    setTP(endWrap, newEndHHMM);
    endSlider.value = hhmmToQuarterIndex(newEndHHMM);
    return null;
  };
}

// Schieber "Von" über "Bis" hinaus -> "Bis" wird eine Viertelstunde dahinter mitgeschoben.
function onStartSliderInput(startEl, endEl, startWrap, endWrap) {
  let startVal = parseInt(startEl.value, 10);
  if (startVal >= QUARTER_MAX) { startVal = QUARTER_MAX - 1; startEl.value = startVal; }
  const startMins = startVal * 15;
  if (startMins >= parseHM(getTP(endWrap))) {
    const endVal = startVal + 1;
    endEl.value = endVal;
    setTP(endWrap, quarterIndexToHHMM(endVal));
  }
  setTP(startWrap, quarterIndexToHHMM(startVal));
}

function timePickHtml(id, hhmm) {
  return `<span class="time-pick" id="${id}"><span class="tp-text time-value">${hhmm}</span><input type="time" value="${hhmm}" aria-label="Uhrzeit direkt eingeben"></span>`;
}
function getTP(wrap) { return wrap.querySelector('.tp-text').textContent.trim(); }
function setTP(wrap, hhmm) {
  wrap.querySelector('.tp-text').textContent = hhmm;
  const inp = wrap.querySelector('input');
  if (inp.value !== hhmm) inp.value = hhmm;
}

// validate(hhmm) liefert eine Fehlermeldung (-> Eingabe wird verworfen) oder null.
function bindTimeInputToSlider(wrap, sliderEl, onChange, validate) {
  const inp = wrap.querySelector('input');
  const sync = () => {
    if (!/^\d{1,2}:\d{2}/.test(inp.value)) return;
    const hhmm = inp.value.slice(0, 5);
    const err = validate ? validate(hhmm) : null;
    if (err) {
      inp.value = getTP(wrap); // auf den letzten gültigen Wert zurücksetzen
      showToast(err);
      return;
    }
    wrap.querySelector('.tp-text').textContent = hhmm;
    sliderEl.value = hhmmToQuarterIndex(hhmm);
    if (onChange) onChange();
  };
  inp.addEventListener('input', sync);
  inp.addEventListener('change', sync);
}

// Sorgt dafür, dass "Von" nie gleich oder später als "Bis" stehen kann (und umgekehrt),
// damit keine unmöglichen Zeiten wie "von 15:00 bis 11:30" entstehen können.
function clampTimeSliders(startEl, endEl, movedEl) {
  let startVal = parseInt(startEl.value, 10);
  let endVal = parseInt(endEl.value, 10);
  if (movedEl === startEl && startVal >= endVal) {
    startVal = Math.max(0, endVal - 1);
    startEl.value = startVal;
  } else if (movedEl === endEl && endVal <= startVal) {
    endVal = Math.min(QUARTER_MAX, startVal + 1);
    endEl.value = endVal;
  }
  return { startVal, endVal };
}

// Hat der Nutzer die Zeiten (oder das Datum) für den aktuellen Eintrag schon selbst angefasst?
// Solange nicht, werden Von/Bis automatisch aktuell gehalten.
let timeTouched = false; // v37: nur noch „beide Zeiten von Hand gesetzt“ (= startPinned && endPinned)
let dateTouched = false;
let startPinned = false;  // v37: „Von“ von Hand gesetzt → wird nicht mehr automatisch geändert
let endPinned = false;    // v37: „Bis“ von Hand gesetzt → läuft nicht mehr automatisch mit der Uhr

function updateTimeDefaults() {
  const dateVal = $('f-date').value || todayISO();
  const lastEnd = lastEndTimeForDate(dateVal);
  const startHHMM = startPinned ? (getTP($('f-start-label')) || lastEnd || '07:30') : (lastEnd || '07:30');
  if (!startPinned) setStartSliderHHMM(startHHMM);
  if (endPinned) { timeTouched = startPinned; updateComputedHint(); return; }
  // Bis = jetzt, auf die nächste Viertelstunde aufgerundet – mindestens 15 Min nach "Von"
  let endIdx = roundUpToQuarterIndex(new Date());
  const startMin = parseHM(startHHMM);
  if (endIdx * 15 <= startMin) endIdx = Math.min(QUARTER_MAX, Math.floor(startMin / 15) + 1);
  let endHHMM = quarterIndexToHHMM(endIdx);
  if (parseHM(endHHMM) <= startMin) endHHMM = '23:59';
  setEndSliderHHMM(endHHMM);
  timeTouched = startPinned && endPinned;
  updateComputedHint();
}

// Beim Zurückkehren in die App (iPhone hält die PWA oft stundenlang im Speicher, ohne neu zu
// laden) und jede Minute: Datum/Zeiten auffrischen, sofern noch nichts von Hand geändert wurde.
function refreshTimeDefaultsIfUntouched() {
  if (document.visibilityState === 'hidden') return;
  if ($('editModalBackdrop').classList.contains('show')) return;
  if (!dateTouched && $('f-date').value !== todayISO()) $('f-date').value = todayISO();
  if (!(startPinned && endPinned)) updateTimeDefaults();
}

function initAutoTimeRefresh() {
  // v37: Von und Bis getrennt: Wer bei Ankunft „Von“ setzt, behält es; „Bis“ läuft weiter mit
  // der aktuellen Uhrzeit mit, bis es selbst von Hand gesetzt wird.
  const pinStart = () => { startPinned = true; timeTouched = startPinned && endPinned; };
  const pinEnd = () => { endPinned = true; timeTouched = startPinned && endPinned; };
  $('f-start').addEventListener('input', pinStart);
  $('f-start-label').querySelector('input').addEventListener('change', pinStart);
  $('f-end').addEventListener('input', pinEnd);
  $('f-end-label').querySelector('input').addEventListener('change', pinEnd);
  const markDate = () => { dateTouched = true; };
  $('f-date').addEventListener('change', markDate);
  $('datePrevBtn').addEventListener('click', markDate);
  $('dateNextBtn').addEventListener('click', markDate);
  document.querySelectorAll('[data-date-shift]').forEach(b => b.addEventListener('click', () => {
    dateTouched = b.dataset.dateShift !== '0'; // "Heute" = wieder automatisch
  }));
  document.addEventListener('visibilitychange', refreshTimeDefaultsIfUntouched);
  window.addEventListener('pageshow', refreshTimeDefaultsIfUntouched);
  window.addEventListener('focus', refreshTimeDefaultsIfUntouched);
  setInterval(refreshTimeDefaultsIfUntouched, 60000);
}

function initForm() {
  $('f-nrHost').innerHTML = aufmassPickerHtml('f');
  bindAufmassPicker('f');
  $('f-date').value = todayISO();
  $('f-employee').value = state.employeeName || '';
  refreshCustomerList();
  updateTimeDefaults();

  document.querySelectorAll('[data-date-shift]').forEach(btn => {
    btn.addEventListener('click', () => {
      $('f-date').value = todayISO(parseInt(btn.dataset.dateShift, 10));
      updateTimeDefaults();
    });
  });

  $('datePrevBtn').addEventListener('click', () => {
    const cur = $('f-date').value || todayISO();
    $('f-date').value = shiftDateISO(cur, -1);
    updateTimeDefaults();
  });
  $('dateNextBtn').addEventListener('click', () => {
    const cur = $('f-date').value || todayISO();
    $('f-date').value = shiftDateISO(cur, 1);
    updateTimeDefaults();
  });
  $('f-date').addEventListener('change', updateTimeDefaults);

  $('timeModeSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-mode]');
    if (!btn) return;
    timeMode = btn.dataset.mode;
    document.querySelectorAll('#timeModeSeg button').forEach(b => b.classList.toggle('active', b === btn));
    $('rangeFields').style.display = timeMode === 'range' ? 'block' : 'none';
    $('durationFields').style.display = timeMode === 'duration' ? 'block' : 'none';
    updateComputedHint();
  });

  $('breakBtns').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-break]');
    if (!btn) return;
    breakMinutes = parseInt(btn.dataset.break, 10);
    $('f-break-custom').value = '';
    document.querySelectorAll('#breakBtns .qbtn').forEach(b => b.classList.toggle('active', b === btn));
    updateComputedHint();
  });

  $('f-break-custom').addEventListener('input', () => {
    const v = parseFloat($('f-break-custom').value);
    if (!isNaN(v)) {
      breakMinutes = v;
      document.querySelectorAll('#breakBtns .qbtn').forEach(b => b.classList.remove('active'));
    }
    updateComputedHint();
  });

  $('aufmassSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-aufmass]');
    if (!btn) return;
    setAufmassUI(btn.dataset.aufmass);
  });

  restrictSliderToThumbDrag($('f-start'));
  restrictSliderToThumbDrag($('f-end'));

  $('f-start').addEventListener('input', () => {
    onStartSliderInput($('f-start'), $('f-end'), $('f-start-label'), $('f-end-label'));
    updateComputedHint();
  });
  $('f-end').addEventListener('input', () => {
    const { endVal } = clampTimeSliders($('f-start'), $('f-end'), $('f-end'));
    setTP($('f-end-label'), quarterIndexToHHMM(endVal));
    updateComputedHint();
  });
  // Direkteingabe: Uhrzeit antippen und eintippen/auswählen (minutengenau);
  // der Schieberegler springt auf die nächstliegende Viertelstunde mit.
  bindTimeInputToSlider($('f-start-label'), $('f-start'), updateComputedHint, startPushesEndValidator($('f-start-label'), $('f-end-label'), $('f-end')));
  bindTimeInputToSlider($('f-end-label'), $('f-end'), updateComputedHint, startBeforeEndValidator($('f-start-label'), false));
  $('f-duration').addEventListener('input', updateComputedHint);

  initCustomerField();
  initTiles(); // v42

  $('saveEntryBtn').addEventListener('click', saveEntry);
  $('clearAllBtn').addEventListener('click', () => {
    if (state.entries.length === 0) return;
    if (confirm('Wirklich alle erfassten Einträge löschen? Das kann nicht rückgängig gemacht werden.')) {
      state.entries = [];
      saveState();
      renderEntries();
      showToast('Alle Einträge gelöscht.');
    }
  });
  $('exportBtn').addEventListener('click', () => exportPdf());

  $('f-employee').addEventListener('change', () => {
    state.employeeName = $('f-employee').value.trim();
    saveState();
  });

  $('archiveYearSel').addEventListener('change', renderArchiveMonthView);
  $('archiveExportYearSel').addEventListener('change', renderArchive);

  $('backupExportBtn').addEventListener('click', exportDataBackup);
  $('backupImportBtn').addEventListener('click', () => $('backupImportInput').click());
  $('backupImportInput').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) importDataBackup(file);
    e.target.value = '';
  });

  initVacationForm();
  initAutoTimeRefresh();
  updateComputedHint();
  initDraft(); // v37: angefangenen Eintrag nach Neustart der App wiederherstellen
}

// ---------- Urlaub erfassen ----------

let vacKind = 'urlaub'; // v39: Urlaub oder Krankheit
// v40: frühere Krankheits-Einträge („Krankheit Mo …“) auf „Krank Mo …“ umschreiben
setTimeout(function migrateKrankDesc() { // erst nach dem Laden aller Skriptteile ausführen
  let n = 0;
  [...state.entries, ...state.archive.flatMap(b => b.entries)].forEach(e => {
    if (e && e.type === 'krank' && /^Krankheit /.test(e.desc || '')) { e.desc = e.desc.replace(/^Krankheit /, 'Krank '); n++; }
  });
  if (n) { saveState(); renderEntries(); try { renderArchive(); } catch (e) { /* ignore */ } }
}, 0);
function setVacKind(k) {
  vacKind = k === 'krank' ? 'krank' : 'urlaub';
  document.querySelectorAll('#v-kind button').forEach(b => b.classList.toggle('active', b.dataset.kind === vacKind));
  $('saveVacationBtn').textContent = vacKind === 'krank' ? 'Krank eintragen' : 'Urlaub eintragen';
  renderVacationPreview();
}
function initVacationForm() {
  $('v-kind').addEventListener('click', (ev) => { const b = ev.target.closest('button[data-kind]'); if (b) setVacKind(b.dataset.kind); });
  $('v-from').addEventListener('change', () => {
    if (!$('v-to').value || $('v-to').value < $('v-from').value) $('v-to').value = $('v-from').value;
    renderVacationPreview();
  });
  $('v-to').addEventListener('change', renderVacationPreview);
  $('saveVacationBtn').addEventListener('click', saveVacation);
  renderVacationPreview();
}

function renderVacationPreview() {
  const from = $('v-from').value, to = $('v-to').value;
  const box = $('vacationPreview');
  const A = ABWESENHEIT[vacKind];
  if (!from || !to) { box.innerHTML = `<div class="hint">Zeitraum wählen (erster und letzter ${A.tag}).</div>`; return; }
  if (to < from) { box.innerHTML = '<div class="hint" style="color:var(--red)">„Bis“ liegt vor „Von“.</div>'; return; }
  const { chunks, skippedHolidays } = computeVacationChunks(from, to);
  const totalDays = chunks.reduce((s, c) => s + c.days.length, 0);
  if (!chunks.length) { box.innerHTML = '<div class="hint">Im gewählten Zeitraum liegen keine Werktage.</div>'; return; }
  let html = '<div class="vac-preview">';
  chunks.forEach(c => {
    const range = c.start === c.end ? formatDateLong(c.start) : `${formatDateLong(c.start)} – ${formatDateLong(c.end)}`;
    html += `<div class="vac-row"><span>KW ${isoWeekNumber(c.start)}: ${range}</span><span>${c.days.length} T · ${c.days.length * URLAUB_STUNDEN_PRO_TAG} Std</span></div>`;
  });
  html += `<div class="vac-row vac-total"><span>Gesamt: ${totalDays} ${totalDays === 1 ? A.tag : A.tage}</span><span>${totalDays * URLAUB_STUNDEN_PRO_TAG} Std</span></div>`;
  if (skippedHolidays.length) {
    html += `<div class="hint">Feiertage nicht mitgezählt: ${skippedHolidays.map(h => `${formatDateShort(h.date)} ${h.name}`).join(', ')}</div>`;
  }
  const overlap = overlappingVacationDays(chunks.flatMap(c => c.days));
  if (overlap.length) {
    html += `<div class="hint" style="color:var(--red)">Achtung: Für ${overlap.length} dieser Tage ist bereits Urlaub oder Krank eingetragen (${overlap.map(formatDateShort).join(', ')}).</div>`;
  }
  html += '</div>';
  box.innerHTML = html;
}

function saveVacation() {
  const from = $('v-from').value, to = $('v-to').value;
  if (!from || !to) { showToast('Bitte Von- und Bis-Datum wählen.'); return; }
  if (to < from) { showToast('„Bis“ liegt vor „Von“.'); return; }
  const { chunks } = computeVacationChunks(from, to);
  if (!chunks.length) { showToast('Im Zeitraum liegen keine Werktage.'); return; }
  const overlap = overlappingVacationDays(chunks.flatMap(c => c.days));
  if (overlap.length && !confirm(`Für ${overlap.length} Tag(e) ist bereits Urlaub oder Krank eingetragen (${overlap.map(formatDateShort).join(', ')}). Trotzdem zusätzlich eintragen?`)) return;
  const blockId = uid();
  chunks.forEach(c => state.entries.push(buildVacationEntry(c, blockId, vacKind)));
  saveState();
  renderEntries();
  const totalDays = chunks.reduce((s, c) => s + c.days.length, 0);
  showToast(`${ABWESENHEIT[vacKind].text} eingetragen: ${totalDays} ${totalDays === 1 ? 'Tag' : 'Tage'} in ${chunks.length} ${chunks.length === 1 ? 'Eintrag' : 'Einträgen'}.`);
  $('v-from').value = ''; $('v-to').value = '';
  renderVacationPreview();
}

function openVacationEditModal(e) {
  const modal = $('editModal');
  modal.innerHTML = `
    <h3>Urlaub / Krank bearbeiten</h3>
    <div class="segmented" id="mv-kind" style="margin-bottom:6px;">
      <button type="button" data-kind="urlaub" class="${absenceKind(e) === 'urlaub' ? 'active' : ''}">Urlaub</button>
      <button type="button" data-kind="krank" class="${absenceKind(e) === 'krank' ? 'active' : ''}">Krank</button>
    </div>
    <div class="hint" style="margin-top:6px;">Wochenenden und Feiertage werden automatisch ausgelassen. Der Eintrag muss innerhalb einer Woche und eines Monats bleiben — für längere Zeiträume bitte unter „Urlaub / Krank“ neu eintragen.</div>
    <div class="row">
      <div><label>Von</label><input type="date" id="mv-from" value="${e.date}"></div>
      <div><label>Bis</label><input type="date" id="mv-to" value="${e.dateEnd || e.date}"></div>
    </div>
    <div class="hint" id="mv-hint" style="margin-top:10px;"></div>
    <div class="btn-block-row" style="margin-top:16px;">
      <button class="btn btn-secondary" id="m-cancel">Abbrechen</button>
      <button class="btn btn-primary" id="m-save">Speichern</button>
    </div>`;
  const calc = () => {
    const from = modal.querySelector('#mv-from').value, to = modal.querySelector('#mv-to').value;
    const res = computeVacationChunks(from, to);
    let err = null;
    if (!from || !to || to < from) err = 'Bitte gültigen Zeitraum wählen.';
    else if (!res.chunks.length) err = 'Im Zeitraum liegen keine Werktage.';
    else if (res.chunks.length > 1) err = 'Zeitraum geht über eine Woche bzw. einen Monatswechsel hinaus.';
    modal.querySelector('#mv-hint').innerHTML = err
      ? `<span style="color:var(--red)">${err}</span>`
      : `→ ${res.chunks[0].days.length} ${res.chunks[0].days.length === 1 ? 'Tag' : 'Tage'} · ${res.chunks[0].days.length * URLAUB_STUNDEN_PRO_TAG} Std`;
    return err ? null : res.chunks[0];
  };
  let mvKind = absenceKind(e);
  modal.querySelector('#mv-kind').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-kind]'); if (!b) return;
    mvKind = b.dataset.kind;
    modal.querySelectorAll('#mv-kind button').forEach(x => x.classList.toggle('active', x === b));
  });
  modal.querySelector('#mv-from').addEventListener('change', calc);
  modal.querySelector('#mv-to').addEventListener('change', calc);
  calc();
  modal.querySelector('#m-cancel').addEventListener('click', closeEditModal);
  modal.querySelector('#m-save').addEventListener('click', () => {
    const chunk = calc();
    if (!chunk) { showToast('Bitte Zeitraum korrigieren.'); return; }
    const updated = buildVacationEntry(chunk, e.blockId, mvKind);
    Object.assign(e, updated, { id: e.id });
    saveState();
    renderEntries();
    closeEditModal();
    showToast(`${ABWESENHEIT[mvKind].text} aktualisiert.`);
  });
  $('editModalBackdrop').classList.add('show');
}

function updateComputedHint() {
  const entry = readFormAsEntry(true);
  if (!entry) { $('computedHint').textContent = ''; return; }
  const mins = computeNetMinutes(entry);
  const h = minutesToHoursDecimal(mins);
  const brk = entry.breakMinutes ? `<span class="ht-sub">nach Abzug von ${entry.breakMinutes} Min Pause</span>` : '';
  $('computedHint').innerHTML = `<span class="ht-label">Arbeitszeit${brk}</span><span class="ht-value">${formatHoursDE(h)}<small>Std</small></span>`;
}

function readFormAsEntry(preview = false) {
  const date = $('f-date').value;
  const customer = $('f-customer').value.trim();
  const desc = $('f-desc').value.trim();
  const address = $('f-customer-address').value.trim();

  if (!preview && (!date || !customer)) return null;

  let entry = {
    id: uid(),
    date, customer, address, desc,
    aufmass,
    aufmassNr: aufmass === 'ja' ? getAufmassNr('f') : '',
    timeMode,
    breakMinutes: breakMinutes || 0
  };
  const site = currentSite();
  if (site) { entry.siteId = site.id; entry.siteName = site.name; entry.siteAddress = site.address || ''; }
  if (timeMode === 'range') {
    entry.start = getTP($('f-start-label')) || quarterIndexToHHMM(parseInt($('f-start').value, 10) || 0);
    entry.end = getTP($('f-end-label')) || quarterIndexToHHMM(parseInt($('f-end').value, 10) || 0);
  } else {
    entry.durationHours = parseFloat($('f-duration').value) || 0;
  }
  return entry;
}

async function saveEntry() {
  // v42: offenes Kundenformular zuerst übernehmen; fehlende Pflichtangaben deutlich markieren
  if (custFormOpen()) {
    if (!(await applyCustForm())) { flagMissing(['tileCust'], 'Kunde noch nicht vollständig.'); return; }
  } else if (custMode === 'search') {
    const typed = $('f-customer').value.trim();
    const known = typed ? state.customers[custKey(typed)] : null;
    if (known) pickCustomer(known, true);
  }
  const date = $('f-date').value;
  const customer = $('f-customer').value.trim();
  const desc = $('f-desc').value.trim();

  const missing = [];
  if (!customer || custMode !== 'done') {
    $('custMissing').textContent = customer
      ? `„${customer}“ ist noch nicht ausgewählt – bitte aus der Liste wählen oder als neuen Kunden anlegen.`
      : 'Bitte zuerst einen Kunden auswählen oder anlegen.';
    missing.push('tileCust');
  }
  if (!desc) missing.push('tileDesc');
  if (missing.length) {
    flagMissing(missing, missing.length === 2 ? 'Kunde und Arbeitsbeschreibung fehlen noch.'
      : (missing[0] === 'tileDesc' ? 'Arbeitsbeschreibung fehlt – bitte eintragen.' : 'Bitte einen Kunden auswählen.'));
    return;
  }
  if (!date) { showToast('Bitte ein Datum wählen.'); return; }
  if (timeMode === 'range' && parseHM(getTP($('f-start-label'))) >= parseHM(getTP($('f-end-label')))) {
    showToast('„Von“ muss vor „Bis“ liegen.'); return;
  }
  if (timeMode === 'duration' && (!$('f-duration').value || parseFloat($('f-duration').value) <= 0)) {
    showToast('Bitte eine Stundenzahl angeben.'); $('f-duration').focus(); return;
  }

  const entry = readFormAsEntry(false);
  state.entries.push(entry);

  // Kunde in den Kundenstamm (neu anlegen bzw. Adresse ergänzen)
  upsertCustomer(customer, $('f-customer-address').value);

  saveState();
  renderEntries();
  // v43: kurze Bestätigung mit Haken, danach geht es im Kundenfeld weiter
  const info = `${entry.customer} · ${formatHoursDE(minutesToHoursDecimal(computeNetMinutes(entry)))} Std`;
  try { document.activeElement && document.activeElement.blur(); } catch (e) { /* egal */ }
  resetEntryFormFields();
  showSavedConfirm(info, () => {
    try { $('f-customer').focus({ preventScroll: true }); } catch (e) { $('f-customer').focus(); }
    $('tileCust').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}

// v43: Einblendung „Erfolgreich gespeichert“ (ca. 1,3 s, Antippen schließt sofort)
function showSavedConfirm(info, then) {
  let ov = $('savedOverlay');
  if (!ov) {
    ov = document.createElement('div');
    ov.id = 'savedOverlay';
    ov.className = 'saved-overlay';
    ov.innerHTML = `<div class="saved-card"><div class="saved-check"><svg viewBox="0 0 52 52" aria-hidden="true"><circle cx="26" cy="26" r="24"/><path d="M15 27 l7 7 l15 -16"/></svg></div>
      <div class="saved-title">Erfolgreich gespeichert</div><div class="saved-info"></div></div>`;
    document.body.appendChild(ov);
  }
  ov.querySelector('.saved-info').textContent = info || '';
  clearTimeout(showSavedConfirm.t);
  let done = false;
  const close = () => {
    if (done) return; done = true;
    clearTimeout(showSavedConfirm.t);
    ov.classList.remove('show');
    ov.onclick = null;
    if (then) then();
  };
  ov.classList.remove('show'); void ov.offsetWidth; ov.classList.add('show');
  ov.onclick = close;
  showSavedConfirm.t = setTimeout(close, 1300);
}

function resetEntryFormFields() {
  // Datum bleibt stehen (für weitere Einträge am selben Tag), alle anderen Felder werden geleert
  $('f-customer').value = '';
  $('f-customer-address').value = '';
  addrForKey = null;
  hideSuggest();
  clearCustForm();
  selectedSite = null;
  hideSiteForm();
  setCustMode('search');
  $('f-desc').value = '';
  ['tileCust', 'tileDesc'].forEach(id => $(id).classList.remove('missing', 'shake'));
  updateDescState();

  timeMode = 'range';
  document.querySelectorAll('#timeModeSeg button').forEach(b => b.classList.toggle('active', b.dataset.mode === 'range'));
  $('rangeFields').style.display = 'block';
  $('durationFields').style.display = 'none';
  $('f-duration').value = '';

  breakMinutes = 0;
  $('f-break-custom').value = '';
  document.querySelectorAll('#breakBtns .qbtn').forEach(b => b.classList.toggle('active', b.dataset.break === '0'));

  setAufmassNr('f', '');
  setAufmassUI('nein');

  startPinned = endPinned = false;
  dateTouched = false;
  clearDraft();
  updateTimeDefaults(); // Von = letztes Bis desselben Tages (oder 07:30), Bis = jetzt aufgerundet
}

// ---------- Eintragsliste ----------

function groupedEntriesByDate() {
  // Urlaubs-Einträge bilden jeweils eine eigene Gruppe (eigene Zeile mit eigener
  // "Gesamt"-Summe), damit sie nicht mit Arbeitseinträgen desselben Tages vermischt werden.
  const map = {};
  const vacGroups = [];
  state.entries.forEach(e => {
    if (isVacation(e)) { vacGroups.push({ date: e.date, vacation: true, entries: [e] }); return; }
    if (!map[e.date]) map[e.date] = [];
    map[e.date].push(e);
  });
  const groups = Object.keys(map).map(date => ({ date, entries: map[date] })).concat(vacGroups);
  return groups.sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : (a.vacation ? -1 : 0) - (b.vacation ? -1 : 0));
}

function dailyTotalHours(entries) {
  return entries.reduce((sum, e) => sum + minutesToHoursDecimal(computeNetMinutes(e)), 0);
}

function renderEntries() {
  $('entryCountBadge').textContent = state.entries.length;
  const wrap = $('entryListWrap');
  if (state.entries.length === 0) {
    wrap.innerHTML = '<div class="empty-state">Noch keine Einträge erfasst.</div>';
    return;
  }
  const groups = groupedEntriesByDate();
  wrap.innerHTML = '';
  // v35: pro Tag eine aufklappbare Karte – zugeklappt nur Wochentag, Datum und Gesamtstunden
  const WOCHENTAGE = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
  groups.forEach(g => {
    const total = dailyTotalHours(g.entries);
    const gKey = g.vacation ? 'u:' + g.entries[0].id : 'd:' + g.date;
    const det = document.createElement('details');
    det.className = 'day-card' + (g.vacation ? ' vacation' + (absenceKind(g.entries[0]) === 'krank' ? ' sick' : '') : '');
    if (openDayCards.has(gKey)) det.open = true;
    det.addEventListener('toggle', () => { det.open ? openDayCards.add(gKey) : openDayCards.delete(gKey); });
    const d0 = new Date(g.date + 'T00:00:00');
    const missingNr = g.entries.some(e => !isVacation(e) && e.aufmass === 'ja' && !String(e.aufmassNr || '').trim());
    const title = g.vacation
      ? `<span class="dc-day">${absenceIcon(g.entries[0])}${absenceInfo(g.entries[0]).text}</span><span class="dc-date">${entryDateLabel(g.entries[0], true)}</span>`
      : `<span class="dc-day">${WOCHENTAGE[d0.getDay()]}</span><span class="dc-date">${formatDateShort(g.date)}${g.date.slice(0, 4)}${g.entries.length > 1 ? ` · ${g.entries.length} Einträge` : ''}${missingNr ? ' · <span class="dc-warn">Aufmaß-Nr. fehlt</span>' : ''}</span>`;
    det.innerHTML = `<summary><span class="dc-title">${title}</span><span class="dc-total">${formatHoursDE(total)} Std</span></summary>`;
    const list = document.createElement('div');
    list.className = 'day-card-body';
    g.entries.forEach(e => {
      const mins = computeNetMinutes(e);
      const timeLabel = entryTimeLabel(e);
      const item = document.createElement('div');
      item.className = 'entry-item' + (isVacation(e) ? ' vacation' + (absenceKind(e) === 'krank' ? ' sick' : '') : '');
      item.innerHTML = `
        <div class="info">
          <div class="customer">${escapeHtml(e.customer)} ${siteBadge(e)}${aufmassBadge(e)}</div>
          <div class="desc">${escapeHtml(e.desc)}</div>
          <div class="meta">${timeLabel}${e.breakMinutes ? ` · ${e.breakMinutes} Min Pause` : ''} · ${formatHoursDE(minutesToHoursDecimal(mins))} Std</div>
        </div>
        <div class="actions">
          <button class="icon-btn edit" title="Bearbeiten" aria-label="Bearbeiten"><svg class="ic" aria-hidden="true"><use href="#i-edit"/></svg></button>
          ${isVacation(e) ? '' : '<button class="icon-btn add-time" title="Zeit hinzufügen" aria-label="Weitere Zeit hinzufügen"><svg class="ic" aria-hidden="true"><use href="#i-clock-plus"/></svg></button>'}
          <button class="icon-btn del" title="Löschen" aria-label="Löschen"><svg class="ic" aria-hidden="true"><use href="#i-trash"/></svg></button>
        </div>`;
      item.querySelector('.edit').addEventListener('click', () => isVacation(e) ? openVacationEditModal(e) : openEditModal(e.id));
      const addT = item.querySelector('.add-time');
      if (addT) addT.addEventListener('click', () => openAddTimeModal(e.id));
      item.querySelector('.del').addEventListener('click', () => deleteEntry(e.id));
      list.appendChild(item);
    });
    det.appendChild(list);
    wrap.appendChild(det);
  });
}

function deleteEntry(id) {
  if (!confirm('Diesen Eintrag löschen?')) return;
  state.entries = state.entries.filter(e => e.id !== id);
  saveState();
  renderEntries();
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, m => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
}

function openEditModal(id) {
  const e = state.entries.find(x => x.id === id);
  if (!e) return;
  const modal = $('editModal');
  modal.innerHTML = `
    <h3>Eintrag bearbeiten</h3>
    <label>Datum</label>
    <input type="date" id="m-date" value="${e.date}">
    <label>Kunde</label>
    <input type="text" id="m-customer" value="${escapeHtml(e.customer)}">
    <label for="m-site">Baustelle</label>
    <select id="m-site"></select>
    <label>Adresse (Straße/Ort, Telefon)</label>
    <textarea id="m-address" rows="2">${escapeHtml(e.address || (state.customers[custKey(e.customer)] || {}).address || '')}</textarea>
    <button type="button" class="loc-btn" data-loc-target="m-address"><svg class="ic" aria-hidden="true"><use href="#i-pin"/></svg>Adresse aus Standort</button>
    <label>Arbeitsbeschreibung</label>
    <textarea id="m-desc" rows="3">${escapeHtml(e.desc)}</textarea>
    <label>Zeit</label>
    <div class="segmented" id="m-timeSeg">
      <button type="button" data-mode="range" class="${e.timeMode==='range'?'active':''}">Uhrzeit</button>
      <button type="button" data-mode="duration" class="${e.timeMode==='duration'?'active':''}">Stunden</button>
    </div>
    <div id="m-rangeFields" style="margin-top:10px; display:${e.timeMode==='range'?'block':'none'};">
      <div class="time-slider-group">
        <div class="time-row">Von ${timePickHtml('m-start-label', e.start||'07:30')}</div>
        <input type="range" id="m-start" min="0" max="95" step="1" value="${hhmmToQuarterIndex(e.start||'07:30')}">
      </div>
      <div class="time-slider-group">
        <div class="time-row">Bis ${timePickHtml('m-end-label', e.end||'16:15')}</div>
        <input type="range" id="m-end" min="0" max="95" step="1" value="${hhmmToQuarterIndex(e.end||'16:15')}">
      </div>
    </div>
    <div id="m-durationFields" style="margin-top:10px; display:${e.timeMode==='duration'?'block':'none'};">
      <label>Stunden</label><input type="number" id="m-duration" step="0.25" value="${e.durationHours||''}">
    </div>
    <div id="m-extraHost"></div>
    <label>Pause (Minuten)</label>
    <input type="number" id="m-break" value="${e.breakMinutes||0}">
    <label>Aufmaß</label>
    <div class="segmented" id="m-aufmassSeg">
      <button type="button" data-aufmass="nein" class="${e.aufmass==='nein'?'active':''}">Nein</button>
      <button type="button" data-aufmass="ja" class="${e.aufmass==='ja'?'active':''}">Ja</button>
    </div>
    <div id="m-nrHost"></div>
    <div class="btn-block-row" style="margin-top:16px;">
      <button class="btn btn-secondary" id="m-cancel">Abbrechen</button>
      <button class="btn btn-primary" id="m-save">Speichern</button>
    </div>
  `;
  let mTimeMode = e.timeMode, mAufmass = e.aufmass;
  let mExtras = Array.isArray(e.extraTimes) ? e.extraTimes.map(t => ({ ...t })) : [];
  const renderExtras = () => {
    const host = modal.querySelector('#m-extraHost');
    if (!mExtras.length) { host.innerHTML = ''; return; }
    host.innerHTML = `<label>Weitere Zeiten</label>` + mExtras.map((t, i) =>
      `<div class="extra-row"><span>+ ${escapeHtml(extraTimeLabel(t))}</span><button type="button" class="link-btn" data-xi="${i}" style="color:var(--red); padding:0;">Entfernen</button></div>`).join('');
    host.querySelectorAll('[data-xi]').forEach(b => b.addEventListener('click', () => { mExtras.splice(+b.dataset.xi, 1); renderExtras(); }));
  };
  renderExtras();
  modal.querySelector('#m-nrHost').innerHTML = aufmassPickerHtml('m');
  bindAufmassPicker('m');
  refreshAufmassPicker('m', e.customer);
  setAufmassNr('m', e.aufmassNr || '');
  $('m-nrBox').style.display = mAufmass === 'ja' ? 'block' : 'none';
  const fillSiteSelect = () => {
    const c = state.customers[custKey(modal.querySelector('#m-customer').value)];
    const sites = (c && Array.isArray(c.sites) ? c.sites : []).filter(x => x && (!x.done || x.id === e.siteId));
    const sel = modal.querySelector('#m-site');
    const keep = sel.value || e.siteId || '';
    let opts = '<option value="">– keine Baustelle –</option>' + sites.map(x => `<option value="${escapeHtml(x.id)}">${escapeHtml(x.name)}${x.done ? ' (erledigt)' : ''}</option>`).join('');
    if (e.siteId && !sites.some(x => x.id === e.siteId)) opts += `<option value="${escapeHtml(e.siteId)}">${escapeHtml(e.siteName || 'Baustelle')}</option>`;
    sel.innerHTML = opts;
    sel.value = [...sel.options].some(o => o.value === keep) ? keep : '';
  };
  fillSiteSelect();
  modal.querySelector('#m-customer').addEventListener('input', () => { refreshAufmassPicker('m', modal.querySelector('#m-customer').value); fillSiteSelect(); });
  modal.querySelector('#m-timeSeg').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-mode]'); if (!btn) return;
    mTimeMode = btn.dataset.mode;
    modal.querySelectorAll('#m-timeSeg button').forEach(b => b.classList.toggle('active', b===btn));
    modal.querySelector('#m-rangeFields').style.display = mTimeMode==='range' ? 'block':'none';
    modal.querySelector('#m-durationFields').style.display = mTimeMode==='duration' ? 'block':'none';
  });
  const mStartEl = modal.querySelector('#m-start');
  const mEndEl = modal.querySelector('#m-end');
  restrictSliderToThumbDrag(mStartEl);
  restrictSliderToThumbDrag(mEndEl);
  mStartEl.addEventListener('input', () => {
    onStartSliderInput(mStartEl, mEndEl, modal.querySelector('#m-start-label'), modal.querySelector('#m-end-label'));
  });
  mEndEl.addEventListener('input', () => {
    const { endVal } = clampTimeSliders(mStartEl, mEndEl, mEndEl);
    setTP(modal.querySelector('#m-end-label'), quarterIndexToHHMM(endVal));
  });
  bindTimeInputToSlider(modal.querySelector('#m-start-label'), mStartEl, null, startPushesEndValidator(modal.querySelector('#m-start-label'), modal.querySelector('#m-end-label'), mEndEl));
  bindTimeInputToSlider(modal.querySelector('#m-end-label'), mEndEl, null, startBeforeEndValidator(modal.querySelector('#m-start-label'), false));
  modal.querySelector('#m-aufmassSeg').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-aufmass]'); if (!btn) return;
    mAufmass = btn.dataset.aufmass;
    modal.querySelectorAll('#m-aufmassSeg button').forEach(b => b.classList.toggle('active', b===btn));
    $('m-nrBox').style.display = mAufmass === 'ja' ? 'block' : 'none';
    if (mAufmass === 'ja') loadAufmassNummern(false);
  });
  modal.querySelector('#m-cancel').addEventListener('click', closeEditModal);
  modal.querySelector('#m-save').addEventListener('click', () => {
    if (mTimeMode === 'range' && parseHM(getTP(modal.querySelector('#m-start-label'))) >= parseHM(getTP(modal.querySelector('#m-end-label')))) {
      showToast('„Von“ muss vor „Bis“ liegen.'); return;
    }
    e.date = modal.querySelector('#m-date').value;
    e.customer = modal.querySelector('#m-customer').value.trim();
    e.desc = modal.querySelector('#m-desc').value.trim();
    e.timeMode = mTimeMode;
    if (mTimeMode === 'range') {
      e.start = getTP(modal.querySelector('#m-start-label')) || quarterIndexToHHMM(parseInt(modal.querySelector('#m-start').value, 10));
      e.end = getTP(modal.querySelector('#m-end-label')) || quarterIndexToHHMM(parseInt(modal.querySelector('#m-end').value, 10));
    } else {
      e.durationHours = parseFloat(modal.querySelector('#m-duration').value) || 0;
    }
    e.breakMinutes = parseFloat(modal.querySelector('#m-break').value) || 0;
    e.aufmass = mAufmass;
    e.aufmassNr = mAufmass === 'ja' ? getAufmassNr('m') : '';
    if (mExtras.length) e.extraTimes = mExtras; else delete e.extraTimes;
    e.address = modal.querySelector('#m-address').value.trim();
    const sid = modal.querySelector('#m-site').value;
    if (!sid) { delete e.siteId; delete e.siteName; delete e.siteAddress; }
    else if (sid !== e.siteId) {
      const c = state.customers[custKey(e.customer)];
      const st = c && (c.sites || []).find(x => x.id === sid);
      if (st) { e.siteId = st.id; e.siteName = st.name; e.siteAddress = st.address || ''; }
    }
    upsertCustomer(e.customer, e.address);
    saveState();
    renderEntries();
    closeEditModal();
    showToast('Eintrag aktualisiert.');
  });
  $('editModalBackdrop').classList.add('show');
}

function closeEditModal() {
  $('editModalBackdrop').classList.remove('show');
}
$('editModalBackdrop').addEventListener('click', (e) => {
  if (e.target === $('editModalBackdrop')) closeEditModal();
});

// ---------- Toast ----------

let toastTimer = null;
function showToast(msg, ms) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms || 2400);
}

// ---------- PDF Export ----------

function topToPdfY(topY) {
  return TEMPLATE.pageHeight - topY;
}

function mergeEntriesByCustomerForExport(entries) {
  // Fasst mehrere Einträge desselben Kunden am selben Tag (z.B. wenn der Kunde
  // zwischendurch verlassen und später wieder aufgesucht wurde) zu EINER Export-Zeile
  // zusammen: Netto-Stunden werden addiert, Beschreibungen zusammengeführt. Die
  // ursprünglichen Einzeleinträge in der App/im Archiv bleiben davon unberührt —
  // die Zusammenführung passiert ausschließlich für den PDF-Export.
  const order = [];
  const groupsByCustomer = {};
  entries.forEach(e => {
    const key = (e.customer || '').trim().toLowerCase() + '|' + (e.siteId || e.siteName || '');
    if (!groupsByCustomer[key]) { groupsByCustomer[key] = []; order.push(key); }
    groupsByCustomer[key].push(e);
  });
  const merged = [];
  order.forEach(key => {
    const group = groupsByCustomer[key];
    if (group.length === 1) { merged.push(withSitePrefix(group[0])); return; }
    const totalMinutes = group.reduce((sum, e) => sum + computeNetMinutes(e), 0);
    const descs = [...new Set(group.map(e => (e.desc || '').trim()).filter(Boolean))];
    const withAddress = group.find(e => e.address);
    merged.push({
      id: group.map(e => e.id).join('+'),
      date: group[0].date,
      customer: group[0].customer,
      address: withAddress ? withAddress.address : '',
      desc: sitePrefix(group[0]) + descs.join(' + '),
      aufmass: group.some(e => e.aufmass === 'ja') ? 'ja' : 'nein',
      aufmassNr: [...new Set(group.map(e => e.aufmassNr).filter(Boolean))].join(', '),
      timeMode: 'duration',
      durationHours: totalMinutes / 60,
      breakMinutes: 0
    });
  });
  return merged;
}

function buildExportPages() {
  // 1) nach Monat gruppieren (chronologisch), 2) innerhalb des Monats nach Datum gruppieren,
  // 3) Datums-Gruppen so auf Blätter packen, dass eine Datums-Gruppe NIE über zwei Blätter
  //    gesplittet wird (Vorgabe: reicht der Platz nicht, kommt ein komplett neues Blatt).
  // Innerhalb jedes Tages werden mehrere Einträge desselben Kunden zu einer Zeile zusammengeführt.
  const dateGroups = groupedEntriesByDate().map(g => ({
    date: g.date,
    entries: mergeEntriesByCustomerForExport(g.entries)
  })); // sortiert nach Datum
  const byMonth = {};
  dateGroups.forEach(g => {
    const mk = monthKey(g.date);
    if (!byMonth[mk]) byMonth[mk] = [];
    byMonth[mk].push(g);
  });

  const pages = [];
  Object.keys(byMonth).sort().forEach(mk => {
    const groups = byMonth[mk];
    let current = [];
    let currentCount = 0;
    groups.forEach(g => {
      const n = g.entries.length;
      if (currentCount > 0 && currentCount + n > TEMPLATE.entriesPerPage) {
        pages.push({ monthKey: mk, groups: current });
        current = [];
        currentCount = 0;
      }
      if (n > TEMPLATE.entriesPerPage) {
        // Einzelner Tag mit mehr als 8 Einträgen: eigenes Blatt, ggf. mit Überlauf (Sonderfall)
        if (currentCount > 0) { pages.push({ monthKey: mk, groups: current }); current = []; currentCount = 0; }
        pages.push({ monthKey: mk, groups: [g] });
        return;
      }
      current.push(g);
      currentCount += n;
    });
    if (current.length) pages.push({ monthKey: mk, groups: current });
  });
  return pages;
}

function fitOneLine(font, baseSize, text, maxWidth, minSize = 6) {
  // Versucht die Schrift zu verkleinern, bevor mit Ellipse gekürzt wird.
  let size = baseSize;
  while (size > minSize && font.widthOfTextAtSize(text, size) > maxWidth) size -= 0.5;
  if (font.widthOfTextAtSize(text, size) <= maxWidth) return { text, size };
  let t = text;
  while (t.length > 0 && font.widthOfTextAtSize(t + ' …', size) > maxWidth) t = t.slice(0, -1);
  return { text: t ? t + ' …' : '…', size };
}

function wrapTwoLines(font, size, text, maxWidth) {
  const words = text.split(/\s+/).filter(Boolean);
  let line1 = '', line2 = '';
  let i = 0;
  while (i < words.length) {
    const test = line1 ? line1 + ' ' + words[i] : words[i];
    if (font.widthOfTextAtSize(test, size) <= maxWidth) { line1 = test; i++; }
    else break;
  }
  while (i < words.length) {
    const test = line2 ? line2 + ' ' + words[i] : words[i];
    if (font.widthOfTextAtSize(test, size) <= maxWidth) { line2 = test; i++; }
    else break;
  }
  if (i < words.length) {
    // Rest passt nicht mehr -> Ellipse an line2 anhängen (gekürzt)
    let rest = words.slice(i).join(' ');
    let l2 = line2;
    while (font.widthOfTextAtSize(l2 + ' …', size) > maxWidth && l2.length > 0) {
      l2 = l2.slice(0, -1);
    }
    line2 = l2 + ' …';
  }
  return [line1, line2];
}

// v31: Einträge mit „Aufmaß Ja“, aber ohne Aufmaßnummer
function entriesMissingAufmassNr() {
  return state.entries.filter(e => !isVacation(e) && e.aufmass === 'ja' && !String(e.aufmassNr || '').trim());
}

function showMissingAufmassWarning() {
  const missing = entriesMissingAufmassNr().slice().sort((a, b) => a.date.localeCompare(b.date));
  const modal = $('editModal');
  modal.innerHTML = `
    <h3 style="display:flex; align-items:center; gap:10px;"><span class="ht" style="background:var(--orange-tint); color:var(--orange);"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg></span>Aufmaßnummer fehlt</h3>
    <div class="hint" style="margin-top:0;">Bei ${missing.length === 1 ? 'diesem Eintrag' : `diesen ${missing.length} Einträgen`} ist „Aufmaß Ja“ angekreuzt, aber noch keine Aufmaßnummer hinterlegt. Nach dem Export wandern die Einträge ins Archiv.</div>
    <div id="mx-list" style="margin-top:12px;"></div>
    <div class="btn-block-row" style="margin-top:16px;">
      <button class="btn btn-secondary" id="mx-anyway">Trotzdem exportieren</button>
      <button class="btn btn-primary" id="mx-cancel">Export abbrechen</button>
    </div>`;
  const list = modal.querySelector('#mx-list');
  missing.forEach(e => {
    const item = document.createElement('div');
    item.className = 'entry-item';
    item.innerHTML = `
      <div class="info">
        <div class="customer">${escapeHtml(e.customer)}</div>
        <div class="desc">${escapeHtml(e.desc)}</div>
        <div class="meta">${formatDateLong(e.date)} · ${entryTimeLabel(e)}</div>
      </div>
      <div class="actions"><button class="btn btn-secondary mx-fix" style="margin:0; min-height:40px; padding:8px 12px; font-size:14px; width:auto;">Nummer eintragen</button></div>`;
    item.querySelector('.mx-fix').addEventListener('click', () => openEditModal(e.id));
    list.appendChild(item);
  });
  modal.querySelector('#mx-cancel').addEventListener('click', () => {
    closeEditModal();
    showToast('Export abgebrochen – Aufmaßnummer beim Eintrag über den Stift nachtragen.', 4000);
  });
  modal.querySelector('#mx-anyway').addEventListener('click', () => {
    closeEditModal();
    exportPdf(true);
  });
  $('editModalBackdrop').classList.add('show');
}

async function exportPdf(skipAufmassCheck) {
  if (state.entries.length === 0) { showToast('Keine Einträge zum Exportieren vorhanden.'); return; }
  if (!skipAufmassCheck && entriesMissingAufmassNr().length) { showMissingAufmassWarning(); return; }
  showToast('PDF wird erstellt …');

  const { PDFDocument, rgb } = PDFLib;

  const templateBytes = await fetch('assets/template.pdf').then(r => r.arrayBuffer());
  const outDoc = await PDFDocument.create();
  outDoc.registerFontkit(fontkit);
  const [templatePage] = await outDoc.embedPdf(templateBytes);

  // Handschriftähnliche Schrift (Patrick Hand) statt Helvetica, für ein "handschriftliches" Ausfüllgefühl.
  const handwritingBytes = await fetch('vendor/patrick-hand.ttf').then(r => r.arrayBuffer());
  const font = await outDoc.embedFont(handwritingBytes, { subset: true });
  const fontBold = font; // die Handschrift-Schrift hat keinen eigenen Fettschnitt, Jahr wird stattdessen größer gesetzt

  const employeeName = (state.employeeName || $('f-employee').value || '').trim();
  const pagesPlan = buildExportPages();

  for (const plan of pagesPlan) {
    const page = outDoc.addPage([TEMPLATE.pageWidth, TEMPLATE.pageHeight]);
    page.drawPage(templatePage, { x: 0, y: 0, width: TEMPLATE.pageWidth, height: TEMPLATE.pageHeight });

    const [y, m] = plan.monthKey.split('-');
    const monatName = MONATE[parseInt(m, 10) - 1];

    // Kopfzeile: Name
    page.drawText(employeeName, {
      x: TEMPLATE.header.nameValueX, y: topToPdfY(TEMPLATE.header.nameBaselineTop),
      size: 14, font, color: rgb(0,0,0)
    });
    // Monat
    page.drawText(monatName, {
      x: TEMPLATE.header.monatValueX, y: topToPdfY(TEMPLATE.header.monatBaselineTop),
      size: 13, font, color: rgb(0,0,0)
    });
    // Jahr: vorgedrucktes Jahr überdecken und neues eintragen
    page.drawRectangle({
      x: TEMPLATE.header.jahrBoxX0, y: topToPdfY(TEMPLATE.header.jahrBoxBottom),
      width: TEMPLATE.header.jahrBoxX1 - TEMPLATE.header.jahrBoxX0,
      height: TEMPLATE.header.jahrBoxBottom - TEMPLATE.header.jahrBoxTop,
      color: rgb(1,1,1)
    });
    const jahrText = y;
    const jahrWidth = fontBold.widthOfTextAtSize(jahrText, 19);
    page.drawText(jahrText, {
      x: TEMPLATE.header.jahrValueCenterX - jahrWidth/2, y: topToPdfY(TEMPLATE.header.jahrBaselineTop + 1),
      size: 19, font: fontBold, color: rgb(0,0,0)
    });

    // Zeilen füllen
    let rowIdx = 0;
    outer:
    for (const group of plan.groups) {
      const dailyTotal = dailyTotalHours(group.entries);
      for (let i = 0; i < group.entries.length; i++) {
        if (rowIdx >= TEMPLATE.rows.length) break outer; // Sicherheitsnetz bei Überlauf-Sonderfall
        const row = TEMPLATE.rows[rowIdx];
        const isLastOfDay = i === group.entries.length - 1;
        drawEntryRow(page, font, row, group.entries[i], dailyTotal, isLastOfDay);
        rowIdx++;
      }
    }
  }

  const pdfBytes = await outDoc.save();
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);

  // Dateiname enthält den tatsächlichen Datumsbereich der exportierten Einträge
  // (Stundenzettel_Name_Von_Bis.pdf bzw. nur ein Datum, wenn alles an einem Tag war)
  // statt des Datums, an dem exportiert wurde.
  const exportDates = [...new Set(state.entries.flatMap(e => isVacation(e) && e.dateEnd ? [e.date, e.dateEnd] : [e.date]))].sort();
  const rangeLabel = exportDates.length
    ? (exportDates[0] === exportDates[exportDates.length - 1]
        ? formatDateFileDE(exportDates[0])
        : `${formatDateFileDE(exportDates[0])}_${formatDateFileDE(exportDates[exportDates.length - 1])}`)
    : formatDateFileDE(todayISO());
  const fname = `Stundenzettel_${employeeName ? employeeName.replace(/\s+/g,'_')+'_' : ''}${rangeLabel}.pdf`;

  // Exportierte Einträge ins Archiv verschieben, damit der nächste Export nur noch neue Einträge enthält
  archiveCurrentEntries(fname);

  if (navigator.canShare && navigator.canShare({ files: [new File([blob], fname, { type: 'application/pdf' })] })) {
    try {
      // Bewusst OHNE "title" — iOS Safari legt beim Teilen mit files+title beim "In Dateien
      // sichern" sonst zusätzlich eine .txt-Datei mit dem Titeltext an.
      await navigator.share({ files: [new File([blob], fname, { type: 'application/pdf' })] });
      showToast('PDF geteilt/gespeichert. Einträge sind jetzt im Archiv.');
      return;
    } catch (e) { /* Nutzer hat abgebrochen -> Fallback Download */ }
  }

  const a = document.createElement('a');
  a.href = url; a.download = fname;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  showToast('PDF wurde erstellt. Einträge sind jetzt im Archiv.');
}

// ---------- Archiv ----------

function archiveCurrentEntries(pdfFilename) {
  if (state.entries.length === 0) return;
  const batch = {
    id: uid(),
    exportedAt: new Date().toISOString(),
    label: pdfFilename,
    entries: state.entries
  };
  state.archive.unshift(batch); // neuester Export zuerst
  state.entries = [];
  saveState();
  renderEntries();
  renderArchive();
}

function formatExportedAt(iso) {
  const d = new Date(iso);
  const dd = String(d.getDate()).padStart(2,'0');
  const mm = String(d.getMonth()+1).padStart(2,'0');
  const hh = String(d.getHours()).padStart(2,'0');
  const min = String(d.getMinutes()).padStart(2,'0');
  return `${dd}.${mm}.${d.getFullYear()}, ${hh}:${min} Uhr`;
}

// ---------- Archiv: Jahr/Monat-Übersicht ----------

function archiveYearsAvailable() {
  const years = new Set();
  state.archive.forEach(b => b.entries.forEach(e => years.add(e.date.slice(0, 4))));
  years.add(String(new Date().getFullYear()));
  return [...years].sort((a, b) => b - a); // neuestes Jahr zuerst
}

function populateArchiveExportYearFilter() {
  const sel = $('archiveExportYearSel');
  if (!sel) return;
  const years = archiveYearsAvailable();
  const prev = sel.value;
  sel.innerHTML = years.map(y => `<option value="${y}">${y}</option>`).join('');
  sel.value = years.includes(prev) ? prev : years[0];
}

function populateArchiveMonthFilter() {
  const yearSel = $('archiveYearSel');
  if (!yearSel) return;
  const years = archiveYearsAvailable();
  const prevYear = yearSel.value;
  yearSel.innerHTML = years.map(y => `<option value="${y}">${y}</option>`).join('');
  yearSel.value = years.includes(prevYear) ? prevYear : String(new Date().getFullYear());
}

function renderArchiveMonthView() {
  const yearSel = $('archiveYearSel');
  const wrap = $('archiveMonthsWrap');
  if (!yearSel || !wrap) return;
  const year = yearSel.value;

  // Alle 12 Monate des gewählten Jahres anzeigen — jeder Monat einzeln aufklappbar,
  // zugeklappt sieht man nur den Monatsnamen mit der Gesamtstundenzahl.
  wrap.innerHTML = '';
  for (let m = 1; m <= 12; m++) {
    const monthStr = String(m).padStart(2, '0');
    const monthKeyVal = `${year}-${monthStr}`;
    const monatName = MONATE[m - 1];

    const matches = []; // { entry, batchId }
    state.archive.forEach(batch => {
      batch.entries.forEach(e => {
        if (monthKey(e.date) === monthKeyVal) matches.push({ entry: e, batchId: batch.id });
      });
    });
    const totalH = matches.reduce((sum, mm) => sum + minutesToHoursDecimal(computeNetMinutes(mm.entry)), 0);

    const details = document.createElement('details');
    details.className = 'archive-batch';
    details.innerHTML = `
      <summary>
        <span>${monatName} <span class="badge">${formatHoursDE(totalH)} Std${matches.length ? ', ' + matches.length + ' ' + (matches.length === 1 ? 'Eintrag' : 'Einträge') : ''}</span></span>
      </summary>
      <div class="archive-batch-body">
        <div class="archive-month-entry-list"></div>
      </div>
    `;

    const listEl = details.querySelector('.archive-month-entry-list');
    if (!matches.length) {
      listEl.innerHTML = '<div class="empty-state">Keine archivierten Einträge in diesem Monat.</div>';
    } else {
      const byDate = {};
      matches.forEach(mm => {
        const key = isVacation(mm.entry) ? `${mm.entry.date}~u${mm.entry.id}` : mm.entry.date; // Urlaub = eigene Gruppe
        (byDate[key] = byDate[key] || []).push(mm);
      });
      Object.keys(byDate).sort().forEach(key => {
        const first = byDate[key][0].entry;
        const dayTotal = byDate[key].reduce((s, mm) => s + minutesToHoursDecimal(computeNetMinutes(mm.entry)), 0);
        const gDiv = document.createElement('div');
        gDiv.className = 'entry-group';
        const label = isVacation(first) ? entryDateLabel(first, true) : formatDateLong(first.date);
        gDiv.innerHTML = `<div class="entry-group-date"><span>${isVacation(first) ? absenceIcon(first) : ''}${label}</span><span class="total">Gesamt: ${formatHoursDE(dayTotal)} Std</span></div>`;
        const list = document.createElement('div');
        byDate[key].forEach(({ entry: e, batchId }) => {
          const mins = computeNetMinutes(e);
          const timeLabel = entryTimeLabel(e);
          const item = document.createElement('div');
          item.className = 'entry-item';
          item.innerHTML = `
            <div class="info">
              <div class="customer">${escapeHtml(e.customer)} ${siteBadge(e)}${aufmassBadge(e)}</div>
              <div class="desc">${escapeHtml(e.desc)}</div>
              <div class="meta">${timeLabel}${e.breakMinutes ? ` · ${e.breakMinutes} Min Pause` : ''} · ${formatHoursDE(minutesToHoursDecimal(mins))} Std</div>
            </div>
            <div class="actions">
              <button class="icon-btn restore-one" title="Zurück in aktive Liste" aria-label="Zurück in aktive Liste"><svg class="ic" aria-hidden="true"><use href="#i-restore"/></svg></button>
            </div>`;
          item.querySelector('.restore-one').addEventListener('click', () => {
            restoreEntryFromArchive(batchId, e.id); // ruft renderArchive() auf, das auch diese Ansicht neu zeichnet
          });
          list.appendChild(item);
        });
        gDiv.appendChild(list);
        listEl.appendChild(gDiv);
      });
    }

    wrap.appendChild(details);
  }
}

function renderArchive() {
  populateArchiveMonthFilter();
  renderArchiveMonthView();
  populateArchiveExportYearFilter();

  const wrap = $('archiveWrap');
  const totalArchived = state.archive.reduce((s, b) => s + b.entries.length, 0);
  $('archiveCountBadge').textContent = totalArchived;
  const exportCountBadge = $('archiveExportCountBadge');
  if (exportCountBadge) exportCountBadge.textContent = state.archive.length;

  if (state.archive.length === 0) {
    wrap.innerHTML = '<div class="empty-state">Noch keine Exporte im Archiv.</div>';
    return;
  }

  // Exportliste nach dem gewählten Jahr filtern (ein Export "gehört" zu einem Jahr,
  // wenn mindestens ein enthaltener Eintrag aus diesem Jahr ist) — hält die Liste
  // übersichtlich, wenn im Laufe der Zeit viele Exporte zusammenkommen.
  const exportYearSel = $('archiveExportYearSel');
  const selectedExportYear = exportYearSel ? exportYearSel.value : null;
  const visibleBatches = selectedExportYear
    ? state.archive.filter(b => b.entries.some(e => e.date.startsWith(selectedExportYear)))
    : state.archive;

  wrap.innerHTML = '';
  if (visibleBatches.length === 0) {
    wrap.innerHTML = `<div class="empty-state">Keine Exporte mit Einträgen aus ${selectedExportYear}.</div>`;
    return;
  }
  visibleBatches.forEach(batch => {
    const totalH = batch.entries.reduce((sum, e) => sum + minutesToHoursDecimal(computeNetMinutes(e)), 0);
    const details = document.createElement('details');
    details.className = 'archive-batch';
    const dateRange = batch.entries.length
      ? [...new Set(batch.entries.flatMap(e => isVacation(e) && e.dateEnd ? [e.date, e.dateEnd] : [e.date]))].sort()
      : [];
    const rangeLabel = dateRange.length ? `${formatDateShort(dateRange[0])} – ${formatDateShort(dateRange[dateRange.length-1])}` : '';
    details.innerHTML = `
      <summary>
        <span>Export vom ${formatExportedAt(batch.exportedAt)} <span class="badge">${batch.entries.length} Einträge${rangeLabel ? ', ' + rangeLabel : ''}</span></span>
      </summary>
      <div class="archive-batch-body">
        <div class="btn-block-row" style="margin:10px 0;">
          <button class="btn btn-secondary batch-restore-all">Ganzen Export zurück in aktive Liste</button>
        </div>
        <div class="archive-entry-list"></div>
      </div>
    `;
    const listEl = details.querySelector('.archive-entry-list');
    batch.entries.forEach(e => {
      const mins = computeNetMinutes(e);
      const timeLabel = entryTimeLabel(e);
      const item = document.createElement('div');
      item.className = 'entry-item';
      item.innerHTML = `
        <div class="info">
          <div class="customer">${entryDateLabel(e)} · ${escapeHtml(e.customer)} ${siteBadge(e)}${aufmassBadge(e)}</div>
          <div class="desc">${escapeHtml(e.desc)}</div>
          <div class="meta">${timeLabel}${e.breakMinutes ? ` · ${e.breakMinutes} Min Pause` : ''} · ${formatHoursDE(minutesToHoursDecimal(mins))} Std</div>
        </div>
        <div class="actions">
          <button class="icon-btn restore-one" title="Zurück in aktive Liste" aria-label="Zurück in aktive Liste"><svg class="ic" aria-hidden="true"><use href="#i-restore"/></svg></button>
        </div>`;
      item.querySelector('.restore-one').addEventListener('click', () => restoreEntryFromArchive(batch.id, e.id));
      listEl.appendChild(item);
    });
    details.querySelector('.batch-restore-all').addEventListener('click', () => restoreBatchFromArchive(batch.id));
    wrap.appendChild(details);
  });
}

function restoreEntryFromArchive(batchId, entryId) {
  const batch = state.archive.find(b => b.id === batchId);
  if (!batch) return;
  const idx = batch.entries.findIndex(e => e.id === entryId);
  if (idx === -1) return;
  const [entry] = batch.entries.splice(idx, 1);
  state.entries.push(entry);
  if (batch.entries.length === 0) {
    state.archive = state.archive.filter(b => b.id !== batchId);
  }
  saveState();
  renderEntries();
  renderArchive();
  showToast('Eintrag zurück in aktive Liste geholt.');
}

function restoreBatchFromArchive(batchId) {
  const batch = state.archive.find(b => b.id === batchId);
  if (!batch) return;
  if (!confirm(`Alle ${batch.entries.length} Einträge dieses Exports zurück in die aktive Liste holen?`)) return;
  state.entries.push(...batch.entries);
  state.archive = state.archive.filter(b => b.id !== batchId);
  saveState();
  renderEntries();
  renderArchive();
  showToast('Export zurück in aktive Liste geholt.');
}

function drawEntryRow(page, font, row, entry, dailyTotalHours_, isLastOfDay) {
  const { rgb } = PDFLib;
  const size = 10.5;
  const c = TEMPLATE.cols;

  // Datum (einzeilig, vertikal zentriert) — bei Urlaub über mehrere Tage zweizeilig "von –" / "bis"
  if (isVacation(entry) && entry.dateEnd && entry.dateEnd !== entry.date) {
    page.drawText(formatDateShort(entry.date) + ' –', { x: c.datum.x0 + TEMPLATE.padLeft, y: topToPdfY(row.mid - 4), size, font });
    page.drawText(formatDateShort(entry.dateEnd), { x: c.datum.x0 + TEMPLATE.padLeft, y: topToPdfY(row.bottom - 4), size, font });
  } else {
    const datumY = topToPdfY((row.top + row.bottom) / 2 - 3.5);
    page.drawText(formatDateShort(entry.date), { x: c.datum.x0 + TEMPLATE.padLeft, y: datumY, size, font });
  }

  // Kunde: Zeile 1 = Name, Zeile 2 = Adresse (nur eine Zeile Platz -> verkleinern, dann kürzen)
  const kundeMaxW = c.kunde.x1 - c.kunde.x0 - TEMPLATE.padLeft * 2;
  {
    const fit = fitOneLine(font, size, entry.customer, kundeMaxW);
    page.drawText(fit.text, { x: c.kunde.x0 + TEMPLATE.padLeft, y: topToPdfY(row.mid - 4), size: fit.size, font });
  }
  if (entry.address) {
    const fit = fitOneLine(font, size - 1, entry.address, kundeMaxW, 5.5);
    page.drawText(fit.text, { x: c.kunde.x0 + TEMPLATE.padLeft, y: topToPdfY(row.bottom - 4), size: fit.size, font });
  }

  // Arbeitsbeschreibung: 2 Zeilen mit Umbruch
  const maxW = c.beschr.x1 - c.beschr.x0 - TEMPLATE.padLeft * 2;
  const [l1, l2] = wrapTwoLines(font, size, entry.desc, maxW);
  page.drawText(l1, { x: c.beschr.x0 + TEMPLATE.padLeft, y: topToPdfY(row.mid - 4), size, font });
  if (l2) page.drawText(l2, { x: c.beschr.x0 + TEMPLATE.padLeft, y: topToPdfY(row.bottom - 4), size, font });

  // Arbeitszeit Kunde (dieser Eintrag)
  const netH = minutesToHoursDecimal(computeNetMinutes(entry));
  const zk = formatHoursDE(netH);
  const zkWidth = font.widthOfTextAtSize(zk, size);
  const zkCenterX = (c.zeitKunde.x0 + c.zeitKunde.x1) / 2;
  page.drawText(zk, { x: zkCenterX - zkWidth/2, y: topToPdfY((row.top+row.bottom)/2 - 3.5), size, font });

  // Arbeitszeit Gesamt (Tagessumme, nur hinter dem letzten Eintrag des Tages)
  if (isLastOfDay) {
    const zg = formatHoursDE(dailyTotalHours_);
    const zgWidth = font.widthOfTextAtSize(zg, size);
    const zgCenterX = (c.zeitGesamt.x0 + c.zeitGesamt.x1) / 2;
    page.drawText(zg, { x: zgCenterX - zgWidth/2, y: topToPdfY((row.top+row.bottom)/2 - 3.5), size, font });
  }

  // Aufmaß: das zutreffende Kästchen ("Ja"/"Nein") mit einem X markieren (bei Urlaub keins)
  if (isVacation(entry)) return;
  const boxX0 = entry.aufmass === 'ja' ? TEMPLATE.aufmass.jaX0 : TEMPLATE.aufmass.neinX0;
  const boxX1 = entry.aufmass === 'ja' ? TEMPLATE.aufmass.jaX1 : TEMPLATE.aufmass.neinX1;
  const cyTop = (row.aufmassTop + row.aufmassBottom) / 2;
  // Aufmaßnummer links vor der Beschriftung "Aufmaß" (also vor den Ja/Nein-Kästchen)
  if (entry.aufmass === 'ja' && entry.aufmassNr) {
    const A = TEMPLATE.aufmass;
    const fit = fitOneLine(font, A.nrSize, entry.aufmassNr, A.nrRight - A.nrLeft);
    const w = font.widthOfTextAtSize(fit.text, fit.size);
    page.drawText(fit.text, { x: A.nrRight - w, y: topToPdfY(cyTop + A.nrBaselineOffset), size: fit.size, font });
  }
  const padX = 3, padY = 6;
  const x0 = boxX0 + padX, x1 = boxX1 - padX;
  const yTopPt = topToPdfY(cyTop - padY);
  const yBotPt = topToPdfY(cyTop + padY);
  const xColor = rgb(0, 0, 0);
  page.drawLine({ start: { x: x0, y: yTopPt }, end: { x: x1, y: yBotPt }, thickness: 1.3, color: xColor });
  page.drawLine({ start: { x: x0, y: yBotPt }, end: { x: x1, y: yTopPt }, thickness: 1.3, color: xColor });
}

// ---------- Datensicherung (JSON-Export/Import) ----------
// Unabhängig vom localStorage: schützt davor, dass Einträge verloren gehen,
// falls die App auf dem Handy (z.B. wegen eines hakenden Updates) neu eingerichtet
// werden muss — Home-Bildschirm-Icons auf iOS haben teils ihren eigenen, isolierten
// Speicher, der beim Löschen/Neuanlegen des Icons verloren geht.

function backupStats(st) {
  const active = (st.entries || []).filter(Boolean);
  const archived = (st.archive || []).flatMap(b => (b && b.entries) || []).filter(Boolean);
  const all = [...active, ...archived];
  return {
    active: active.length,
    batches: (st.archive || []).length,
    archived: archived.length,
    total: all.length,
    vacation: all.filter(isVacation).length,
    customers: Object.keys(st.customers || {}).length
  };
}

function statsText(x) {
  return `${x.total} ${x.total === 1 ? 'Eintrag' : 'Einträge'} (${x.active} offen, ${x.archived} im Archiv in ${x.batches} ${x.batches === 1 ? 'Export' : 'Exporten'}), davon ${x.vacation} Urlaub/Krank · ${x.customers} Kunden`;
}

function exportDataBackup() {
  const backup = {
    type: 'stundenzettel-backup',
    version: 2,
    exportedAt: new Date().toISOString(),
    state: {
      entries: state.entries,
      archive: state.archive,
      customers: state.customers,
      customerDeleted: state.customerDeleted || {},
      employeeName: state.employeeName
    }
  };
  const st = backupStats(backup.state);
  const json = JSON.stringify(backup, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const fname = `Stundenzettel_Sicherung_${new Date().toISOString().slice(0, 10)}.json`;
  const url = URL.createObjectURL(blob);
  const doneMsg = `Sicherung enthält ${statsText(st)}.`;

  const fallbackDownload = () => {
    const a = document.createElement('a');
    a.href = url; a.download = fname;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast(doneMsg, 6000);
  };

  const file = new File([blob], fname, { type: 'application/json' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    // Bewusst OHNE "title" — siehe Hinweis bei exportPdf() weiter oben.
    navigator.share({ files: [file] })
      .then(() => showToast(doneMsg, 6000))
      .catch(() => fallbackDownload());
  } else {
    fallbackDownload();
  }
}

// Inhaltlicher Fingerabdruck eines Eintrags — erkennt doppelte Einträge auch dann,
// wenn sie (z. B. nach erneuter Eingabe) eine andere ID haben.
function entrySignature(e) {
  if (isVacation(e)) return `u|${e.date}|${e.dateEnd || e.date}`;
  return [e.date, custKey(e.customer), e.timeMode, e.start || '', e.end || '', e.durationHours || '', e.breakMinutes || 0, (e.desc || '').trim().toLowerCase()].join('|');
}

// v41: Kern des Einspielens, gemeinsam für Datei, Cloud-Sicherung und lokale Sicherungspunkte.
// Es wird NIE etwas gelöscht oder überschrieben; liefert den Ergebnistext (inkl. Gegenprobe).
function mergeBackupState(incoming, inStats) {
    if (!state.customerDeleted) state.customerDeleted = {};
    const allLocal = () => [...state.entries, ...state.archive.flatMap(b => b.entries)];
    const ids = new Set(allLocal().map(e => e.id));
    const sigs = new Set(allLocal().map(entrySignature));
    const isPresent = (e) => ids.has(e.id) || sigs.has(entrySignature(e));
    const remember = (e) => { ids.add(e.id); sigs.add(entrySignature(e)); };

    let addedActive = 0, addedArchived = 0, addedVacation = 0, already = 0;

    (incoming.entries || []).forEach(e => {
      if (!e || !e.date) return;
      if (isPresent(e)) { already++; return; }
      const copy = { ...e, id: e.id || uid() };
      state.entries.push(copy); remember(copy);
      addedActive++; if (isVacation(copy)) addedVacation++;
    });

    (incoming.archive || []).forEach(batch => {
      if (!batch) return;
      const missing = [];
      (batch.entries || []).forEach(e => {
        if (!e || !e.date) return;
        if (isPresent(e)) { already++; return; }
        const copy = { ...e, id: e.id || uid() };
        missing.push(copy); remember(copy);
        if (isVacation(copy)) addedVacation++;
      });
      if (!missing.length) return;
      addedArchived += missing.length;
      const local = batch.id ? state.archive.find(b => b.id === batch.id) : null;
      if (local) local.entries.push(...missing); // Export existiert schon -> fehlende Einträge ergänzen
      else state.archive.push({ ...batch, id: batch.id || uid(), entries: missing });
    });
    state.archive.sort((a, b) => String(b.exportedAt || '').localeCompare(String(a.exportedAt || '')));

    // Kunden: gelöschte/umbenannte Kunden nicht wiederbeleben, sonst gilt der neuere Stand.
    const inDeleted = incoming.customerDeleted || {};
    Object.entries(inDeleted).forEach(([key, t]) => {
      if ((state.customerDeleted[key] || 0) < t) state.customerDeleted[key] = t;
      const cur = state.customers[key];
      if (cur && (cur.t || 0) < t) { delete state.customers[key]; cloudPushCustomer(key, true); }
    });
    let addedCust = 0;
    Object.entries(incoming.customers || {}).forEach(([key, val]) => {
      if (!val || !val.name) return;
      const vt = val.t || 0;
      if ((state.customerDeleted[key] || 0) > vt) return;
      const r = cloud.remote[key];
      if (r && r.del && (r.t || 0) >= vt) return;
      const cur = state.customers[key];
      const sitesIn = Array.isArray(val.sites) ? { sites: val.sites } : {};
      if (!cur) { state.customers[key] = { name: val.name, address: val.address || '', t: vt, ...sitesIn }; addedCust++; cloudPushCustomer(key); }
      else if (vt > (cur.t || 0) && (val.name !== cur.name || (val.address && val.address !== cur.address) || (Array.isArray(val.sites) && !sameSites(val.sites, cur.sites)))) {
        state.customers[key] = { name: val.name, address: val.address || cur.address || '', t: vt, ...(Array.isArray(val.sites) ? sitesIn : (cur.sites ? { sites: cur.sites } : {})) };
        cloudPushCustomer(key);
      }
    });

    if (!state.employeeName && incoming.employeeName) state.employeeName = incoming.employeeName;

    saveState();
    renderEntries();
    renderArchive();
    refreshCustomerList();
    pushLocalCustomers();
    if ($('f-employee')) $('f-employee').value = state.employeeName || '';

    // Gegenprobe: Ist jeder Eintrag der Sicherung jetzt in der App?
    const notFound = [...(incoming.entries || []), ...(incoming.archive || []).flatMap(b => (b && b.entries) || [])]
      .filter(e => e && e.date && !isPresent(e));
    const added = addedActive + addedArchived;
    let msg = `Sicherung eingespielt.\n\n${added} ${added === 1 ? 'Eintrag' : 'Einträge'} ergänzt (${addedActive} offen, ${addedArchived} im Archiv), davon ${addedVacation} Urlaub.\n${already} waren schon vorhanden.\n${addedCust} Kunden ergänzt.`;
    msg += notFound.length
      ? `\n\nACHTUNG: ${notFound.length} Einträge der Sicherung fehlen weiterhin. Bitte die Sicherungsdatei aufheben und melden.`
      : `\n\nGeprüft: Alle ${inStats.total} Einträge der Sicherung sind in der App vorhanden.`;
    return msg;
}

// Sicherung einspielen (v27): Es wird NIE etwas gelöscht oder überschrieben. Jeder Eintrag der
// Sicherung, der in der App fehlt, wird ergänzt — auch in Exporten (Archiv), die es in der App
// schon gibt. Danach wird geprüft, ob wirklich alle Einträge der Sicherung vorhanden sind.
function importDataBackup(file) {
  const reader = new FileReader();
  reader.onload = () => {
    let data;
    try { data = JSON.parse(reader.result); } catch (e) {
      showToast('Datei konnte nicht gelesen werden — ist es eine gültige Sicherungsdatei?');
      return;
    }
    const incoming = data && data.state ? data.state : data; // akzeptiert auch ein rohes state-Objekt
    if (!incoming || !Array.isArray(incoming.entries)) {
      showToast('Das ist keine gültige Stundenzettel-Sicherungsdatei.');
      return;
    }
    const inStats = backupStats(incoming);
    const when = data.exportedAt ? new Date(data.exportedAt).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' }) : 'unbekannt';
    if (!confirm(`Sicherung vom ${when}\n\nInhalt: ${statsText(inStats)}.\n\nFehlende Einträge und Kunden werden ergänzt. In der App wird nichts gelöscht oder überschrieben. Fortfahren?`)) return;
    localSnapshot('vor dem Einspielen einer Sicherungsdatei');
    const msg = mergeBackupState(incoming, inStats);
    alert(msg);
  };
  reader.readAsText(file);
}

// ---------- v41: Automatische Sicherung (Cloud + lokale Sicherungspunkte) ----------
// Grundsatz: Das Gerät bleibt die Hauptquelle. Die Cloud bekommt nur eine Kopie und schreibt
// NIE von selbst etwas in die App zurück. Zurückholen nur auf Knopfdruck, und zwar über
// mergeBackupState() (fehlende Einträge ergänzen, nichts löschen/überschreiben).
//
// Firestore: users/{uid}/sz_sicherung/
//   aktuell, aktuell_p0..n   neuester Stand (Text in Teilen, je max. 250.000 Zeichen)
//   tag_JJJJ-MM-TT(_pX)      erster Stand jedes Tages (die letzten 14 Tage)
//   vor_<ms>(_pX)            alter Stand, bevor er bewusst durch einen kleineren ersetzt wurde
//   index                    Liste der Tages-/Vorher-Stände
// Kunden sind nicht enthalten – die liegen ohnehin im gemeinsamen Kundenstamm.

const CLOUDBAK_KEY = 'stundenzettel_cloudbak_v1';
const CLOUDBAK_COLL = 'sz_sicherung';
const CLOUDBAK_PART = 250000;
const CLOUDBAK_DAYS = 14;
const CLOUDBAK_VOR = 3;
const APP_VERSION = 41;
let cloudBak = {
  checked: false, checking: false, guard: 'ok', // 'ok' | 'held' (Gerät hat deutlich weniger als die Cloud)
  meta: null, index: null, running: false, dirty: false, timer: null,
  denied: false, error: '', asked: false
};

function cloudBakLocal() {
  try { return JSON.parse(LS.getItem(CLOUDBAK_KEY) || '{}') || {}; } catch (e) { return {}; }
}
function cloudBakSaveLocal(x) {
  try { LS.setItem(CLOUDBAK_KEY, JSON.stringify(x)); } catch (e) { /* ignore */ }
}

function hashStr(str) { // cyrb53
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function backupPayload() {
  return { entries: state.entries || [], archive: state.archive || [], employeeName: state.employeeName || '' };
}

function todayIso() { return isoFromDate(new Date()); }

function fmtWhen(ms) {
  if (!ms) return 'unbekannt';
  const d = new Date(ms);
  const t = d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
  if (isoFromDate(d) === todayIso()) return `heute ${t}`;
  const y = new Date(); y.setDate(y.getDate() - 1);
  if (isoFromDate(d) === isoFromDate(y)) return `gestern ${t}`;
  return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) + ' ' + t;
}

function bakColl() { return cloud.db.collection('users').doc(cloud.user.uid).collection(CLOUDBAK_COLL); }

function cloudBakErr(err, what) {
  if (err && err.code === 'permission-denied') {
    cloudBak.denied = true;
    cloudBak.error = '';
  } else {
    cloudBak.error = what + (err && err.code ? ` (${err.code})` : '');
    console.warn('Cloud-Sicherung', what, err);
  }
  renderCloudBak();
}

// Nach der Anmeldung: vorhandene Cloud-Sicherung lesen und prüfen, ob das Gerät deutlich weniger hat.
async function checkCloudBackup() {
  if (!cloud.user || !cloud.db || cloudBak.checking) return;
  cloudBak.checking = true;
  const uidNow = cloud.user.uid;
  try {
    let metaSnap, idxSnap;
    try {
      metaSnap = await bakColl().doc('aktuell').get({ source: 'server' });
      idxSnap = await bakColl().doc('index').get({ source: 'server' });
    } catch (err) {
      if (err && err.code === 'permission-denied') throw err;
      cloudBak.error = 'Keine Verbindung – Sicherung folgt, sobald Internet da ist.';
      renderCloudBak();
      return; // später erneut (online / Rückkehr in die App)
    }
    if (!cloud.user || cloud.user.uid !== uidNow) return;
    cloudBak.denied = false; cloudBak.error = '';
    cloudBak.meta = metaSnap.exists ? metaSnap.data() : null;
    cloudBak.index = idxSnap.exists ? idxSnap.data() : null;
    cloudBak.checked = true;
    const local = backupStats(backupPayload()).total;
    const m = cloudBak.meta;
    const remote = m && m.stats ? (m.stats.total || 0) : 0;
    const localHash = hashStr(JSON.stringify(backupPayload()));
    if (m && m.hash !== localHash && remote > 0 && (local === 0 || (remote - local >= 5 && local < remote * 0.8))) {
      cloudBak.guard = 'held';
      renderCloudBak();
      if (!cloudBak.asked) {
        cloudBak.asked = true;
        const txt = local === 0
          ? `Auf diesem Gerät sind noch keine Einträge.\n\nIn deiner Cloud-Sicherung vom ${fmtWhen(m.savedAt)} liegen ${statsText(m.stats)}.\n\nJetzt wiederherstellen?`
          : `Deine Cloud-Sicherung vom ${fmtWhen(m.savedAt)} enthält ${remote} Einträge, auf diesem Gerät sind nur ${local}.\n\nFehlende Einträge jetzt aus der Cloud ergänzen? (Auf dem Gerät wird nichts gelöscht.)`;
        setTimeout(() => { if (confirm(txt)) restoreCloudSnapshot('aktuell', true); }, 300);
      }
      return;
    }
    cloudBak.guard = 'ok';
    renderCloudBak();
    scheduleCloudBackup(500);
  } catch (err) {
    cloudBakErr(err, 'Cloud-Sicherung konnte nicht gelesen werden');
  } finally {
    cloudBak.checking = false;
  }
}

function scheduleCloudBackup(ms) {
  if (IS_TEST) return; // v42: Testversion sichert nicht in die Cloud
  cloudBak.dirty = true;
  clearTimeout(cloudBak.timer);
  cloudBak.timer = setTimeout(() => { uploadCloudBackup(false); }, ms == null ? 4000 : ms);
}

function partsOf(json) {
  const parts = [];
  for (let i = 0; i < json.length; i += CLOUDBAK_PART) parts.push(json.slice(i, i + CLOUDBAK_PART));
  if (!parts.length) parts.push('');
  return parts;
}

function writeSnapshotOps(batch, coll, id, parts, meta, oldParts) {
  parts.forEach((d, i) => batch.set(coll.doc(`${id}_p${i}`), { d, i }));
  for (let i = parts.length; i < (oldParts || 0); i++) batch.delete(coll.doc(`${id}_p${i}`));
  batch.set(coll.doc(id), { ...meta, parts: parts.length });
}

function deleteSnapshotOps(batch, coll, id, parts) {
  batch.delete(coll.doc(id));
  for (let i = 0; i < (parts || 1); i++) batch.delete(coll.doc(`${id}_p${i}`));
}

async function uploadCloudBackup(force, keepOld) {
  if (IS_TEST) return;
  if (!cloud.user || !cloud.db) return;
  if (!cloudBak.checked) { checkCloudBackup(); return; }
  if (cloudBak.guard !== 'ok' && !force) { renderCloudBak(); return; }
  if (cloudBak.running) { cloudBak.dirty = true; return; }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) { renderCloudBak(); return; }
  cloudBak.running = true;
  cloudBak.dirty = false;
  const uidNow = cloud.user.uid;
  try {
    const payload = backupPayload();
    const json = JSON.stringify(payload);
    const hash = hashStr(json);
    const loc = cloudBakLocal();
    const today = todayIso();
    const index = cloudBak.index && Array.isArray(cloudBak.index.list) ? { list: cloudBak.index.list.slice() } : { list: [] };
    const needDay = !index.list.some(x => x.id === `tag_${today}`);
    if (!force && cloudBak.meta && cloudBak.meta.hash === hash && !needDay) {
      if (loc.uid !== uidNow || loc.hash !== hash) cloudBakSaveLocal({ uid: uidNow, hash, at: cloudBak.meta.savedAt });
      renderCloudBak();
      return;
    }
    const stats = backupStats(payload);
    const parts = partsOf(json);
    const meta = {
      savedAt: Date.now(), hash, stats, version: 2, app: APP_VERSION,
      mitarbeiter: (state.employeeName || '').trim(), by: cloud.user.email || '',
      geraet: (navigator.userAgent || '').slice(0, 120)
    };
    const coll = bakColl();
    const batch = cloud.db.batch();
    let ops = 0;
    // Bewusst kleineren Stand sichern: alten Stand vorher als „vor_…“ aufheben
    if (keepOld && keepOld.json != null && cloudBak.meta) {
      const vid = `vor_${Date.now()}`;
      const vparts = partsOf(keepOld.json);
      writeSnapshotOps(batch, coll, vid, vparts, { ...cloudBak.meta, label: 'vorher' }, 0);
      index.list.push({ id: vid, savedAt: cloudBak.meta.savedAt, stats: cloudBak.meta.stats, parts: vparts.length, kind: 'vor' });
      ops += vparts.length + 1;
    }
    writeSnapshotOps(batch, coll, 'aktuell', parts, meta, cloudBak.meta ? cloudBak.meta.parts : 0);
    ops += parts.length + 1;
    if (needDay) {
      writeSnapshotOps(batch, coll, `tag_${today}`, parts, { ...meta, label: today }, 0);
      index.list.push({ id: `tag_${today}`, savedAt: meta.savedAt, stats, parts: parts.length, kind: 'tag' });
      ops += parts.length + 1;
    }
    // Alte Stände aufräumen (nur Tagesstände > 14 und Vorher-Stände > 3)
    index.list.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    const keep = []; let nTag = 0, nVor = 0;
    index.list.forEach(x => {
      const isVor = x.kind === 'vor';
      if (isVor ? nVor++ < CLOUDBAK_VOR : nTag++ < CLOUDBAK_DAYS) keep.push(x);
      else if (ops < 450) { deleteSnapshotOps(batch, coll, x.id, x.parts); ops += (x.parts || 1) + 1; }
      else keep.push(x);
    });
    index.list = keep;
    batch.set(coll.doc('index'), { list: keep, t: Date.now() });
    await batch.commit();
    if (!cloud.user || cloud.user.uid !== uidNow) return;
    cloudBak.meta = { ...meta, parts: parts.length };
    cloudBak.index = index;
    cloudBak.denied = false; cloudBak.error = '';
    cloudBakSaveLocal({ uid: uidNow, hash, at: meta.savedAt });
    renderCloudBak();
  } catch (err) {
    cloudBakErr(err, 'Cloud-Sicherung fehlgeschlagen – neuer Versuch folgt');
  } finally {
    cloudBak.running = false;
    if (cloudBak.dirty && cloudBak.guard === 'ok') scheduleCloudBackup(4000);
  }
}

async function loadCloudSnapshot(id) {
  const coll = bakColl();
  const metaSnap = await coll.doc(id).get();
  if (!metaSnap.exists) throw new Error('Stand nicht gefunden');
  const meta = metaSnap.data();
  let json = '';
  for (let i = 0; i < (meta.parts || 1); i++) {
    const p = await coll.doc(`${id}_p${i}`).get();
    if (!p.exists) throw new Error('Sicherung unvollständig');
    json += p.data().d || '';
  }
  return { meta, json, data: JSON.parse(json) };
}

async function restoreCloudSnapshot(id, noConfirm) {
  if (!cloud.user || !cloud.db) { showToast('Bitte zuerst anmelden.'); return; }
  let snap;
  try {
    showToast('Cloud-Sicherung wird geladen …', 4000);
    snap = await loadCloudSnapshot(id);
  } catch (err) {
    alert('Cloud-Sicherung konnte nicht geladen werden' + (err && (err.code || err.message) ? ` (${err.code || err.message})` : '') + '. Bitte Internetverbindung prüfen.');
    return;
  }
  const inStats = backupStats(snap.data);
  if (!noConfirm && !confirm(`Cloud-Sicherung vom ${fmtWhen(snap.meta.savedAt)}\n\nInhalt: ${statsText(inStats)}.\n\nFehlende Einträge werden ergänzt. In der App wird nichts gelöscht oder überschrieben. Fortfahren?`)) return;
  localSnapshot('vor dem Wiederherstellen aus der Cloud');
  const msg = mergeBackupState({ ...snap.data, customers: {}, customerDeleted: {} }, inStats);
  alert(msg.replace(/\n\d+ Kunden ergänzt\./, ''));
  cloudBak.guard = 'ok';
  scheduleCloudBackup(1000);
  renderCloudBak();
}

// Gerät hat deutlich weniger als die Cloud, Nutzer will trotzdem den Gerätestand sichern
async function keepDeviceState() {
  if (!confirm('Den Stand dieses Geräts als neue Cloud-Sicherung speichern?\n\nDer bisherige Cloud-Stand wird nicht gelöscht, sondern als „vorheriger Stand“ aufgehoben und kann weiter wiederhergestellt werden.')) return;
  let old;
  try { old = await loadCloudSnapshot('aktuell'); } catch (err) {
    alert('Der bisherige Cloud-Stand konnte nicht geladen werden – es wird vorsichtshalber nichts überschrieben. Bitte Internetverbindung prüfen.');
    return;
  }
  cloudBak.guard = 'ok';
  await uploadCloudBackup(true, { json: old.json });
  showToast('Stand dieses Geräts gesichert, alter Stand aufgehoben.', 4000);
}

// ---- Lokale Sicherungspunkte (IndexedDB, letzte 10) – Schutz vor Fehlbedienung ----
const SNAP_DB = IS_TEST ? 'stundenzettel_test_snaps' : 'stundenzettel_snaps';
const SNAP_MAX = 10;
const SNAP_DAY_KEY = 'stundenzettel_snapday_v1';

function snapDb() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) { reject(new Error('kein IndexedDB')); return; }
    const req = indexedDB.open(SNAP_DB, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore('snaps', { keyPath: 'id' }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function snapList() {
  const db = await snapDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction('snaps', 'readonly').objectStore('snaps').getAll();
    req.onsuccess = () => resolve((req.result || []).sort((a, b) => b.at - a.at));
    req.onerror = () => reject(req.error);
  });
}

// Erfasst den Stand SOFORT (synchron), schreibt dann im Hintergrund.
function localSnapshot(reason) {
  const json = JSON.stringify(backupPayload());
  const rec = { id: 's' + Date.now() + Math.random().toString(36).slice(2, 5), at: Date.now(), reason, json, stats: backupStats(JSON.parse(json)) };
  return (async () => {
    try {
      const db = await snapDb();
      const all = await snapList();
      const last = all[0];
      if (last && last.json === json && reason === 'Tagesstand') return;
      await new Promise((resolve, reject) => {
        const tx = db.transaction('snaps', 'readwrite');
        const st = tx.objectStore('snaps');
        st.put(rec);
        all.slice(SNAP_MAX - 1).forEach(x => st.delete(x.id));
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
      });
    } catch (e) { console.warn('Lokaler Sicherungspunkt fehlgeschlagen', e); }
  })();
}

function dailyLocalSnapshot() {
  const today = todayIso();
  let last = '';
  try { last = LS.getItem(SNAP_DAY_KEY) || ''; } catch (e) { /* ignore */ }
  if (last === today) return;
  try { LS.setItem(SNAP_DAY_KEY, today); } catch (e) { /* ignore */ }
  if (backupStats(backupPayload()).total > 0) localSnapshot('Tagesstand');
}

async function restoreLocalSnapshot(id) {
  let rec;
  try { rec = (await snapList()).find(x => x.id === id); } catch (e) { rec = null; }
  if (!rec) { showToast('Sicherungspunkt nicht gefunden.'); return; }
  const data = JSON.parse(rec.json);
  const inStats = backupStats(data);
  if (!confirm(`Sicherungspunkt vom ${fmtWhen(rec.at)} (${rec.reason})\n\nInhalt: ${statsText(inStats)}.\n\nFehlende Einträge werden ergänzt. In der App wird nichts gelöscht oder überschrieben. Fortfahren?`)) return;
  localSnapshot('vor dem Wiederherstellen eines Sicherungspunkts');
  const msg = mergeBackupState({ ...data, customers: {}, customerDeleted: {} }, inStats);
  alert(msg.replace(/\n\d+ Kunden ergänzt\./, ''));
}

// ---- Oberfläche (Karte „Datensicherung“) ----
function renderCloudBak() {
  const el = $('cloudBakStatus');
  if (!el) return;
  const btns = $('cloudBakBtns');
  let html = '', b = '';
  if (IS_TEST) {
    html = '<span class="status-warn"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg><span>Testversion: Cloud-Sicherung ist ausgeschaltet. Die Testdaten bleiben nur auf diesem Gerät und berühren die echte App nicht.</span></span>';
  } else if (!cloud.ready) {
    html = 'Automatische Cloud-Sicherung nicht verfügbar – bitte regelmäßig als Datei sichern.';
  } else if (!cloud.user) {
    html = `<span class="status-warn"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg><span>Nicht angemeldet – deine Stunden werden noch nicht automatisch gesichert. Oben bei „Anmeldung &amp; Abgleich“ anmelden, dann sichert die App jede Änderung automatisch in der Cloud.</span></span>`;
  } else if (cloudBak.denied) {
    html = `<span class="status-warn"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg><span>Cloud-Sicherung noch nicht freigeschaltet (Firestore-Regel fehlt) – bitte bei Sebastian melden. Bis dahin als Datei sichern.</span></span>`;
  } else if (cloudBak.guard === 'held' && cloudBak.meta) {
    const m = cloudBak.meta;
    html = `<span class="status-warn"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg><span>Automatische Sicherung angehalten: In der Cloud liegen ${m.stats ? m.stats.total : '?'} Einträge (${fmtWhen(m.savedAt)}), auf diesem Gerät nur ${backupStats(backupPayload()).total}. Bitte wählen:</span></span>`;
    b = `<button class="btn btn-primary" id="cbRestoreBtn">Fehlende aus der Cloud ergänzen</button><button class="btn btn-secondary" id="cbKeepBtn">Stand dieses Geräts sichern</button>`;
  } else {
    const m = cloudBak.meta;
    const pending = cloudBak.running;
    html = `<span class="status-ok"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg>Automatische Cloud-Sicherung aktiv</span>`;
    if (m && m.savedAt) html += `<br>Zuletzt gesichert: ${fmtWhen(m.savedAt)} · ${m.stats ? m.stats.total : 0} Einträge${pending ? ' · wird aktualisiert …' : ''}`;
    else html += `<br>${cloudBak.checked ? 'Erste Sicherung wird angelegt …' : 'Wird geprüft …'}`;
    if (cloudBak.error) html += `<br><span class="status-warn"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg><span>${escapeHtml(cloudBak.error)}</span></span>`;
  }
  el.innerHTML = html;
  if (btns) {
    btns.innerHTML = b;
    btns.style.display = b ? '' : 'none';
    if ($('cbRestoreBtn')) $('cbRestoreBtn').onclick = () => restoreCloudSnapshot('aktuell');
    if ($('cbKeepBtn')) $('cbKeepBtn').onclick = keepDeviceState;
  }
  if ($('restoreDetails') && $('restoreDetails').open) renderRestoreList();
}

async function renderRestoreList() {
  const box = $('restoreList');
  if (!box) return;
  const rows = [];
  if (cloud.user && cloudBak.meta && !cloudBak.denied) {
    rows.push({ src: 'cloud', id: 'aktuell', at: cloudBak.meta.savedAt, stats: cloudBak.meta.stats, label: 'Cloud · neuester Stand' });
    ((cloudBak.index && cloudBak.index.list) || []).forEach(x => rows.push({ src: 'cloud', id: x.id, at: x.savedAt, stats: x.stats, label: x.kind === 'vor' ? 'Cloud · vorheriger Stand' : 'Cloud · Tagesstand' }));
  }
  let locals = [];
  try { locals = await snapList(); } catch (e) { locals = []; }
  locals.forEach(x => rows.push({ src: 'local', id: x.id, at: x.at, stats: x.stats, label: 'Gerät · ' + x.reason }));
  if (!rows.length) { box.innerHTML = '<div class="hint">Noch keine Sicherungsstände vorhanden.</div>'; return; }
  box.innerHTML = rows.map(r => `<div class="restore-row"><div><div class="restore-when">${escapeHtml(fmtWhen(r.at))}</div><div class="hint" style="margin:0;">${escapeHtml(r.label)} · ${r.stats ? r.stats.total : '?'} Einträge</div></div><button class="btn btn-secondary btn-sm" data-rsrc="${r.src}" data-rid="${escapeHtml(r.id)}">Einspielen</button></div>`).join('');
  box.querySelectorAll('button[data-rid]').forEach(btn => {
    btn.onclick = () => btn.dataset.rsrc === 'cloud' ? restoreCloudSnapshot(btn.dataset.rid) : restoreLocalSnapshot(btn.dataset.rid);
  });
}

function initCloudBak() {
  if ($('restoreDetails')) $('restoreDetails').addEventListener('toggle', () => { if ($('restoreDetails').open) renderRestoreList(); });
  if ($('cloudBakNowBtn')) $('cloudBakNowBtn').addEventListener('click', async () => {
    if (!cloud.user) { showToast('Bitte zuerst anmelden.'); return; }
    if (!cloudBak.checked) { await checkCloudBackup(); if (cloudBak.guard !== 'ok') return; }
    if (cloudBak.guard !== 'ok') { showToast('Bitte zuerst oben auswählen, welcher Stand gilt.'); return; }
    await uploadCloudBackup(true);
    if (!cloudBak.error && !cloudBak.denied) showToast('In der Cloud gesichert.');
  });
  const flush = () => { if (cloud.user && cloudBak.dirty && cloudBak.guard === 'ok') { clearTimeout(cloudBak.timer); uploadCloudBackup(false); } };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
    else if (cloud.user) { if (!cloudBak.checked) checkCloudBackup(); else if (cloudBak.error) scheduleCloudBackup(1000); dailyLocalSnapshot(); }
  });
  window.addEventListener('pagehide', flush);
  window.addEventListener('online', () => { if (cloud.user) { if (!cloudBak.checked) checkCloudBackup(); else scheduleCloudBackup(1000); } });
  setTimeout(dailyLocalSnapshot, 1500);
  renderCloudBak();
}

function cloudBakOnAuth(user) {
  if (IS_TEST) { renderCloudBak(); return; }
  clearTimeout(cloudBak.timer);
  cloudBak = { ...cloudBak, checked: false, checking: false, guard: 'ok', meta: null, index: null, running: false, dirty: false, denied: false, error: '', asked: false };
  if (user) checkCloudBackup();
  renderCloudBak();
}

// ---------- Service Worker ----------

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}

// Manuelles Update: räumt den installierten Service Worker + Cache komplett weg und lädt
// die Seite danach neu, damit garantiert die aktuelle Version vom Server geladen wird —
// unabhängig davon, ob die normale Hintergrund-Aktualisierung (noch) gegriffen hat.
async function forceAppUpdate() {
  showToast('Suche nach Updates …');
  try {
    if ('serviceWorker' in navigator) {
      // v42: nur den eigenen Service Worker – Test- und echte App liegen auf derselben Domain
      const base = new URL('./', location.href).href;
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.filter(reg => reg.scope === base).map(reg => reg.unregister()));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      const own = IS_TEST ? (k => k.startsWith('stundenzettel-test-')) : (k => /^stundenzettel-v\d/.test(k));
      await Promise.all(keys.filter(own).map(k => caches.delete(k)));
    }
  } catch (e) { /* auch bei Fehler trotzdem neu laden */ }
  window.location.reload();
}

const updateBtnEl = document.getElementById('updateBtn');
if (updateBtnEl) updateBtnEl.addEventListener('click', forceAppUpdate);

// ---------- Kundenstamm (lokal + gemeinsam über Firebase) ----------
// Jeder erfasste Kunde landet im Kundenstamm (mit Adresse, sobald sie bekannt ist).
// Der Stamm liegt lokal (state.customers → auch offline nutzbar) und – nach Anmeldung –
// zusätzlich in Firestore (Sammlung "kundenstamm", gemeinsam für alle Kollegen und die Aufmaß-App).

function custKey(name) { return (name || '').trim().toLowerCase(); }

// Zu welchem Kunden (Schlüssel) gehört der Inhalt des Adressfelds gerade?
let addrForKey = null;
let suggestItems = [];

const cloud = {
  ready: false, auth: null, db: null, user: null,
  unsubCust: null, remote: {}, syncedOnce: false, permissionDenied: false, permToastShown: false,
  aufmass: [], aufmassLoadedAt: 0, aufmassLoading: false, aufmassError: null
};
const AUFMASS_CACHE_KEY = 'stundenzettel_aufmassnr_v1';

// ---- v38: Stunden zu Aufmaßnummern für die Aufmaßsoftware bereitstellen ----
// Pro Aufmaßnummer ein Dokument users/{uid}/sz_aufmass_stunden/{nr} mit allen Einträgen,
// bei denen diese Nummer ausgewählt ist. Die Aufmaßsoftware liest es beim Senden.
const AUFMASS_PUB_KEY = 'stundenzettel_aufmass_pub_v1';
let aufmassPubTimer = null;
let aufmassPubRunning = false;

function normAufmassNr(nr) { return String(nr || '').trim().toUpperCase(); }

function collectAufmassStunden() {
  const map = {};
  [...state.entries, ...state.archive.flatMap(b => b.entries)].forEach(e => {
    if (!e || isVacation(e) || e.aufmass !== 'ja') return;
    const nr = normAufmassNr(e.aufmassNr);
    if (!nr) return;
    (map[nr] = map[nr] || []).push({
      id: e.id || '',
      datum: e.date,
      stunden: Math.round(minutesToHoursDecimal(computeNetMinutes(e)) * 100) / 100,
      zeit: entryTimeLabel(e),
      taetigkeit: e.desc || '',
      kunde: e.customer || ''
    });
  });
  Object.values(map).forEach(l => l.sort((a, b) => a.datum.localeCompare(b.datum)));
  return map;
}

function scheduleAufmassStundenSync() {
  clearTimeout(aufmassPubTimer);
  aufmassPubTimer = setTimeout(syncAufmassStunden, 1500);
}

async function syncAufmassStunden() {
  if (IS_TEST) return; // v42
  if (!cloud.user || !cloud.db || aufmassPubRunning) return;
  aufmassPubRunning = true;
  try {
    const uidNow = cloud.user.uid;
    let pub = {};
    try { pub = JSON.parse(LS.getItem(AUFMASS_PUB_KEY) || '{}'); } catch (e) { pub = {}; }
    if (pub.uid !== uidNow) pub = { uid: uidNow, hashes: {} };
    const map = collectAufmassStunden();
    const mitarbeiter = (state.employeeName || '').trim();
    const nrs = new Set([...Object.keys(map), ...Object.keys(pub.hashes)]);
    const coll = cloud.db.collection('users').doc(uidNow).collection('sz_aufmass_stunden');
    for (const nr of nrs) {
      const eintraege = map[nr] || [];
      const hash = JSON.stringify([mitarbeiter, eintraege]);
      if (pub.hashes[nr] === hash) continue;
      if (!eintraege.length && pub.hashes[nr] === undefined) continue;
      await coll.doc(encodeURIComponent(nr)).set({ nr, mitarbeiter, eintraege, del: !eintraege.length, t: Date.now() });
      if (eintraege.length) pub.hashes[nr] = hash; else delete pub.hashes[nr];
      try { LS.setItem(AUFMASS_PUB_KEY, JSON.stringify(pub)); } catch (e) { /* ignore */ }
    }
  } catch (err) {
    console.warn('Aufmaß-Stunden konnten nicht übertragen werden', err);
  } finally {
    aufmassPubRunning = false;
  }
}

// Legt einen Kunden an bzw. ergänzt seine Adresse. Eine vorhandene Adresse wird nie durch
// eine leere überschrieben. Gibt true zurück, wenn sich etwas geändert hat.
function upsertCustomer(name, address, extra) {
  name = (name || '').trim();
  if (!name) return false;
  address = (address || '').trim();
  const key = custKey(name);
  const cur = state.customers[key];
  let changed = false;
  if (!cur) {
    state.customers[key] = { name, address, t: Date.now() };
    if (extra && extra.person) state.customers[key].person = extra.person; // v42
    if (extra && extra.adr && address) state.customers[key].adr = extra.adr;
    if (state.customerDeleted) delete state.customerDeleted[key];
    changed = true;
  } else if (address && address !== cur.address) {
    cur.address = address;
    if (extra && extra.adr) cur.adr = extra.adr; else delete cur.adr; // v42
    delete cur.addrCleared;
    cur.t = Date.now();
    changed = true;
  }
  if (changed) {
    saveState();
    refreshCustomerList();
    cloudPushCustomer(key);
  }
  return changed;
}

function markCustomerDeleted(key, t) {
  if (!state.customerDeleted) state.customerDeleted = {};
  state.customerDeleted[key] = Math.max(state.customerDeleted[key] || 0, t || Date.now());
}

function deleteCustomer(key) {
  delete state.customers[key];
  markCustomerDeleted(key);
  saveState();
  refreshCustomerList();
  cloudPushCustomer(key, true);
}

function customerMatches(q) {
  const ql = q.trim().toLowerCase();
  if (!ql) return [];
  const starts = [], contains = [];
  Object.values(state.customers).forEach(c => {
    const n = (c.name || '').toLowerCase();
    if (n.startsWith(ql)) starts.push(c);
    else if (n.includes(ql) || (c.address || '').toLowerCase().includes(ql)) contains.push(c);
  });
  const byName = (a, b) => a.name.localeCompare(b.name, 'de');
  return starts.sort(byName).concat(contains.sort(byName)).slice(0, 8);
}

// ---- v42: Kunden-Kachel ----
// Ablauf: Kunde suchen → vorhandenen wählen (Kachel klappt zu, nur Name + Adresse sichtbar)
// oder „als neuen Kunden anlegen“ → Pflicht: Nachname + Vorname bzw. Firmenbezeichnung,
// Adresse in festen Feldern (Straße, Nr., PLZ, Ort, Telefon). Hat ein gewählter Kunde noch
// keine Adresse, öffnen sich die Adressfelder. Im Kundenstamm bleiben „name“ und „address“
// (Text) wie bisher – dadurch funktionieren PDF, Aufmaß-App und ältere App-Versionen unverändert.
// Zusätzlich gespeichert: person { art, nachname, vorname, firma } und adr { strasse, hausnr, plz, ort, tel }.

let custMode = 'search'; // 'search' | 'new' | 'edit' | 'done'  (v42b: 'edit' = Name + Adresse eines vorhandenen Kunden)
let cfKind = 'privat';
const CF_FIELDS = { nachname: 'c-nachname', vorname: 'c-vorname', firma: 'c-firma', strasse: 'c-strasse', hausnr: 'c-nr', plz: 'c-plz', ort: 'c-ort', tel: 'c-tel' };

function composeCustName(p) {
  if (!p) return '';
  if (p.art === 'firma') return (p.firma || '').trim();
  return [(p.nachname || '').trim(), (p.vorname || '').trim()].filter(Boolean).join(', ');
}
function composeAddress(a) {
  if (!a) return '';
  const t = (x) => (x || '').trim();
  const l1 = [t(a.strasse), t(a.hausnr)].filter(Boolean).join(' ');
  const l2 = [t(a.plz), t(a.ort)].filter(Boolean).join(' ');
  let s = [l1, l2].filter(Boolean).join(', ');
  if (t(a.tel)) s += (s ? ', ' : '') + 'Tel. ' + t(a.tel);
  return s;
}
// Alte Freitext-Adressen („Hauptstraße 1, 49832 Freren, Tel. …“) in Felder zerlegen (bestmöglich)
function parseAddress(str) {
  const out = { strasse: '', hausnr: '', plz: '', ort: '', tel: '' };
  let s = (str || '').trim();
  if (!s) return out;
  const tm = s.match(/,?\s*(?:Tel\.?|Telefon|Mobil|Handy)\s*[:.]?\s*(.*)$/i);
  if (tm) { out.tel = tm[1].trim(); s = s.slice(0, tm.index).trim(); }
  const pm = s.match(/(?:^|,\s*|\s)(\d{5})\s+([^,]+?)\s*$/);
  if (pm) {
    out.plz = pm[1]; out.ort = pm[2].trim();
    s = s.slice(0, pm.index).replace(/,\s*$/, '').trim();
  } else {
    const parts = s.split(',').map(x => x.trim()).filter(Boolean);
    if (parts.length >= 2) { out.ort = parts.pop(); s = parts.join(', '); }
    else if (parts.length === 1 && !/\d/.test(parts[0])) { out.ort = parts[0]; s = ''; }
  }
  const sm = s.match(/^(.*?)\s+(\d+\s*[a-zA-Z]?(?:\s*[-/]\s*\d+\s*[a-zA-Z]?)?)$/);
  if (sm) { out.strasse = sm[1].trim(); out.hausnr = sm[2].replace(/\s+/g, ''); }
  else out.strasse = s;
  return out;
}
function custAdr(c) {
  if (c && c.adr && composeAddress(c.adr) === (c.address || '')) return { ...parseAddress(''), ...c.adr };
  return parseAddress(c && c.address);
}
// Eingetippten Suchtext als Vorbelegung für einen neuen Kunden deuten
function guessPerson(text) {
  const t = (text || '').trim();
  const empty = { art: 'privat', nachname: '', vorname: '', firma: '' };
  if (!t) return empty;
  if (/\b(gmbh|mbh|kg|ag|ug|ohg|gbr|e\.?\s?k\.?|e\.?\s?v\.?|firma|elektro|bau\w*|landwirtschaft|hof|gemeinde|stadt|schule|kirche|praxis|autohaus|tischlerei|bäckerei|metzgerei|zimmerei|sanitär|heizung|gaststätte|hotel|kindergarten|kita)\b/i.test(t)) {
    return { ...empty, art: 'firma', firma: t };
  }
  if (t.includes(',')) { const [n, ...v] = t.split(','); return { ...empty, nachname: n.trim(), vorname: v.join(',').trim() }; }
  return { ...empty, nachname: t };
}

function setCfKind(k) {
  cfKind = k === 'firma' ? 'firma' : 'privat';
  document.querySelectorAll('#cfKind button').forEach(b => b.classList.toggle('active', b.dataset.kind === cfKind));
  $('cfPrivat').style.display = cfKind === 'privat' ? '' : 'none';
  $('cfFirma').style.display = cfKind === 'firma' ? 'block' : 'none';
}
function fillCustForm(person, adr) {
  person = person || {}; adr = adr || {};
  setCfKind(person.art);
  $('c-nachname').value = person.nachname || '';
  $('c-vorname').value = person.vorname || '';
  $('c-firma').value = person.firma || '';
  $('c-strasse').value = adr.strasse || '';
  $('c-nr').value = adr.hausnr || '';
  $('c-plz').value = adr.plz || '';
  $('c-ort').value = adr.ort || '';
  $('c-tel').value = adr.tel || '';
  Object.values(CF_FIELDS).forEach(id => $(id).classList.remove('field-err'));
}
function clearCustForm() { fillCustForm({ art: 'privat' }, {}); }
function readCustForm() {
  const v = (id) => $(id).value.trim();
  return {
    person: { art: cfKind, nachname: cfKind === 'privat' ? v('c-nachname') : '', vorname: cfKind === 'privat' ? v('c-vorname') : '', firma: cfKind === 'firma' ? v('c-firma') : '' },
    adr: { strasse: v('c-strasse'), hausnr: v('c-nr'), plz: v('c-plz'), ort: v('c-ort'), tel: v('c-tel') }
  };
}

function custFormOpen() { return custMode === 'new' || custMode === 'edit'; }
function setCustMode(mode) {
  if (mode === 'addr') mode = 'edit';
  custMode = mode;
  const tile = $('tileCust');
  const done = mode === 'done';
  const form = custFormOpen();
  const noAddr = !$('f-customer-address').value.trim();
  $('custSummary').style.display = done ? 'block' : 'none';
  $('custForm').style.display = form ? 'block' : 'none';
  $('cfAddrTitle').style.display = '';
  $('cfTitle').textContent = mode === 'new' ? 'Neuer Kunde' : (noAddr ? 'Adresse fehlt noch – bitte ergänzen' : 'Kunde bearbeiten');
  $('cfApply').textContent = mode === 'new' ? 'Kunde anlegen' : 'Speichern';
  $('cfNameHint').style.display = mode === 'edit' && !isAdmin() ? 'block' : 'none';
  tile.classList.toggle('collapsed', done);
  tile.classList.toggle('done', done);
  const st = $('custState');
  st.className = 'tile-state' + (done ? ' ok' : '');
  st.textContent = done ? '✓ ausgewählt' : '';
  if (done) { tile.classList.remove('missing'); renderCustSummary(); }
  renderSiteRow();
  updateSaveCheck();
}
function renderCustSummary() {
  const a = $('f-customer-address').value.trim();
  $('csAddr').textContent = a || 'Keine Adresse hinterlegt – antippen zum Ergänzen';
  $('csAddr').classList.toggle('miss', !a);
}

// Wird u. a. nach jedem Abgleich des Kundenstamms aufgerufen
function updateAddressLabel() {
  if (custMode !== 'done') return;
  const name = $('f-customer').value.trim();
  const c = name ? state.customers[custKey(name)] : null;
  if (c && c.address && !$('f-customer-address').value.trim()) $('f-customer-address').value = c.address;
  renderCustSummary();
}

function personFor(c) {
  if (c && c.person && composeCustName(c.person) === c.name) return c.person;
  return guessPerson(c ? c.name : '');
}
// Vorhandenen Kunden bearbeiten (Name + Adresse); fehlt die Adresse, startet der Cursor dort
function openEditForm(c, focus) {
  fillCustForm(personFor(c), custAdr(c));
  setCustMode('edit');
  if (focus) setTimeout(() => $(c && c.address ? 'c-nachname' : 'c-strasse').focus(), 50);
}
function openAddrForm(c, focus) { openEditForm(c, focus); }
function openNewForm(text) {
  fillCustForm(guessPerson(text), {});
  $('f-customer-address').value = '';
  addrForKey = null;
  setCustMode('new');
  hideSuggest();
  const p = guessPerson(text);
  setTimeout(() => $(p.art === 'firma' ? 'c-strasse' : (p.nachname ? 'c-vorname' : 'c-nachname')).focus(), 50);
}

// Übernimmt das offene Formular (neuer Kunde bzw. Adresse). false = Pflichtangaben fehlen.
async function applyCustForm() {
  Object.values(CF_FIELDS).forEach(id => $(id).classList.remove('field-err'));
  const { person, adr } = readCustForm();
  const errs = [];
  if (custMode === 'new') {
    if (person.art === 'firma') { if (!person.firma) errs.push('c-firma'); }
    else if (!person.nachname) errs.push('c-nachname'); // v42c: Vorname freiwillig (nicht immer bekannt)
  } else if (custMode === 'edit') {
    // Bestandskunden: Vorname optional (ältere Einträge haben oft nur den Nachnamen)
    if (person.art === 'firma' ? !person.firma : !person.nachname) errs.push(person.art === 'firma' ? 'c-firma' : 'c-nachname');
  }
  if (adr.plz && !/^\d{5}$/.test(adr.plz)) errs.push('c-plz');
  if (errs.length) {
    errs.forEach(id => $(id).classList.add('field-err'));
    showToast(errs.includes('c-plz') && errs.length === 1 ? 'Die PLZ muss 5 Ziffern haben.'
      : (person.art === 'firma' ? 'Bitte die Firmenbezeichnung eintragen.' : 'Bitte den Nachnamen eintragen.'));
    $(errs[0]).focus();
    return false;
  }
  const address = composeAddress(adr);
  if (custMode === 'new') {
    const name = composeCustName(person);
    const key = custKey(name);
    const exists = !!state.customers[key];
    if (exists) upsertCustomer(name, address, { adr });
    else upsertCustomer(name, address, { person, adr });
    const c = state.customers[key];
    $('f-customer').value = c ? c.name : name;
    $('f-customer-address').value = (c && c.address) || address;
    addrForKey = key;
    selectedSite = null;
    setCustMode('done');
    showToast(exists ? `„${name}“ gab es schon im Kundenstamm – ausgewählt.` : `„${name}“ angelegt${cloud.user && !IS_TEST ? ' – für alle Kollegen sichtbar' : ''}.`);
  } else if (custMode === 'edit') {
    const oldName = $('f-customer').value.trim();
    const oldKey = custKey(oldName);
    const newName = composeCustName(person);
    const newKey = custKey(newName);
    if (!state.customers[oldKey]) upsertCustomer(oldName, $('f-customer-address').value);
    // v42e: Namen ändern / zusammenführen nur als Administrator (wie im Kundenstamm); Adresse dürfen alle
    if (newName !== oldName && !isAdmin()) {
      if (!(await requireAdmin())) {
        showToast('Name nicht geändert – das darf nur der Administrator. Die Adresse kannst du ohne Passwort ändern.', 5000);
        return false;
      }
    }
    if (newKey !== oldKey && state.customers[newKey] &&
        !confirm(`„${state.customers[newKey].name}“ gibt es schon im Kundenstamm.\nBeide Kunden zusammenführen?`)) return false;
    const c0 = state.customers[oldKey];
    const changedName = newName !== oldName;
    const changedAddr = !!address && address !== (c0.address || '');
    if (changedName) renameCustomer(oldKey, newName, address); // passt auch offene Einträge an
    else if (changedAddr) upsertCustomer(oldName, address, { adr });
    const c = state.customers[newKey];
    if (c) {
      if (composeCustName(person) === c.name) c.person = person;
      if (address && c.address === address) c.adr = adr;
      saveState(); cloudPushCustomer(newKey);
    }
    $('f-customer').value = c ? c.name : newName;
    $('f-customer-address').value = (c && c.address) || address;
    addrForKey = newKey;
    if (selectedSite && selectedSite.key !== newKey) selectedSite = null;
    setCustMode('done');
    if (changedName || changedAddr) showToast('Kunde im Kundenstamm geändert.');
  }
  if (aufmass === 'ja') refreshAufmassPicker('f', $('f-customer').value);
  scheduleDraftSave();
  return true;
}

function hideSuggest() {
  const box = $('customerSuggest');
  if (box) { box.classList.remove('show'); box.innerHTML = ''; }
  suggestItems = [];
}

function renderSuggest() {
  const box = $('customerSuggest');
  const q = $('f-customer').value.trim();
  if (!q || custMode !== 'search') { hideSuggest(); return; }
  const matches = customerMatches(q);
  const exact = state.customers[custKey(q)];
  const items = withSiteSuggestions(q, matches);
  suggestItems = items;
  let html = items.map((it, i) => suggestItemHtml(it, i)).join('');
  if (!exact) html += `<div class="suggest-item s-new" data-new="1"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg>„${escapeHtml(q)}“ als neuen Kunden anlegen</div>`;
  box.innerHTML = html;
  box.classList.add('show');
}

// quiet = ohne Adress-Abfrage zuklappen (z. B. beim Speichern oder Umbenennen)
function pickCustomer(c, quiet) {
  if (!c) return;
  $('f-customer').value = c.name;
  $('f-customer-address').value = c.address || '';
  addrForKey = custKey(c.name);
  hideSuggest();
  if (!selectedSite || selectedSite.key !== custKey(c.name)) selectedSite = null;
  if (c.address || quiet) setCustMode('done');
  else openAddrForm(c, true);
  if (aufmass === 'ja') refreshAufmassPicker('f', c.name);
}

function onCustomerInput() {
  nearToken++; clearTimeout(nearHideTimer); // v42b: laufende Standortsuche abbrechen
  const name = $('f-customer').value.trim();
  $('f-customer-address').value = '';
  addrForKey = null;
  if (selectedSite && selectedSite.key !== custKey(name)) selectedSite = null;
  if (custMode !== 'search') setCustMode('search'); else updateSaveCheck();
  $('tileCust').classList.remove('missing');
  renderSuggest();
  if (aufmass === 'ja') refreshAufmassPicker('f', name);
}

function initCustomerField() {
  const inp = $('f-customer');
  inp.addEventListener('input', onCustomerInput);
  inp.addEventListener('focus', renderSuggest);
  inp.addEventListener('blur', () => setTimeout(() => {
    if (document.activeElement === inp) return;
    hideSuggest();
    // Name exakt wie im Kundenstamm eingetippt, aber nicht angetippt → trotzdem übernehmen
    const known = custMode === 'search' && inp.value.trim() ? state.customers[custKey(inp.value)] : null;
    if (known) pickCustomer(known);
  }, 250));
  const box = $('customerSuggest');
  box.addEventListener('mousedown', (e) => e.preventDefault()); // Fokus im Feld lassen
  box.addEventListener('click', (e) => {
    const it = e.target.closest('.suggest-item');
    if (!it) return;
    if (it.dataset.new) openNewForm(inp.value);
    else pickSuggestion(suggestItems[parseInt(it.dataset.i, 10)]);
  });
  $('cfKind').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-kind]');
    if (!b || b.dataset.kind === cfKind) return;
    // Eingetipptes mitnehmen: Privat „Nachname, Vorname“ ↔ Firma
    if (b.dataset.kind === 'firma' && !$('c-firma').value.trim()) $('c-firma').value = composeCustName({ art: 'privat', nachname: $('c-nachname').value, vorname: $('c-vorname').value }).replace(', ', ' ');
    if (b.dataset.kind === 'privat' && !$('c-nachname').value.trim()) $('c-nachname').value = $('c-firma').value.trim();
    setCfKind(b.dataset.kind);
    scheduleDraftSave();
  });
  Object.values(CF_FIELDS).forEach(id => $(id).addEventListener('input', () => $(id).classList.remove('field-err')));
  $('cfApply').addEventListener('click', applyCustForm);
  $('cfCancel').addEventListener('click', () => {
    if (custMode === 'edit') { setCustMode('done'); return; }
    clearCustForm();
    setCustMode('search');
    inp.focus();
  });
  $('custEditBtn').addEventListener('click', () => {
    const name = $('f-customer').value.trim();
    openEditForm(state.customers[custKey(name)] || { name, address: $('f-customer-address').value }, true);
  });
}

// ---- v42: Pflichtangaben sichtbar machen ----
function updateDescState() {
  const filled = !!$('f-desc').value.trim();
  $('tileDesc').classList.toggle('done', filled);
  if (filled) $('tileDesc').classList.remove('missing');
  const st = $('descState');
  st.className = 'tile-state ' + (filled ? 'ok' : 'req');
  st.textContent = filled ? '✓ eingetragen' : 'Pflichtfeld';
  updateSaveCheck();
}
function updateSaveCheck() {
  const el = $('saveCheck');
  if (!el) return;
  const open = [];
  if (custMode !== 'done') open.push('Kunde');
  if (!$('f-desc').value.trim()) open.push('Arbeitsbeschreibung');
  el.innerHTML = open.length ? `Noch offen: <span class="miss">${open.join(' · ')}</span>` : '';
}
function flagMissing(tileIds, msg) {
  tileIds.forEach(id => {
    const t = $(id);
    t.classList.add('missing');
    t.classList.remove('shake'); void t.offsetWidth; t.classList.add('shake');
  });
  const first = $(tileIds[0]);
  first.scrollIntoView({ behavior: 'smooth', block: 'center' });
  if (tileIds[0] === 'tileDesc') setTimeout(() => $('f-desc').focus({ preventScroll: true }), 350);
  showToast(msg, 4000);
}
function initTiles() {
  $('f-desc').addEventListener('input', updateDescState);
  setCustMode(custMode);
  updateDescState();
}

// ----- Kundenstamm-Ansicht -----

function renderCustomerStamm() {
  const wrap = $('stammList');
  if (!wrap) return;
  const q = (($('stammSearch') || {}).value || '').trim().toLowerCase();
  const all = Object.entries(state.customers).map(([key, c]) => ({ key, ...c }))
    .sort((a, b) => a.name.localeCompare(b.name, 'de'));
  $('stammCountBadge').textContent = all.length;
  const list = q ? all.filter(c => c.name.toLowerCase().includes(q) || (c.address || '').toLowerCase().includes(q)) : all;
  wrap.innerHTML = '';
  if (!list.length) {
    wrap.innerHTML = `<div class="empty-state">${all.length ? 'Kein Kunde gefunden.' : 'Noch keine Kunden im Stamm.'}</div>`;
    return;
  }
  list.slice(0, 40).forEach(c => {
    const item = document.createElement('div');
    item.className = 'entry-item';
    item.innerHTML = `
      <div class="info">
        <div class="customer">${escapeHtml(c.name)}</div>
        <div class="desc">${c.address ? escapeHtml(c.address) : '<span style="color:var(--red)">Adresse fehlt</span>'}</div>
      </div>
      <div class="actions"><button class="icon-btn edit" title="Name/Adresse bearbeiten" aria-label="Name/Adresse bearbeiten"><svg class="ic" aria-hidden="true"><use href="#i-edit"/></svg></button></div>`;
    item.querySelector('.edit').addEventListener('click', () => openCustomerModal(c.key));
    wrap.appendChild(item);
  });
  if (list.length > 40) {
    const more = document.createElement('div');
    more.className = 'hint';
    more.textContent = `… und ${list.length - 40} weitere – Suche eingrenzen.`;
    wrap.appendChild(more);
  }
}

function refreshCustomerList() {
  renderCustomerStamm();
}

// Kunde umbenennen (z. B. Tippfehler). Ändert sich nur die Groß-/Kleinschreibung, bleibt der
// Schlüssel gleich. Sonst: neuer Eintrag unter neuem Schlüssel, alter wird (für alle) gelöscht.
// Gibt es den neuen Namen schon, werden beide zusammengeführt (vorhandene Adresse bleibt,
// fehlende wird ergänzt). Noch nicht exportierte Einträge werden mit umbenannt.
function renameCustomer(oldKey, newName, address) {
  const c = state.customers[oldKey];
  newName = (newName || '').trim();
  address = (address || '').trim();
  if (!c || !newName) return { ok: false };
  const newKey = custKey(newName);
  const oldName = c.name;
  if (newKey === oldKey) {
    c.name = newName;
    if (address && address !== c.address) { c.address = address; delete c.adr; } // v42
    if (c.person && composeCustName(c.person) !== newName) delete c.person;
    c.t = Date.now();
  } else {
    const target = state.customers[newKey];
    if (target) {
      if (!target.address && (address || c.address)) target.address = address || c.address;
      if (Array.isArray(c.sites) && c.sites.length) target.sites = [...(target.sites || []), ...c.sites.filter(x => !(target.sites || []).some(y => y.id === x.id))];
      target.t = Date.now();
    } else {
      state.customers[newKey] = { name: newName, address: address || c.address || '', t: Date.now(), ...(Array.isArray(c.sites) && c.sites.length ? { sites: c.sites } : {}) };
    }
    if (state.customerDeleted) delete state.customerDeleted[newKey];
    delete state.customers[oldKey];
    markCustomerDeleted(oldKey);
  }
  let moved = 0;
  state.entries.forEach(e => {
    if (!isVacation(e) && custKey(e.customer) === oldKey) {
      e.customer = state.customers[newKey].name;
      if (!e.address && state.customers[newKey].address) e.address = state.customers[newKey].address;
      moved++;
    }
  });
  saveState();
  refreshCustomerList();
  renderEntries();
  cloudPushCustomer(newKey);
  if (newKey !== oldKey) cloudPushCustomer(oldKey, true);
  if ($('f-customer') && custKey($('f-customer').value) === oldKey) {
    pickCustomer(state.customers[newKey], true); // v42
  }
  return { ok: true, moved, oldName, merged: newKey !== oldKey && !!state.customers[newKey] };
}

function openCustomerModal(key) {
  const c = state.customers[key];
  if (!c) return;
  const modal = $('editModal');
  modal.innerHTML = `
    <h3>Kunde im Kundenstamm</h3>
    <label>Name</label>
    <input type="text" id="mc-name" value="${escapeHtml(c.name)}" autocomplete="off">
    <label>Adresse (Straße/Ort, Telefon)</label>
    <textarea id="mc-address" rows="3">${escapeHtml(c.address || '')}</textarea>
    <button type="button" class="loc-btn" data-loc-target="mc-address"><svg class="ic" aria-hidden="true"><use href="#i-pin"/></svg>Adresse aus Standort</button>
    ${c.address ? `<button type="button" class="admin-clear-btn" id="mc-addr-clear"><svg class="ic" aria-hidden="true"><use href="#i-lock"/></svg>Adresse leeren (Administrator)</button>` : ''}
    <label>Baustellen</label>
    <div id="mc-sites"></div>
    <button type="button" class="qbtn site-add" id="mc-site-add"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg>Baustelle</button>
    <div class="hint">Änderungen gelten${cloud.user ? ' für alle Kollegen' : ''}. Bei einem neuen Namen werden auch noch nicht exportierte Einträge dieses Kunden umbenannt; bereits exportierte bleiben unverändert.</div>
    <div class="btn-block-row" style="margin-top:16px;">
      <button class="btn btn-secondary" id="mc-cancel">Abbrechen</button>
      <button class="btn btn-primary" id="mc-save">Speichern</button>
    </div>
    <button class="btn btn-danger" id="mc-del">Kunde löschen</button>`;
  modal.querySelector('#mc-cancel').addEventListener('click', closeEditModal);
  const clr = modal.querySelector('#mc-addr-clear');
  if (clr) clr.addEventListener('click', async () => {
    if (!(await requireAdmin())) return;
    modal.querySelector('#mc-address').value = '';
    clr.outerHTML = '<div class="hint" style="color:var(--orange-ink)">Adresse wird beim Speichern für alle geleert.</div>';
  });
  const siteWork = (Array.isArray(c.sites) ? c.sites : []).map(x => ({ ...x }));
  const renderSiteEditor = () => {
    const host = modal.querySelector('#mc-sites');
    host.innerHTML = siteWork.length ? '' : '<div class="hint" style="margin-top:0;">Noch keine Baustellen.</div>';
    siteWork.forEach((st, i) => {
      const d = document.createElement('div');
      d.className = 'site-edit' + (st.done ? ' done' : '');
      d.innerHTML = `
        <input type="text" class="mcs-name" placeholder="Bezeichnung, z. B. Neubau" value="${escapeHtml(st.name || '')}">
        <textarea class="mcs-addr" id="mcs-addr-${i}" rows="2" placeholder="Adresse der Baustelle">${escapeHtml(st.address || '')}</textarea>
        <button type="button" class="loc-btn" data-loc-target="mcs-addr-${i}"><svg class="ic" aria-hidden="true"><use href="#i-pin"/></svg>Adresse aus Standort</button>
        <div class="site-edit-row">
          <label class="chk"><input type="checkbox" class="mcs-done" ${st.done ? 'checked' : ''}> erledigt</label>
          <button type="button" class="link-btn mcs-del" style="color:var(--red); padding:0;">Löschen</button>
        </div>`;
      d.querySelector('.mcs-name').addEventListener('input', ev => { st.name = ev.target.value; });
      d.querySelector('.mcs-addr').addEventListener('input', ev => { st.address = ev.target.value; });
      d.querySelector('.mcs-done').addEventListener('change', ev => { st.done = ev.target.checked; d.classList.toggle('done', st.done); });
      d.querySelector('.mcs-del').addEventListener('click', () => {
        if (!confirm(`Baustelle „${st.name || 'ohne Namen'}“ löschen? Bereits erfasste Einträge behalten ihre Angabe.`)) return;
        siteWork.splice(i, 1); renderSiteEditor();
      });
      host.appendChild(d);
    });
  };
  renderSiteEditor();
  modal.querySelector('#mc-site-add').addEventListener('click', () => {
    siteWork.push({ id: uid(), name: '', address: '', done: false, t: Date.now() });
    renderSiteEditor();
    const names = modal.querySelectorAll('.mcs-name'); if (names.length) names[names.length - 1].focus();
  });
  modal.querySelector('#mc-save').addEventListener('click', () => {
    const newName = modal.querySelector('#mc-name').value.trim();
    const a = modal.querySelector('#mc-address').value.trim();
    if (!newName) { showToast('Bitte einen Namen eintragen.'); return; }
    if (!a && c.address) {
      if (!isAdmin()) { showToast('Adresse darf nicht leer sein. Leeren kann nur der Administrator.', 4000); return; }
      c.address = '';
      c.addrCleared = Date.now();
      c.t = Date.now();
      saveState();
      cloudPushCustomer(key);
      refreshCustomerList();
    }
    const cleaned = siteWork.map(x => ({ ...x, name: (x.name || '').trim(), address: (x.address || '').trim() })).filter(x => x.name);
    if (JSON.stringify(cleaned) !== JSON.stringify(c.sites || [])) {
      c.sites = cleaned.map(x => ({ ...x, t: Date.now() }));
      c.t = Date.now();
      saveState();
      cloudPushCustomer(key);
    }
    if (newName === c.name) {
      if (a) upsertCustomer(c.name, a);
      closeEditModal();
      showToast('Kundenstamm aktualisiert.');
      return;
    }
    const newKey = custKey(newName);
    const existing = newKey !== key ? state.customers[newKey] : null;
    if (existing && !confirm(`„${existing.name}“ gibt es schon im Kundenstamm. „${c.name}“ damit zusammenführen?${existing.address ? '' : ' Die Adresse wird übernommen.'}`)) return;
    const res = renameCustomer(key, newName, a);
    closeEditModal();
    showToast(`${existing ? 'Zusammengeführt' : 'Umbenannt'}: „${res.oldName}“ → „${state.customers[newKey].name}“${res.moved ? ` (${res.moved === 1 ? '1 offener Eintrag' : res.moved + ' offene Einträge'} angepasst)` : ''}.`);
  });
  modal.querySelector('#mc-del').addEventListener('click', () => {
    if (!confirm(`„${c.name}“ aus dem Kundenstamm löschen?${cloud.user ? ' Das gilt für alle Kollegen.' : ''}`)) return;
    deleteCustomer(key);
    closeEditModal();
    showToast('Kunde gelöscht.');
  });
  $('editModalBackdrop').classList.add('show');
}

// ---------- Aufmaßnummer (Auswahl aus der Aufmaßsoftware) ----------

function aufmassBadge(e) {
  if (e.aufmass !== 'ja') return '';
  if (!String(e.aufmassNr || '').trim() && !isVacation(e)) return '<span class="badge badge-warn">Aufmaß – Nr. fehlt</span>';
  return `<span class="badge">Aufmaß${e.aufmassNr ? ' ' + escapeHtml(e.aufmassNr) : ''}</span>`;
}

function aufmassPickerHtml(p) {
  return `<div id="${p}-nrBox" style="display:none;">
    <label for="${p}-nrSel" style="display:flex; justify-content:space-between; align-items:center;">
      <span>Aufmaßnummer</span>
      <button type="button" class="icon-btn" id="${p}-nrReload" title="Liste aktualisieren" aria-label="Liste aktualisieren" style="padding:0 4px; color:var(--orange-ink);"><svg class="ic" aria-hidden="true"><use href="#i-refresh"/></svg></button>
    </label>
    <select id="${p}-nrSel"></select>
    <input type="text" id="${p}-nrFree" placeholder="Nummer eintippen, z. B. SB-26-003" autocomplete="off" autocapitalize="characters" style="display:none; margin-top:8px;">
    <div class="hint" id="${p}-nrHint"></div>
  </div>`;
}

function getAufmassNr(p) {
  const sel = $(p + '-nrSel');
  if (!sel) return '';
  if (sel.value === '__free__') return (($(p + '-nrFree') || {}).value || '').trim();
  return sel.value || '';
}

function setAufmassNr(p, nr) {
  const sel = $(p + '-nrSel');
  if (!sel) return;
  const free = $(p + '-nrFree');
  nr = (nr || '').trim();
  if (!nr) {
    sel.value = (cloud.aufmass.length ? '' : '__free__');
    free.value = '';
  } else if ([...sel.options].some(o => o.value === nr)) {
    sel.value = nr;
    free.value = '';
  } else {
    sel.value = '__free__';
    free.value = nr;
  }
  free.style.display = sel.value === '__free__' ? 'block' : 'none';
}

function bindAufmassPicker(p) {
  const sel = $(p + '-nrSel');
  sel.addEventListener('change', () => {
    const free = $(p + '-nrFree');
    free.style.display = sel.value === '__free__' ? 'block' : 'none';
    if (sel.value === '__free__') free.focus();
  });
  $(p + '-nrReload').addEventListener('click', async () => {
    if (!cloud.user) { showToast('Bitte zuerst anmelden (Wolken-Symbol oben).'); return; }
    await loadAufmassNummern(true);
    showToast(cloud.aufmassError ? 'Aufmaßnummern konnten nicht geladen werden.' : `${cloud.aufmass.length} Aufmaßnummern geladen.`);
  });
}

function refreshAufmassPicker(p, customerName) {
  const sel = $(p + '-nrSel');
  if (!sel) return;
  const cur = getAufmassNr(p);
  const list = cloud.aufmass || [];
  const q = (customerName || '').trim().toLowerCase();
  const fits = (a) => q && a.kunde && (a.kunde.toLowerCase().includes(q) || q.includes(a.kunde.toLowerCase()));
  const match = list.filter(fits);
  const rest = list.filter(a => !fits(a)).slice(0, 80);
  const opt = (a) => `<option value="${escapeHtml(a.nummer)}">${escapeHtml(a.nummer)} · ${escapeHtml(a.kunde || '—')}${a.datum ? ' · ' + formatDateFileDE(a.datum) : ''}${a.art === 'Bauaufmaß' ? ' · Bau' : ''}</option>`;
  let html = '<option value="">– Nummer wählen –</option>';
  if (match.length) html += `<optgroup label="Passend zu „${escapeHtml(customerName.trim())}“">${match.map(opt).join('')}</optgroup>`;
  if (rest.length) html += `<optgroup label="${match.length ? 'Weitere' : 'Neueste zuerst'}">${rest.map(opt).join('')}</optgroup>`;
  html += '<option value="__free__">Andere Nummer eintippen …</option>';
  sel.innerHTML = html;
  setAufmassNr(p, cur);

  const hint = $(p + '-nrHint');
  if (!cloud.user && !list.length) hint.textContent = 'Nicht angemeldet – Nummer eintippen oder oben über das Wolken-Symbol anmelden, dann erscheint die Auswahl aus der Aufmaßsoftware.';
  else if (!cloud.user) hint.textContent = `Nicht angemeldet – ${list.length} Nummern vom letzten Abgleich.`;
  else if (cloud.aufmassError && !list.length) hint.textContent = 'Aufmaßnummern konnten nicht geladen werden (offline?) – Nummer bitte eintippen.';
  else if (!list.length) hint.textContent = 'Keine Aufmaßnummern gefunden (in der Aufmaßsoftware zuerst eine Nummer vergeben oder ein PDF erstellen) – Nummer bitte eintippen.';
  else hint.textContent = `${list.length} Nummern aus der Aufmaßsoftware${match.length ? ` · ${match.length} passend zum Kunden` : ''}.`;
}

function refreshAllAufmassPickers() {
  if ($('f-nrSel')) refreshAufmassPicker('f', $('f-customer').value);
  if ($('m-nrSel')) refreshAufmassPicker('m', ($('m-customer') || {}).value || '');
}

function setAufmassUI(v) {
  aufmass = v;
  document.querySelectorAll('#aufmassSeg button').forEach(b => b.classList.toggle('active', b.dataset.aufmass === v));
  const box = $('f-nrBox');
  if (box) box.style.display = v === 'ja' ? 'block' : 'none';
  if (v === 'ja') {
    refreshAufmassPicker('f', $('f-customer').value);
    loadAufmassNummern(false);
  }
}

async function loadAufmassNummern(force) {
  if (!cloud.user || !cloud.db) return;
  if (!force && Date.now() - cloud.aufmassLoadedAt < 120000) return;
  if (cloud.aufmassLoading) return;
  cloud.aufmassLoading = true;
  try {
    const seen = new Set();
    const liste = [];
    for (const coll of SYNC.aufmassCollections) {
      const snap = await cloud.db.collection('users').doc(cloud.user.uid).collection(coll).get();
      snap.forEach((doc) => {
        const x = doc.data();
        if (!x || x.del || !x.d) return;
        let a;
        try { a = JSON.parse(x.d); } catch (e) { return; }
        if (!a || !a.nummer || seen.has(String(a.nummer))) return;
        seen.add(String(a.nummer));
        liste.push({
          nummer: String(a.nummer),
          kunde: (a.kunde && a.kunde.name) || '',
          baustelle: a.baustelle || '',
          datum: a.datum || (a.erstellt || '').slice(0, 10),
          art: a.typ === 'bau' ? 'Bauaufmaß' : 'Aufmaß'
        });
      });
    }
    liste.sort((x, y) => (y.datum || '').localeCompare(x.datum || '') || y.nummer.localeCompare(x.nummer));
    cloud.aufmass = liste;
    cloud.aufmassLoadedAt = Date.now();
    cloud.aufmassError = null;
    try { LS.setItem(AUFMASS_CACHE_KEY, JSON.stringify({ t: Date.now(), list: liste })); } catch (e) { /* ignore */ }
  } catch (err) {
    cloud.aufmassError = err;
  } finally {
    cloud.aufmassLoading = false;
  }
  refreshAllAufmassPickers();
  updateSyncUI();
}

function loadAufmassCache() {
  try {
    const x = JSON.parse(LS.getItem(AUFMASS_CACHE_KEY) || 'null');
    if (x && Array.isArray(x.list)) cloud.aufmass = x.list;
  } catch (e) { /* ignore */ }
}

// ---------- Cloud (Firebase): Anmeldung + gemeinsamer Kundenstamm ----------

function cloudInit() {
  loadAufmassCache();
  if (window.firebase && window.FIREBASE_CONFIG) {
    try {
      firebase.initializeApp(window.FIREBASE_CONFIG);
      cloud.auth = firebase.auth();
      cloud.db = firebase.firestore();
      try {
        const p = cloud.db.enablePersistence({ synchronizeTabs: true });
        if (p && p.catch) p.catch(() => {});
      } catch (e) { /* Offline-Cache nicht verfügbar – App läuft trotzdem */ }
      cloud.auth.onAuthStateChanged(onAuthChanged);
      cloud.ready = true;
    } catch (e) {
      console.warn('Firebase-Initialisierung fehlgeschlagen', e);
    }
  }
  initSyncUi();
  initCloudBak(); // v41
  updateSyncUI();
  window.addEventListener('online', () => { if (cloud.user) { loadAufmassNummern(false); scheduleAufmassStundenSync(); } });
}

function onAuthChanged(user) {
  cloud.user = user || null;
  if (user) {
    startCustomerSync();
    loadAufmassNummern(true);
    scheduleAufmassStundenSync(); // v38
  } else {
    stopCustomerSync();
    cloud.aufmass = [];
    cloud.aufmassLoadedAt = 0;
    try { LS.removeItem(AUFMASS_CACHE_KEY); } catch (e) { /* ignore */ }
    refreshAllAufmassPickers();
  }
  cloudBakOnAuth(user); // v41
  updateSyncUI();
}

function cloudError(err) {
  if (err && err.code === 'permission-denied') {
    cloud.permissionDenied = true;
    if (!cloud.permToastShown) {
      cloud.permToastShown = true;
      showToast('Gemeinsamer Kundenstamm noch nicht freigeschaltet – Kunden bleiben vorerst nur lokal.');
    }
    updateSyncUI();
  } else {
    console.warn('Cloud-Fehler', err);
  }
}

function customerDocRef(key) {
  return cloud.db.collection(SYNC.customersCollection).doc(encodeURIComponent(key));
}

function cloudPushCustomer(key, deleted) {
  if (IS_TEST) return; // v42: Testversion liest den Kundenstamm nur
  if (!cloud.user || !cloud.db) return;
  const by = cloud.user.email || cloud.user.uid;
  if (deleted) {
    const t = (state.customerDeleted && state.customerDeleted[key]) || Date.now();
    cloud.remote[key] = { address: '', del: true, t };
    customerDocRef(key).set({ key, del: true, t, by }, { merge: true }).catch(cloudError);
    return;
  }
  const c = state.customers[key];
  if (!c) return;
  if (!c.t) { c.t = Date.now(); saveState(); }
  const addrCleared = c.address ? 0 : (c.addrCleared || 0);
  cloud.remote[key] = { address: c.address || '', del: false, t: c.t, name: c.name, addrCleared };
  const struct = {}; // v42: strukturierte Felder (Nachname/Vorname/Firma, Straße/Nr/PLZ/Ort) zusätzlich
  if (c.person) struct.person = c.person;
  if (c.adr) struct.adr = c.adr;
  customerDocRef(key).set({ key, name: c.name, address: c.address || '', addrCleared, sites: Array.isArray(c.sites) ? c.sites : [], t: c.t, by, del: false, ...struct }, { merge: true }).catch(cloudError);
}

function startCustomerSync() {
  stopCustomerSync();
  cloud.syncedOnce = false;
  cloud.remote = {};
  cloud.unsubCust = cloud.db.collection(SYNC.customersCollection).onSnapshot((snap) => {
    cloud.permissionDenied = false;
    let changed = false;
    snap.docChanges().forEach((ch) => {
      const x = ch.doc.data() || {};
      let key = x.key;
      if (!key) { try { key = decodeURIComponent(ch.doc.id); } catch (e) { key = ch.doc.id; } }
      if (ch.type === 'removed') { delete cloud.remote[key]; return; }
      const xt = x.t || 0;
      cloud.remote[key] = { address: x.address || '', del: !!x.del, t: xt, name: x.name || '' };
      if (!state.customerDeleted) state.customerDeleted = {};
      if (x.del) {
        const loc = state.customers[key];
        if (loc && (loc.t || 0) > xt) { cloudPushCustomer(key); return; } // lokal danach neu angelegt
        if (loc) { delete state.customers[key]; changed = true; }
        if ((state.customerDeleted[key] || 0) < xt) { state.customerDeleted[key] = xt; changed = true; }
        return;
      }
      if (!x.name) return;
      // Lokal (auch ohne Anmeldung) später gelöscht/umbenannt -> Löschung hochladen statt wiederbeleben
      if ((state.customerDeleted[key] || 0) > xt) { cloudPushCustomer(key, true); return; }
      const cur = state.customers[key];
      // Lokal neuer geändert (z. B. umbenannt, als man nicht angemeldet war) -> lokalen Stand hochladen
      if (x.addrCleared) cloud.remote[key].addrCleared = x.addrCleared;
      if (cur && (cur.t || 0) > xt && (cur.name !== x.name || (cur.address || '') !== (x.address || '') || (Array.isArray(x.sites) && !sameSites(cur.sites, x.sites)) || (!Array.isArray(x.sites) && (cur.sites || []).length))) { cloudPushCustomer(key); return; }
      // Eine lokal vorhandene Adresse nicht durch eine leere aus der Cloud löschen (sie wird hochgeladen)
      // Vom Administrator geleerte Adresse (addrCleared) wird übernommen, sonst bleibt eine lokale Adresse erhalten
      const rec = { name: x.name, address: x.address || (x.addrCleared ? '' : (cur && cur.address) || ''), t: x.t || 0 };
      if (!x.address && x.addrCleared) rec.addrCleared = x.addrCleared;
      if (Array.isArray(x.sites)) rec.sites = x.sites; else if (cur && Array.isArray(cur.sites)) rec.sites = cur.sites;
      // v42: strukturierte Felder mitnehmen (nur gültig, solange sie zum Namen/zur Adresse passen)
      const person = x.person || (cur && cur.person);
      if (person && composeCustName(person) === rec.name) rec.person = person;
      const adr = x.adr || (cur && cur.adr);
      if (adr && rec.address && composeAddress(adr) === rec.address) rec.adr = adr;
      if (!cur || cur.name !== rec.name || cur.address !== rec.address || !sameSites(cur.sites, rec.sites)) { state.customers[key] = rec; changed = true; }
    });
    if (changed) { saveState(); refreshCustomerList(); updateAddressLabelSafe(); }
    if (!snap.metadata.fromCache && !cloud.syncedOnce) {
      cloud.syncedOnce = true;
      pushLocalCustomers();
    }
    updateSyncUI();
  }, cloudError);
}

function stopCustomerSync() {
  if (cloud.unsubCust) { try { cloud.unsubCust(); } catch (e) { /* ignore */ } }
  cloud.unsubCust = null;
  cloud.syncedOnce = false;
  cloud.remote = {};
}

function updateAddressLabelSafe() {
  try { updateAddressLabel(); } catch (e) { /* ignore */ }
}

// Lädt lokal vorhandene Kunden hoch, die in der Cloud fehlen (oder dort noch keine Adresse haben).
function pushLocalCustomers() {
  if (IS_TEST) return;
  if (!cloud.user || !cloud.db || !cloud.syncedOnce) return;
  const by = cloud.user.email || cloud.user.uid;
  const ops = [];
  Object.entries(state.customers).forEach(([key, c]) => {
    const r = cloud.remote[key];
    if (!r) ops.push({ key, data: { key, name: c.name, address: c.address || '', sites: Array.isArray(c.sites) ? c.sites : [], t: c.t || Date.now(), by, del: false } });
    else if (!r.del && !r.address && c.address && !(r.addrCleared && (c.t || 0) <= (r.t || 0))) ops.push({ key, data: { address: c.address, t: Date.now(), by } });
  });
  if (!ops.length) return;
  for (let i = 0; i < ops.length; i += 400) {
    const batch = cloud.db.batch();
    ops.slice(i, i + 400).forEach(o => {
      batch.set(customerDocRef(o.key), o.data, { merge: true });
      cloud.remote[o.key] = { ...(cloud.remote[o.key] || {}), address: o.data.address || (cloud.remote[o.key] || {}).address || '', del: false, t: o.data.t };
    });
    batch.commit().catch(cloudError);
  }
  showToast(`${ops.length} Kunden mit dem gemeinsamen Kundenstamm abgeglichen.`);
}

// ----- Anmelde-Oberfläche -----

function authErrorText(err) {
  switch (err && err.code) {
    case 'auth/invalid-email': return 'Ungültige E-Mail-Adresse.';
    case 'auth/user-not-found':
    case 'auth/wrong-password':
    case 'auth/invalid-credential': return 'E-Mail oder Passwort stimmt nicht.';
    case 'auth/too-many-requests': return 'Zu viele Versuche – bitte kurz warten.';
    case 'auth/network-request-failed': return 'Keine Internetverbindung.';
    case 'auth/user-disabled': return 'Dieses Konto ist gesperrt.';
    default: return 'Anmeldung fehlgeschlagen' + (err && err.code ? ' (' + err.code + ')' : '.');
  }
}

// ----- Seite "Einstellungen & Sicherung" (eigene Ansicht, per #einstellungen erreichbar) -----
let mainScrollY = 0;
function applyView() {
  const settings = location.hash === '#einstellungen';
  if (!settings) settingsPushed = false;
  if (settings && $('settingsView').style.display !== 'none') return;
  if (!settings && $('mainView').style.display !== 'none') return;
  if (settings) mainScrollY = window.scrollY;
  $('mainView').style.display = settings ? 'none' : 'block';
  $('settingsView').style.display = settings ? 'block' : 'none';
  hideSuggest();
  closeEditModal();
  window.scrollTo(0, settings ? 0 : mainScrollY);
}
let settingsPushed = false; // true = Einstellungen wurden per Button geöffnet (Verlaufseintrag vorhanden)
function openSettings() {
  if (location.hash !== '#einstellungen') { settingsPushed = true; location.hash = '#einstellungen'; }
  else applyView();
}
function closeSettings() {
  if (settingsPushed) { settingsPushed = false; history.back(); return; }
  // z. B. nach Neuladen auf der Einstellungsseite: ohne Verlauf direkt zurückschalten
  history.replaceState(null, '', location.pathname + location.search);
  applyView();
}

function initSyncUi() {
  $('syncBtn').addEventListener('click', openSettings);
  $('openSettingsBtn').addEventListener('click', openSettings);
  $('closeSettingsBtn').addEventListener('click', closeSettings);
  window.addEventListener('hashchange', applyView);
  applyView();
  $('loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!cloud.auth) { showToast('Cloud-Funktion nicht verfügbar.'); return; }
    const email = $('login-email').value.trim();
    const pw = $('login-pw').value;
    if (!email || !pw) { showToast('Bitte E-Mail und Passwort eingeben.'); return; }
    $('loginBtn').disabled = true;
    try {
      await cloud.auth.signInWithEmailAndPassword(email, pw);
      $('login-pw').value = '';
      showToast('Angemeldet.');
    } catch (err) {
      showToast(authErrorText(err));
    } finally {
      $('loginBtn').disabled = false;
    }
  });
  $('resetPwBtn').addEventListener('click', async () => {
    const email = $('login-email').value.trim();
    if (!cloud.auth || !email) { showToast('Bitte zuerst die E-Mail-Adresse eintragen.'); return; }
    try { await cloud.auth.sendPasswordResetEmail(email); showToast('E-Mail zum Zurücksetzen wurde gesendet.'); }
    catch (err) { showToast(authErrorText(err)); }
  });
  $('logoutBtn').addEventListener('click', async () => {
    if (!cloud.auth) return;
    await cloud.auth.signOut();
    showToast('Abgemeldet.');
  });
  $('stammSearch').addEventListener('input', renderCustomerStamm);
}

function updateSyncUI() {
  const on = !!cloud.user;
  $('syncDot').classList.toggle('on', on && !cloud.permissionDenied);
  $('loginForm').style.display = on || !cloud.ready ? 'none' : 'block';
  $('loggedBox').style.display = on ? 'block' : 'none';
  const lines = [];
  if (!cloud.ready) {
    lines.push('Cloud-Funktion nicht verfügbar – die App arbeitet nur lokal.');
  } else if (!on) {
    lines.push('Nicht angemeldet. Mit demselben Konto wie in der Aufmaßsoftware anmelden, um Aufmaßnummern auszuwählen und den gemeinsamen Kundenstamm zu nutzen. Bis dahin bleiben Kunden nur auf diesem Gerät und werden nach der Anmeldung automatisch abgeglichen.');
  } else {
    lines.push(`<span class="status-ok"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg>Angemeldet als ${escapeHtml(cloud.user.email || '')}</span>`);
    if (cloud.permissionDenied) lines.push('<span class="status-warn"><svg class="ic" aria-hidden="true"><use href="#i-alert"/></svg><span>Gemeinsamer Kundenstamm noch nicht freigeschaltet (Firestore-Regel fehlt) – Kunden bleiben vorerst nur auf diesem Gerät.</span></span>');
    else lines.push(`Kundenstamm: ${Object.keys(state.customers).length} Kunden${cloud.syncedOnce ? ' (abgeglichen)' : ' (wird abgeglichen …)'}`);
    if (cloud.aufmassError && !cloud.aufmass.length) lines.push('Aufmaßnummern konnten nicht geladen werden.');
    else lines.push(`Aufmaßnummern: ${cloud.aufmass.length} geladen`);
  }
  $('syncStatus').innerHTML = lines.join('<br>');
  try { renderAdminCard(); } catch (e) { /* ignore */ }
}


// ---------- Init ----------

initForm();
renderEntries();
renderArchive();
refreshCustomerList();
cloudInit();

// ---- Design v25: Schieberegler bis zum Regler orange füllen ----
(function () {
  function paint(el) {
    if (!el || el.type !== 'range') return;
    const min = parseFloat(el.min) || 0, max = parseFloat(el.max) || 100, v = parseFloat(el.value) || 0;
    el.style.setProperty('--p', (max > min ? ((v - min) / (max - min)) * 100 : 0) + '%');
  }
  try {
    const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (desc && desc.set) {
      Object.defineProperty(HTMLInputElement.prototype, 'value', {
        configurable: true, enumerable: desc.enumerable,
        get: function () { return desc.get.call(this); },
        set: function (v) { desc.set.call(this, v); if (this.type === 'range') paint(this); }
      });
    }
  } catch (e) { /* ignore */ }
  document.addEventListener('input', (ev) => paint(ev.target), true);
  const paintAll = (root) => (root.querySelectorAll ? root.querySelectorAll('input[type=range]') : []).forEach(paint);
  const start = () => {
    paintAll(document);
    try {
      new MutationObserver((muts) => muts.forEach(m => m.addedNodes.forEach(n => { if (n.nodeType === 1) { paint(n); paintAll(n); } })))
        .observe(document.body, { childList: true, subtree: true });
    } catch (e) { /* ignore */ }
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

// ---- v28: Adresse aus aktuellem Standort (OpenStreetMap) ----
// Nur auf Knopfdruck: Standort vom Gerät holen, per OpenStreetMap (Nominatim, Reserve: Photon)
// in eine Adresse umwandeln und als Vorschlag ins Adressfeld schreiben. Eine vorhandene
// Telefonangabe („Tel. …“) bleibt erhalten.
function formatOsmAddress(a) {
  if (!a) return '';
  const street = a.road || a.pedestrian || a.footway || a.path || a.farmyard || a.hamlet || a.street || '';
  const nr = a.house_number || a.housenumber || '';
  const ort = a.village || a.town || a.city || a.hamlet || a.suburb || a.municipality || a.locality || a.district || '';
  const plz = a.postcode || '';
  const line1 = [street, nr].filter(Boolean).join(' ');
  const line2 = [plz, ort].filter(Boolean).join(' ');
  return [line1, line2].filter(Boolean).join(', ');
}

function osmParts(a) { // v42: für die Felder Straße / Nr. / PLZ / Ort
  a = a || {};
  return {
    strasse: a.road || a.pedestrian || a.footway || a.path || a.farmyard || a.street || a.hamlet || '',
    hausnr: a.house_number || a.housenumber || '',
    plz: a.postcode || '',
    ort: a.village || a.town || a.city || a.hamlet || a.suburb || a.municipality || a.locality || a.district || ''
  };
}

async function reverseGeocode(lat, lon) {
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&zoom=18&addressdetails=1&accept-language=de`, { headers: { 'Accept': 'application/json' } });
    if (r.ok) {
      const j = await r.json();
      const txt = formatOsmAddress(j.address);
      if (txt) return { text: txt, exact: !!(j.address && j.address.house_number), parts: osmParts(j.address) };
    }
  } catch (e) { /* Reserve versuchen */ }
  const r2 = await fetch(`https://photon.komoot.io/reverse?lat=${lat}&lon=${lon}&lang=de&limit=1`);
  if (!r2.ok) throw new Error('geocode');
  const j2 = await r2.json();
  const pr = j2 && j2.features && j2.features[0] && j2.features[0].properties;
  const txt2 = formatOsmAddress(pr);
  if (!txt2) throw new Error('geocode');
  return { text: txt2, exact: !!(pr && pr.housenumber), parts: osmParts(pr) };
}

function getPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject({ code: 'nogeo' }); return; }
    navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 });
  });
}

async function fillAddressFromLocation(btn) {
  const target = document.getElementById(btn.dataset.locTarget);
  const fieldsPre = btn.dataset.locFields; // v42: strukturierte Adressfelder (c-strasse, c-nr, c-plz, c-ort)
  if ((!target && !fieldsPre) || btn.disabled) return;
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.classList.add('busy');
  btn.lastChild.textContent = 'Standort wird ermittelt …';
  try {
    const pos = await getPosition();
    btn.lastChild.textContent = 'Adresse wird gesucht …';
    const acc = Math.round(pos.coords.accuracy || 0);
    const res = await reverseGeocode(pos.coords.latitude.toFixed(6), pos.coords.longitude.toFixed(6));
    if (fieldsPre) {
      const ids = { strasse: 'c-strasse', hausnr: 'c-nr', plz: 'c-plz', ort: 'c-ort' };
      const had = Object.values(ids).some(id => $(id).value.trim());
      if (had && !confirm(`Gefundene Adresse:\n${res.text}\n\nEingetragene Adresse ersetzen?`)) return;
      Object.entries(ids).forEach(([k, id]) => { $(id).value = (res.parts && res.parts[k]) || ''; $(id).classList.remove('field-err'); });
      scheduleDraftSave();
      showToast(acc > 100 ? `Standort ungenau (±${acc} m) – Adresse bitte genau prüfen.` : (!res.exact ? 'Keine Hausnummer gefunden – bitte ergänzen.' : `Adresse aus Standort (±${acc} m) – bitte prüfen.`), 4500);
      return;
    }
    const cur = target.value.trim();
    const tel = (cur.match(/,?\s*(Tel\.?\s*[:.]?\s*.*)$/i) || [])[1];
    const curAddr = tel ? cur.slice(0, cur.length - (cur.match(/,?\s*(Tel\.?\s*[:.]?\s*.*)$/i) || [''])[0].length).trim() : cur;
    if (curAddr && curAddr !== res.text && !confirm(`Gefundene Adresse:\n${res.text}\n\nVorhandene Adresse „${curAddr}“ ersetzen?`)) return;
    target.value = res.text + (tel ? ', ' + tel : '');
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    let msg = `Adresse aus Standort (±${acc} m) – bitte prüfen.`;
    if (acc > 100) msg = `Standort ungenau (±${acc} m) – Adresse bitte genau prüfen.`;
    else if (!res.exact) msg = 'Keine Hausnummer gefunden – bitte ergänzen.';
    showToast(msg, 4500);
  } catch (err) {
    const code = err && err.code;
    if (code === 1) showToast('Standort nicht erlaubt. iPhone: Einstellungen → Datenschutz → Ortungsdienste → Safari-Websites → „Beim Verwenden“.', 7000);
    else if (code === 2 || code === 3) showToast('Standort konnte nicht ermittelt werden – im Freien erneut versuchen.', 5000);
    else if (code === 'nogeo') showToast('Dieses Gerät unterstützt keine Standortabfrage.');
    else showToast('Adresse konnte nicht gefunden werden (Internet?).', 4500);
  } finally {
    btn.disabled = false;
    btn.classList.remove('busy');
    btn.innerHTML = label;
  }
}

document.addEventListener('click', (ev) => {
  const btn = ev.target.closest && ev.target.closest('.loc-btn');
  if (btn) { ev.preventDefault(); fillAddressFromLocation(btn); }
});

// ---- v30: Kunde in der Nähe (nur Abgleich mit vorhandenen Kundenadressen) ----
// Der Knopf neben dem Kundenfeld ortet einmal und schlägt Kunden vor, deren ADRESSE in der Nähe
// liegt. Es wird dabei nichts am Kundenstamm gespeichert oder geändert. Damit nicht jedes Mal alle
// Adressen neu gesucht werden müssen, merkt sich die App nur auf diesem Gerät, welche Koordinaten
// zu welcher Adresse gehören (reiner Zwischenspeicher, aus der Adresse berechnet, nicht vom GPS).
const GEOCACHE_KEY = 'stundenzettel_geocache_v1';
const GEO_DEFAULT = { lat: 52.50, lng: 7.49 }; // Raum Thuine/Freren – nur als Suchhilfe
let geoCache = (() => { try { return JSON.parse(LS.getItem(GEOCACHE_KEY)) || {}; } catch (e) { return {}; } })();
function saveGeoCache() { try { LS.setItem(GEOCACHE_KEY, JSON.stringify(geoCache)); } catch (e) { /* ignore */ } }

function addrForGeocode(a) {
  return (a || '').replace(/,?\s*(Tel\.?|Telefon|Mobil|Handy)\b.*$/i, '').replace(/\s+/g, ' ').trim();
}
function geoKey(a) { return addrForGeocode(a).toLowerCase(); }

function distanceM(lat1, lng1, lat2, lng2) {
  const R = 6371000, toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR, dLng = (lng2 - lng1) * toR;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function formatDist(m) { return m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} m` : `${(m / 1000).toFixed(1).replace('.', ',')} km`; }

let lastGeoRequest = 0;
async function geoThrottle() {
  const wait = lastGeoRequest + 1100 - Date.now(); // OpenStreetMap: höchstens 1 Anfrage pro Sekunde
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastGeoRequest = Date.now();
}

async function geocodeAddress(addr, near) {
  const q = addrForGeocode(addr);
  const c = near || GEO_DEFAULT;
  const vb = [c.lng - 0.6, c.lat + 0.4, c.lng + 0.6, c.lat - 0.4].map(v => v.toFixed(3)).join(',');
  await geoThrottle();
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=de&accept-language=de&viewbox=${vb}&q=${encodeURIComponent(q)}`);
    if (r.ok) {
      const j = await r.json();
      if (j && j[0]) return { lat: +(+j[0].lat).toFixed(6), lng: +(+j[0].lon).toFixed(6) };
      return null;
    }
  } catch (e) { /* Reserve versuchen */ }
  const r2 = await fetch(`https://photon.komoot.io/api/?limit=1&lang=de&lat=${c.lat}&lon=${c.lng}&q=${encodeURIComponent(q)}`);
  if (!r2.ok) throw new Error('geocode');
  const j2 = await r2.json();
  const f = j2 && j2.features && j2.features[0];
  return f ? { lat: +f.geometry.coordinates[1].toFixed(6), lng: +f.geometry.coordinates[0].toFixed(6) } : null;
}

// Adressen, die noch nicht (oder vor > 14 Tagen erfolglos) gesucht wurden
function uncachedAddresses() {
  const seen = new Set(), out = [];
  const addrs = [];
  Object.values(state.customers).forEach(c => { addrs.push(c.address); activeSites(c).forEach(st => addrs.push(st.address)); });
  addrs.forEach(a => {
    const k = geoKey(a);
    if (!k || k.length < 5 || seen.has(k)) return;
    seen.add(k);
    const hit = geoCache[k];
    if (!hit || (hit.miss && Date.now() - hit.ts > 14 * 864e5)) out.push(a);
  });
  return out;
}

let geoBusy = false;
async function fillGeoCache(near, onProgress) {
  if (geoBusy || !navigator.onLine) return;
  geoBusy = true;
  try {
    const list = uncachedAddresses();
    for (let i = 0; i < list.length; i++) {
      const k = geoKey(list[i]);
      try {
        const res = await geocodeAddress(list[i], near);
        geoCache[k] = res ? { ...res, ts: Date.now() } : { miss: true, ts: Date.now() };
        saveGeoCache();
      } catch (e) { break; } // offline o. ä. – später erneut
      if (onProgress) onProgress(i + 1, list.length);
    }
  } finally { geoBusy = false; }
}

function nearbyCustomers(lat, lng, radius) {
  const out = [];
  Object.values(state.customers).forEach(c => {
    const g = geoCache[geoKey(c.address)];
    if (g && !g.miss) out.push({ c, d: distanceM(lat, lng, g.lat, g.lng) });
    activeSites(c).forEach(st => {
      const gs = geoCache[geoKey(st.address)];
      if (gs && !gs.miss) out.push({ c, s: st, d: distanceM(lat, lng, gs.lat, gs.lng) });
    });
  });
  return out.filter(x => x.d <= radius).sort((a, b) => a.d - b.d).slice(0, 6);
}

function renderNearbyList(pos, note) {
  const { lat, lng, acc } = pos;
  const radius = Math.min(1500, Math.max(400, acc * 2));
  const near = nearbyCustomers(lat, lng, radius);
  const box = $('customerSuggest');
  suggestItems = near.map(x => (x.s ? { __site: true, c: x.c, s: x.s } : x.c));
  const withAddr = Object.values(state.customers).filter(c => geoKey(c.address).length >= 5).length;
  let html = `<div class="suggest-head">${near.length ? 'Kunden in der Nähe' : 'Kein Kunde mit Adresse in der Nähe'} (±${acc} m)</div>`;
  html += near.map((x, i) =>
    `<div class="suggest-item" data-i="${i}"><div class="s-name">${escapeHtml(x.c.name)}${x.s ? ` <span class="s-site">${escapeHtml(x.s.name)}</span>` : ''} <span class="s-dist">${formatDist(x.d)}</span></div>` +
    ((x.s ? x.s.address : x.c.address) ? `<div class="s-addr">${escapeHtml(x.s ? x.s.address : x.c.address)}</div>` : '') + '</div>').join('');
  if (note) html += `<div class="suggest-note">${note}</div>`;
  else if (!near.length) html += `<div class="suggest-note">Abgeglichen werden nur Kunden mit Adresse im Kundenstamm (${withAddr}).</div>`;
  box.innerHTML = html;
  box.classList.add('show');
}

async function findNearbyCustomers() {
  const btn = $('nearCustBtn');
  if (!btn || btn.classList.contains('busy')) return;
  btn.classList.add('busy');
  try {
    const p = await getPosition();
    const pos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy || 0) };
    // v42b: Sobald im Kundenfeld getippt wird, ist die Standortsuche abgebrochen und überschreibt
    // die Vorschläge nicht mehr. Ohne Treffer gibt es nur einen kurzen Hinweis statt einer Liste.
    const token = ++nearToken;
    const active = () => token === nearToken;
    const todo = uncachedAddresses().length;
    if (todo) {
      showToast(`Kundenadressen werden abgeglichen (${todo}) …`, 2500);
      await fillGeoCache(pos, null);
    }
    if (!active()) return;
    const radius = Math.min(1500, Math.max(400, pos.acc * 2));
    if (!nearbyCustomers(pos.lat, pos.lng, radius).length) {
      showToast(`Kein Kunde mit Adresse in der Nähe (±${pos.acc} m) – bitte Namen eintippen.`, 3500);
      return;
    }
    if (custMode !== 'search') setCustMode('search');
    renderNearbyList(pos, uncachedAddresses().length ? 'Einige Adressen konnten nicht abgeglichen werden (Internet?).' : '');
    clearTimeout(nearHideTimer);
    nearHideTimer = setTimeout(() => { if (active() && document.activeElement !== $('f-customer')) hideSuggest(); }, 20000);
  } catch (err) {
    const code = err && err.code;
    if (code === 1) showToast('Standort nicht erlaubt. iPhone: Einstellungen → Datenschutz → Ortungsdienste → Safari-Websites → „Beim Verwenden“.', 7000);
    else if (code === 'nogeo') showToast('Dieses Gerät unterstützt keine Standortabfrage.');
    else showToast('Standort konnte nicht ermittelt werden – im Freien erneut versuchen.', 5000);
  } finally {
    btn.classList.remove('busy');
  }
}
let nearHideTimer = null;
let nearToken = 0; // v42b: laufende Standortsuche (wird durch Tippen ungültig)
document.addEventListener('click', (ev) => {
  if (ev.target.closest && ev.target.closest('#nearCustBtn')) { ev.preventDefault(); findNearbyCustomers(); return; }
  const box = $('customerSuggest');
  if (box && box.classList.contains('show') && !ev.target.closest('.cust-wrap') && document.activeElement !== $('f-customer')) hideSuggest();
});
// Im Hintergrund neue/geänderte Kundenadressen vorab abgleichen (langsam, ohne Standortabfrage)
setTimeout(() => fillGeoCache(null), 8000);
window.addEventListener('online', () => setTimeout(() => fillGeoCache(null), 3000));

// ---- v32: Baustellen je Kunde ----
// Gespeichert beim Kunden im gemeinsamen Kundenstamm: c.sites = [{ id, name, address, done, t }]
// (Firestore-Feld „sites“ im Kunden-Dokument – keine neue Sammlung, keine neue Regel nötig).
// Ein Eintrag merkt sich die gewählte Baustelle als Kopie (siteId, siteName, siteAddress).
// Im PDF bleibt das Kundenfeld wie bisher; „BV <Baustelle>, <Adresse>:“ steht vor der Beschreibung.

function activeSites(c) { return (c && Array.isArray(c.sites) ? c.sites : []).filter(x => x && x.name && !x.done); }
function sameSites(a, b) { return JSON.stringify(a || []) === JSON.stringify(b || []); }
function currentSite() {
  if (!selectedSite) return null;
  const c = state.customers[selectedSite.key];
  return c && Array.isArray(c.sites) ? c.sites.find(x => x.id === selectedSite.id) || null : null;
}
function siteTitle(name) { return /^(bv|baustelle)\b/i.test(name || '') ? name : 'BV ' + name; }
function sitePrefix(e) {
  if (!e.siteName) return '';
  return siteTitle(e.siteName) + (e.siteAddress ? ', ' + e.siteAddress.replace(/,?\s*(Tel\.?|Telefon|Mobil|Handy)\b.*$/i, '') : '') + ': ';
}
function withSitePrefix(e) { return e.siteName ? { ...e, desc: sitePrefix(e) + (e.desc || '') } : e; }
function siteBadge(e) { return e.siteName ? `<span class="badge badge-site">${escapeHtml(siteTitle(e.siteName))}</span>` : ''; }

// Vorschlagsliste: zu passenden Kunden auch deren Baustellen; Baustellen auch über Name/Ort finden
function withSiteSuggestions(q, matches) {
  const ql = q.trim().toLowerCase();
  const items = [];
  const added = new Set();
  matches.forEach(c => {
    items.push(c); added.add(custKey(c.name));
    activeSites(c).forEach(st => items.push({ __site: true, c, s: st }));
  });
  if (ql) Object.values(state.customers).forEach(c => {
    if (added.has(custKey(c.name))) return;
    activeSites(c).forEach(st => {
      if ((st.name || '').toLowerCase().includes(ql) || (st.address || '').toLowerCase().includes(ql)) items.push({ __site: true, c, s: st });
    });
  });
  return items.slice(0, 12);
}
function suggestItemHtml(it, i) {
  if (it && it.__site) {
    return `<div class="suggest-item s-siteitem" data-i="${i}"><div class="s-name">${escapeHtml(it.c.name)} <span class="s-site">${escapeHtml(it.s.name)}</span></div>` +
      (it.s.address ? `<div class="s-addr">${escapeHtml(it.s.address)}</div>` : '') + '</div>';
  }
  return `<div class="suggest-item" data-i="${i}"><div class="s-name">${escapeHtml(it.name)}</div>` +
    (it.address ? `<div class="s-addr">${escapeHtml(it.address)}</div>` : '') + '</div>';
}
function pickSuggestion(it) {
  if (!it) return;
  if (it.__site) {
    selectedSite = { key: custKey(it.c.name), id: it.s.id };
    pickCustomer(it.c);
  } else {
    pickCustomer(it);
  }
}

// Baustellen-Zeile unter dem Kundenfeld: Chips der aktiven Baustellen + „Baustelle“
function renderSiteRow() {
  const row = $('siteRow');
  if (!row) return;
  const name = $('f-customer').value.trim();
  if (!name || custMode !== 'done') { row.style.display = 'none'; row.innerHTML = ''; hideSiteForm(); return; }
  const key = custKey(name);
  const c = state.customers[key];
  const sites = activeSites(c);
  const cur = currentSite();
  if (cur && !sites.some(x => x.id === cur.id)) sites.unshift(cur);
  let html = sites.map(st => `<button type="button" class="qbtn site-chip${cur && cur.id === st.id ? ' active' : ''}" data-site="${escapeHtml(st.id)}">${escapeHtml(st.name)}</button>`).join('');
  html += `<button type="button" class="qbtn site-add" id="siteAddBtn"><svg class="ic" aria-hidden="true"><use href="#i-plus"/></svg>Baustelle</button>`;
  if (cur) html += `<div class="site-info"><svg class="ic" aria-hidden="true"><use href="#i-pin"/></svg><span>${escapeHtml(siteTitle(cur.name))}${cur.address ? ' · ' + escapeHtml(cur.address) : ''}</span></div>`;
  row.innerHTML = html;
  row.style.display = 'flex';
}

function showSiteForm() {
  const name = $('f-customer').value.trim();
  if (!name) { showToast('Bitte zuerst den Kunden eintragen.'); $('f-customer').focus(); return; }
  $('s-name').value = ''; $('s-address').value = '';
  $('siteFormTitle').textContent = `Neue Baustelle für „${name}“`;
  $('siteForm').style.display = 'block';
  $('s-name').focus();
}
function hideSiteForm() { const f = $('siteForm'); if (f) f.style.display = 'none'; }

function saveNewSite() {
  const custName = $('f-customer').value.trim();
  const siteName = $('s-name').value.trim();
  const siteAddr = $('s-address').value.trim();
  if (!custName) { showToast('Bitte zuerst den Kunden eintragen.'); return; }
  if (!siteName) { showToast('Bitte eine Bezeichnung eintragen, z. B. „Neubau“.'); $('s-name').focus(); return; }
  const key = custKey(custName);
  if (!state.customers[key]) upsertCustomer(custName, $('f-customer-address').value);
  const c = state.customers[key];
  if (!c) return;
  if (activeSites(c).some(x => x.name.toLowerCase() === siteName.toLowerCase())) {
    const ex = activeSites(c).find(x => x.name.toLowerCase() === siteName.toLowerCase());
    selectedSite = { key, id: ex.id };
    hideSiteForm(); renderSiteRow();
    showToast('Diese Baustelle gibt es schon – ausgewählt.');
    return;
  }
  const st = { id: uid(), name: siteName, address: siteAddr, done: false, t: Date.now() };
  c.sites = [...(Array.isArray(c.sites) ? c.sites : []), st];
  c.t = Date.now();
  saveState();
  cloudPushCustomer(key);
  refreshCustomerList();
  selectedSite = { key, id: st.id };
  hideSiteForm();
  renderSiteRow();
  showToast(`Baustelle „${siteName}“ angelegt${cloud.user ? ' – für alle Kollegen sichtbar' : ''}.`);
}

(function initSites() {
  const row = $('siteRow');
  if (!row) return;
  row.addEventListener('click', (ev) => {
    const add = ev.target.closest('#siteAddBtn');
    if (add) { showSiteForm(); return; }
    const chip = ev.target.closest('.site-chip');
    if (!chip) return;
    const key = custKey($('f-customer').value);
    selectedSite = (selectedSite && selectedSite.id === chip.dataset.site) ? null : { key, id: chip.dataset.site };
    renderSiteRow();
  });
  $('s-cancel').addEventListener('click', hideSiteForm);
  $('s-save').addEventListener('click', saveNewSite);
})();

// ---- v33: Fenster (Bottom-Sheet) auf dem iPhone sofort scrollbar ----
// iOS gibt die erste Wischbewegung nach dem Öffnen sonst an die Seite dahinter weiter, und das
// Fenster lässt sich erst nach einem Antippen scrollen. Abhilfe: Seite dahinter festhalten,
// Fenster nach oben setzen und ihm den Fokus geben. Greift automatisch für alle Fenster.
(function () {
  const backdrop = document.getElementById('editModalBackdrop');
  const modal = document.getElementById('editModal');
  if (!backdrop || !modal) return;
  modal.setAttribute('tabindex', '-1');
  let savedY = 0, locked = false;
  const lock = () => {
    if (locked) return;
    locked = true;
    savedY = window.scrollY || window.pageYOffset || 0;
    const b = document.body.style;
    b.position = 'fixed'; b.top = `-${savedY}px`; b.left = '0'; b.right = '0'; b.width = '100%';
    document.documentElement.classList.add('modal-open');
    modal.scrollTop = 0;
    // Erzwingt Neuberechnung, damit iOS das Fenster als scrollbaren Bereich erkennt
    void modal.offsetHeight;
    requestAnimationFrame(() => { modal.scrollTop = 0; try { modal.focus({ preventScroll: true }); } catch (e) { modal.focus(); } });
  };
  const unlock = () => {
    if (!locked) return;
    locked = false;
    const b = document.body.style;
    b.position = ''; b.top = ''; b.left = ''; b.right = ''; b.width = '';
    document.documentElement.classList.remove('modal-open');
    window.scrollTo(0, savedY);
  };
  new MutationObserver(() => (backdrop.classList.contains('show') ? lock() : unlock()))
    .observe(backdrop, { attributes: true, attributeFilter: ['class'] });
  // Wird der Inhalt eines offenen Fensters ersetzt (z. B. Warnung → Bearbeiten), wieder nach oben
  new MutationObserver(() => { if (locked) { modal.scrollTop = 0; } }).observe(modal, { childList: true });
})();

// ---- v34: Administrator (Passwort) ----
// Das Admin-Passwort liegt nur als Hash (PBKDF2-SHA256, 150 000 Runden, zufälliges Salz) in
// Firestore unter appconfig/admin und gilt damit auf allen Geräten. Nach Eingabe des Passworts
// ist der Admin-Modus auf diesem Gerät 30 Minuten aktiv (nur im Speicher, nicht dauerhaft).
// Admin darf: Kundenadressen komplett leeren (wird über „addrCleared“ an alle verteilt).
const ADMIN_MINUTES = 30;

function isAdmin() { return Date.now() < adminUntil; }
function adminDocRef() { return cloud.db.collection('appconfig').doc('admin'); }
const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (str) => Uint8Array.from(atob(str), ch => ch.charCodeAt(0));

async function hashPassword(pw, saltB64, iter) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: unb64(saltB64), iterations: iter }, key, 256);
  return b64(bits);
}

async function loadAdminCfg() {
  if (!cloud.user || !cloud.db) { adminCfg = undefined; return; }
  try {
    const snap = await adminDocRef().get();
    adminCfg = snap.exists && snap.data() && snap.data().hash ? snap.data() : null;
  } catch (e) {
    adminCfg = undefined;
    if (e && e.code === 'permission-denied') adminCfg = 'denied';
  }
}

// Kleiner Passwort-Dialog im App-Fenster (statt prompt(), damit nichts im Klartext sichtbar ist)
function askPasswords(title, fields, okLabel) {
  return new Promise((resolve) => {
    const modal = $('editModal');
    modal.innerHTML = `
      <h3 style="display:flex; align-items:center; gap:10px;"><span class="ht ht-ink"><svg class="ic" aria-hidden="true"><use href="#i-shield"/></svg></span>${escapeHtml(title)}</h3>
      ${fields.map((f, i) => `<label for="pw-${i}">${escapeHtml(f)}</label><input type="password" id="pw-${i}" autocomplete="${i === 0 && fields.length === 1 ? 'current-password' : 'new-password'}">`).join('')}
      <div class="hint" id="pw-msg" style="color:var(--red); min-height:1em;"></div>
      <div class="btn-block-row" style="margin-top:12px;">
        <button class="btn btn-secondary" id="pw-cancel">Abbrechen</button>
        <button class="btn btn-primary" id="pw-ok">${escapeHtml(okLabel || 'OK')}</button>
      </div>`;
    const done = (val) => { closeEditModal(); resolve(val); };
    modal.querySelector('#pw-cancel').addEventListener('click', () => done(null));
    const submit = () => done(fields.map((f, i) => modal.querySelector('#pw-' + i).value));
    modal.querySelector('#pw-ok').addEventListener('click', submit);
    modal.querySelectorAll('input').forEach(inp => inp.addEventListener('keydown', ev => { if (ev.key === 'Enter') submit(); }));
    $('editModalBackdrop').classList.add('show');
    setTimeout(() => { const f = modal.querySelector('#pw-0'); if (f) f.focus(); }, 50);
  });
}

// Admin-Rechte sicherstellen: ist der Modus nicht aktiv, Passwort abfragen.
// Öffnet dabei ein eigenes Fenster; der vorherige Dialog wird danach wiederhergestellt.
async function requireAdmin() {
  if (isAdmin()) return true;
  const wasOpen = $('editModalBackdrop').classList.contains('show'); // v42e: auch ohne offenes Fenster nutzbar
  const modal = $('editModal');
  const prevHtml = modal.innerHTML;
  const prevNodes = [...modal.childNodes];
  const ok = await adminLogin();
  // vorherigen Dialog (mit seinen Event-Handlern) zurückholen
  modal.innerHTML = '';
  prevNodes.forEach(n => modal.appendChild(n));
  if (!modal.childNodes.length) modal.innerHTML = prevHtml;
  $('editModalBackdrop').classList.toggle('show', wasOpen);
  return ok;
}

async function adminLogin() {
  if (!cloud.user) { showToast('Für den Administrator bitte zuerst anmelden (Wolken-Symbol oben).', 4500); return false; }
  await loadAdminCfg();
  if (adminCfg === 'denied') { showToast('Administrator noch nicht freigeschaltet (Firestore-Regel für „appconfig“ fehlt).', 5000); return false; }
  if (adminCfg === undefined) { showToast('Administrator-Daten konnten nicht geladen werden (Internet?).', 4500); return false; }
  if (adminCfg === null) { showToast('Es ist noch kein Admin-Passwort festgelegt (Einstellungen → Administrator).', 4500); return false; }
  const res = await askPasswords('Administrator', ['Admin-Passwort'], 'Entsperren');
  if (!res) return false;
  const h = await hashPassword(res[0], adminCfg.salt, adminCfg.iter || 150000);
  if (h !== adminCfg.hash) { showToast('Falsches Passwort.'); return false; }
  adminUntil = Date.now() + ADMIN_MINUTES * 60000;
  renderAdminCard();
  showToast(`Administrator-Modus aktiv (${ADMIN_MINUTES} Min).`);
  return true;
}

async function adminSetPassword() {
  if (IS_TEST) { showToast('In der Testversion nicht möglich.'); return; }
  if (!cloud.user) { showToast('Bitte zuerst anmelden.'); return; }
  await loadAdminCfg();
  if (adminCfg === 'denied') { showToast('Firestore-Regel für „appconfig“ fehlt – siehe Hinweis.', 5000); return; }
  if (adminCfg === undefined) { showToast('Keine Verbindung (Internet?).'); return; }
  const changing = !!adminCfg;
  const fields = changing ? ['Bisheriges Admin-Passwort', 'Neues Admin-Passwort', 'Neues Passwort wiederholen'] : ['Neues Admin-Passwort', 'Passwort wiederholen'];
  const res = await askPasswords(changing ? 'Admin-Passwort ändern' : 'Admin-Passwort festlegen', fields, 'Speichern');
  if (!res) return;
  let [oldPw, pw1, pw2] = changing ? res : [null, res[0], res[1]];
  if (changing) {
    const h = await hashPassword(oldPw, adminCfg.salt, adminCfg.iter || 150000);
    if (h !== adminCfg.hash) { showToast('Bisheriges Passwort ist falsch.'); return; }
  }
  if (!pw1 || pw1.length < 6) { showToast('Das Passwort muss mindestens 6 Zeichen haben.'); return; }
  if (pw1 !== pw2) { showToast('Die beiden Passwörter stimmen nicht überein.'); return; }
  const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
  const iter = 150000;
  const hash = await hashPassword(pw1, salt, iter);
  try {
    await adminDocRef().set({ salt, hash, iter, t: Date.now(), by: cloud.user.email || cloud.user.uid });
  } catch (e) {
    showToast(e && e.code === 'permission-denied' ? 'Keine Berechtigung – Firestore-Regel für „appconfig“ fehlt.' : 'Speichern fehlgeschlagen (Internet?).', 5000);
    return;
  }
  adminCfg = { salt, hash, iter };
  adminUntil = Date.now() + ADMIN_MINUTES * 60000;
  renderAdminCard();
  showToast(changing ? 'Admin-Passwort geändert.' : 'Admin-Passwort festgelegt – Administrator-Modus aktiv.', 4000);
}

function renderAdminCard() {
  const st = $('adminStatus'), btns = $('adminBtns');
  if (!st || !btns) return;
  let text, html = '';
  if (!cloud.user) {
    text = 'Zum Einrichten oder Entsperren bitte oben anmelden.';
  } else if (adminCfg === 'denied') {
    text = 'Noch nicht freigeschaltet: In der Firebase-Konsole fehlt die Regel für „appconfig“.';
  } else if (isAdmin()) {
    const min = Math.max(1, Math.round((adminUntil - Date.now()) / 60000));
    text = `<span class="status-ok"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg>Administrator-Modus aktiv (noch ${min} Min)</span><br>Im Kundenstamm kannst du jetzt Adressen leeren.`;
    html = `<button class="btn btn-secondary" id="adminPwBtn">Passwort ändern</button><button class="btn btn-secondary" id="adminLogoutBtn">Beenden</button>`;
  } else if (adminCfg === null) {
    text = 'Noch kein Admin-Passwort festgelegt. Wer es festlegt und kennt, darf im Kundenstamm Adressen leeren.';
    html = `<button class="btn btn-primary" id="adminPwBtn">Admin-Passwort festlegen</button>`;
  } else {
    text = 'Mit dem Admin-Passwort lassen sich im Kundenstamm Adressen leeren.';
    html = `<button class="btn btn-secondary" id="adminLoginBtn">Als Administrator entsperren</button>`;
  }
  st.innerHTML = text;
  btns.innerHTML = html;
  const pw = $('adminPwBtn'), li = $('adminLoginBtn'), lo = $('adminLogoutBtn');
  if (pw) pw.addEventListener('click', adminSetPassword);
  if (li) li.addEventListener('click', adminLogin);
  if (lo) lo.addEventListener('click', () => { adminUntil = 0; renderAdminCard(); showToast('Administrator-Modus beendet.'); });
}

// Beim Öffnen der Einstellungen bzw. nach der Anmeldung Status laden
(function initAdmin() {
  const refresh = async () => { await loadAdminCfg(); renderAdminCard(); };
  const btn = $('openSettingsBtn');
  if (btn) btn.addEventListener('click', () => setTimeout(refresh, 50));
  window.addEventListener('hashchange', () => { if (location.hash === '#einstellungen') refresh(); });
  setInterval(() => { if (adminUntil && !isAdmin()) { adminUntil = 0; renderAdminCard(); } }, 30000);
  renderAdminCard();
})();

// ---- v36: Weitere Zeit zu einem bestehenden Eintrag ----
// Beispiel: vormittags bei Kunde A, kurz bei B, nachmittags wieder bei A → bei A per „+ Zeit“
// einen zweiten Zeitraum (oder eine feste Stundenzahl) ergänzen, statt einen zweiten Eintrag
// mit fast gleicher Beschreibung anzulegen. Gespeichert als e.extraTimes = [{ id, timeMode,
// start, end } | { id, timeMode: 'duration', durationHours }]; zählt in die Netto-Zeit des
// Eintrags (Pause wird wie bisher einmal pro Eintrag abgezogen) und damit auch ins PDF.
function extraTimeMinutes(t) {
  if (!t) return 0;
  if (t.timeMode === 'range') {
    let a = parseHM(t.start), b = parseHM(t.end);
    if (b < a) b += 24 * 60;
    return Math.max(0, b - a);
  }
  return Math.max(0, Math.round((parseFloat(t.durationHours) || 0) * 60));
}
function extraTimesMinutes(e) { return Array.isArray(e.extraTimes) ? e.extraTimes.reduce((sum, t) => sum + extraTimeMinutes(t), 0) : 0; }
function extraTimeLabel(t) { return t.timeMode === 'range' ? `${t.start}–${t.end}` : `${formatHoursDE(parseFloat(t.durationHours) || 0)} Std`; }

function openAddTimeModal(id) {
  const e = state.entries.find(x => x.id === id);
  if (!e) return;
  const fromDefault = lastEndTimeForDate(e.date) || (e.timeMode === 'range' ? e.end : '12:00');
  let toIdx = roundUpToQuarterIndex(new Date());
  let toDefault = quarterIndexToHHMM(toIdx);
  if (e.date !== todayISO() || parseHM(toDefault) <= parseHM(fromDefault)) {
    const m = Math.min(23 * 60 + 45, parseHM(fromDefault) + 60);
    toDefault = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  }
  let mode = 'range';
  const modal = $('editModal');
  modal.innerHTML = `
    <h3 style="display:flex; align-items:center; gap:10px;"><span class="ht ht-orange"><svg class="ic" aria-hidden="true"><use href="#i-clock-plus"/></svg></span>Zeit hinzufügen</h3>
    <div class="entry-item" style="margin-bottom:4px;">
      <div class="info">
        <div class="customer">${escapeHtml(e.customer)} ${siteBadge(e)}</div>
        <div class="desc">${escapeHtml(e.desc)}</div>
        <div class="meta">${formatDateLong(e.date)} · bisher ${entryTimeLabel(e)} · ${formatHoursDE(minutesToHoursDecimal(computeNetMinutes(e)))} Std</div>
      </div>
    </div>
    <label>Weitere Zeit</label>
    <div class="segmented" id="at-mode">
      <button type="button" class="active" data-mode="range">Uhrzeit von–bis</button>
      <button type="button" data-mode="duration">Stundenzahl</button>
    </div>
    <div id="at-range" class="row" style="margin-top:10px;">
      <div><label for="at-from" style="margin-top:0;">Von</label><input type="time" id="at-from" value="${fromDefault}"></div>
      <div><label for="at-to" style="margin-top:0;">Bis</label><input type="time" id="at-to" value="${toDefault}"></div>
    </div>
    <div id="at-dur" style="display:none; margin-top:10px;">
      <label for="at-hours" style="margin-top:0;">Stunden</label>
      <input type="text" id="at-hours" inputmode="decimal" autocomplete="off" placeholder="z. B. 1,5">
    </div>
    <div class="hours-total" id="at-sum"></div>
    <div class="btn-block-row" style="margin-top:16px;">
      <button class="btn btn-secondary" id="at-cancel">Abbrechen</button>
      <button class="btn btn-primary" id="at-save">Hinzufügen</button>
    </div>`;
  const read = () => {
    if (mode === 'range') {
      const a = modal.querySelector('#at-from').value, b = modal.querySelector('#at-to').value;
      if (!a || !b) return { err: 'Bitte Von und Bis angeben.' };
      if (parseHM(b) <= parseHM(a)) return { err: '„Bis“ muss nach „Von“ liegen.' };
      return { t: { id: uid(), timeMode: 'range', start: a, end: b } };
    }
    const h = parseFloat(String(modal.querySelector('#at-hours').value).replace(',', '.'));
    if (!(h > 0)) return { err: 'Bitte eine Stundenzahl angeben.' };
    return { t: { id: uid(), timeMode: 'duration', durationHours: h } };
  };
  const updateSum = () => {
    const r = read();
    const box = modal.querySelector('#at-sum');
    if (!r.t) { box.innerHTML = ''; return; }
    const total = computeNetMinutes({ ...e, extraTimes: [...(e.extraTimes || []), r.t] });
    box.innerHTML = `<span class="ht-label">Neu gesamt<span class="ht-sub">+ ${formatHoursDE(minutesToHoursDecimal(extraTimeMinutes(r.t)))} Std</span></span><span class="ht-value">${formatHoursDE(minutesToHoursDecimal(total))}<small>Std</small></span>`;
  };
  modal.querySelector('#at-mode').addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-mode]'); if (!b) return;
    mode = b.dataset.mode;
    modal.querySelectorAll('#at-mode button').forEach(x => x.classList.toggle('active', x === b));
    modal.querySelector('#at-range').style.display = mode === 'range' ? 'flex' : 'none';
    modal.querySelector('#at-dur').style.display = mode === 'duration' ? 'block' : 'none';
    updateSum();
  });
  modal.querySelectorAll('input').forEach(i => i.addEventListener('input', updateSum));
  updateSum();
  modal.querySelector('#at-cancel').addEventListener('click', closeEditModal);
  modal.querySelector('#at-save').addEventListener('click', () => {
    const r = read();
    if (r.err) { showToast(r.err); return; }
    e.extraTimes = [...(Array.isArray(e.extraTimes) ? e.extraTimes : []), r.t];
    saveState();
    openDayCards.add('d:' + e.date);
    renderEntries();
    closeEditModal();
    showToast(`Zeit hinzugefügt – ${e.customer}: jetzt ${formatHoursDE(minutesToHoursDecimal(computeNetMinutes(e)))} Std.`, 3500);
    if (!timeTouched) updateTimeDefaults();
  });
  $('editModalBackdrop').classList.add('show');
}

// ---- v37: Angefangenen Eintrag automatisch sichern ----
// iOS beendet die App im Hintergrund gern, um Speicher zu sparen; beim nächsten Öffnen startet
// sie neu und das halb ausgefüllte Formular wäre weg. Deshalb wird jede Eingabe sofort als
// Entwurf in localStorage gesichert und beim Start wiederhergestellt (max. 3 Tage alt).
// (Zustandsvariablen DRAFT_KEY, draftTimer, draftRestoring stehen oben bei den übrigen globalen Variablen)

function collectDraft() {
  return {
    v: 1, ts: Date.now(),
    date: $('f-date').value, dateTouched,
    customer: $('f-customer').value, address: $('f-customer-address').value,
    addrForKey: typeof addrForKey !== 'undefined' ? addrForKey : null,
    site: selectedSite, desc: $('f-desc').value,
    custMode, cf: custFormOpen() ? readCustForm() : null,
    timeMode, start: getTP($('f-start-label')), end: getTP($('f-end-label')), startPinned, endPinned,
    duration: $('f-duration').value, breakMinutes, breakCustom: $('f-break-custom').value,
    aufmass, aufmassNr: aufmass === 'ja' ? getAufmassNr('f') : ''
  };
}
function draftHasContent(d) {
  return !!(d && ((d.customer || '').trim() || (d.desc || '').trim() || (d.address || '').trim() || !!d.cf || d.aufmass === 'ja' || (d.duration || '').trim()));
}
function saveDraftNow() {
  if (draftRestoring) return;
  clearTimeout(draftTimer);
  try {
    const d = collectDraft();
    if (draftHasContent(d)) LS.setItem(DRAFT_KEY, JSON.stringify(d));
    else LS.removeItem(DRAFT_KEY);
  } catch (e) { /* ignore */ }
}
function scheduleDraftSave() { clearTimeout(draftTimer); draftTimer = setTimeout(saveDraftNow, 250); }
function clearDraft() {
  clearTimeout(draftTimer);
  try { LS.removeItem(DRAFT_KEY); } catch (e) { /* ignore */ }
  const b = $('draftBanner'); if (b) b.style.display = 'none';
}

function restoreDraft(d) {
  draftRestoring = true;
  try {
    if (d.date) { $('f-date').value = d.date; dateTouched = !!d.dateTouched || d.date !== todayISO(); }
    $('f-customer').value = d.customer || '';
    $('f-customer-address').value = d.address || '';
    addrForKey = d.addrForKey || (d.customer ? custKey(d.customer) : null);
    if (d.site && d.site.key === custKey(d.customer || '')) selectedSite = d.site;
    const known = (d.customer || '').trim() ? state.customers[custKey(d.customer)] : null;
    if (d.cf && ['new', 'edit', 'addr'].includes(d.custMode)) { fillCustForm(d.cf.person, d.cf.adr); setCustMode(d.custMode); }
    else if (d.custMode === 'done' || (known && d.custMode !== 'search')) { if (known && !$('f-customer-address').value) $('f-customer-address').value = known.address || ''; setCustMode('done'); }
    else setCustMode('search');
    renderSiteRow();
    $('f-desc').value = d.desc || '';
    updateDescState();
    // Zeit
    timeMode = d.timeMode === 'duration' ? 'duration' : 'range';
    document.querySelectorAll('#timeModeSeg button').forEach(b => b.classList.toggle('active', b.dataset.mode === timeMode));
    $('rangeFields').style.display = timeMode === 'range' ? 'block' : 'none';
    $('durationFields').style.display = timeMode === 'duration' ? 'block' : 'none';
    $('f-duration').value = d.duration || '';
    startPinned = !!d.startPinned; endPinned = !!d.endPinned;
    if (startPinned && d.start) setStartSliderHHMM(d.start);
    if (endPinned && d.end) setEndSliderHHMM(d.end);
    updateTimeDefaults(); // nicht festgehaltene Zeiten neu (Bis = jetzt)
    // Pause
    breakMinutes = d.breakMinutes || 0;
    $('f-break-custom').value = d.breakCustom || '';
    document.querySelectorAll('#breakBtns .qbtn').forEach(b => b.classList.toggle('active', !d.breakCustom && parseInt(b.dataset.break, 10) === breakMinutes));
    // Aufmaß
    setAufmassUI(d.aufmass === 'ja' ? 'ja' : 'nein');
    if (d.aufmass === 'ja' && d.aufmassNr) setAufmassNr('f', d.aufmassNr);
    updateComputedHint();
  } finally {
    draftRestoring = false;
  }
}

function initDraft() {
  const card = $('entryForm'); // v42: alle drei Kacheln
  if (card) {
    ['input', 'change'].forEach(ev => card.addEventListener(ev, scheduleDraftSave, true));
    card.addEventListener('click', () => setTimeout(scheduleDraftSave, 50), true);
  }
  // Beim Wegwechseln sofort sichern (iOS beendet die App oft ohne weitere Vorwarnung)
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveDraftNow(); });
  window.addEventListener('pagehide', saveDraftNow);

  let d = null;
  try { d = JSON.parse(LS.getItem(DRAFT_KEY)); } catch (e) { d = null; }
  if (!d || !draftHasContent(d) || Date.now() - (d.ts || 0) > 3 * 864e5) { clearDraft(); return; }
  restoreDraft(d);
  const b = $('draftBanner');
  if (b) {
    const when = new Date(d.ts);
    const sameDay = when.toDateString() === new Date().toDateString();
    $('draftBannerText').textContent = `Angefangener Eintrag wiederhergestellt (${sameDay ? 'von ' : 'vom ' + when.toLocaleDateString('de-DE') + ', '}${when.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })} Uhr).`;
    b.style.display = 'flex';
    $('draftDiscardBtn').onclick = () => {
      if (!confirm('Angefangenen Eintrag verwerfen und Formular leeren?')) return;
      resetEntryFormFields();
      showToast('Entwurf verworfen.');
    };
  }
}
