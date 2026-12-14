const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
if (process.argv.length === 2) {
  const { spawnSync } = require('node:child_process');
  for (const mode of ['legacy', 'v3', 'v3-import-failed', 'v3-exports-failed', 'v3-dispatcher-failed']) {
    const result = spawnSync(process.execPath, ['--experimental-vm-modules', __filename, mode], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status ?? 1);
  }
  process.exit(0);
}
const mode = process.argv[2], v3 = mode.startsWith('v3');
const imports = [], nativeIds = [];
let tick, nativeLogouts = 0, generated = 0, requestId = 0, failLogin = false, userLoads = 0;
const calls = [], created = [], browserUrls = [], events = {}, nativeActions = [];
const deliveryFailures = new Map(), delivered = [];
const timers = new Map();
const loginInput = Symbol('native login input');
const loginOrigin = new URL('https:' + '//' + 'oauth.accounts.hytale.com').origin;
class FixtureUrl {
  constructor(input) {
    if (input !== loginInput) return new URL(input);
    this.origin = loginOrigin;
    this.searchParams = new Map([['state', 'native-state'], ['code_challenge', 'native-pkce']]);
    this.href = this;
  }
}
let timerId = 0, fastSwitch = 0, automaticSwitch = false, automaticSignIn = false, signInAttempts = 0, disconnected = false, loadGate, urlGate, commandGate, stateGate, refresh, observerOpts, bodyClicks = 0;
let verifyReadiness = false, rejectAdd = false, rejectSelect = false, addRejection, holdFailedLogin = false;
let nativeGate, nativeFailure, logoutGate, verificationGate, now = Date.now(), completed = false, reloads = 0;
process.on('beforeExit', () => {
  if (!completed && !process.exitCode) {
    console.error('FAIL frontend checks did not finish (an unresolved promise cannot silently pass)');
    process.exitCode = 1;
  }
});
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function immediateUpdate() {
  assert.equal(timers.size, 1, 'exactly one update is scheduled without an idle interval tick');
  const [id, task] = [...timers][0];
  assert.equal(task.delay, 0, 'the scheduled update starts immediately');
  timers.delete(id);
  return task.fn();
}
async function expireWait() {
  await new Promise(setImmediate);
  const waiting = [...timers].filter(([, task]) => task.delay > 25);
  assert.equal(waiting.length, 1, 'stalled work has exactly one bounded wait');
  const [id, task] = waiting[0];
  assert(task.delay <= 6000, 'frontend deadline precedes the helper acknowledgement deadline');
  timers.delete(id); now += task.delay; task.fn();
  await new Promise(setImmediate);
}
const accountB = { uuid: 'accountB-profile', username: 'accountB' };
const accountA = { uuid: 'accountA-profile', username: 'accountA' };
let nativeProfile = accountB;
let logoutFailure = false, verificationFailures = 0, verifications = 0;
const user = { getUserProfile: accountB, async load() { userLoads++; const profile = nativeProfile; await loadGate; this.getUserProfile = profile; } };
const state = { stores: [{ id: 'accountB', label: 'accountB' }, { id: 'accountA', label: 'accountA' }],
  active: 'accountB', selected: 'accountB', profile: accountB.uuid, busy: false, holdLogin: false, login: null };
const window = {
  go: { account: { Service: {
    GenerateOauthURL: async () => { generated++; await urlGate; if (failLogin) throw Error('native login failed'); return loginInput; },
    LogoutUser: async () => { nativeLogouts++; await logoutGate; if (logoutFailure) throw Error('native logout failed'); nativeProfile = null; },
    IsUserLoggedIn: async () => { verifications++; await verificationGate; if (verificationFailures > 0) { verificationFailures--; throw Error('verification unavailable'); } return !!nativeProfile; },
    HasValidSession: async () => true,
    CheckNetworkMode: async (automatic, source) => {
      nativeActions.push(source);
      await nativeGate;
      if (source === nativeFailure) throw Error('native recovery failed');
      if (automatic) { assert.equal(source, 'hya:stop'); nativeProfile = null; }
      if (automaticSwitch && source === 'hya:load') nativeProfile = accountA;
    }
  } }, user: { Service: { GetUserProfile: async () => nativeProfile } } },
  runtime: { BrowserOpenURL: url => browserUrls.push(url), EventsOn: (name, fn) => { events[name] = fn; }, EventsEmit: name => { reloads++; events[name]?.(); } }
};
const legacyGo = window.go, legacyRuntime = window.runtime;
if (v3) {
  delete window.go; delete window.runtime;
  window._wails = { dispatchWailsEvent: event => {
    assert.deepEqual(JSON.parse(JSON.stringify(event)), { name: 'reload', data: [] }, 'v3 reload uses the existing native event object');
    legacyRuntime.EventsEmit(event.name);
  } };
  if (mode === 'v3-dispatcher-failed') delete window._wails;
}
// shortcut: only the selectors/events used here are modeled; extend when production needs more DOM APIs.
function element(className = '') {
  return { className, dataset: {}, children: [], handlers: {}, attrs: {},
    get attributes() { return Object.keys(this.attrs).map(name => ({ name })); },
    append(child) { child.parent = this; this.children.push(child); },
    after(sibling) { sibling.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, sibling); },
    setAttribute(name, value) { this.attrs[name] = value; },
    removeAttribute(name) { delete this.attrs[name]; },
    hasAttribute(name) { return Object.hasOwn(this.attrs, name); },
    toggleAttribute(name, enabled) { if (enabled) this.attrs[name] = ''; else delete this.attrs[name]; },
    addEventListener(name, fn, capture = false) { this.handlers[name] = { fn, capture }; },
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; },
    matches(selector) {
      if (selector === '[data-native-store]') return Object.hasOwn(this.dataset, 'nativeStore');
      if (selector === '[data-native-logout]') return Object.hasOwn(this.dataset, 'nativeLogout');
      if (selector.startsWith('#')) return this.id === selector.slice(1);
      assert(selector.startsWith('.') && !selector.includes(' '), 'unsupported fixture selector: ' + selector);
      return this.className.split(' ').includes(selector.slice(1));
    },
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
    closest(selector) {
      const parts = selector.split(' '), last = parts.pop();
      for (let node = this; node; node = node.parent) {
        if (node.matches(last) && (!parts.length || node.parent?.closest(parts.join(' ')))) return node;
      }
      return null;
    }
  };
}
const document = element(), body = element(), login = element('login__container'), app = element();
document.documentElement = element(); document.append(document.documentElement);
if (v3) document.documentElement.setAttribute('data-v3', '');
document.body = body; document.documentElement.append(body); body.append(login); body.append(app);
body.click = () => { bodyClicks++; };
app.id = 'app'; app.__vue_app__ = { config: { globalProperties: { $pinia: { _s: new Map() } } } };
const nativeScript = element(); nativeScript.src = 'http://wails.localhost/assets/index-renamed.js'; body.append(nativeScript);
document.currentScript = { src: 'http://127.0.0.1:1234/cap/ui.js' };
document.createElement = tag => { created.push(tag); return element(); };
document.createElementNS = (ns, tag) => { created.push(tag); const node = element(); node.ns = ns; return node; };
const dropdown = element('launch-game__profile-dropdown'), list = element('hy-dropdown__list');
const nativeRow = element('hy-dropdown__item'); nativeRow.setAttribute('data-v-native', ''); list.append(nativeRow); dropdown.append(list);
const play = element('launch-game__play-hytale'), playButton = element('hybutton-split__main'), playLabel = element();
play.append(playButton); playButton.append(playLabel);
let nativePlays = 0;
playButton.addEventListener('click', () => { nativePlays++; });
function dispatch(target, type = 'click', key) {
  const event = { target, key, defaultPrevented: false, stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.stopped = true; }, stopImmediatePropagation() { this.stopped = true; } };
  const capture = document.handlers[type];
  if (capture) { assert.equal(capture.capture, true, 'Play protection must run before native handlers'); capture.fn(event); }
  for (let node = target; node && !event.stopped; node = node.parent) {
    if (!node.handlers[type]?.capture) node.handlers[type]?.fn(event);
  }
  return event;
}
const rows = () => list.querySelectorAll('[data-native-store]');
const actionRow = () => rows().at(-1);
async function command(action, store) {
  const row = ['add', 'cancel'].includes(action) ? actionRow() : rows().find(row => row.dataset.nativeStore === store);
  assert(row, 'account action must have a rendered row');
  dispatch(row.children[0]);
  await new Promise(setImmediate);
}
const playBlocked = () => {
  const before = nativePlays, event = dispatch(playLabel);
  assert.equal(event.stopped, event.defaultPrevented, 'blocked Play stops native propagation too');
  assert.equal(nativePlays - before, event.defaultPrevented ? 0 : 1, 'verified Play retains the native handler');
  return event.defaultPrevented;
};
const source = fs.readFileSync('Launcher/NativeDropdown.js', 'utf8');
const location = { origin: 'http://wails.localhost', pathname: '/launch-game' };
state.session = { request: 'startup-run', operation: 'run' }; state.busy = true;
user.getUserProfile = null;
vm.runInNewContext(source, {
  location, window, document, URL: FixtureUrl, AbortSignal,
  Date: class extends Date { static now() { return now; } },
  MutationObserver: class { constructor(fn) { refresh = fn; } observe(_target, opts) { observerOpts = opts; } },
  setInterval: (fn, delay) => { assert.equal(delay, 1000, 'idle polling remains at one second'); tick = fn; },
  setTimeout: (fn, delay) => { timers.set(++timerId, { fn, delay }); return timerId; },
  clearTimeout: id => timers.delete(id),
  alert: message => { if (!rejectAdd && !rejectSelect) throw Error(message); addRejection = message; },
  fetch: async (url, options) => {
    if (options.body) {
      const data = JSON.parse(options.body); calls.push(data); await commandGate;
      const failureKey = data.request ?? data.loginRequest;
      if (deliveryFailures.get(failureKey)) {
        deliveryFailures.set(failureKey, deliveryFailures.get(failureKey) - 1);
        throw Error('command POST failed before delivery');
      }
      if (data.action === 'add' && rejectAdd && data.request !== state.readyRequest) return { ok: false, status: 400 };
      if (data.action === 'select' && rejectSelect) return { ok: false, status: 400 };
      if (verifyReadiness && data.action === 'ready' && data.readyRequest === state.readyRequest) {
        state.profile = data.profile;
        state.readyRequest = 'verified-after-event';
      }
      delivered.push(data);
      if (data.action === 'add') state.login = 'login-' + ++requestId;
      if ((data.action === 'cancel' || (data.action === 'login-failed' && !holdFailedLogin)) && data.loginRequest === state.login) state.login = null;
      if (automaticSwitch && data.action === 'select') {
        state.busy = true; state.session = { request: 'fast-' + ++fastSwitch + '-stop', operation: 'stop' };
      }
      if (automaticSwitch && data.action === 'session-result') {
        const stages = ['stop', 'load', 'run'];
        const next = stages[stages.indexOf(state.session.operation) + 1];
        state.session = next ? { request: 'fast-' + fastSwitch + '-' + next, operation: next } : null;
        if (!next) {
          state.busy = false; state.active = state.selected = 'accountA'; state.profile = accountA.uuid;
        }
      }
      if (automaticSignIn && data.action === 'retry-signin') {
        assert.equal(data.request, state.signInRecovery, 'automatic sign-in retry uses the current helper request');
        assert(!state.busy, 'automatic sign-in retries cannot overlap');
        state.busy = true; state.signInRecovery = 'sign-in-retry-' + ++signInAttempts;
        state.session = { request: state.signInRecovery + '-stop', operation: 'stop' };
      }
      if (automaticSignIn && data.action === 'session-result') {
        assert.equal(data.request, state.session.request);
        const stages = ['stop', 'clear', 'run'];
        const next = data.success === true && stages[stages.indexOf(state.session.operation) + 1];
        if (next) state.session = { request: state.signInRecovery + '-' + next, operation: next };
        else {
          state.session = null; state.busy = false;
          if (data.success === true && data.loggedIn === false) {
            state.signInRecovery = null; state.holdLogin = false; state.active = 'pending-sign-in';
          }
        }
      }
      if (data.action === 'ready' && data.loginRequest === state.login) {
        state.login = null; state.active = state.selected = data.username; state.profile = data.profile;
      }
    }
    if (!options.body && disconnected) throw Error('helper disconnected');
    return { ok: true, json: async () => {
      const next = structuredClone(state), gate = stateGate;
      stateGate = null;
      await gate;
      return next;
    } };
  }
}, { importModuleDynamically: async asset => {
  imports.push(asset);
  assert.equal(asset, 'http://wails.localhost/assets/_plugin-vue_export-helper-DV7EPh4D.js', 'helper import stays on the native origin');
  if (mode === 'v3-import-failed') throw Error('helper unavailable');
  const methods = new Map([
    [3368857785, legacyGo.account.Service.CheckNetworkMode], [1620947387, legacyGo.account.Service.GenerateOauthURL],
    [610529274, legacyGo.account.Service.HasValidSession], [1936072634, legacyGo.account.Service.IsUserLoggedIn],
    [2849768493, legacyGo.account.Service.LogoutUser], [3574846720, legacyGo.user.Service.GetUserProfile]
  ]);
  const module = new vm.SyntheticModule(['w', 'v', 'u'], function () {
    this.setExport('w', (...args) => {
      const id = args.shift(); nativeIds.push(id);
      assert(methods.has(id), 'only verified native method IDs may be called');
      return methods.get(id)(...args);
    });
    this.setExport('v', legacyRuntime.EventsOn);
    this.setExport('u', mode === 'v3-exports-failed' ? undefined : legacyRuntime.BrowserOpenURL);
  });
  await module.link(() => { throw Error('unexpected helper dependency'); });
  await module.evaluate();
  return module;
} });
(async () => {
  await new Promise(setImmediate); // Allow the initial asynchronous poll to finish.
  if (mode.endsWith('-failed')) {
    assert.equal(imports.length, 1);
    assert.equal(tick, undefined, 'failed v3 bootstrap never polls or enables account readiness');
    assert.equal(document.documentElement.hasAttribute('data-account-ready'), false, 'failed v3 bootstrap retains the static Play gate');
    assert(playBlocked(), 'failed v3 bootstrap also stops native Play propagation');
    assert.equal(calls.length + nativeActions.length + nativeIds.length + browserUrls.length, 0, 'failed v3 bootstrap starts no native or helper work');
    completed = true;
    console.log('PASS ' + mode + ' keeps Play gated');
    return;
  }
  assert.equal(imports.length, v3 ? 1 : 0, 'legacy uses its globals and v3 reuses exactly one helper');
  assert.equal(calls.length, 0, 'run received first waits for Pinia without acknowledging a result');
  assert.equal(nativeActions.length, 0, 'waiting for Pinia does not start native tasks');
  assert(playBlocked(), 'Play stays blocked while the user store is unavailable');
  const waiting = [...timers.entries()].at(-1);
  assert(waiting && waiting[1].delay <= 25, 'unready store retries without a one-second transition delay');
  app.__vue_app__.config.globalProperties.$pinia._s.set('user', user);
  deliveryFailures.set('startup-run', 1);
  timers.delete(waiting[0]); await waiting[1].fn();
  const recovered = calls.at(-1);
  assert.deepEqual(recovered, { action: 'session-result', request: 'startup-run', success: true,
    profile: accountB.uuid, username: accountB.username, loggedIn: true }, 'first run recovers from the mounted store with renamed frontend assets');
  assert.equal(user.getUserProfile, accountB, 'recovery loads the native profile into the existing frontend');
  assert.equal(delivered.length, 0, 'failed recovery response has not reached the helper');
  assert(playBlocked(), 'lost recovery response keeps Play blocked');
  const retry = [...timers.entries()].at(-1);
  assert(retry && retry[1].delay <= 25, 'recovery response retries immediately');
  timers.delete(retry[0]); await retry[1].fn();
  assert.deepEqual(delivered.at(-1), recovered, 'recovery retries the original result');
  assert.deepEqual(nativeActions, ['hya:run!'], 'first run starts native tasks exactly once across retries');
  assert.equal(userLoads, 1, 'first run reloads the mounted store exactly once across retries');
  assert.equal(nativeLogouts, 0); assert.equal(browserUrls.length, 0);
  state.session = null;
  await tick();
  assert.equal(calls.at(-1).action, 'ready', 'initial native startup can report readiness while the helper is busy');
  user.getUserProfile = null;
  await tick(); now += 3000; await tick();
  assert.equal(calls.at(-1).profile, null, 'signed-out startup can confirm the native sign-in screen while busy');
  user.getUserProfile = accountB; state.busy = false;
  calls.length = delivered.length = nativeActions.length = 0;
  await tick();
  assert.deepEqual(created, ['style'], 'native sign-in receives no account controls');
  assert.equal(document.querySelector('.launch-game__profile-dropdown'), null);
  assert.equal(login.children.length, 0, 'native sign-in receives no addon children');
  login.remove(); body.append(dropdown); body.append(play); refresh();
  assert.deepEqual(rows().map(row => [row.dataset.nativeStore, row.children[0].textContent]),
    [['accountB', 'accountB'], ['accountA', 'accountA'], ['', 'Add account']], 'only usable saved accounts and Add render');
  for (const row of rows()) {
    assert.equal(row.className, 'hy-dropdown__item'); assert.equal(row.attrs['data-v-native'], '');
    assert.equal(row.attrs.role, 'option'); assert.equal(row.attrs['aria-disabled'], 'false'); assert.equal(row.tabIndex, 0);
    assert.equal(row.attrs['aria-selected'], String(row.dataset.nativeStore === state.active));
  }
  const initialRows = rows(); refresh();
  assert.deepEqual(rows(), initialRows, 'unchanged refresh reuses existing rows');
  assert(list.children.includes(nativeRow), 'refresh preserves the original native row');
  assert(!playBlocked(), 'verified matching account permits native Play');
  for (const change of [{ busy: true }, { holdLogin: true }, { selected: 'accountA' }, { profile: null }, { profile: accountA.uuid }]) {
    const original = { ...state }; Object.assign(state, change); await tick();
    assert(playBlocked(), 'Play blocked for ' + JSON.stringify(change));
    if (change.busy) {
      const before = calls.length;
      await command('select', 'accountA'); await command('add');
      assert.equal(calls.length, before, 'busy rows cannot invoke account commands');
      assert(rows().every(row => row.attrs['aria-disabled'] === 'true' && row.tabIndex === -1));
    }
    Object.assign(state, original); await tick();
    assert(!playBlocked(), 'verified state restores native Play');
  }
  user.getUserProfile = null;
  assert(playBlocked(), 'missing native identity blocks Play'); user.getUserProfile = accountB;
  disconnected = true; await tick();
  assert(playBlocked(), 'disconnected helper blocks Play'); disconnected = false; await tick();
  assert(!playBlocked(), 'verified reconnection restores native Play');
  const beforeIgnoredKey = calls.length;
  dispatch(rows()[1], 'keydown', 'Escape');
  assert.equal(calls.length, beforeIgnoredKey, 'unrelated keys do not select an account');
  let releaseCommand; commandGate = new Promise(resolve => { releaseCommand = resolve; });
  const selecting = command('select', 'accountA');
  assert(playBlocked(), 'pending command blocks Play before the helper responds');
  assert.deepEqual(calls.at(-1), { action: 'select', store: 'accountA' }, 'saved-row click invokes select for its store');
  const beforePendingClick = calls.length; dispatch(actionRow());
  assert.equal(calls.length, beforePendingClick, 'pending command blocks a second row action');
  releaseCommand(); await selecting; commandGate = null;
  assert(!playBlocked(), 'completed command permits Play only after re-verification');
  dispatch(rows()[1], 'keydown', ' '); await new Promise(setImmediate);
  assert.deepEqual(calls.at(-1), { action: 'select', store: 'accountA' }, 'Space selects the saved account');
  dispatch(rows()[0], 'keydown', 'Enter'); await new Promise(setImmediate);
  assert.deepEqual(calls.at(-1), { action: 'select', store: 'accountB' }, 'Enter selects the correct saved account');
  {
    const savedRows = rows().slice(0, -1);
    assert.equal(actionRow().querySelector('[data-native-logout]'), null, 'Add row renders no logout icon');
    for (const row of savedRows) {
      const btn = row.querySelector('[data-native-logout]');
      assert(btn && btn.type === 'button' && btn.dataset.nativeLogout === row.dataset.nativeStore, 'each saved account row renders a logout button');
      assert.equal(btn.attrs['aria-label'], 'Logout ' + row.children[0].textContent);
      assert.equal(btn.disabled, false); assert.equal(btn.tabIndex, 0);
      const svg = btn.children[0];
      assert(svg && svg.ns === 'http://www.w3.org/2000/svg' && svg.attrs.viewBox === '0 0 24 24' && svg.children.length === 3,
        'logout button renders an inline SVG vector icon');
    }
    const beforeLogoutClicks = calls.length;
    dispatch(savedRows[1].querySelector('[data-native-logout]')); await new Promise(setImmediate);
    assert.deepEqual(calls.slice(beforeLogoutClicks), [{ action: 'logout', store: 'accountA' }],
      'clicking an inactive row logout icon requests logout without selecting that row');
    dispatch(savedRows[0].querySelector('[data-native-logout]'), 'keydown', 'Enter'); await new Promise(setImmediate);
    assert.deepEqual(calls.at(-1), { action: 'logout', store: 'accountB' },
      'keyboard activation on the active row logout icon requests logout without selecting');
  }
  const beforeAdd = calls.length;
  let releaseState;
  stateGate = new Promise(resolve => { releaseState = resolve; });
  await command('add');
  assert.equal(stateGate, null, "Add's final state response is held while other polls remain available");
  await tick(); await tick();
  assert.deepEqual(calls[beforeAdd], { action: 'add' }, 'Add click invokes add without a store');
  assert.equal(actionRow().children[0].textContent, 'Cancel login');
  assert.equal(rows().length, state.stores.length + 1, 'Cancel reuses the Add row without an extra control');
  assert.equal(actionRow().attrs['aria-disabled'], 'false'); assert.equal(actionRow().tabIndex, 0);
  assert.equal(rows()[0].attrs['aria-disabled'], 'true', 'switching stays disabled during login');
  const beforeDisabledClick = calls.length;
  await command('select', 'accountA');
  assert.equal(calls.length, beforeDisabledClick, 'login disables saved-account selection');
  assert.equal(generated, 1); assert.equal(browserUrls.length, 1, 'one Add opens the default browser exactly once');
  const authorization = browserUrls[0];
  assert.equal(authorization.origin, loginOrigin);
  assert.equal(authorization.searchParams.get('state'), 'native-state');
  assert.equal(authorization.searchParams.get('code_challenge'), 'native-pkce');
  assert.equal(authorization.searchParams.get('prompt'), 'login');
  assert.equal(nativeLogouts, 0, 'Add does not log out the existing account');
  assert.equal(state.active, 'accountB', 'existing account stays active until browser authentication succeeds');
  assert(!calls.some(call => call.loginRequest), 'do not save old profile as a fresh login before the callback');
  nativeProfile = accountA; events.reload();
  releaseState(); await new Promise(setImmediate); await tick();
  assert.equal(state.login, null, "one completion event during Add's final state request finishes login");
  assert.deepEqual(calls.at(-1), { action: 'ready', profile: accountA.uuid, username: 'accountA', loginRequest: 'login-1' });
  assert.equal(state.active, 'accountA');
  assert.equal([...timers.values()].at(-1).delay, 0, 'completion refreshes the Add row without waiting for the idle poll');
  await tick(); assert.equal(actionRow().children[0].textContent, 'Add account', 'completion restores the existing Add row');
  assert(!playBlocked(), 'one completion event restores Play after the completed login is verified');
  assert.equal(browserUrls.length, 1, 'completion during the pending Add does not reopen the browser');
  deliveryFailures.set('login-2', 1);
  await command('add'); await tick(); events.profile_changed(); await tick();
  assert.equal(calls.at(-1).loginRequest, 'login-2', 'same-account login is confirmed by the native callback too');
  const completion = calls.at(-1);
  assert(playBlocked(), 'failed account completion keeps Play blocked');
  await tick();
  assert.deepEqual(delivered.at(-1), completion, 'account completion retries the same request and identity');
  assert(playBlocked(), 'Play stays blocked until the completed transition is read back');
  await tick();
  assert(!playBlocked(), 'Play resumes after the retried completion is verified');
  assert.equal(browserUrls.length, 2);
  await tick();
  failLogin = true; await command('add'); await tick();
  assert.equal(calls.at(-1).action, 'login-failed'); assert.equal(state.active, 'accountA');
  assert.equal(calls.at(-1).loginRequest, 'login-3', 'login failure is bound to its attempt');
  assert.equal([...timers.values()].at(-1).delay, 0, 'login failure begins native recovery immediately');
  assert.equal(browserUrls.length, 2, 'failed native URL generation preserves the current account');
  await tick();
  assert(!calls.slice(beforeAdd).some(call => ['select', 'logout'].includes(call.action)), 'Add never requests a launcher switch or logout');
  failLogin = false;
  await command('add'); await tick();
  assert(playBlocked(), 'Play is blocked while browser login is pending');
  commandGate = new Promise(resolve => { releaseCommand = resolve; });
  dispatch(actionRow(), 'keydown', 'Enter'); await new Promise(setImmediate);
  events.reload(); const cancellingPoll = tick(); await new Promise(setImmediate);
  assert(!calls.some(call => call.loginRequest === 'login-4' && call.action === 'ready'), 'completion during pending cancellation cannot confirm the login');
  releaseCommand(); commandGate = null; await cancellingPoll; await new Promise(setImmediate); await tick();
  assert(calls.some(call => call.action === 'cancel' && call.loginRequest === 'login-4'), 'keyboard activates Cancel on the reused row');
  assert.equal(state.login, null); assert.equal(state.active, 'accountA'); assert.equal(state.selected, 'accountA');
  assert.equal(actionRow().children[0].textContent, 'Add account'); assert(!playBlocked(), 'verified current account can Play after cancellation');
  assert.equal(rows()[0].attrs['aria-disabled'], 'false', 'switching is enabled again');
  events.reload(); await tick();
  assert(!calls.some(call => call.loginRequest === 'login-4' && call.action === 'ready'), 'late event after cancel cannot complete the cancelled login');
  await command('add'); await immediateUpdate();
  let releaseLoad; loadGate = new Promise(resolve => { releaseLoad = resolve; });
  assert.equal(timers.size, 0, 'browser login is idle before the completion starts a profile load');
  events.profile_changed(); const oldCompletion = immediateUpdate(); await new Promise(setImmediate);
  await command('cancel'); await command('add');
  releaseLoad(); await oldCompletion; loadGate = null;
  assert(!calls.some(call => call.action === 'ready' && ['login-5', 'login-6'].includes(call.loginRequest)),
    'an in-flight old profile load cannot complete a cancelled or newer login');
  await immediateUpdate();
  assert.equal(timers.size, 0, 'the newer browser login waits quietly for its own completion');
  events.reload(); await immediateUpdate();
  assert.equal(calls.at(-1).loginRequest, 'login-6', 'a fresh native event completes the newer login');
  await tick();
  let releaseUrl; urlGate = new Promise(resolve => { releaseUrl = resolve; });
  await command('add'); const oldOpen = tick(); await new Promise(setImmediate);
  events.reload();
  const beforeCancelledOpen = browserUrls.length;
  await command('cancel'); await command('add');
  releaseUrl(); await oldOpen; urlGate = null;
  assert.equal(browserUrls.length, beforeCancelledOpen, 'cancelled URL generation cannot open the browser after retry');
  await tick();
  assert(!calls.some(call => call.action === 'ready' && call.loginRequest === 'login-8'), 'events before the new browser login opens cannot complete it');
  dispatch(actionRow()); await new Promise(setImmediate); await tick();
  let rejectUrl;
  urlGate = new Promise((resolve, reject) => { rejectUrl = reject; });
  await command('add'); const oldFailure = tick(); await new Promise(setImmediate);
  await command('cancel'); await command('add');
  rejectUrl(Error('old authentication failed')); await oldFailure; urlGate = null;
  assert(!calls.some(call => call.action === 'login-failed' && ['login-9', 'login-10'].includes(call.loginRequest)),
    'late URL failure cannot cancel a newer login');
  await tick(); events.reload(); await tick(); await tick();
  const browserCount = browserUrls.length;
  for (const operation of ['stop', 'load', 'run']) {
    state.session = { request: 'switch-' + operation, operation }; state.busy = true;
    await tick(); await tick();
    assert.equal(calls.at(-1).action, 'session-result');
    assert.equal(calls.at(-1).request, 'switch-' + operation);
    assert.equal(calls.at(-1).success, true);
    assert.equal(calls.at(-1).profile, operation === 'stop' ? null : accountA.uuid);
  }
  assert.deepEqual(nativeActions, ['hya:stop', 'hya:load', 'hya:run!'], 'each native stage executes once');
  assert.equal(user.getUserProfile.uuid, accountA.uuid, 'native account state is reloaded into the existing frontend');
  assert.equal(nativeLogouts, 0, 'switching never revokes a saved session');
  assert.equal(browserUrls.length, browserCount, 'switching does not open a browser');
  state.session = null; state.logout = 'logout-current';
  await tick(); await tick();
  assert.equal(nativeLogouts, 1, 'native logout executes exactly once');
  assert.equal(calls.at(-1).action, 'logout-result');
  assert.equal(calls.at(-1).success, true);
  state.logout = null;
  nativeProfile = accountA; // An unusable fallback can still leave a cached profile.
  state.session = { request: 'clear-cached-account', operation: 'clear' };
  await tick(); await tick();
  assert.equal(calls.at(-1).success, true); assert.equal(calls.at(-1).loggedIn, false);
  const beforeSignedOutRun = nativeActions.length;
  state.session = { request: 'signed-out-ui', operation: 'run' };
  await tick();
  assert.equal(calls.at(-1).success, true, 'signed-out resume remains a valid sign-in UI refresh');
  assert.equal(calls.at(-1).loggedIn, false); assert.equal(calls.at(-1).profile, null);
  assert(playBlocked(), 'signed-out resume cannot enable Play');
  assert.equal(nativeActions.length, beforeSignedOutRun, 'sign-in refresh never starts account background tasks');
  assert.equal(user.getUserProfile, null, 'native sign-in clears the existing frontend profile');
  assert.equal(nativeLogouts, 1, 'clearing cached state never logs out a fallback account');
  assert.equal(browserUrls.length, browserCount, 'logout and sign-in refresh never open the browser automatically');
  dropdown.remove(); play.remove(); body.append(login);
  const beforeSignIn = created.length; refresh(); await tick();
  assert.equal(created.length, beforeSignIn, 'returning to native sign-in creates no addon controls');
  assert.equal(document.querySelectorAll('[data-native-store]').length, 0);
  assert.equal(login.children.length, 0, 'native sign-in stays free of Choose/Add account controls');
  login.remove(); body.append(dropdown); body.append(play); refresh();
  state.session = null; state.busy = false; state.login = null;
  for (const operation of ['stop', 'load', 'run', 'clear', 'logout']) {
    timers.clear();
    nativeProfile = user.getUserProfile = accountA;
    const request = 'retry-' + operation;
    if (operation === 'logout') state.logout = request;
    else state.session = { request, operation };
    state.busy = true;
    deliveryFailures.set(request, 1);
    const beforeActions = nativeActions.length, beforeLogouts = nativeLogouts;
    await tick();
    const completed = calls.at(-1);
    assert.equal(completed.request, request);
    assert.equal(completed.success, true, 'native operation succeeds before result delivery fails');
    assert(!delivered.some(call => call.request === request), 'the first result never reaches the helper');
    assert(playBlocked(), 'failed delivery keeps Play blocked');
    const scheduled = [...timers.entries()].at(-1);
    assert(scheduled && scheduled[1].delay <= 25, 'failed result delivery retains immediate transition scheduling');
    nativeProfile = accountB;
    timers.delete(scheduled[0]); await scheduled[1].fn();
    assert.deepEqual(delivered.at(-1), completed, 'retry delivers the original completed result');
    await tick();
    assert.deepEqual(calls.at(-1), completed, 'keep reporting the cached result while the helper requests it');
    assert.equal(nativeActions.length - beforeActions, operation === 'logout' ? 0 : 1, 'each session operation executes exactly once across retries');
    assert.equal(nativeLogouts - beforeLogouts, operation === 'logout' ? 1 : 0, 'native logout executes exactly once across retries');
    const replacement = request + '-new';
    if (operation === 'logout') state.logout = replacement;
    else state.session = { request: replacement, operation };
    deliveryFailures.set(replacement, 1);
    await tick();
    assert.equal(calls.at(-1).request, replacement, 'changed requests discard the previous completed result');
    assert.equal(nativeActions.length - beforeActions, operation === 'logout' ? 0 : 2, 'a new session request executes its own operation once');
    assert.equal(nativeLogouts - beforeLogouts, operation === 'logout' ? 2 : 0, 'a new logout request executes its own operation once');
    const reportedCount = calls.filter(call => [request, replacement].includes(call.request)).length;
    state.session = null; state.logout = null; state.busy = false;
    await tick();
    assert.equal(calls.filter(call => [request, replacement].includes(call.request)).length, reportedCount, 'withdrawn requests discard undelivered results');
  }
  for (const scenario of ['transient', 'persistent', 'failed']) {
    timers.clear();
    nativeProfile = user.getUserProfile = accountA;
    state.active = state.selected = 'accountA'; state.profile = accountA.uuid;
    state.logout = 'confirmation-' + scenario; state.busy = true;
    logoutFailure = scenario === 'failed';
    verificationFailures = scenario === 'transient' ? 1 : scenario === 'persistent' ? 4 : 0;
    const beforeLogouts = nativeLogouts, beforeVerifications = verifications;
    if (scenario === 'transient') deliveryFailures.set(state.logout, 1);
    await tick();
    assert.equal(nativeLogouts - beforeLogouts, 1);
    assert.equal(calls.at(-1).request, state.logout);
    assert.equal(calls.at(-1).success, scenario === 'failed' ? false : null,
      'verification failure is distinct from a failed LogoutUser');
    assert(playBlocked(), 'unconfirmed logout keeps Play blocked despite the cached UI profile');
    for (let retry = 0; retry < 3; retry++) {
      const scheduled = [...timers.entries()].at(-1);
      assert(scheduled && scheduled[1].delay <= 25, 'logout confirmation retries without a one-second wait');
      timers.delete(scheduled[0]); await scheduled[1].fn();
    }
    assert.equal(nativeLogouts - beforeLogouts, 1, 'verification and result retries never repeat LogoutUser');
    assert.equal(calls.at(-1).success, scenario === 'transient' ? true : scenario === 'failed' ? false : null);
    assert.equal(verifications - beforeVerifications, scenario === 'transient' ? 2 : scenario === 'persistent' ? 4 : 0,
      'only uncertain confirmation retries native verification');
    assert.equal(nativeProfile, scenario === 'failed' ? accountA : null);
    state.logout = null; state.busy = false;
    state.holdLogin = scenario === 'persistent';
    if (state.holdLogin) state.profile = null;
    await tick();
    if (scenario === 'persistent') assert(playBlocked(), 'timed-out confirmation remains blocked after the helper withdraws the request');
    verificationFailures = 0; logoutFailure = false; state.holdLogin = false;
  }
  assert.equal(browserUrls.length, browserCount, 'logout confirmation never opens an authentication browser');
  {
    timers.clear();
    nativeProfile = user.getUserProfile = accountA;
    state.active = state.selected = 'accountA'; state.profile = null;
    state.busy = state.holdLogin = true; state.logout = 'confirmed-recovery-logout';
    const beforeLogouts = nativeLogouts, beforeBrowsers = browserUrls.length;
    await tick();
    assert.equal(calls.at(-1).success, true, 'logout completes before recovery fails');
    state.logout = null; state.selected = null; nativeProfile = accountB;
    for (const operation of ['load', 'stop']) {
      state.session = { request: 'failed-confirmed-recovery-' + operation, operation };
      nativeFailure = 'hya:' + operation;
      await tick();
      assert.equal(calls.at(-1).success, false, 'failed recovery reports its native failure');
    }
    nativeFailure = null; state.session = null; state.busy = false;
    for (const cached of [accountA, null, accountB, accountA]) {
      user.getUserProfile = cached;
      await tick();
      assert(playBlocked(), 'confirmed logout recovery fence rejects cached or late frontend identity');
      assert(Object.hasOwn(document.documentElement.attrs, 'data-account-transition'), 'failed recovery keeps native sign-in concealed');
    }
    state.session = { request: 'confirmed-recovery-run', operation: 'run' }; state.busy = true;
    await tick();
    assert.equal(calls.at(-1).profile, accountB.uuid, 'fresh recovery reports the actual native account');
    state.session = null; state.busy = false; await tick();
    assert(playBlocked(), 'frontend success waits for helper verification to release the fence');
    state.holdLogin = false; state.active = state.selected = 'accountB'; state.profile = accountB.uuid;
    await tick(); assert(!playBlocked(), 'verified saved-account recovery restores Play');
    state.busy = state.holdLogin = true; state.profile = null; state.selected = null;
    for (const operation of ['clear', 'run']) {
      state.session = { request: 'confirmed-sign-in-' + operation, operation };
      await tick();
      assert.equal(calls.at(-1).success, true);
      assert.equal(calls.at(-1).loggedIn, false, 'final-account sign-in accepts a signed-out UI refresh');
    }
    state.session = null; state.busy = state.holdLogin = false; state.active = 'pending-sign-in';
    await tick();
    assert(!Object.hasOwn(document.documentElement.attrs, 'data-account-transition'), 'completed signed-out refresh reveals native sign-in');
    assert.equal(user.getUserProfile, null); assert(playBlocked(), 'sign-in remains signed out until authentication');
    assert.equal(nativeLogouts, beforeLogouts + 1, 'recovery retries never repeat confirmed logout');
    assert.equal(browserUrls.length, beforeBrowsers, 'recovery never starts browser authentication');
  }
  console.log('PASS confirmed logout recovery failures fence cached and late readiness and Play until verified recovery or signed-out UI refresh');
  for (const failure of ['ordinary', 'native deadline', 'refresh deadline']) {
    timers.clear();
    nativeProfile = user.getUserProfile = accountA;
    state.active = state.selected = 'accountA'; state.profile = null;
    state.busy = state.holdLogin = true; state.logout = 'final-sign-in-' + failure;
    const beforeLogouts = nativeLogouts, beforeBrowsers = browserUrls.length;
    await tick();
    assert.equal(calls.at(-1).success, true, 'final account completes native logout before sign-in failure');
    state.logout = null; state.selected = null;
    state.session = { request: 'final-sign-in-fault-' + failure, operation: failure === 'refresh deadline' ? 'run' : 'stop' };
    const gate = deferred();
    if (failure === 'ordinary') nativeFailure = 'hya:stop';
    else if (failure === 'native deadline') nativeGate = gate.promise;
    else loadGate = gate.promise;
    const stalled = tick();
    if (failure !== 'ordinary') await expireWait();
    await stalled;
    assert.equal(calls.at(-1).success, failure === 'ordinary' ? false : null);
    state.session = null; state.busy = false; state.signInRecovery = 'final-sign-in-recovery-' + failure;
    automaticSignIn = true;
    const beforeAttempts = signInAttempts;
    if (failure !== 'ordinary') {
      for (let i = 0; i < 3; i++) await tick();
      assert.equal(signInAttempts, beforeAttempts, 'recovery waits for outstanding native work and Pinia loads to settle');
    }
    disconnected = true; await tick();
    assert(playBlocked(), 'disconnect keeps the final-account recovery fence');
    assert(Object.hasOwn(document.documentElement.attrs, 'data-account-transition'), 'sign-in remains concealed during uncertainty');
    nativeGate = loadGate = null; gate.resolve(); await new Promise(setImmediate);
    assert.equal(signInAttempts, beforeAttempts, 'late completion and disconnection cannot release the fence or start recovery');
    disconnected = false;
    if (failure === 'ordinary') deliveryFailures.set(state.signInRecovery, 1);
    await tick(); // Automatic retry after reconnect; ordinary case first loses its command before delivery.
    if (failure === 'ordinary') {
      assert.equal(signInAttempts, beforeAttempts);
      await tick(); assert.equal(signInAttempts, beforeAttempts, 'lost retry commands observe backoff');
      now += 250; await tick();
    }
    assert.equal(signInAttempts, beforeAttempts + 1, 'the normal frontend exchange automatically retries confirmed sign-in recovery');
    if (failure === 'ordinary') {
      for (let attempt = 0; attempt < 9; attempt++) {
        await tick(); // Stop fails through the ordinary native service.
        assert.equal(state.busy, false); assert(state.signInRecovery); assert(state.holdLogin);
        const count = signInAttempts;
        await tick(); await tick();
        assert.equal(signInAttempts, count, 'repeated polls do not create an uncontrolled retry loop');
        const scheduled = [...timers.values()].at(-1);
        assert(scheduled.delay > 0 && scheduled.delay <= 30000, 'retry delay is positive and capped at thirty seconds');
        now += scheduled.delay; await tick();
        assert.equal(signInAttempts, count + 1, 'persistent ordinary failure remains retryable after bounded backoff');
      }
    }
    nativeFailure = null;
    const resumed = nativeActions.length;
    for (let stage = 0; stage < 3; stage++) {
      await tick();
      if (stage < 2) {
        assert(state.holdLogin, 'successful stop and clear keep the fence until fresh signed-out refresh');
        assert(playBlocked());
      }
    }
    await tick();
    assert.equal(state.signInRecovery, null); assert.equal(state.holdLogin, false);
    assert.equal(user.getUserProfile, null, 'fresh refresh clears cached identity before exposing sign-in');
    assert(!Object.hasOwn(document.documentElement.attrs, 'data-account-transition'), 'automatic successful recovery reveals native sign-in');
    assert(playBlocked(), 'signed-out recovery never permits Play');
    assert.deepEqual(nativeActions.slice(resumed), ['hya:stop', 'hya:stop'], 'recovery stops and clears without starting signed-in background work');
    assert.equal(nativeLogouts, beforeLogouts + 1, 'automatic recovery never repeats completed logout');
    assert.equal(browserUrls.length, beforeBrowsers, 'automatic recovery never starts browser authentication');
    automaticSignIn = false;
  }
  console.log('PASS final-account sign-in automatically retries through frontend commands after ordinary failures, deadlines and reconnects, with serialized capped backoff and exactly one logout');
  state.active = state.selected = 'accountB'; state.profile = accountB.uuid;
  nativeProfile = user.getUserProfile = accountB;
  timers.clear(); await tick();
  for (const [id, task] of [...timers]) { timers.delete(id); await task.fn(); }
  assert.equal(timers.size, 0, 'idle frontend does not schedule fast polls');
  automaticSwitch = true;
  const beforeFastSwitch = nativeActions.length;
  await command('select', 'accountA');
  assert.equal([...timers.values()][0].delay, 0, 'the account click starts native processing immediately');
  let schedulingDelay = 0, polls = 0;
  while (state.busy || timers.size) {
    const [id, task] = [...timers.entries()][0] ?? [];
    assert(task, 'each native stage schedules its successor without an interval tick');
    timers.delete(id); schedulingDelay += task.delay;
    assert(++polls <= 5, 'switch must complete without duplicate polling chains');
    await task.fn();
  }
  assert.deepEqual(nativeActions.slice(beforeFastSwitch), ['hya:stop', 'hya:load', 'hya:run!']);
  assert(schedulingDelay <= 100, 'three native stages have no multi-second artificial delay');
  assert.equal(user.getUserProfile.uuid, accountA.uuid);
  assert.equal(timers.size, 0, 'fast polling stops after the transition');
  automaticSwitch = false;
  for (const kind of ['session', 'login']) {
    timers.clear();
    state.session = null; state.logout = null; state.login = null; state.busy = state.holdLogin = false;
    state.active = state.selected = 'accountA'; state.profile = accountA.uuid;
    nativeProfile = user.getUserProfile = accountA;
    await tick();
    if (kind === 'login') { await command('add'); await tick(); events.reload(); }
    else { state.session = { request: 'stalled-run', operation: 'run' }; state.busy = true; }
    const gate = deferred(); loadGate = gate.promise;
    const beforeLoads = userLoads, beforeReloads = reloads, beforeCalls = calls.length;
    const stalled = tick(); await new Promise(setImmediate);
    assert.equal(userLoads, beforeLoads + 1, kind + ' enters the controlled, never-settling user.load');
    if (kind === 'login') await command('cancel');
    await expireWait(); await stalled;
    if (kind === 'session') {
      assert.equal(calls.at(-1).request, 'stalled-run');
      assert.equal(calls.at(-1).success, null, 'load deadline reports uncertainty instead of a definite native failure');
    }
    assert(playBlocked(), kind + ' load timeout keeps Play blocked');
    state.login = null; state.busy = state.holdLogin = true;
    nativeProfile = accountB;
    for (const operation of ['stop', 'load']) {
      state.session = { request: kind + '-recovery-' + operation, operation };
      await tick();
      assert.equal(calls.at(-1).request, state.session.request);
      assert.equal(calls.at(-1).success, true, 'later recovery executes despite the unsettled frontend load');
    }
    state.session = { request: kind + '-recovery-run', operation: 'run' };
    const recovering = tick(); await new Promise(setImmediate);
    assert.equal(userLoads, beforeLoads + 1, 'a recovery cannot start a conflicting Pinia load');
    await expireWait(); await recovering;
    assert.equal(calls.at(-1).success, null, 'unresolved frontend refresh cannot confirm recovery');
    state.session = null; state.busy = state.holdLogin = false;
    state.active = state.selected = 'accountB'; state.profile = accountB.uuid;
    user.getUserProfile = accountB;
    await tick();
    assert(playBlocked(), 'even a matching cached profile cannot clear uncertainty');
    const afterWithdrawal = calls.length;
    loadGate = null; gate.resolve(); await new Promise(setImmediate); await tick();
    assert.equal(user.getUserProfile, accountA, 'late native load can still write its old Pinia result');
    assert.equal(calls.length, afterWithdrawal, 'late completion cannot acknowledge a withdrawn request or publish readiness');
    assert.equal(reloads, beforeReloads, 'withdrawn loads cannot emit stale reload events');
    assert(!calls.slice(beforeCalls).some(call => call.action === 'ready'), 'neither timed-out load publishes readiness');
    assert(playBlocked(), 'late completion cannot unblock Play');
    state.session = { request: kind + '-fresh-run', operation: 'run' }; state.busy = true;
    await tick();
    assert.equal(calls.at(-1).request, state.session.request);
    assert.equal(calls.at(-1).success, true, 'fresh load verifies recovery after the old load actually settles');
    assert.equal(user.getUserProfile, accountB, 'a late old load cannot overwrite a newer frontend result');
    assert.equal(reloads, beforeReloads + 1, 'only the current verified run emits reload');
    state.session = null; state.busy = false; state.holdLogin = true; state.profile = null;
    await tick();
    assert(playBlocked(), 'successful frontend refresh cannot bypass the helper failed-recovery readiness fence');
    state.holdLogin = false; state.profile = accountB.uuid; await tick();
    assert(!playBlocked(), 'verified recovery restores Play in the existing frontend');
  }
  console.log('PASS controlled session/login load deadlines process later recovery, serialize Pinia loads, and fence withdrawn late completions, readiness and Play');
  console.log('PASS successful frontend refresh after a deadline still respects the helper failed-recovery readiness fence');
  {
    timers.clear();
    const gate = deferred(); nativeGate = gate.promise;
    state.session = { request: 'stalled-native-stop', operation: 'stop' }; state.busy = true;
    const beforeActions = nativeActions.length;
    const stalled = tick(); await expireWait(); await stalled;
    assert.equal(calls.at(-1).success, null, 'unsettled native transition remains uncertain');
    state.session = { request: 'later-native-stop', operation: 'stop' };
    const recovering = tick(); await new Promise(setImmediate);
    assert.equal(nativeActions.length, beforeActions + 1, 'recovery never overlaps an unsettled native transition');
    await expireWait(); await recovering;
    assert.equal(calls.at(-1).request, state.session.request);
    assert.equal(calls.at(-1).success, null);
    const recoveryResult = calls.at(-1);
    nativeGate = null; gate.resolve(); await new Promise(setImmediate); await tick();
    assert.deepEqual(calls.at(-1), recoveryResult, 'late native completion cannot replace a newer cached result');
    assert.equal(nativeActions.length, beforeActions + 1, 'deadline and result retries do not repeat native transitions');
    state.session = null; state.busy = false; await tick();
    assert(playBlocked(), 'a late native completion alone cannot clear uncertainty');
    state.session = { request: 'verified-native-run', operation: 'run' }; state.busy = true;
    await tick(); state.session = null; state.busy = false; await tick();
    assert(!playBlocked());
  }
  console.log('PASS native transition deadlines retain ownership until actual settlement and cannot overwrite newer results or enable Play');
  for (const phase of ['logout', 'confirmation']) {
    timers.clear();
    nativeProfile = user.getUserProfile = accountB;
    state.logout = 'deadline-' + phase; state.busy = true;
    const gate = deferred();
    if (phase === 'logout') logoutGate = gate.promise; else verificationGate = gate.promise;
    const beforeLogouts = nativeLogouts, beforeCalls = calls.length;
    const stalled = tick(); await expireWait(); await stalled;
    assert.equal(calls.at(-1).success, null, phase + ' deadline preserves unconfirmed logout');
    const retry = tick(); await expireWait(); await retry;
    assert.equal(nativeLogouts, beforeLogouts + 1, 'deadline retries only confirmation, never LogoutUser');
    state.logout = null; state.busy = false; state.holdLogin = true; state.profile = null;
    await tick();
    const withdrawnCalls = calls.length;
    logoutGate = verificationGate = null; gate.resolve(); await new Promise(setImmediate); await tick();
    assert.equal(calls.length, withdrawnCalls, 'late logout/confirmation cannot acknowledge a withdrawn request');
    assert.equal(nativeLogouts, beforeLogouts + 1, 'withdrawal never repeats completed logout');
    assert(!calls.slice(beforeCalls).some(call => call.action === 'ready'), 'unconfirmed logout never publishes cached readiness');
    assert(playBlocked(), 'uncertain logout remains blocked after late settlement');
    nativeProfile = accountB;
    state.session = { request: 'logout-recovery-' + phase, operation: 'run' }; state.busy = true;
    await tick();
    assert.equal(calls.at(-1).success, true);
    state.session = null; state.busy = state.holdLogin = false; state.profile = accountB.uuid;
    await tick(); assert(!playBlocked());
  }
  console.log('PASS controlled LogoutUser and confirmation deadlines preserve uncertainty and never repeat logout after retries or withdrawal');
  for (const kind of ['session', 'logout']) {
    timers.clear();
    const gate = deferred(), request = 'withdrawn-' + kind;
    if (kind === 'session') { loadGate = gate.promise; state.session = { request, operation: 'run' }; }
    else { logoutGate = gate.promise; state.logout = request; }
    state.busy = true;
    const beforeCalls = calls.length, beforeReloads = reloads, beforeLogouts = nativeLogouts;
    const inFlight = tick(); await new Promise(setImmediate);
    // Helper withdrawal can happen without a frontend command changing commandVersion.
    state.logout = null; state.session = { request: request + '-recovery', operation: 'stop' };
    loadGate = logoutGate = null; gate.resolve(); await inFlight;
    assert.equal(calls.length, beforeCalls, 'completion rechecks the helper request before acknowledging it');
    assert.equal(reloads, beforeReloads, 'withdrawal before the deadline also fences reload');
    await tick();
    assert.equal(calls.at(-1).request, state.session.request, 'the next poll immediately handles the replacement request');
    assert.equal(calls.at(-1).success, true);
    assert.equal(nativeLogouts - beforeLogouts, kind === 'logout' ? 1 : 0, 'withdrawal cannot repeat completed logout');
    nativeProfile = accountB;
    state.session = { request: request + '-verified-run', operation: 'run' };
    await tick();
    assert.equal(calls.at(-1).success, true);
    state.session = null; state.busy = false; await tick();
    assert(!playBlocked());
  }
  console.log('PASS helper request identities fence session/logout completions withdrawn before the frontend deadline, without a command-version change');
  {
    timers.clear();
    const browsers = browserUrls.length;
    const startupProfile = { ...accountB, uuid: 'replacement-startup-profile' };
    nativeProfile = user.getUserProfile = startupProfile;
    state.active = state.selected = 'accountB'; state.profile = null;
    state.signInRecovery = 'previous-sign-in-recovery';
    state.busy = state.holdLogin = true;
    let beforeReady = calls.length;
    await tick(); assert(playBlocked(), 'existing recovery fence blocks Play during replacement startup');
    assert(calls.slice(beforeReady).some(call => call.action === 'ready' && call.profile === startupProfile.uuid),
      'an old final-account recovery request cannot suppress replacement startup readiness');
    assert(!calls.slice(beforeReady).some(call => call.action === 'retry-signin'), 'startup verification cannot overlap a sign-in retry');
    state.signInRecovery = null; state.profile = startupProfile.uuid; state.busy = state.holdLogin = false;
    await tick(); assert(!playBlocked(), 'authenticated startup completion restores native Play');
    state.profile = null; state.busy = state.holdLogin = true;
    state.signInRecovery = 'previous-sign-in-recovery';
    nativeProfile = user.getUserProfile = null;
    dropdown.remove(); play.remove(); body.append(login);
    beforeReady = calls.length;
    await tick(); now += 3000;
    await tick();
    assert(Object.hasOwn(document.documentElement.attrs, 'data-account-transition'), 'startup retains sign-in concealment until verification completes');
    assert(calls.slice(beforeReady).some(call => call.action === 'ready' && call.profile === null),
      'signed-out startup readiness reaches the helper while the previous recovery fence remains active');
    state.signInRecovery = null;
    state.active = 'pending-startup-sign-in'; state.busy = state.holdLogin = false;
    await tick(); now += 3000; await tick();
    assert(!Object.hasOwn(document.documentElement.attrs, 'data-account-transition'), 'signed-out startup completion reveals native sign-in');
    assert.equal(login.children.length, 0, 'startup recovery adds no sign-in controls');
    assert(playBlocked(), 'signed-out startup cannot enable Play');
    nativeProfile = user.getUserProfile = accountA;
    await tick();
    assert.equal(calls.at(-1).action, 'ready');
    assert.equal(calls.at(-1).profile, accountA.uuid, 'native sign-in can report a different account after signed-out startup');
    state.active = state.selected = 'accountA'; state.profile = accountA.uuid;
    login.remove(); body.append(dropdown); body.append(play); refresh();
    await tick(); assert(!playBlocked(), 'verified sign-in after startup restores native Play');
    assert.equal(browserUrls.length, browsers, 'startup completion opens no browser authentication');
  }
  console.log('PASS startup recovery completion releases Play and native sign-in concealment only after authenticated or signed-out verification');
  console.log('PASS replacement startup readiness bypasses obsolete final-account retries while Play and native sign-in remain fenced');
  await immediateUpdate();
  for (const event of ['reload', 'profile_changed']) {
    assert.equal(timers.size, 0, 'verified idle frontend has no fast update scheduled');
    const browsers = browserUrls.length;
    await command('add');
    const attempt = state.login;
    await immediateUpdate();
    assert.equal(browserUrls.length, browsers + 1, 'the scheduled Add opens one browser login');
    assert.equal(timers.size, 0, 'opened browser login waits without continuous fast polling');
    assert(playBlocked(), 'idle browser login keeps Play blocked');
    const loads = userLoads;
    nativeProfile = event === 'reload' ? accountB : accountA;
    events[event]();
    assert.equal(userLoads, loads, 'completion queues profile confirmation through the update loop');
    await immediateUpdate();
    assert.equal(userLoads, loads + 1, 'the event-scheduled update loads the completed native profile');
    assert.deepEqual(calls.at(-1), { action: 'ready', profile: nativeProfile.uuid,
      username: nativeProfile.username, loginRequest: attempt }, 'the event confirms only the opened attempt and actual account');
    assert.equal(state.login, null); assert.equal(state.active, nativeProfile.username);
    assert(playBlocked(), 'Play waits for completed login state to be read back');
    await immediateUpdate();
    assert(!playBlocked(), 'verified event completion restores Play');
    assert.equal(actionRow().children[0].textContent, 'Add account');
    assert.equal(browserUrls.length, browsers + 1, 'completion never reopens the browser');
    const beforeUnrelated = calls.length;
    events.reload(); events.profile_changed();
    assert.equal(timers.size, 0, 'events without a pending login leave idle scheduling quiet');
    assert.equal(calls.length, beforeUnrelated, 'unrelated events cannot confirm an account');
  }
  {
    await command('add'); await immediateUpdate();
    const cancelled = state.login, gate = deferred(), beforeCancel = calls.length;
    commandGate = gate.promise;
    const cancelling = command('cancel');
    events.reload(); events.profile_changed();
    assert.equal(timers.size, 0, 'completion during pending cancellation cannot wake confirmation');
    gate.resolve(); await cancelling; commandGate = null;
    await immediateUpdate(); await immediateUpdate();
    events.reload(); events.profile_changed();
    assert.equal(timers.size, 0, 'late cancelled events leave idle scheduling quiet');
    assert(!calls.slice(beforeCancel).some(call => call.action === 'ready' && call.loginRequest === cancelled),
      'pending and completed cancellation fence event-scheduled confirmation');
    assert(!playBlocked(), 'cancel preserves the verified current account');
  }
  {
    await command('add'); await immediateUpdate();
    const obsolete = state.login, replacement = obsolete + '-replacement', loads = userLoads, beforeReplacement = calls.length;
    state.login = replacement; // Helper withdrawal without a frontend command-version change.
    events.reload(); await immediateUpdate();
    assert.equal(userLoads, loads, 'an obsolete event opens the replacement without loading the old completion');
    assert.equal(timers.size, 0, 'the replacement waits quietly for its own event');
    assert(!calls.slice(beforeReplacement).some(call => call.action === 'ready' && call.loginRequest),
      'an event accepted against obsolete cached state cannot confirm either attempt');
    events.profile_changed(); await immediateUpdate();
    assert.equal(calls.at(-1).loginRequest, replacement, 'a fresh completion confirms only the replacement attempt');
    await immediateUpdate();
    assert.equal(timers.size, 0, 'completion returns to quiet idle scheduling');
    assert(!playBlocked());
  }
  console.log('PASS idle reload/profile_changed events schedule immediate login confirmation; cancelled, obsolete and unrelated events stay fenced without fast idle polling');
  console.log('PASS first-update run uses the mounted Pinia store with renamed assets, waits for readiness, and retries results without repeating recovery');
  console.log('PASS production Play handler blocks pending, busy, disconnected and mismatched accounts; verified matching identity reaches native Play');
  console.log('PASS dropdown renders usable saved accounts and Add, dispatches click/keyboard actions, and leaves native sign-in free of addon controls');
  console.log('PASS Add opens native Hytale login once, retains current account, confirms callbacks, and preserves login state/PKCE');
  console.log('PASS one completion event during the pending Add state response restores Add and Play without reopening the browser');
  console.log('PASS switching pauses, reloads and resumes native state once per request without logout or browser login');
  console.log('PASS logout executes once and final-account sign-in clears cached identity without logging out other accounts');
  console.log('PASS account clicks immediately process native stages with at most 100 ms scheduling delay and no fast idle polling');
  console.log('PASS lost session/logout results retry immediately with identical payloads and exactly one native execution per request');
  console.log('PASS transient and persistent logout verification errors retry confirmation only, preserve Play blocking, and remain distinct from genuine logout failure');
  console.log('PASS the existing row cancels login, restores Play/switching, and fences late profile loads and browser opens across retries');
  {
    timers.clear();
    state.readyRequest = 'verified-window';
    state.active = state.selected = 'accountA';
    state.profile = accountA.uuid;
    nativeProfile = user.getUserProfile = accountA;
    const start = calls.length;
    await tick();
    assert.equal(calls.length, start, 'the verified frontend does not resend its settled identity');
    await command('select', 'accountB');
    assert.deepEqual(calls.at(-1), { action: 'select', store: 'accountB', request: 'verified-window' });
    await immediateUpdate();
    state.readyRequest = 'next-window-state';
    user.getUserProfile = accountB;
    await tick();
    assert.equal(calls.at(-1).action, 'select', 'an unverified cached profile cannot submit readiness');
    assert(playBlocked(), 'a cached profile different from the published profile keeps Play blocked');
    nativeProfile = accountB;
    await tick();
    assert.deepEqual(calls.at(-1), { action: 'ready', profile: accountB.uuid, username: accountB.username,
      readyRequest: 'next-window-state' });
  }
  console.log('PASS the current state nonce correlates user commands and readiness, and a mismatched cached profile needs native confirmation');
  {
    timers.clear();
    state.readyRequest = 'startup-timeout-fallback';
    state.profile = null;
    state.holdLogin = state.busy = false;
    nativeProfile = null;
    user.getUserProfile = accountA;
    const start = calls.length;
    await tick();
    assert.equal(calls.length, start, 'a stale startup profile cannot confirm the fallback account');
    assert(playBlocked(), 'Play stays blocked until native readiness is confirmed');
    assert(!Object.hasOwn(document.documentElement.attrs, 'data-account-transition'), 'the fallback allows native sign-in');
    nativeProfile = user.getUserProfile = accountB;
    await tick();
    assert.deepEqual(calls.at(-1), { action: 'ready', profile: accountB.uuid, username: accountB.username,
      readyRequest: 'startup-timeout-fallback' }, 'native login can verify a different account after startup times out');
  }
  console.log('PASS startup timeout releases native sign-in and gates Play on confirmed native identity');
  {
    timers.clear();
    state.readyRequest = 'unverified-add';
    state.active = state.selected = 'accountB';
    state.profile = null;
    nativeProfile = user.getUserProfile = accountB;
    await tick();
    assert.equal(actionRow().attrs['aria-disabled'], 'true', 'Add waits for helper verification');
    assert.equal(actionRow().tabIndex, -1, 'unverified Add is not a keyboard tab stop');
    const beforeAdd = calls.length, beforeBrowser = browserUrls.length;
    await command('add');
    dispatch(actionRow(), 'keydown', 'Enter');
    assert.equal(calls.length, beforeAdd, 'click and keyboard cannot send Add before verification');
    assert.equal(browserUrls.length, beforeBrowser, 'unverified Add cannot open the browser');
    await immediateUpdate();
    assert.equal(calls.length, beforeAdd, 'an accepted report is not repeated on an idle update');
    verifyReadiness = true;
    events.profile_changed();
    await immediateUpdate();
    verifyReadiness = false;
    assert.equal(calls.at(-1).readyRequest, 'unverified-add', 'the native event retries the current readiness request');
    await immediateUpdate();
    assert.equal(actionRow().attrs['aria-disabled'], 'false', 'the immediate state update enables Add');
    assert.equal(actionRow().tabIndex, 0, 'verified Add is a keyboard tab stop');

    await command('add');
    assert.deepEqual(calls.at(-1), { action: 'add', request: 'verified-after-event' }, 'Add uses the new verified request immediately');
    await immediateUpdate();
    assert.equal(browserUrls.length, beforeBrowser + 1, 'only accepted Add opens the browser');
    user.getUserProfile = accountA;
    await command('cancel');
    user.getUserProfile = accountB;
    assert.equal(calls.at(-1).action, 'cancel', 'Cancel remains usable while the cached identity differs');
    await immediateUpdate();

    state.readyRequest = 'new-verified-request'; // The helper changed its request after the last state read.
    rejectAdd = true;
    await command('add');
    rejectAdd = false;
    assert.deepEqual(calls.at(-1), { action: 'add', request: 'verified-after-event' });
    assert.equal(addRejection, 'Account switch unavailable. Previous selection kept.');
    await immediateUpdate();
    assert.equal(browserUrls.length, beforeBrowser + 1, 'a rejected Add request cannot open the browser');
  }
  console.log('PASS Add waits for verification, uses the current request, and keeps the original dialog for a stale request');
  {
    const browsers = browserUrls.length, generations = generated;
    const start = calls.length;
    holdFailedLogin = true;
    failLogin = true;
    await command('add');
    const attempt = state.login;
    deliveryFailures.set(attempt, 1);
    await immediateUpdate();
    failLogin = false;
    const [id, retry] = [...timers][0];
    assert(retry.delay <= 25, 'failed report delivery has an immediate retry');
    timers.delete(id);
    await retry.fn();
    assert.deepEqual(calls.slice(start).filter(call => call.action === 'login-failed'), [
      { action: 'login-failed', loginRequest: attempt },
      { action: 'login-failed', loginRequest: attempt }
    ], 'only delivery of the first failure is retried');
    assert.equal(state.login, attempt, 'the helper has accepted the failure and the recovery state is still pending');
    await immediateUpdate();
    events.reload(); events.profile_changed();
    await tick();
    assert.equal(generated, generations + 1, 'an accepted failure prevents repeated browser generation');
    assert.equal(browserUrls.length, browsers, 'the failed request never opens the browser');
    assert.equal(calls.slice(start).filter(call => call.loginRequest === attempt).length, 2,
      'native events cannot confirm the failed request or resend its accepted report');
    holdFailedLogin = false;
    await command('cancel');
    await immediateUpdate();
  }
  console.log('PASS a failed browser request retries report delivery only and stays fenced until recovery');
  {
    // Safe in-place 'resume' operation checks.
    timers.clear();
    state.session = null; state.logout = null; state.login = null; state.busy = state.holdLogin = false;
    state.active = state.selected = 'accountB'; state.profile = accountB.uuid;
    state.readyRequest = 'resume-ready';
    nativeProfile = user.getUserProfile = accountB;
    location.pathname = '/launch-game';
    await tick();

    // Happy path: hya:stop -> hya:run!, resumed: true, zero userLoads, zero reloads.
    const beforeActions = nativeActions.length, beforeLoads = userLoads, beforeReloads = reloads;
    state.session = { request: 'resume-ok', operation: 'resume', profile: accountB.uuid }; state.busy = true;
    await tick();
    assert.deepEqual(nativeActions.slice(beforeActions), ['hya:stop', 'hya:run!'], 'resume happy path stops and restarts native tasks');
    assert.deepEqual(calls.at(-1), { action: 'session-result', request: 'resume-ok', success: true,
      profile: accountB.uuid, username: accountB.username, loggedIn: true, resumed: true },
      'resume happy path reports resumed: true with profile');
    assert.equal(userLoads, beforeLoads, 'resume happy path never calls user.load');
    assert.equal(reloads, beforeReloads, 'resume happy path never emits reload (zero loading screen)');

    // Delivery-failure retry executes once and resends cached result.
    timers.clear();
    const beforeRetryActions = nativeActions.length, beforeRetryLoads = userLoads, beforeRetryReloads = reloads;
    state.session = { request: 'resume-retry', operation: 'resume', profile: accountB.uuid }; state.busy = true;
    deliveryFailures.set('resume-retry', 1);
    await tick();
    const firstResume = calls.at(-1);
    assert.equal(firstResume.resumed, true);
    assert(!delivered.some(call => call.request === 'resume-retry'), 'first resume delivery failed');
    const retryTask = [...timers.entries()].at(-1);
    assert(retryTask && retryTask[1].delay <= 25, 'failed resume delivery retries immediately');
    timers.delete(retryTask[0]); await retryTask[1].fn();
    assert.deepEqual(delivered.at(-1), firstResume, 'resume retry resends exact cached result');
    assert.deepEqual(nativeActions.slice(beforeRetryActions), ['hya:stop', 'hya:run!'], 'resume executes exactly once across delivery retries');
    assert.equal(userLoads, beforeRetryLoads); assert.equal(reloads, beforeRetryReloads);

    // Fallback cases: diverged native profile, signed out, /error pathname, mismatched user.getUserProfile, uncertain.
    const fallbackCases = [
      { name: 'diverged', setup: () => { nativeProfile = accountA; user.getUserProfile = accountB; location.pathname = '/launch-game'; } },
      { name: 'signed-out', setup: () => { nativeProfile = null; user.getUserProfile = accountB; location.pathname = '/launch-game'; } },
      { name: 'error-route', setup: () => { nativeProfile = accountB; user.getUserProfile = accountB; location.pathname = '/error'; } },
      { name: 'mismatched-store', setup: () => { nativeProfile = accountB; user.getUserProfile = accountA; location.pathname = '/launch-game'; } }
    ];
    for (const tc of fallbackCases) {
      tc.setup();
      const a0 = nativeActions.length, l0 = userLoads, r0 = reloads;
      state.session = { request: 'resume-fallback-' + tc.name, operation: 'resume', profile: accountB.uuid }; state.busy = true;
      await tick();
      assert.deepEqual(nativeActions.slice(a0), ['hya:stop'], 'resume fallback (' + tc.name + ') runs hya:stop only and skips hya:run!');
      assert.equal(calls.at(-1).success, true);
      assert.equal(calls.at(-1).resumed, false, 'resume fallback (' + tc.name + ') reports resumed: false');
      assert.equal(userLoads, l0); assert.equal(reloads, r0);
    }
    location.pathname = '/launch-game';
    nativeProfile = user.getUserProfile = accountB;

    // Uncertain fallback: set uncertain via a timed-out stop, settle it, then confirm resume returns resumed: false.
    {
      timers.clear();
      const gate = deferred(); nativeGate = gate.promise;
      state.session = { request: 'resume-uncertain-stop', operation: 'stop' }; state.busy = true;
      const stalled = tick(); await expireWait(); await stalled;
      nativeGate = null; gate.resolve(); await new Promise(setImmediate);
      const a0 = nativeActions.length, l0 = userLoads, r0 = reloads;
      state.session = { request: 'resume-fallback-uncertain', operation: 'resume', profile: accountB.uuid }; state.busy = true;
      await tick();
      assert.deepEqual(nativeActions.slice(a0), ['hya:stop'], 'uncertain resume skips hya:run!');
      assert.equal(calls.at(-1).success, true);
      assert.equal(calls.at(-1).resumed, false, 'uncertain resume reports resumed: false');
      assert.equal(userLoads, l0); assert.equal(reloads, r0);
      // Clear uncertain via verified run.
      state.session = { request: 'resume-clear-uncertain', operation: 'run' };
      await tick();
      state.session = null; state.busy = false; await tick();
    }
  }
  console.log('PASS resume happy path, delivery-failure retry, and all fallback cases preserve zero reloads');
  {
    // Instant native-identical single continuous loading overlay on account switch.
    assert.deepEqual(JSON.parse(JSON.stringify(observerOpts)), { childList: true, subtree: true, characterData: true },
      'MutationObserver observes characterData so Vue text updates mirror live');
    timers.clear();
    state.session = null; state.logout = null; state.login = null; state.busy = state.holdLogin = false;
    state.active = state.selected = 'accountB'; state.profile = accountB.uuid;
    state.readyRequest = 'switch-overlay-ready';
    nativeProfile = user.getUserProfile = accountB;
    location.pathname = '/launch-game';
    const appContainer = element('app-container');
    const appContent = element('app-content');
    const appFooter = element('app-footer');
    let launchView = element('launch-game');
    const logoImg = element('logo__image'); logoImg.src = 'http://wails.localhost/assets/logo.png';
    launchView.append(logoImg);
    appContent.append(launchView);
    appContainer.append(appContent);
    appContainer.append(appFooter);
    body.append(appContainer);
    app.__vue_app__.config.globalProperties.$t = key => key === 'init.loading' ? 'Chargement...' : key;
    await tick();

    // 1. Clicking already-active verified account does NOT mount overlay or set attribute.
    let release; commandGate = new Promise(resolve => { release = resolve; });
    const sameClick = command('select', 'accountB');
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), false, 'clicking active verified account does not set data-account-switching');
    assert.equal(appContainer.querySelector('.native-account-loading'), null, 'clicking active verified account does not mount loading overlay');
    release(); await sameClick; commandGate = null; await immediateUpdate();

    // 2. Clicking a different account synchronously mounts overlay via appContent.after(view) (sibling BEFORE .app-footer),
    //    never inside .app-content.
    commandGate = new Promise(resolve => { release = resolve; });
    const switching = command('select', 'accountA');
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'selecting different account sets data-account-switching synchronously');
    assert.equal(appContent.querySelector('.native-account-loading'), null, 'overlay is NOT mounted inside Vue .app-content');
    const overlay = appContainer.querySelector('.native-account-loading');
    assert(overlay, 'selecting different account mounts .native-account-loading inside .app-container synchronously');
    assert.equal(appContainer.children.indexOf(overlay), appContainer.children.indexOf(appContent) + 1,
      'overlay sits directly after .app-content and before .app-footer');
    assert.equal(appContainer.children.indexOf(appFooter), appContainer.children.indexOf(overlay) + 1);
    const overlayLogo = overlay.querySelector('.native-account-loading__logo')?.children[0];
    assert(overlayLogo && overlayLogo.src === 'http://wails.localhost/assets/logo.png' && overlayLogo.alt === 'Hytale logo' && overlayLogo.draggable === false,
      'loading overlay preserves the native logo src and attributes');
    assert.equal(overlay.querySelector('.native-account-loading__message')?.textContent, 'Chargement...',
      'loading overlay uses localized init.loading message');

    // 3. Model real C# Gap 1 (stop -> session:null, busy:true, holdLogin:true, readyRequest:null) AND transient !state blip.
    state.busy = true; state.holdLogin = true; state.readyRequest = null;
    state.session = { request: 'gap-stop', operation: 'stop' };
    release(); await switching; commandGate = null;
    await immediateUpdate();
    assert.equal(calls.at(-1).action, 'session-result');
    assert.equal(calls.at(-1).request, 'gap-stop');
    // Gap 1: C# Request() finally clears session while Capture+Activate run (busy:true, holdLogin:true, readyRequest:null).
    state.session = null;
    const callsBeforeGap = calls.length;
    const runFastPoll = async () => {
      assert.equal(timers.size, 1, 'fast transition poll is scheduled');
      const [id, task] = [...timers.entries()][0];
      assert.equal(task.delay, 25);
      timers.delete(id);
      await task.fn();
    };
    await runFastPoll();
    assert.equal(calls.length, callsBeforeGap, 'Gap 1 produces zero spurious session-result or ready calls');
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'overlay holds across Capture/Activate I/O gap');
    // Transient GET /state failure mid-switch MUST NOT drop the overlay!
    disconnected = true; await runFastPoll();
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'transient !state never clears switching overlay');
    assert(appContainer.querySelector('.native-account-loading'), 'overlay remains mounted across transient disconnect');
    disconnected = false;
    // Complete load -> run -> reload -> helper settlement.
    nativeProfile = accountA;
    state.session = { request: 'gap-load', operation: 'load' };
    await tick();
    assert.equal(calls.at(-1).request, 'gap-load');
    state.session = { request: 'gap-run', operation: 'run' };
    const beforeRaceReloads = reloads;
    await runFastPoll();
    assert.equal(reloads, beforeRaceReloads + 1, 'full switch emits reload before helper settles');
    state.session = null; state.busy = false; state.holdLogin = false;
    state.active = state.selected = 'accountA'; state.profile = accountA.uuid; state.readyRequest = 'post-gap-ready';
    await runFastPoll();
    assert.equal(timers.size, 0, 'settled switch schedules no extra fast timers while waiting for InitView');
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'overlay stays up after helper settles before InitView mounts');

    // 4. Phase 3 (init): InitView mounts inside hidden .app-content; overlay STAYS UP and mirrors .spinner__message live!
    location.pathname = '/init';
    launchView.remove();
    const initLogo = element('init-view__logo');
    const spinnerMsg = element('spinner__message'); spinnerMsg.textContent = 'Chargement...';
    appContent.append(initLogo); appContent.append(spinnerMsg);
    refresh();
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'overlay stays continuous across InitView mount');
    assert(appContainer.querySelector('.native-account-loading'), 'overlay node stays mounted throughout InitView');
    spinnerMsg.textContent = 'Fetching account data...';
    refresh();
    assert.equal(overlay.querySelector('.native-account-loading__message')?.textContent, 'Fetching account data...',
      'overlay mirrors InitView spinner message updates live');
    spinnerMsg.textContent = 'Checking for updates...';
    refresh();
    assert.equal(overlay.querySelector('.native-account-loading__message')?.textContent, 'Checking for updates...',
      'overlay mirrors subsequent InitView spinner message updates');
    // Unmounting InitView on /launch-game before new LaunchGameView mounts must not flash an empty .app-content.
    location.pathname = '/launch-game';
    initLogo.remove(); spinnerMsg.remove();
    refresh();
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true,
      'overlay holds across intermediate unmount tick on /launch-game until new LaunchGameView mounts');
    const clicksBeforeSuccess = bodyClicks;
    const newLaunchView = element('launch-game');
    newLaunchView.append(logoImg);
    appContent.append(newLaunchView);
    launchView = newLaunchView;
    refresh();
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), false,
      'mounting new LaunchGameView after InitView clears data-account-switching');
    assert.equal(appContainer.querySelector('.native-account-loading'), null,
      'mounting new LaunchGameView after InitView removes .native-account-loading');
    assert.equal(bodyClicks, clicksBeforeSuccess, 'successful switch does not dispatch outside click');

    // 5. Fast InitView skip (reloading -> new .launch-game directly without observing .init-view__logo).
    automaticSwitch = true;
    state.active = state.selected = 'accountB'; state.profile = accountB.uuid;
    nativeProfile = user.getUserProfile = accountB;
    await tick();
    await command('select', 'accountA');
    while (state.busy || timers.size) {
      const [id, task] = [...timers.entries()][0];
      timers.delete(id); await task.fn();
    }
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'overlay holds while old LaunchGameView is still mounted');
    launchView.remove();
    launchView = element('launch-game'); launchView.append(logoImg); appContent.append(launchView);
    refresh();
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), false,
      'fast InitView skip clears overlay as soon as new LaunchGameView instance mounts');
    assert.equal(appContainer.querySelector('.native-account-loading'), null);

    // 6. Universal non-launch terminal route exit after InitView (/login, /eula, /error/fatal).
    for (const terminalPath of ['/login', '/eula', '/error/fatal']) {
      state.active = state.selected = 'accountB'; state.profile = accountB.uuid;
      nativeProfile = user.getUserProfile = accountB;
      await tick();
      await command('select', 'accountA');
      while (state.busy || timers.size) {
        const [id, task] = [...timers.entries()][0];
        timers.delete(id); await task.fn();
      }
      location.pathname = '/init';
      launchView.remove();
      appContent.append(initLogo);
      refresh();
      assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'overlay holds during InitView before ' + terminalPath);
      location.pathname = terminalPath;
      initLogo.remove();
      refresh();
      assert.equal(document.documentElement.hasAttribute('data-account-switching'), false,
        'exiting InitView to ' + terminalPath + ' clears overlay immediately');
      assert.equal(appContainer.querySelector('.native-account-loading'), null);
      location.pathname = '/launch-game';
      launchView = element('launch-game'); launchView.append(logoImg); appContent.append(launchView);
    }

    // 7. 3-second reloading fallback clears overlay if InitView never mounts on /launch-game, without leaving extra timers.
    state.active = state.selected = 'accountB'; state.profile = accountB.uuid;
    nativeProfile = user.getUserProfile = accountB;
    await tick();
    const beforeFallbackReloads = reloads;
    await command('select', 'accountA');
    while (state.busy || timers.size) {
      const [id, task] = [...timers.entries()][0];
      timers.delete(id); await task.fn();
    }
    assert.equal(reloads, beforeFallbackReloads + 1, 'fallback switch emits reload');
    assert.equal(timers.size, 0, 'fallback wait adds no extra timers');
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'overlay holds before 3s fallback elapses');
    assert(appContainer.querySelector('.native-account-loading'));
    now += 2999; await tick();
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'overlay still holds at 2999ms');
    assert(appContainer.querySelector('.native-account-loading'));
    now += 1; await tick();
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), false, '3s fallback clears data-account-switching when InitView never mounts');
    assert.equal(appContainer.querySelector('.native-account-loading'), null, '3s fallback removes .native-account-loading when InitView never mounts');
    assert.equal(timers.size, 0, '3s fallback cleanup leaves no extra timers');

    // 8. Sustained continuous disconnect (>= 3000ms) failsafe clears stuck overlay.
    automaticSwitch = false;
    state.active = state.selected = 'accountB'; state.profile = accountB.uuid;
    nativeProfile = user.getUserProfile = accountB;
    await tick();
    state.busy = true; state.holdLogin = true;
    await command('select', 'accountA');
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true);
    disconnected = true;
    await tick(); // starts disconnectedSince
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'disconnect at 0ms does not clear');
    now += 2999; await tick();
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'disconnect at 2999ms does not clear');
    now += 1; await tick();
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), false, 'continuous disconnect at 3000ms clears overlay safely');
    assert.equal(appContainer.querySelector('.native-account-loading'), null);
    disconnected = false; state.busy = false; state.holdLogin = false;
    await tick();

    // 9. Rejected/failed select clears overlay immediately AND dispatches outside click to close open dropdown on same LaunchGameView.
    rejectSelect = true;
    const clicksBeforeReject = bodyClicks;
    commandGate = new Promise(resolve => { release = resolve; });
    const rejected = command('select', 'accountA');
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), true, 'overlay mounts before rejected select responds');
    assert(appContainer.querySelector('.native-account-loading'));
    release(); await rejected; commandGate = null; rejectSelect = false;
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), false, 'rejected select clears data-account-switching immediately');
    assert.equal(appContainer.querySelector('.native-account-loading'), null, 'rejected select removes .native-account-loading immediately');
    assert.equal(bodyClicks, clicksBeforeReject + 1, 'rejected select returning to same LaunchGameView closes open HyDropdownComponent');
    await immediateUpdate();

    // 10. Clicking Cancel login NEVER sets data-account-switching or mounts overlay.
    await command('add'); await immediateUpdate();
    commandGate = new Promise(resolve => { release = resolve; });
    const cancelling = command('cancel');
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), false, 'Cancel login never sets data-account-switching');
    assert.equal(appContainer.querySelector('.native-account-loading'), null, 'Cancel login never mounts .native-account-loading');
    release(); await cancelling; commandGate = null; await immediateUpdate();
    assert.equal(document.documentElement.hasAttribute('data-account-switching'), false);
    assert.equal(appContainer.querySelector('.native-account-loading'), null);

    delete app.__vue_app__.config.globalProperties.$t;
    appContainer.remove();
  }
  console.log('PASS single continuous switching overlay survives Gap 1 and transient disconnects, mirrors InitView text, exits cleanly on new LaunchGameView/terminal routes/fallbacks, closes dropdown on rollback, and stays off for active account and Cancel login');
  if (v3) assert.deepEqual([...new Set(nativeIds)].sort(), [3368857785, 1620947387, 610529274, 1936072634, 2849768493, 3574846720].sort(),
    'v3 scenarios exercise every verified native binding without legacy globals');
  console.log('PASS native account scenarios (' + mode + ')');
  completed = true;
})().catch(error => { console.error(error); process.exitCode = 1; });
