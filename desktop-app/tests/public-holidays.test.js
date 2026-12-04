const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const WEB_HTML_PATH = path.join(ROOT_DIR, 'index.html');
const DESKTOP_HTML_PATH = path.join(ROOT_DIR, 'desktop-app', 'desktop-ui.html');
const HUB_HTML_PATH = path.join(ROOT_DIR, 'desktop-app', 'hub-ui.html');
const HUB_CLIENT_PATH = path.join(ROOT_DIR, 'desktop-app', 'hub-client.js');

function extractHolidayEngine(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const startMarker = '// === PUBLIC HOLIDAY INTEGRATION ENGINE START ===';
  const endMarker = '// === PUBLIC HOLIDAY INTEGRATION ENGINE END ===';
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker);
  assert.ok(startIdx !== -1, `Missing start marker in ${htmlPath}`);
  assert.ok(endIdx !== -1 && endIdx > startIdx, `Missing end marker in ${htmlPath}`);

  const code = html.slice(startIdx, endIdx + endMarker.length);
  const context = {
    URLSearchParams,
    Date,
    Math,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    JSON,
    encodeURIComponent,
    AbortController,
    setTimeout,
    clearTimeout
  };
  vm.createContext(context);
  vm.runInContext(
    `${code}\n;globalThis.__exports = { HOLIDAY_API_ENDPOINTS, MALAYSIA_STATE_CATALOG, MALAYSIA_HOLIDAY_PRESETS, getHolidayStateMeta, normalizeMyCalHolidays, normalizeDydxHolidays, getOfflinePresetHolidays, appendReplacementHolidays, parseIcsHolidays, fetchPublicHolidaysForSelection, buildHolidayUpsertRows, getUpcomingHolidaySummary };`,
    context,
    { filename: path.basename(htmlPath) }
  );
  return context.__exports;
}

function validateInlineScripts(htmlPath) {
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scriptRegex = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  let count = 0;
  while ((match = scriptRegex.exec(html)) !== null) {
    count++;
    new vm.Script(match[1], { filename: `${path.basename(htmlPath)}#script-${count}` });
  }
  assert.ok(count > 0, `Expected inline scripts in ${htmlPath}`);
}

const webEngine = extractHolidayEngine(WEB_HTML_PATH);
const desktopEngine = extractHolidayEngine(DESKTOP_HTML_PATH);

test('1. Both index.html and desktop-ui.html inline scripts parse with zero syntax errors', () => {
  validateInlineScripts(WEB_HTML_PATH);
  validateInlineScripts(DESKTOP_HTML_PATH);
});

test('2. Primary mycal-api normalization handles EN/MS names, tentative status, and same-date deduplication', () => {
  for (const eng of [webEngine, desktopEngine]) {
    const normalized = eng.normalizeMyCalHolidays({
      data: [
        { date: '2026-02-01', name: { en: 'Federal Territory Day', ms: 'Hari Wilayah' }, type: 'state', status: 'confirmed' },
        { date: '2026-02-01', name: { en: 'Thaipusam', ms: 'Hari Thaipusam' }, type: 'state', status: 'confirmed' },
        { date: '2026-08-25', name: { en: 'Maulidur Rasul' }, type: 'islamic', status: 'tentative' },
        { date: '2026-08-31', name: { en: 'National Day' }, type: 'federal', status: 'confirmed' },
        { date: 'invalid-date', name: { en: 'Ignored' }, type: 'federal' }
      ]
    }, 'Selangor');

    assert.equal(normalized.length, 3);
    assert.equal(normalized[0].date, '2026-02-01');
    assert.equal(normalized[0].name, 'Federal Territory Day & Thaipusam');
    assert.equal(normalized[1].name, 'Maulidur Rasul (Est.)');
    assert.equal(normalized[1].isTentative, true);
    assert.equal(normalized[2].state_scope, 'National');
    assert.equal(normalized[2].source, 'imported');
  }
});

test('3. 3-tier fetch pipeline falls back from primary -> secondary -> offline preset cleanly', async () => {
  // Primary succeeds
  const primaryRes = await webEngine.fetchPublicHolidaysForSelection('Selangor', '2026', {
    includeReplacements: false,
    fetchImpl: async (url) => {
      assert.match(url, /mycal-api\.huijun00100101\.workers\.dev/);
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ date: '2026-05-01', name: { en: 'Labour Day' }, type: 'federal', status: 'confirmed' }] })
      };
    }
  });
  assert.equal(primaryRes.providerKind, 'live_primary');
  assert.equal(primaryRes.items.length, 1);

  // Primary fails -> Secondary succeeds
  const secondaryRes = await desktopEngine.fetchPublicHolidaysForSelection('Selangor', '2026', {
    includeReplacements: false,
    fetchImpl: async (url) => {
      if (url.includes('mycal-api')) throw new Error('Network timeout');
      assert.match(url, /malaysia-holiday\.dydxsoft\.my.*state=SGR/);
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ date: '2026-12-11', name: 'Hari Keputeraan Sultan Selangor', is_subject_to_change: false }] })
      };
    }
  });
  assert.equal(secondaryRes.providerKind, 'live_secondary');
  assert.equal(secondaryRes.items[0].date, '2026-12-11');

  // Both fail -> Offline built-in preset
  const offlineRes = await webEngine.fetchPublicHolidaysForSelection('Selangor', '2026', {
    includeReplacements: true,
    fetchImpl: async () => { throw new Error('Offline'); }
  });
  assert.equal(offlineRes.providerKind, 'offline_preset');
  assert.ok(offlineRes.items.some(h => h.date === '2026-12-11'));
  assert.ok(offlineRes.items.some(h => h.date === '2026-02-02' && h.isReplacement));
});

test('4. Malaysian Holidays Act 1951 (Cuti Ganti) replacement rules work for Group B and Group A states', () => {
  const selangorMeta = webEngine.getHolidayStateMeta('Selangor');
  const selangorWithRepl = webEngine.appendReplacementHolidays([
    { date: '2026-02-01', name: 'Thaipusam', state_scope: 'Selangor', source: 'imported' }, // Sun -> Mon 2026-02-02
    { date: '2026-03-07', name: 'Nuzul Al-Quran', state_scope: 'Selangor', source: 'imported' }, // Sat -> no replacement
    { date: '2026-05-31', name: 'Wesak Day', state_scope: 'National', source: 'imported' }, // Sun -> Mon 2026-06-01 occupied -> Tue 2026-06-02
    { date: '2026-06-01', name: 'Agong Birthday', state_scope: 'National', source: 'imported' },
    { date: '2026-11-08', name: 'Deepavali', state_scope: 'National', source: 'imported' } // Sun -> Mon 2026-11-09
  ], selangorMeta);

  const byDate = Object.fromEntries(selangorWithRepl.map(h => [h.date, h]));
  assert.ok(byDate['2026-02-02']?.isReplacement);
  assert.equal(byDate['2026-03-08'], undefined); // Saturday does not trigger replacement
  assert.ok(byDate['2026-06-02']?.isReplacement); // Skipped occupied 2026-06-01
  assert.ok(byDate['2026-11-09']?.isReplacement);

  // Group A (Kedah: Fri rest day = 5 -> Sun replacement; Kelantan: Sat rest day = 6 -> Sun replacement)
  const kedahMeta = desktopEngine.getHolidayStateMeta('Kedah');
  const kedahRepl = desktopEngine.appendReplacementHolidays([
    { date: '2026-05-01', name: 'Labour Day', state_scope: 'National', source: 'imported' } // Friday
  ], kedahMeta);
  assert.ok(kedahRepl.some(h => h.date === '2026-05-03' && h.isReplacement)); // Skips Sat May 2, lands on Sun May 3

  const kelantanMeta = desktopEngine.getHolidayStateMeta('Kelantan');
  const kelantanRepl = desktopEngine.appendReplacementHolidays([
    { date: '2026-03-07', name: 'Nuzul Al-Quran', state_scope: 'Kelantan', source: 'imported' } // Saturday
  ], kelantanMeta);
  assert.ok(kelantanRepl.some(h => h.date === '2026-03-08' && h.isReplacement)); // Lands on Sun Mar 8
});

test('5. ICS parser handles VALUE=DATE, timestamps, multi-day exclusive DTEND, folded lines, and escaped text', () => {
  const sampleIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'DTSTART;VALUE=DATE:20260320',
    'DTEND;VALUE=DATE:20260323',
    'SUMMARY:Hari Raya Aidilfitri\\, Break',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'DTSTART;TZID=Asia/Kuala_Lumpur:20260831T000000',
    'SUMMARY:Merdeka Day\\;',
    '  Observed',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  const parsed = webEngine.parseIcsHolidays(sampleIcs);
  assert.equal(parsed.length, 4);
  assert.deepEqual(parsed.map(p => p.date), ['2026-03-20', '2026-03-21', '2026-03-22', '2026-08-31']);
  assert.equal(parsed[0].name, 'Hari Raya Aidilfitri, Break');
  assert.equal(parsed[3].name, 'Merdeka Day; Observed');
  assert.deepEqual(desktopEngine.parseIcsHolidays('INVALID'), []);
});

test('6. buildHolidayUpsertRows preserves existing approval & custom mode and rejects invalid dates', () => {
  const existingMap = {
    '2026-05-01': { date: '2026-05-01', mode: 'clock_in_only', approved: true, approved_at: '2026-01-10T00:00:00Z' }
  };
  const rows = webEngine.buildHolidayUpsertRows([
    { date: '2026-05-01', name: 'Labour Day', state_scope: 'National', source: 'imported' },
    { date: '2026-12-25', name: 'Christmas Day', state_scope: 'National', source: 'imported' },
    { date: 'bad-date', name: 'Bad', state_scope: 'National', source: 'imported' }
  ], existingMap, 'home_desktop_agent', 'user-123', '2026-12-04T00:00:00Z');

  assert.equal(rows.length, 2);
  assert.equal(rows[0].approved, true);
  assert.equal(rows[0].mode, 'clock_in_only');
  assert.equal(rows[0].approved_at, '2026-01-10T00:00:00Z');
  assert.equal(rows[1].approved, false);
  assert.equal(rows[1].mode, 'full_skip');
  assert.equal(rows[1].approved_at, null);
});

test('7. getUpcomingHolidaySummary detects today and upcoming holidays within 30 days', () => {
  const map = {
    '2026-12-11': { date: '2026-12-11', name: "Sultan of Selangor's Birthday", approved: true },
    '2027-01-22': { date: '2027-01-22', name: 'Thaipusam', approved: false }
  };
  const todayHit = webEngine.getUpcomingHolidaySummary(map, '2026-12-11', 30);
  assert.equal(todayHit.isToday, true);
  assert.equal(todayHit.daysUntil, 0);

  const upcomingHit = desktopEngine.getUpcomingHolidaySummary(map, '2026-12-04', 30);
  assert.equal(upcomingHit.isToday, false);
  assert.equal(upcomingHit.daysUntil, 7);

  const noneHit = webEngine.getUpcomingHolidaySummary(map, '2026-12-12', 30);
  assert.equal(noneHit, null);
});

test('8. Security & Scope guardrails: Desktop CSP allows live APIs, Hub is untouched, and writes stay gated', () => {
  const desktopHtml = fs.readFileSync(DESKTOP_HTML_PATH, 'utf8');
  const webHtml = fs.readFileSync(WEB_HTML_PATH, 'utf8');
  const hubHtml = fs.readFileSync(HUB_HTML_PATH, 'utf8');
  const hubClient = fs.readFileSync(HUB_CLIENT_PATH, 'utf8');

  assert.match(desktopHtml, /connect-src[^"]*https:\/\/mycal-api\.huijun00100101\.workers\.dev/);
  assert.match(desktopHtml, /connect-src[^"]*https:\/\/malaysia-holiday\.dydxsoft\.my/);

  for (const forbidden of ['HOLIDAY_API_ENDPOINTS', 'fetchPublicHolidaysForSelection', 'schedule_holidays']) {
    assert.ok(!hubHtml.includes(forbidden), `hub-ui.html must not include ${forbidden}`);
    assert.ok(!hubClient.includes(forbidden), `hub-client.js must not include ${forbidden}`);
  }

  for (const fnName of [
    'fetchHolidayCandidatesUI',
    'importHolidayIcsFileUI',
    'saveSelectedHolidayCandidatesUI',
    'approveAllSuggestedHolidaysUI',
    'updateHolidayModeUI',
    'clearPendingHolidaysUI',
    'addManualHolidayUI',
    'toggleHolidayApprovalUI',
    'deleteHolidayUI'
  ]) {
    const webFnIdx = webHtml.indexOf(`function ${fnName}`);
    const deskFnIdx = desktopHtml.indexOf(`function ${fnName}`);
    assert.ok(webFnIdx !== -1, `Missing ${fnName} in index.html`);
    assert.ok(deskFnIdx !== -1, `Missing ${fnName} in desktop-ui.html`);
    assert.match(webHtml.slice(webFnIdx, webFnIdx + 240), /isHomeAutoScheduleAuthorized\(\)/);
    assert.match(desktopHtml.slice(deskFnIdx, deskFnIdx + 240), /isHomeAutoScheduleAuthorized\(\)/);
  }
});
