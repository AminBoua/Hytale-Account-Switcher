(async () => {
  if (location.origin !== 'http://wails.localhost' || window.__nativeAccounts) return;
  window.__nativeAccounts = true;
  let api = window;
  const style = document.createElement('style');
  style.textContent = '.launch-game__profile-dropdown .hy-dropdown__list > :not([data-native-store]) { display:none !important; }';
  style.textContent += `
    html:not([data-account-ready]) .login__container, html[data-account-transition] .login__container { visibility:hidden !important; }
  `;
  (document.head ?? document.body).append(style);
  const url = new URL(document.currentScript.src);
  const capability = url.pathname.split('/')[1];
  let state, user, pending = false, signature = '', reported = '', loginSince = 0, loginOpened = '', loginCompleted = '';
  let reportedReadyRequest, readinessEvent, loginFailure;
  let logoutResult, sessionResult, sessionReloaded, updating = false;
  let nativeWork, userLoad, uncertain = false;
  let signInRetryAt = 0, signInRetryDelay = 250;
  const timeout = Symbol('timeout'), withdrawn = Symbol('withdrawn');
  let listening = false;
  let commandVersion = 0;
  let fastUpdate;
  function wake() {
    clearTimeout(fastUpdate);
    fastUpdate = setTimeout(update, 0);
  }
  async function request(path, body) {
    const response = await fetch(url.origin + '/' + path, {
      method: body ? 'POST' : 'GET', cache: 'no-store', signal: AbortSignal.timeout(6000),
      headers: { Authorization: 'Bearer ' + capability, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    if (!response.ok) throw new Error('Account switch unavailable. Previous selection kept.');
    return body ? null : response.json();
  }
  async function bounded(work, deadline) {
    let timer;
    try {
      return await Promise.race([work, new Promise((_, reject) => {
        timer = setTimeout(() => { uncertain = true; reject(timeout); }, Math.max(0, deadline - Date.now()));
      })]);
    } finally { clearTimeout(timer); }
  }
  async function invoke(action, current, deadline, loading = false) {
    if (!current()) throw withdrawn;
    if (Date.now() >= deadline) { uncertain = true; throw timeout; }
    const previous = loading ? userLoad : nativeWork;
    if (previous) {
      try { await bounded(previous, deadline); }
      catch (error) { if (error === timeout) throw error; }
    }
    if (!current()) throw withdrawn;
    if (Date.now() >= deadline) { uncertain = true; throw timeout; }
    // A deadline cannot cancel native work or a Pinia load; retain ownership until it actually settles.
    if (loading) uncertain = true;
    const work = Promise.resolve().then(action);
    if (loading) userLoad = work; else nativeWork = work;
    const release = () => {
      if (loading) { if (userLoad === work) userLoad = null; }
      else if (nativeWork === work) nativeWork = null;
      if (!updating) wake();
    };
    work.then(release, release);
    const result = await bounded(work, deadline);
    if (!current()) throw withdrawn;
    return result;
  }
  function unavailable(action) {
    if (action === 'cancel') return !state?.login;
    return !state || state.busy || state.login ||
      (action === 'add' && (!state.profile || state.holdLogin || state.signInRecovery));
  }
  async function command(action, store) {
    if (pending || unavailable(action)) return;
    const loginRequest = state.login;
    const requestId = state.readyRequest;
    if (action !== 'cancel' && requestId && state.profile && user?.getUserProfile?.uuid !== state.profile) return;
    pending = action; commandVersion++;
    if (action === 'cancel') { loginCompleted = ''; reported = ''; }
    try { await request('command', { action, ...(store ? { store } : {}),
      ...(action === 'cancel' ? { loginRequest } : requestId ? { request: requestId } : {}) }); }
    catch (error) { alert(error.message); }
    finally {
      // Discard polls started before this command; never allow Play against stale switch state.
      commandVersion++; state = null;
      try { state = await request('state'); } catch { /* Keep Play blocked while disconnected. */ }
      pending = false;
      refresh();
      wake();
    }
  }
  document.addEventListener('click', event => {
    if (event.target.closest('.launch-game__play-hytale .hybutton-split__main')) {
      const profile = user?.getUserProfile?.uuid;
      if (!state || pending || uncertain || nativeWork || userLoad || state.busy || state.holdLogin || state.logout || state.login ||
          state.active !== state.selected || !state.profile || profile !== state.profile) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
      return;
    }
    const trigger = event.target.closest('.settings__action-button');
    if (!trigger || trigger.textContent.trim() !== 'Logout') return;
    event.preventDefault(); event.stopImmediatePropagation(); void command('logout', state?.active);
  }, true);
  function refresh() {
    const dropdown = document.querySelector('.launch-game__profile-dropdown');
    const list = dropdown?.querySelector('.hy-dropdown__list');
    if (!list || !state) return;
    // Reuse native classes and Vue scope attributes so the original styling applies.
    const current = JSON.stringify(state);
    if (signature === current && list.querySelector('[data-native-store]')) return;
    signature = current;
    const sample = list.querySelector('.hy-dropdown__item');
    const scopes = [...(sample?.attributes ?? list.attributes)].filter(a => a.name.startsWith('data-v-')).map(a => a.name);
    list.querySelectorAll('[data-native-store]').forEach(node => node.remove());
    function row(label, id, action) {
      const item = document.createElement('div');
      item.className = 'hy-dropdown__item'; item.dataset.nativeStore = id;
      scopes.forEach(name => item.setAttribute(name, ''));
      item.setAttribute('role', 'option'); item.setAttribute('aria-selected', String(id === state.active));
      const disabled = !!unavailable(action);
      item.setAttribute('aria-disabled', String(disabled)); item.tabIndex = disabled ? -1 : 0;
      item.title = state.message;
      const text = document.createElement('span'); text.textContent = label; item.append(text);
      const activate = event => { event.preventDefault(); event.stopPropagation(); void command(action, id); };
      item.addEventListener('click', activate);
      item.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') activate(event); });
      list.append(item);
    }
    state.stores.forEach(store => row(store.label, store.id, 'select'));
    row(state.login ? 'Cancel login' : 'Add account', '', state.login ? 'cancel' : 'add');
    // Verified Play retains its native handler; settings has its own independent control.
  }
  async function update() {
    if (updating) return;
    updating = true;
    const version = commandVersion;
    try {
      const next = await request('state');
      if (version !== commandVersion) return;
      state = next;
      if (!state.signInRecovery) { signInRetryAt = 0; signInRetryDelay = 250; }
      if (sessionResult?.request !== state.session?.request) sessionResult = null;
      if (logoutResult?.request !== state.logout) logoutResult = null;
      const loginRequest = state.login;
      if (loginFailure?.request !== loginRequest) loginFailure = null;
      const readyRequest = state.readyRequest;
      if (readyRequest !== reportedReadyRequest) { reported = ''; loginSince = 0; reportedReadyRequest = readyRequest; }
      if (readinessEvent && !state.busy) {
        if (readinessEvent === readyRequest && !loginRequest && !state.profile && !state.holdLogin) reported = '';
        readinessEvent = null;
      }
      const sessionRequest = state.session?.request, logoutRequest = state.logout;
      const current = () => version === commandVersion && state?.login === loginRequest &&
        state?.session?.request === sessionRequest && state?.logout === logoutRequest && state?.readyRequest === readyRequest;
      const confirmCurrent = async () => {
        const latest = await request('state');
        if (version !== commandVersion) return false;
        state = latest;
        return current();
      };
      // Leave time for delivery and helper recovery before its 30-second acknowledgement deadline.
      const deadline = Date.now() + 6000;
      const native = action => invoke(action, current, deadline);
      const loadUser = () => invoke(() => user.load(), current, deadline, true);
      if (!listening && api.runtime?.EventsOn) {
        for (const event of ['reload', 'profile_changed'])
          api.runtime.EventsOn(event, () => {
            if (pending !== 'cancel' && state?.login && loginOpened === state.login && loginFailure?.request !== state.login) { loginCompleted = loginOpened; reported = ''; wake(); }
            else if (!pending && state?.readyRequest && !state.login && !state.profile && !state.holdLogin) {
              readinessEvent = state.readyRequest;
              wake();
            }
          });
        listening = true;
      }
      document.documentElement?.setAttribute('data-account-ready', '');
      document.documentElement?.toggleAttribute('data-account-transition', !!state.holdLogin);
      refresh();
      if (!user) user = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$pinia?._s.get('user');
      if (state.session) {
        if (!sessionResult) {
          const operation = state.session.operation, requestId = state.session.request;
          if (operation === 'run' && !user) return;
          let success = false, profile = null, loggedIn = null;
          try {
            if (!['stop', 'load', 'run', 'clear'].includes(operation)) throw new Error('Invalid native operation.');
            // Signed-out UI refresh must not start authenticated background tasks.
            if (operation !== 'run' || await native(() => api.go.account.Service.IsUserLoggedIn()))
              await native(() => api.go.account.Service.CheckNetworkMode(operation === 'clear', 'hya:' +
                (operation === 'run' ? 'run!' : operation === 'clear' ? 'stop' : operation)));
            if (operation !== 'stop') {
              if (operation === 'load' && !await native(() => api.go.account.Service.HasValidSession())) throw new Error('Saved native session is signed out.');
              loggedIn = await native(() => api.go.account.Service.IsUserLoggedIn());
              if (loggedIn) profile = await native(() => api.go.user.Service.GetUserProfile());
              if (operation === 'run') {
                await loadUser();
              }
            }
            success = true;
          } catch (error) {
            if (error === withdrawn) return;
            // Unknown completion must not masquerade as a definite native failure.
            if (error === timeout) success = null;
          }
          sessionResult = { action: 'session-result', request: requestId, success,
            profile: profile?.uuid ?? null, username: profile?.username ?? null, loggedIn };
        }
        if (!await confirmCurrent()) return;
        if (state.session.operation === 'run' && sessionResult.success && sessionReloaded !== sessionRequest) {
          uncertain = false; reported = ''; sessionReloaded = sessionRequest;
          api.runtime.EventsEmit('reload');
        }
        await request('command', sessionResult);
        return;
      }
      if (state.logout) {
        if (!logoutResult) {
          logoutResult = { action: 'logout-result', request: state.logout, success: null };
          try {
            await native(() => api.go.account.Service.LogoutUser());
          } catch (error) {
            if (error === withdrawn) return;
            if (error !== timeout) logoutResult.success = false;
          }
        }
        if (logoutResult.success === null) {
          try {
            if (await native(() => api.go.account.Service.IsUserLoggedIn()) === false) logoutResult.success = true;
          } catch { /* Retry confirmation, never an already completed logout. */ }
        }
        if (await confirmCurrent()) await request('command', logoutResult);
        return;
      }
      if (state.signInRecovery && !state.busy) {
        if (!nativeWork && !userLoad && Date.now() >= signInRetryAt) {
          signInRetryAt = Date.now() + signInRetryDelay;
          signInRetryDelay = Math.min(signInRetryDelay * 2, 30000);
          await request('command', { action: 'retry-signin', request: state.signInRecovery });
          wake();
        }
        return;
      }
      if (loginRequest && !loginFailure && loginOpened !== loginRequest) {
        loginCompleted = '';
        try {
          const authorization = new URL(await native(() => api.go.account.Service.GenerateOauthURL()));
          if (!await confirmCurrent()) return;
          if (authorization.origin !== 'https://oauth.accounts.hytale.com' || authorization.username || authorization.password)
            throw new Error('Invalid native login URL.');
          authorization.searchParams.set('prompt', 'login');
          loginOpened = loginRequest;
          await native(() => api.runtime.BrowserOpenURL(authorization.href));
        } catch {
          if (!current()) return;
          loginFailure = { request: loginRequest, reported: false };
        }
      }
      if (!current()) return;
      if (loginRequest && !loginFailure && location.pathname.startsWith('/error'))
        loginFailure = { request: loginRequest, reported: false };
      if (loginFailure) {
        if (!loginFailure.reported && !state.busy) {
          const failure = loginFailure;
          await request('command', { action: 'login-failed', loginRequest });
          failure.reported = true;
          wake();
        }
        return;
      }
      if (!user) return;
      if (loginRequest && loginCompleted === loginRequest) {
        await loadUser();
        if (!await confirmCurrent()) return;
        uncertain = false;
      }
      if (!current()) return;
      if (uncertain || nativeWork || userLoad) return;
      const profile = user.getUserProfile?.uuid;
      if (!profile && document.querySelector('.login__container')) loginSince ||= Date.now();
      else loginSince = 0;
      const identity = profile || 'signed-out';
      if ((!Object.hasOwn(state, 'readyRequest') || readyRequest || loginRequest) &&
          (!readyRequest || profile !== state.profile) &&
          (!readyRequest || !state.busy || state.holdLogin || loginRequest) &&
          (!loginRequest || loginCompleted === loginRequest) && reported !== identity && (profile || (loginSince && Date.now() - loginSince >= 3000))) {
        if (readyRequest && !loginRequest) {
          const loggedIn = await native(() => api.go.account.Service.IsUserLoggedIn());
          if (loggedIn !== !!profile) return;
          if (loggedIn && (await native(() => api.go.user.Service.GetUserProfile()))?.uuid !== profile) return;
          if (!await confirmCurrent()) return;
        }
        await request('command', { action: 'ready', profile: profile ?? null, username: user.getUserProfile?.username ?? null,
          ...(readyRequest ? { readyRequest } : {}),
          ...(loginRequest ? { loginRequest } : {}) });
        if (current()) reported = identity;
        wake();
      }
      refresh();
    } catch { if (version === commandVersion) state = null; /* Block Play without discarding a newer command's state. */ }
    finally {
      updating = false;
      // Keep the idle poll quiet; advance native transitions without one-second gaps.
      if (pending || state?.busy || state?.session || state?.logout || sessionResult || logoutResult || (loginFailure && !loginFailure.reported)) {
        clearTimeout(fastUpdate);
        fastUpdate = setTimeout(update, 25);
      } else if (state?.signInRecovery && !nativeWork && !userLoad) {
        clearTimeout(fastUpdate);
        fastUpdate = setTimeout(update, Math.max(25, signInRetryAt - Date.now()));
      }
    }
  }
  if (document.documentElement?.hasAttribute('data-v3')) {
    try {
      // Reuse the launcher's active runtime; importing /wails/runtime.js would replace its event dispatcher.
      const { w: byID, v: on, u: openURL } = await import(location.origin + '/assets/_plugin-vue_export-helper-DV7EPh4D.js');
      if (typeof byID !== 'function' || typeof on !== 'function' || typeof openURL !== 'function' ||
          typeof window._wails?.dispatchWailsEvent !== 'function') return;
      api = {
        go: { account: { Service: {
          CheckNetworkMode: (...args) => byID(3368857785, ...args),
          GenerateOauthURL: () => byID(1620947387),
          HasValidSession: () => byID(610529274),
          IsUserLoggedIn: () => byID(1936072634),
          LogoutUser: () => byID(2849768493)
        } }, user: { Service: { GetUserProfile: () => byID(3574846720) } } },
        runtime: { EventsOn: on, BrowserOpenURL: openURL,
          EventsEmit: name => window._wails.dispatchWailsEvent({ name, data: [] }) }
      };
    } catch { return; /* Keep Play gated if this exact build's shared runtime cannot load. */ }
  }
  new MutationObserver(refresh).observe(document.body, { childList: true, subtree: true });
  setInterval(update, 1000); void update();
})();
