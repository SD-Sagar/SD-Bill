/* SD-Bill account, profile, and Supabase data access. */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const config = window.SDBillConfig || {};
  const SUPPORTED_IMAGES = ['image/png', 'image/jpeg', 'image/webp'];
  const REGISTRATION_DB = 'sd-bill-registration-assets';
  const REGISTRATION_STORE = 'pending-assets';
  let supabaseClient = null;
  let currentUser = null;
  let currentProfile = null;
  let onAccessReady = null;
  let lastReadyUserId = null;
  let authStateRevision = 0;
  let sessionQueue = Promise.resolve();
  let authSubscription = null;
  let recoveringPassword = false;

  function configured() {
    return Boolean(
      config.url &&
      config.anonKey &&
      !config.url.includes('YOUR_PROJECT_REF') &&
      !config.anonKey.includes('YOUR_SUPABASE_ANON_KEY')
    );
  }

  function enqueueSession(session, revision = authStateRevision) {
    sessionQueue = sessionQueue.then(() => {
      if (revision !== authStateRevision) return;
      return processSession(session, revision);
    }).catch(error => {
      if (revision !== authStateRevision) return;
      showGate(`Could not initialize your account: ${error.message}`);
      $('gateSignOutBtn').hidden = !currentUser;
    });
    return sessionQueue;
  }

  function openRegistrationDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(REGISTRATION_DB, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(REGISTRATION_STORE)) {
          request.result.createObjectStore(REGISTRATION_STORE);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function savePendingRegistrationAssets(email, logo, signature) {
    if (!logo && !signature) return;
    const database = await openRegistrationDb();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(REGISTRATION_STORE, 'readwrite');
      transaction.objectStore(REGISTRATION_STORE).put({
        email: email.toLowerCase(),
        logo: logo || null,
        signature: signature || null
      }, 'pending');
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    database.close();
  }

  async function getPendingRegistrationAssets(email) {
    let database;
    try {
      database = await openRegistrationDb();
      const record = await new Promise((resolve, reject) => {
        const transaction = database.transaction(REGISTRATION_STORE, 'readonly');
        const request = transaction.objectStore(REGISTRATION_STORE).get('pending');
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      return record?.email === email.toLowerCase() ? record : null;
    } finally {
      database?.close();
    }
  }

  async function clearPendingRegistrationAssets() {
    const database = await openRegistrationDb();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(REGISTRATION_STORE, 'readwrite');
      transaction.objectStore(REGISTRATION_STORE).delete('pending');
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
    database.close();
  }

  function setAuthMessage(message, isError = false) {
    const node = $('authMessage');
    node.textContent = message;
    node.classList.toggle('error', isError);
  }

  function setSettingsMessage(message, isError = false) {
    const node = $('settingsMessage');
    node.textContent = message;
    node.classList.toggle('error', isError);
  }

  function setAccountPill(label, state = '') {
    const pill = $('accountPill');
    pill.querySelector('span').textContent = label;
    pill.dataset.state = state;
  }

  function showGate(message = '') {
    $('authGate').hidden = false;
    $('settingsBtn').hidden = true;
    if (message) setAuthMessage(message);
  }

  function publicAssetUrl(path) {
    if (!path || !supabaseClient) return '';
    return supabaseClient.storage.from('brand-assets').getPublicUrl(path).data.publicUrl;
  }

  function addProfileUrls(profile) {
    return {
      ...profile,
      logo_url: publicAssetUrl(profile.logo_path),
      signature_url: publicAssetUrl(profile.signature_path)
    };
  }

  function requireUser(expectedUserId = currentUser?.id) {
    if (!currentUser || !expectedUserId || currentUser.id !== expectedUserId) {
      throw new Error('Your account changed. Reload the app before continuing.');
    }
    return expectedUserId;
  }

  function brandSnapshot(profile = currentProfile) {
    return {
      companyName: profile?.company_name?.trim() || 'SD-Dev Consultancy',
      logoUrl: profile?.logo_url || './logo-mark.png',
      signatureUrl: profile?.signature_url || ''
    };
  }

  async function fetchProfile(userId) {
    const { data, error } = await supabaseClient
      .from('profiles')
      .select('user_id,email,display_name,company_name,logo_path,signature_path,account_status,is_admin,created_at')
      .eq('user_id', userId)
      .single();
    if (error) throw error;
    return addProfileUrls(data);
  }

  async function processSession(session, revision) {
    if (revision !== authStateRevision) return;
    currentUser = session?.user || null;
    currentProfile = null;
    if (!currentUser) {
      recoveringPassword = false;
      lastReadyUserId = null;
      $('settingsBtn').hidden = true;
      $('pendingProfile').hidden = true;
      $('gateSignOutBtn').hidden = true;
      $('loginForm').hidden = false;
      $('signupForm').hidden = false;
      $('passwordUpdateForm').hidden = true;
      $('loginTab').hidden = false;
      $('signupTab').hidden = false;
      $('authTitle').textContent = 'Sign in to your cloud vault';
      selectAuthTab('login');
      setAccountPill('SIGN IN');
      showGate();
      return;
    }

    $('loginForm').hidden = true;
    $('signupForm').hidden = true;
    $('loginTab').hidden = true;
    $('signupTab').hidden = true;
    $('gateSignOutBtn').hidden = false;
    setAuthMessage('Checking account access…');

    try {
      currentProfile = await fetchProfile(currentUser.id);
      if (revision !== authStateRevision) return;
    } catch (error) {
      if (revision !== authStateRevision) return;
      showGate(`Could not load your account profile: ${error.message}`);
      setAccountPill('PROFILE ERROR', 'error');
      return;
    }

    try {
      const pendingAssets = await getPendingRegistrationAssets(currentUser.email);
      if (revision !== authStateRevision) return;
      if (pendingAssets) {
        await saveProfile({
          company: currentProfile.company_name,
          logoFile: pendingAssets.logo,
          signatureFile: pendingAssets.signature,
          removeLogo: false,
          removeSignature: false,
          refreshWorkspace: false
        });
        if (revision !== authStateRevision) return;
        await clearPendingRegistrationAssets();
      }
    } catch (error) {
      if (revision !== authStateRevision) return;
      setAuthMessage(`Your profile is available, but registration branding could not be uploaded: ${error.message}`, true);
    }

    if (currentProfile.account_status !== 'active') {
      $('authGate').hidden = false;
      $('settingsBtn').hidden = true;
      $('pendingProfile').hidden = currentProfile.account_status !== 'pending';
      $('passwordUpdateForm').hidden = true;
      $('pendingCompany').value = currentProfile.company_name || '';
      const stateMessage = currentProfile.account_status === 'blocked'
        ? 'This account has been blocked by the administrator. Contact the administrator if you believe this is a mistake.'
        : 'Your account is registered and awaiting administrator approval. You can finish your profile while you wait.';
      setAuthMessage(stateMessage, currentProfile.account_status === 'blocked');
      setAccountPill(currentProfile.account_status === 'blocked' ? 'BLOCKED' : 'PENDING', 'pending');
      lastReadyUserId = null;
      return;
    }

    if (recoveringPassword) {
      $('authGate').hidden = false;
      $('settingsBtn').hidden = true;
      $('loginForm').hidden = true;
      $('signupForm').hidden = true;
      $('passwordUpdateForm').hidden = false;
      $('loginTab').hidden = true;
      $('signupTab').hidden = true;
      $('authTitle').textContent = 'Choose a new password';
      setAuthMessage('Enter a new password for your account.');
      return;
    }

    $('passwordUpdateForm').hidden = true;
    $('authTitle').textContent = 'Sign in to your cloud vault';
    $('loginTab').hidden = false;
    $('signupTab').hidden = false;
    $('authGate').hidden = true;
    $('settingsBtn').hidden = false;
    $('settingsEmail').textContent = currentProfile.email;
    $('adminPanel').hidden = !currentProfile.is_admin;
    setAccountPill('CLOUD VAULT', 'ready');
    if (lastReadyUserId !== currentUser.id && onAccessReady) {
      lastReadyUserId = currentUser.id;
      try {
        await onAccessReady(currentProfile);
        if (revision !== authStateRevision) return;
      } catch (error) {
        if (revision !== authStateRevision) return;
        lastReadyUserId = null;
        throw error;
      }
    }
  }

  function selectAuthTab(tab) {
    const isLogin = tab === 'login';
    $('loginForm').hidden = !isLogin;
    $('signupForm').hidden = isLogin;
    $('loginTab').classList.toggle('active', isLogin);
    $('signupTab').classList.toggle('active', !isLogin);
    $('loginTab').setAttribute('aria-selected', String(isLogin));
    $('signupTab').setAttribute('aria-selected', String(!isLogin));
    setAuthMessage('');
  }

  function validateImage(file) {
    if (!file) return;
    if (!SUPPORTED_IMAGES.includes(file.type)) {
      throw new Error('Choose a PNG, JPEG, or WebP image.');
    }
    if (file.size > 5 * 1024 * 1024) {
      throw new Error('Image files must be 5 MB or smaller.');
    }
  }

  async function uploadImage(file, kind) {
    if (!file) return null;
    validateImage(file);
    const extension = file.type === 'image/jpeg' ? 'jpg' : file.type.split('/')[1];
    const path = `${currentUser.id}/${kind}-${crypto.randomUUID()}.${extension}`;
    const { error } = await supabaseClient.storage
      .from('brand-assets')
      .upload(path, file, { contentType: file.type, upsert: false });
    if (error) throw error;
    return path;
  }

  async function deleteAsset(path) {
    if (!path) return;
    const { error } = await supabaseClient.storage.from('brand-assets').remove([path]);
    if (error) throw error;
  }

  async function saveProfile({ company, logoFile, signatureFile, removeLogo, removeSignature, refreshWorkspace = true }) {
    const companyName = company.trim();
    if (!companyName) throw new Error('Company name is required.');
    if (logoFile) validateImage(logoFile);
    if (signatureFile) validateImage(signatureFile);

    const previous = currentProfile;
    const next = {
      display_name: companyName.slice(0, 120),
      company_name: companyName,
      logo_path: removeLogo ? null : previous.logo_path,
      signature_path: removeSignature ? null : previous.signature_path
    };
    const newlyUploaded = [];
    let profileSaved = false;
    try {
      if (logoFile) {
        next.logo_path = await uploadImage(logoFile, 'logo');
        newlyUploaded.push(next.logo_path);
      }
      if (signatureFile) {
        next.signature_path = await uploadImage(signatureFile, 'signature');
        newlyUploaded.push(next.signature_path);
      }

      const { data, error } = await supabaseClient
        .from('profiles')
        .update(next)
        .eq('user_id', currentUser.id)
        .select('user_id,email,display_name,company_name,logo_path,signature_path,account_status,is_admin,created_at')
        .single();
      if (error) throw error;
      currentProfile = addProfileUrls(data);
      profileSaved = true;

      $('settingsCompany').value = currentProfile.company_name;
      $('settingsLogo').value = '';
      $('settingsSignature').value = '';
      if (refreshWorkspace && onAccessReady && currentProfile.account_status === 'active') {
        try {
          await onAccessReady(currentProfile);
        } catch (error) {
          setSettingsMessage(`Profile saved, but cloud data could not refresh: ${error.message}`, true);
        }
      }
      return currentProfile;
    } catch (error) {
      if (!profileSaved) {
        for (const path of newlyUploaded) {
          try {
            await deleteAsset(path);
          } catch (cleanupError) {
            console.error('Could not remove an unused uploaded branding image:', cleanupError);
          }
        }
      }
      throw error;
    }
  }

  async function renderAdminUsers() {
    const host = $('adminUsers');
    host.innerHTML = '<p class="muted">Loading accounts…</p>';
    let data;
    try {
      const result = await supabaseClient
        .from('profiles')
        .select('user_id,email,display_name,account_status,is_admin,created_at')
        .order('created_at', { ascending: true });
      if (result.error) throw result.error;
      data = result.data;
    } catch (error) {
      host.textContent = `Could not load accounts: ${error.message}`;
      return;
    }

    host.innerHTML = '';
    if (!data.length) {
      host.innerHTML = '<p class="muted">No registered accounts.</p>';
      return;
    }
    data.forEach(profile => {
      const row = document.createElement('article');
      row.className = 'admin-user';
      const isSelf = profile.user_id === currentUser.id;
      const status = profile.is_admin ? 'ADMIN' : profile.account_status.toUpperCase();
      const actions = document.createElement('div');
      actions.className = 'admin-user-actions';

      if (isSelf) {
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'btn secondary mini-btn';
        reset.textContent = 'Send password reset';
        reset.onclick = () => sendPasswordReset(profile.user_id);
        actions.append(reset);
      } else if (!profile.is_admin) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = profile.account_status === 'active'
          ? 'btn danger-outline mini-btn'
          : 'btn secondary mini-btn';
        toggle.textContent = profile.account_status === 'active'
          ? 'Block'
          : profile.account_status === 'blocked' ? 'Unblock' : 'Approve';
        toggle.onclick = () => changeAccountStatus(profile);
        actions.append(toggle);

        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'btn ghost mini-btn';
        reset.textContent = 'Reset password';
        reset.onclick = () => sendPasswordReset(profile.user_id);
        actions.append(reset);
      }

      row.innerHTML = `<div class="admin-user-meta"><strong>${escapeHtml(profile.display_name || 'Name not set')}</strong><span>${escapeHtml(profile.email)}</span><small>${escapeHtml(status)}</small></div>`;
      row.append(actions);
      host.append(row);
    });
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[char]));
  }

  async function changeAccountStatus(profile) {
    const nextStatus = profile.account_status === 'active' ? 'blocked' : 'active';
    const verb = nextStatus === 'active'
      ? (profile.account_status === 'pending' ? 'approve' : 'unblock')
      : 'block';
    if (!window.confirm(`Are you sure you want to ${verb} ${profile.email}?`)) return;
    try {
      const { error } = await supabaseClient.rpc('admin_set_user_status', {
        p_user_id: profile.user_id,
        p_status: nextStatus
      });
      if (error) throw error;
      setSettingsMessage(`${profile.email} is now ${nextStatus}.`);
      await renderAdminUsers();
    } catch (error) {
      setSettingsMessage(`Could not ${verb} account: ${error.message}`, true);
    }
  }

  async function sendPasswordReset(userId) {
    try {
      if (userId === currentUser.id) {
        const { error } = await supabaseClient.auth.resetPasswordForEmail(currentUser.email, {
          redirectTo: `${location.origin}${location.pathname}`
        });
        if (error) throw error;
        setSettingsMessage('Password reset email sent.');
        return;
      }
      const { data: { session }, error: sessionError } = await supabaseClient.auth.getSession();
      if (sessionError) throw sessionError;
      if (!session) throw new Error('Sign in again before sending a reset link.');
      const response = await fetch(`${config.url.replace(/\/$/, '')}/functions/v1/admin-reset-password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          apikey: config.anonKey,
          Authorization: `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ userId })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || `Request failed (${response.status}).`);
      setSettingsMessage('Password reset email sent.');
    } catch (error) {
      setSettingsMessage(`Could not send password reset email: ${error.message}`, true);
    }
  }

  function bindAuthUi() {
    $('loginTab').onclick = () => selectAuthTab('login');
    $('signupTab').onclick = () => selectAuthTab('signup');
    $('accountPill').onclick = () => {
      if (!currentUser) showGate();
      else openSettings();
    };
    $('settingsBtn').onclick = openSettings;
    $('closeSettingsBtn').onclick = closeSettings;
    $('settingsModal').onclick = event => {
      if (event.target === $('settingsModal')) closeSettings();
    };
    $('settingsSignOutBtn').onclick = signOut;
    $('gateSignOutBtn').onclick = signOut;
    $('refreshUsersBtn').onclick = renderAdminUsers;
    $('removeLogoBtn').onclick = () => {
      if (!currentProfile.logo_path) return setSettingsMessage('No custom logo is set.');
      $('settingsForm').dataset.removeLogo = 'true';
      setSettingsMessage('Logo will be removed when you save settings.');
    };
    $('removeSignatureBtn').onclick = () => {
      if (!currentProfile.signature_path) return setSettingsMessage('No signature image is set.');
      $('settingsForm').dataset.removeSignature = 'true';
      setSettingsMessage('Signature will be removed when you save settings.');
    };

    $('loginForm').onsubmit = async event => {
      event.preventDefault();
      setAuthMessage('Signing in…');
      try {
        const { error } = await supabaseClient.auth.signInWithPassword({
          email: $('loginEmail').value.trim(),
          password: $('loginPassword').value
        });
        if (error) setAuthMessage(error.message, true);
      } catch (error) {
        setAuthMessage(error.message, true);
      }
    };

    $('passwordUpdateForm').onsubmit = async event => {
      event.preventDefault();
      const password = $('recoveryPassword').value;
      if (password.length < 8) return setAuthMessage('Use a password with at least 8 characters.', true);
      if (password !== $('recoveryPasswordConfirm').value) {
        return setAuthMessage('The password fields do not match.', true);
      }
      const { error } = await supabaseClient.auth.updateUser({ password });
      if (error) return setAuthMessage(error.message, true);
      recoveringPassword = false;
      $('passwordUpdateForm').reset();
      setAuthMessage('Password updated.');
      const { data } = await supabaseClient.auth.getSession();
      await enqueueSession(data.session);
    };

    $('signupForm').onsubmit = async event => {
      event.preventDefault();
      setAuthMessage('Creating your account…');
      if (!$('signupCompany').value.trim()) return setAuthMessage('Company name is required.', true);
      const email = $('signupEmail').value.trim();
      const password = $('signupPassword').value;
      if (password.length < 8) return setAuthMessage('Use a password with at least 8 characters.', true);
      try {
        validateImage($('signupLogo').files[0]);
        validateImage($('signupSignature').files[0]);
        const { data, error } = await supabaseClient.auth.signUp({
          email,
          password,
          options: {
            emailRedirectTo: `${location.origin}${location.pathname}`,
            data: {
              display_name: $('signupCompany').value.trim().slice(0, 120),
              company_name: $('signupCompany').value.trim()
            }
          }
        });
        if (error) throw error;
        let brandingWarning = '';
        try {
          await savePendingRegistrationAssets(
            email,
            $('signupLogo').files[0],
            $('signupSignature').files[0]
          );
        } catch (storageError) {
          brandingWarning = `Account created, but the selected images could not be saved in this browser: ${storageError.message}. You can reselect them after signing in.`;
        }
        if (data.session) await enqueueSession(data.session);
        if (brandingWarning) {
          setAuthMessage(brandingWarning, true);
          $('signupForm').reset();
          return;
        }
        if (data.session) {
          if ($('signupLogo').files[0] || $('signupSignature').files[0]) {
            setAuthMessage('Account created. Save the optional logo/signature in the profile form while approval is pending.');
          } else {
            setAuthMessage('Account created. Check your email to confirm the address, then wait for admin approval.');
          }
        } else {
          setAuthMessage('Account created. Check your email to confirm the address, then sign in and finish optional branding while approval is pending.');
        }
        $('signupForm').reset();
      } catch (error) {
        setAuthMessage(error.message, true);
      }
    };

    $('forgotPasswordBtn').onclick = async () => {
      const email = $('loginEmail').value.trim();
      if (!email) return setAuthMessage('Enter your email address first.', true);
      try {
        const { error } = await supabaseClient.auth.resetPasswordForEmail(email, {
          redirectTo: `${location.origin}${location.pathname}`
        });
        setAuthMessage(error ? error.message : 'If that account exists, a password reset email has been sent.', Boolean(error));
      } catch (error) {
        setAuthMessage(error.message, true);
      }
    };

    $('pendingProfileForm').onsubmit = async event => {
      event.preventDefault();
      try {
        const profile = await saveProfile({
          company: $('pendingCompany').value,
          logoFile: $('pendingLogo').files[0],
          signatureFile: $('pendingSignature').files[0],
          removeLogo: false,
          removeSignature: false
        });
        $('pendingLogo').value = '';
        $('pendingSignature').value = '';
        setAuthMessage(`Profile saved. Account status: ${profile.account_status}.`);
      } catch (error) {
        setAuthMessage(`Could not save profile: ${error.message}`, true);
      }
    };

    $('settingsForm').onsubmit = async event => {
      event.preventDefault();
      try {
        await saveProfile({
          company: $('settingsCompany').value,
          logoFile: $('settingsLogo').files[0],
          signatureFile: $('settingsSignature').files[0],
          removeLogo: $('settingsForm').dataset.removeLogo === 'true',
          removeSignature: $('settingsForm').dataset.removeSignature === 'true'
        });
        delete $('settingsForm').dataset.removeLogo;
        delete $('settingsForm').dataset.removeSignature;
        $('settingsMessage').classList.remove('error');
        setSettingsMessage('Settings saved. Branding changes apply to new invoices.');
      } catch (error) {
        setSettingsMessage(`Could not save settings: ${error.message}`, true);
      }
    };

    $('ownResetPasswordBtn').onclick = async () => {
      try {
        const { error } = await supabaseClient.auth.resetPasswordForEmail(currentUser.email, {
          redirectTo: `${location.origin}${location.pathname}`
        });
        if (error) throw error;
        setSettingsMessage('Password reset email sent.');
      } catch (error) {
        setSettingsMessage(`Could not send password reset email: ${error.message}`, true);
      }
    };
  }

  function openSettings() {
    if (!currentProfile || currentProfile.account_status !== 'active') return;
    $('settingsCompany').value = currentProfile.company_name || '';
    $('settingsLogo').value = '';
    $('settingsSignature').value = '';
    $('settingsForm').dataset.removeLogo = '';
    $('settingsForm').dataset.removeSignature = '';
    $('settingsEmail').textContent = currentProfile.email;
    $('adminPanel').hidden = !currentProfile.is_admin;
    $('settingsModal').hidden = false;
    setSettingsMessage('');
    if (currentProfile.is_admin) void renderAdminUsers();
  }

  function closeSettings() {
    $('settingsModal').hidden = true;
  }

  async function signOut() {
    recoveringPassword = false;
    try {
      const { error } = await supabaseClient.auth.signOut();
      if (error) throw error;
      closeSettings();
    } catch (error) {
      setAuthMessage(`Could not sign out: ${error.message}`, true);
    }
  }

  async function initialize() {
    if (!configured()) {
      setAccountPill('SETUP NEEDED', 'error');
      $('authTitle').textContent = 'Supabase setup needed';
      $('loginForm').hidden = true;
      $('signupForm').hidden = true;
      $('loginTab').hidden = true;
      $('signupTab').hidden = true;
      showGate('Add your Supabase project URL and public anon key to supabase-config.js, then run supabase/setup.sql.');
      return false;
    }
    if (!window.supabase?.createClient) {
      showGate('Supabase SDK failed to load. Check your internet connection and reload.');
      setAccountPill('SDK ERROR', 'error');
      return false;
    }
    if (!supabaseClient) {
      try {
        supabaseClient = window.supabase.createClient(config.url, config.anonKey, {
          auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
        });
      } catch (error) {
        showGate(`Supabase configuration is invalid: ${error.message}`);
        setAccountPill('CONFIG ERROR', 'error');
        return false;
      }
    }
    bindAuthUi();
    return true;
  }

  async function start(onReady) {
    onAccessReady = onReady;
    if (!await initialize()) return;
    if (authSubscription) authSubscription.unsubscribe();
    const { data: { subscription } } = supabaseClient.auth.onAuthStateChange((event, session) => {
      if (event === 'PASSWORD_RECOVERY') recoveringPassword = true;
      if (event === 'TOKEN_REFRESHED' && session?.user?.id === currentUser?.id) return;
      const revision = ++authStateRevision;
      window.setTimeout(() => {
        if (revision === authStateRevision) void enqueueSession(session, revision);
      }, 0);
    });
    authSubscription = subscription;
    const revision = authStateRevision;
    const { data, error } = await supabaseClient.auth.getSession();
    if (error) {
      showGate(`Could not check your sign-in: ${error.message}`);
      return;
    }
    if (revision === authStateRevision) await enqueueSession(data.session, revision);
  }

  async function fetchInvoices(expectedUserId = currentUser?.id) {
    const userId = requireUser(expectedUserId);
    const { data, error } = await supabaseClient
      .from('invoices')
      .select('invoice_number,doc_status,currency,grand_total,hash_version,integrity_hash,verify_code,payload,last_exported_at,last_exported_hash,created_at,updated_at')
      .eq('user_id', userId)
      .order('updated_at', { ascending: false });
    if (error) throw error;
    return data.map(row => ({
      ...row.payload,
      invoiceNumber: row.invoice_number,
      docStatus: row.doc_status,
      currency: row.currency,
      grandTotal: Number(row.grand_total),
      hashVersion: row.hash_version,
      integrityHash: row.integrity_hash,
      verifyCode: row.verify_code,
      lastExportedAt: row.last_exported_at,
      lastExportedHash: row.last_exported_hash,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }));
  }

  async function upsertInvoice(invoice, expectedUpdatedAt = null, expectedUserId = currentUser?.id) {
    const userId = requireUser(expectedUserId);
    const row = {
      invoice_number: invoice.invoiceNumber,
      user_id: userId,
      doc_status: invoice.docStatus,
      currency: invoice.currency,
      grand_total: invoice.grandTotal,
      hash_version: invoice.hashVersion,
      integrity_hash: invoice.integrityHash,
      verify_code: invoice.verifyCode,
      payload: invoice,
      created_at: invoice.createdAt,
      updated_at: invoice.updatedAt,
      last_exported_at: invoice.lastExportedAt || null,
      last_exported_hash: invoice.lastExportedHash || null
    };
    if (expectedUpdatedAt) {
      const { data, error } = await supabaseClient
        .from('invoices')
        .update(row)
        .eq('invoice_number', invoice.invoiceNumber)
        .eq('user_id', userId)
        .eq('updated_at', expectedUpdatedAt)
        .select('invoice_number');
      if (error) throw error;
      if (!data.length) {
        throw new Error('This invoice changed on another device. Refresh the vault and reload it before saving.');
      }
      return;
    }
    const { error } = await supabaseClient.from('invoices').insert(row);
    if (error) throw error;
  }

  async function deleteInvoice(invoiceNumber, expectedUserId = currentUser?.id) {
    const userId = requireUser(expectedUserId);
    const { error } = await supabaseClient
      .from('invoices')
      .delete()
      .eq('invoice_number', invoiceNumber)
      .eq('user_id', userId);
    if (error) throw error;
  }

  async function fetchDrafts(expectedUserId = currentUser?.id) {
    const userId = requireUser(expectedUserId);
    const { data, error } = await supabaseClient
      .from('drafts')
      .select('draft_id,source_id,data,saved_at')
      .eq('user_id', userId)
      .order('saved_at', { ascending: false });
    if (error) throw error;
    return data.map(row => ({
      draftId: row.draft_id,
      sourceId: row.source_id,
      data: row.data,
      savedAt: row.saved_at
    }));
  }

  async function upsertDraft(entry, expectedUserId = currentUser?.id) {
    const userId = requireUser(expectedUserId);
    const { error } = await supabaseClient.from('drafts').upsert({
      draft_id: entry.draftId,
      user_id: userId,
      source_id: entry.sourceId || null,
      data: entry.data,
      saved_at: entry.savedAt
    });
    if (error) throw error;
  }

  async function deleteDraft(draftId, expectedUserId = currentUser?.id) {
    const userId = requireUser(expectedUserId);
    const { error } = await supabaseClient
      .from('drafts')
      .delete()
      .eq('draft_id', draftId)
      .eq('user_id', userId);
    if (error) throw error;
  }

  async function clearDrafts(expectedUserId = currentUser?.id) {
    const userId = requireUser(expectedUserId);
    const { error } = await supabaseClient
      .from('drafts')
      .delete()
      .eq('user_id', userId);
    if (error) throw error;
  }

  async function recordExport(invoice, expectedUserId = currentUser?.id) {
    const userId = requireUser(expectedUserId);
    const exportedAt = new Date().toISOString();
    const { error: insertError } = await supabaseClient.from('invoice_exports').insert({
      invoice_number: invoice.invoiceNumber,
      user_id: userId,
      doc_status: invoice.docStatus,
      grand_total: invoice.grandTotal,
      hash_version: invoice.hashVersion,
      integrity_hash: invoice.integrityHash,
      payload: invoice,
      exported_at: exportedAt
    });
    if (insertError) throw insertError;

    const { error: updateError } = await supabaseClient
      .from('invoices')
      .update({
        last_exported_at: exportedAt,
        last_exported_hash: invoice.integrityHash
      })
      .eq('invoice_number', invoice.invoiceNumber)
      .eq('user_id', userId);
    if (updateError) throw updateError;
    return exportedAt;
  }

  async function verifyPublic(invoiceNumber, code, hash) {
    const { data, error } = await supabaseClient.rpc('verify_invoice', {
      p_invoice_number: invoiceNumber,
      p_code: code || null,
      p_hash: hash || null
    });
    if (error) throw error;
    return data;
  }

  function setSyncStatus(label, state) {
    setAccountPill(label, state);
  }

  window.SDBillCloud = {
    initialize,
    start,
    configured,
    currentUser: () => currentUser,
    currentProfile: () => currentProfile,
    brandSnapshot,
    fetchInvoices,
    upsertInvoice,
    deleteInvoice,
    fetchDrafts,
    upsertDraft,
    deleteDraft,
    clearDrafts,
    recordExport,
    verifyPublic,
    setSyncStatus
  };
})();
