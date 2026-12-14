(async () => {
  if (location.origin !== 'http://wails.localhost' || window.__nativeAccounts) return;
  window.__nativeAccounts = true;
  let api = window;
  const style = document.createElement('style');
  style.textContent = '.launch-game__profile-dropdown .hy-dropdown__list > :not([data-native-store]) { display:none !important; }';
  style.textContent += `
    html:not([data-account-ready]) .login__container, html[data-account-transition] .login__container { visibility:hidden !important; }
    .launch-game__profile-dropdown .hy-dropdown__item[data-native-store] { flex-direction:row; align-items:center; justify-content:space-between; gap:8px; }
    .launch-game__profile-dropdown .hy-dropdown__item[data-native-store] > span { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; }
    .launch-game__profile-dropdown .hy-dropdown__item[data-native-store] [data-native-logout] { display:inline-flex; align-items:center; justify-content:center; flex-shrink:0; width:22px; height:22px; padding:0; margin:-2px -4px -2px 0; border:0; border-radius:2px; background:transparent; color:#8b949f; cursor:pointer; opacity:.72; transition:color .15s, background-color .15s, opacity .15s; }
    .launch-game__profile-dropdown .hy-dropdown__item[data-native-store]:hover [data-native-logout], .launch-game__profile-dropdown .hy-dropdown__item[data-native-store] [data-native-logout]:focus-visible { opacity:1; }
    .launch-game__profile-dropdown .hy-dropdown__item[data-native-store] [data-native-logout]:hover:not(:disabled), .launch-game__profile-dropdown .hy-dropdown__item[data-native-store] [data-native-logout]:focus-visible:not(:disabled) { color:#d2d9e2; background-color:#78a1ff26; outline:none; }
    .launch-game__profile-dropdown .hy-dropdown__item[data-native-store] [data-native-logout]:active:not(:disabled) { background-color:#4e59774d; }
    .launch-game__profile-dropdown .hy-dropdown__item[data-native-store] [data-native-logout]:disabled { opacity:.3; cursor:not-allowed; }
    .launch-game__profile-dropdown .hy-dropdown__item[data-native-store] [data-native-logout] svg { width:14px; height:14px; display:block; pointer-events:none; }
    html[data-account-switching] .app-content, html[data-account-switching] .window-header__cog-container { display:none !important; }
    .native-account-loading { z-index:1; flex:1; position:relative; overflow:auto; }
    .native-account-loading__logo { display:flex; justify-content:center; }
    .native-account-loading__logo img { height:228px; pointer-events:none; }
    .native-account-loading__spinner { display:flex; flex-direction:column; justify-content:center; align-items:center; min-height:200px; }
    .native-account-loading__loader { width:24px; height:24px; margin-bottom:14px; border:3px solid #d2d9e233; border-top-color:#78a1ff; border-radius:50%; animation:1s linear infinite native-account-spin; }
    .native-account-loading__message { color:#8b949f; margin:0; font-family:Nunito Sans,sans-serif; font-size:14px; font-weight:500; }
    @keyframes native-account-spin { to { transform:rotate(360deg); } }
  `;
  (document.head ?? document.body).append(style);
  const url = new URL(document.currentScript.src);
  const capability = url.pathname.split('/')[1];
  let state, user, pending = false, signature = '', reported = '', loginSince = 0, loginOpened = '', loginCompleted = '';
  let reportedReadyRequest, readinessEvent, loginFailure;
  let logoutResult, sessionResult, sessionReloaded, updating = false;
  let switchingPhase = null, switchingLaunchEl = null, switchingReloadAt = 0, disconnectedSince = 0;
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
      ((action === 'add' || action === 'logout') && (!state.profile || state.holdLogin || state.signInRecovery));
  }
  function showSwitching() {
    const host = document.querySelector('.app-content');
    if (!host) return;
    switchingPhase = 'switching';
    switchingLaunchEl = document.querySelector('.launch-game');
    switchingReloadAt = 0;
    disconnectedSince = 0;
    document.documentElement?.setAttribute('data-account-switching', '');
    if (document.querySelector('.native-account-loading')) return;
    const logoSrc = document.querySelector('.logo__image')?.src;
    const loadingText = document.querySelector('#app')?.__vue_app__?.config.globalProperties.$t?.('init.loading') || 'Loading...';
    const view = document.createElement('div');
    view.className = 'native-account-loading'; view.setAttribute('role', 'status');
    const logo = document.createElement('div'); logo.className = 'native-account-loading__logo';
    if (logoSrc) {
      const img = document.createElement('img');
      img.alt = 'Hytale logo'; img.draggable = false; img.src = logoSrc;
      logo.append(img);
    }
    const spinner = document.createElement('div'); spinner.className = 'native-account-loading__spinner';
    const loader = document.createElement('div');
    loader.className = 'native-account-loading__loader'; loader.setAttribute('aria-hidden', 'true');
    const text = document.createElement('p'); text.className = 'native-account-loading__message';
    text.textContent = loadingText;
    spinner.append(loader); spinner.append(text);
    view.append(logo); view.append(spinner);
    host.after(view);
  }
  function clearSwitching() {
    const sameLaunch = switchingLaunchEl && document.querySelector('.launch-game') === switchingLaunchEl;
    switchingPhase = null; switchingLaunchEl = null; switchingReloadAt = 0; disconnectedSince = 0;
    document.documentElement?.removeAttribute('data-account-switching');
    document.querySelector('.native-account-loading')?.remove();
    if (sameLaunch && document.querySelector('.hy-dropdown__list')) document.body?.click?.();
  }
  function maybeClearSwitching() {
    if (!switchingPhase) return;
    const hasInitLogo = !!document.querySelector('.init-view__logo');
    const currentLaunch = document.querySelector('.launch-game');
    if (switchingPhase === 'reloading' && hasInitLogo) switchingPhase = 'init';
    if (switchingPhase === 'init') {
      const nextText = document.querySelector('.spinner__message')?.textContent;
      const msgEl = document.querySelector('.native-account-loading__message');
      if (nextText && msgEl && msgEl.textContent !== nextText) msgEl.textContent = nextText;
    }
    let settled;
    if (state) {
      disconnectedSince = 0;
      settled = !pending && !state.busy && !state.session && !state.holdLogin;
    } else {
      disconnectedSince ||= Date.now();
      settled = !pending && Date.now() - disconnectedSince >= 3000;
    }
    if (switchingPhase === 'switching') {
      if (settled) clearSwitching();
    } else if (switchingPhase === 'reloading') {
      if ((currentLaunch && switchingLaunchEl && currentLaunch !== switchingLaunchEl && settled) ||
          (!currentLaunch && !hasInitLogo && location.pathname !== '/launch-game' && location.pathname !== '/init') ||
          (settled && switchingReloadAt > 0 && Date.now() - switchingReloadAt >= 3000)) {
        clearSwitching();
      }
    } else if (switchingPhase === 'init' && !hasInitLogo) {
      if (!currentLaunch) {
        if (location.pathname !== '/init' && location.pathname !== '/launch-game') clearSwitching();
      } else if (settled) {
        clearSwitching();
      }
    }
  }
  async function command(action, store) {
    if (pending || unavailable(action)) return;
    const loginRequest = state.login;
    const requestId = state.readyRequest;
    if (action !== 'cancel' && requestId && state.profile && user?.getUserProfile?.uuid !== state.profile) return;
    if (action === 'select' && store && (store !== state.active || !state.profile)) showSwitching();
    pending = action; commandVersion++;
    if (action === 'cancel') { loginCompleted = ''; reported = ''; }
    try { await request('command', { action, ...(store ? { store } : {}),
      ...(action === 'cancel' ? { loginRequest } : requestId ? { request: requestId } : {}) }); }
    catch (error) { clearSwitching(); alert(error.message); }
    finally {
      // Discard polls started before this command; never allow Play against stale switch state.
      commandVersion++; state = null;
      try { state = await request('state'); } catch { /* Keep Play blocked while disconnected. */ }
      pending = false;
      maybeClearSwitching();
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
    maybeClearSwitching();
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
      if (action === 'select') {
        const logout = document.createElement('button');
        logout.type = 'button'; logout.dataset.nativeLogout = id;
        const logoutDisabled = !!unavailable('logout');
        logout.disabled = logoutDisabled; logout.setAttribute('aria-disabled', String(logoutDisabled));
        logout.setAttribute('aria-label', 'Logout ' + label); logout.title = 'Logout ' + label;
        logout.tabIndex = logoutDisabled ? -1 : 0;
        const ns = 'http://www.w3.org/2000/svg';
        const icon = document.createElementNS(ns, 'svg');
        icon.setAttribute('viewBox', '0 0 24 24'); icon.setAttribute('fill', 'none');
        icon.setAttribute('stroke', 'currentColor'); icon.setAttribute('stroke-width', '2');
        icon.setAttribute('stroke-linecap', 'round'); icon.setAttribute('stroke-linejoin', 'round');
        icon.setAttribute('aria-hidden', 'true');
        for (const d of ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'M16 17l5-5-5-5', 'M21 12H9']) {
          const path = document.createElementNS(ns, 'path'); path.setAttribute('d', d); icon.append(path);
        }
        logout.append(icon);
        const signOut = event => { event.preventDefault(); event.stopPropagation(); void command('logout', id); };
        logout.addEventListener('click', signOut);
        logout.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') signOut(event); });
        item.append(logout);
      }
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
      maybeClearSwitching();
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
          const operation = state.session.operation, requestId = state.session.request, expected = state.session.profile;
          if (operation === 'run' && !user) return;
          let success = false, profile = null, loggedIn = null, resumed = false;
          try {
            if (!['stop', 'load', 'run', 'clear', 'resume'].includes(operation)) throw new Error('Invalid native operation.');
            if (operation === 'resume') {
              await native(() => api.go.account.Service.CheckNetworkMode(false, 'hya:stop'));
              loggedIn = await native(() => api.go.account.Service.IsUserLoggedIn());
              if (loggedIn) profile = await native(() => api.go.user.Service.GetUserProfile());
              if (loggedIn && profile?.uuid && profile.uuid === expected && user?.getUserProfile?.uuid === profile.uuid &&
                  !uncertain && !userLoad && location.pathname === '/launch-game') {
                await native(() => api.go.account.Service.CheckNetworkMode(false, 'hya:run!'));
                resumed = true;
              }
            } else {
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
            }
            success = true;
          } catch (error) {
            if (error === withdrawn) return;
            // Unknown completion must not masquerade as a definite native failure.
            if (error === timeout) success = null;
          }
          sessionResult = { action: 'session-result', request: requestId, success,
            profile: profile?.uuid ?? null, username: profile?.username ?? null, loggedIn,
            ...(operation === 'resume' ? { resumed } : {}) };
        }
        if (!await confirmCurrent()) return;
        if (state.session.operation === 'run' && sessionResult.success && sessionReloaded !== sessionRequest) {
          uncertain = false; reported = ''; sessionReloaded = sessionRequest;
          if (switchingPhase === 'switching') {
            switchingPhase = 'reloading'; switchingReloadAt = Date.now();
          }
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
    } catch { if (version === commandVersion) { state = null; maybeClearSwitching(); } /* Block Play without discarding a newer command's state. */ }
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
  new MutationObserver(refresh).observe(document.body, { childList: true, subtree: true, characterData: true });
  setInterval(update, 1000); void update();
})();
