'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'glasshouse-stat-card.js'), 'utf8');
const NOW = Date.parse('2026-12-31T02:00:00Z');
const MINUTE = 60000;
const fixedDate = class extends Date {
  static now() { return NOW; }
};

function loadCard(options = {}) {
  const definitions = new Map();
  const intl = Object.create(Intl);
  Object.defineProperties(intl, {
    DurationFormat: { value: Object.hasOwn(options, 'durationFormat') ? options.durationFormat : Intl.DurationFormat },
    ListFormat: { value: Object.hasOwn(options, 'listFormat') ? options.listFormat : Intl.ListFormat },
  });
  const context = vm.createContext({
    HTMLElement: class { attachShadow() { return {}; } },
    customElements: {
      get: (name) => definitions.get(name),
      define: (name, ctor) => definitions.set(name, ctor),
    },
    window: { __glasshouseStatBanner: true },
    navigator: { language: 'en-GB' },
    console,
    Intl: intl,
    Date: fixedDate,
  });
  vm.runInContext(source, context);
  const Card = definitions.get('glasshouse-stat-card');
  const card = new Card();
  card._hass = { states: {}, locale: { language: 'en-GB' }, language: 'en-GB' };
  card._config = { hours: 24, stats: [] };
  return card;
}

function language(card, tag) {
  card._hass = { ...card._hass, language: tag, locale: { language: tag } };
}

function state(entity_id, value, attributes = {}) {
  return {
    entity_id,
    state: value,
    attributes,
    last_changed: new Date(NOW - (18 * 60 + 7) * MINUTE).toISOString(),
  };
}

function stat(card, entity, options = {}) {
  card.setConfig({ entity, ...options });
  return card._config.stats[0];
}

test('elapsed duration follows the frontend language and preserves whole messages', () => {
  const card = loadCard();
  const ms = (18 * 60 + 7) * MINUTE;
  assert.equal(card._elapsed(ms), 'for 18h 7m');
  language(card, 'zh-Hans');
  assert.equal(card._elapsed(ms), '已持续 18小时7分钟');
  assert.equal(card._elapsed(30 * 1000), '刚刚');
  assert.equal(card._elapsed(-1), '刚刚');
  assert.equal(card._elapsed(25 * 60 * MINUTE), '已持续 1天1小时');
  assert.equal(card._elapsed(NaN), '—');
});

test('older browsers keep localised durations without DurationFormat or ListFormat', () => {
  for (const options of [
    { durationFormat: undefined },
    { durationFormat: undefined, listFormat: undefined },
    { durationFormat: class { constructor() { throw Error('unsupported'); } } },
  ]) {
    const card = loadCard(options);
    language(card, 'zh-Hans');
    assert.match(card._elapsed(67 * MINUTE), /^已持续 1小时\s*7分钟$/);
    assert.doesNotMatch(card._elapsed(67 * MINUTE), /for|hour|minute/);
    assert.equal(card._durationUnits({ minutes: 0 }), '0分钟');
  }
});

test('message locale aliases, unsupported locales and invalid locale tags fall back safely', () => {
  const card = loadCard();
  for (const tag of ['zh', 'zh_CN', 'zh-SG', 'zh-Hans-CN']) {
    language(card, tag);
    assert.equal(card._t('now'), '现在', tag);
  }
  for (const tag of ['zh-Hant', 'zh-TW', 'zh-HK', 'zh-MO', 'fr-FR']) {
    language(card, tag);
    assert.equal(card._t('now'), 'now', tag);
  }
  language(card, 'invalid locale');
  assert.doesNotThrow(() => card._elapsed(67 * MINUTE));
  assert.match(card._elapsed(67 * MINUTE), /^for /);
});

test('Home Assistant translates current and historical entity states first', () => {
  const card = loadCard();
  const lock = state('lock.front', 'locked');
  let calls = 0;
  card._hass.formatEntityState = (obj) => { calls++; return obj.state === 'locked' ? '已锁定' : '未锁定'; };
  assert.equal(card._stateText(lock), '已锁定');
  assert.equal(card._stateText({ ...lock, state: 'unlocked' }), '未锁定');
  assert.equal(calls, 2);
  card._hass.formatEntityState = () => { throw Error('mock formatter missing'); };
  card._hass.localize = (key) => ({
    'component.binary_sensor.entity_component.door.state.on': '已打开',
    'component.climate.entity_component._.state.auto': '自动',
    'state.default.unavailable': '不可用',
  })[key];
  assert.equal(card._stateText(state('binary_sensor.front', 'on', { device_class: 'door' })), '已打开');
  assert.equal(card._stateText(state('climate.lounge', 'auto')), '自动');
  assert.equal(card._stateText(state('climate.lounge', 'unavailable')), '不可用');
  assert.equal(card._stateText(state('sensor.custom', 'ready_to_go')), 'Ready to go');
});

test('duration, window and error text are translated and escaped for both placements', () => {
  const card = loadCard();
  card._build = () => {};
  card._update = () => {};
  card._maybeFetch = () => {};
  const s = stat(card, 'lock.front', { since: 'inline' });
  language(card, 'zh-Hans');
  card._hass.states[s.entity] = state(s.entity, 'locked');
  card._hass.formatEntityState = () => '<锁定>';
  const m = card._model(s, 0);
  assert.match(card._stateHTML(m, true), /已持续 18小时7分钟/);
  assert.match(card._stateHTML(m, true), /&lt;锁定&gt;/);
  assert.match(card._secondaryHTML(m), /已持续 18小时7分钟/);
  assert.match(card._secondaryHTML({ missing: true, stat: s }), /未找到实体/);
  card._config.hours = 168;
  assert.equal(card._windowLabel(), '7天');
  card._config.hours = 1.5;
  assert.equal(card._windowLabel(), '1.5小时');
  assert.equal(card._t('trend_up', { change: '10%', duration: '24小时' }), '较24小时前上升 10%');
});

test('changing locale or loaded translations rerenders without entity changes or history refetch', () => {
  const card = loadCard();
  card._config = { stats: [], hours: 24 };
  card._built = true;
  let updates = 0;
  let historyCalls = 0;
  card._update = () => { updates++; };
  card._lastFetch = NOW;
  const en = { states: {}, language: 'en-GB', locale: { language: 'en-GB' }, callWS: () => { historyCalls++; } };
  card.hass = en;
  assert.equal(updates, 1);
  card.hass = { ...en };
  assert.equal(updates, 1);
  const zh = { ...en, language: 'zh-Hans', locale: { language: 'zh-Hans' } };
  card.hass = zh;
  assert.equal(updates, 2);
  card.hass = { ...zh, localize: () => 'translation now loaded' };
  assert.equal(updates, 3);
  zh.locale.language = 'en-GB';
  card.hass = zh;
  assert.equal(updates, 4);
  card.hass = { ...zh, formatEntityState: () => 'new formatter' };
  assert.equal(updates, 5);
  card.hass = { ...zh, config: { time_zone: 'Australia/Brisbane' } };
  assert.equal(updates, 6);
  assert.equal(historyCalls, 0);
});

test('time formatting respects 12/24-hour and server time zone preferences', () => {
  const card = loadCard();
  card._hass.config = { time_zone: 'UTC' };
  card._hass.locale = { language: 'en-US', time_format: '24', time_zone: 'server' };
  assert.equal(card._timeFmt(Date.parse('2026-12-31T13:05:00Z')), '13:05');
  card._hass.locale = { ...card._hass.locale, time_format: '12' };
  assert.match(card._timeFmt(Date.parse('2026-12-31T13:05:00Z')), /1:05.*PM/);
  card._hass.locale = { language: 'zh-Hans', time_format: 'system', time_zone: 'server' };
  const time = Date.parse('2026-12-31T13:05:00Z');
  const system12 = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12;
  assert.equal(card._timeFmt(time), new Intl.DateTimeFormat('zh-Hans', {
    hour: 'numeric', minute: '2-digit', hourCycle: system12 ? 'h12' : 'h23', timeZone: 'UTC',
  }).format(new Date(time)));
  card._hass.locale = { language: 'en-US', time_format: '24', time_zone: 'server' };
  assert.equal(card._timeFmt(Date.parse('2026-12-31T00:05:00Z')), '00:05');
});

test('all enabled climate modes are active in values and history without colouring dry moisture sensors', () => {
  const card = loadCard();
  card._build = () => {};
  card._update = () => {};
  card._maybeFetch = () => {};
  const s = stat(card, 'climate.lounge');
  for (const mode of ['auto', 'cool', 'heat', 'heat_cool', 'dry', 'fan_only']) {
    card._hass.states[s.entity] = state(s.entity, mode);
    card._series.set(s.entity, [{ t: NOW - 60000, s: mode }]);
    const m = card._model(s, 0);
    assert.equal(m.active, true, mode);
    assert.match(card._stateHTML(m, true), /<i class="on"/, mode);
  }
  for (const mode of ['off', 'unknown', 'unavailable']) {
    card._hass.states[s.entity] = state(s.entity, mode);
    assert.equal(card._model(s, 0).active, false, mode);
  }
  const binary = stat(card, 'binary_sensor.water');
  card._hass.states[binary.entity] = state(binary.entity, 'dry');
  assert.equal(card._model(binary, 0).active, false);
  card._hass.states[binary.entity] = state(binary.entity, 'on');
  assert.equal(card._model(binary, 0).active, true);
});
