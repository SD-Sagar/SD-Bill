/* SD-Bill: browser-based invoice studio with a local cache and Supabase cloud storage. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const DB_NAME = 'sd-bill-local', STORE = 'invoices', DB_VERSION = 1;
  const DRAFT_KEY = 'sd-bill-draft-v1';
  const DRAFTS_KEY = 'sd-bill-drafts-v1';
  const DENSITY_KEY = 'sd-bill-density-v1';
  const CLOUD_DRAFTS_KEY_PREFIX = 'sd-bill-cloud-drafts-v1-';
  const CLOUD_AUTOSAVE_KEY_PREFIX = 'sd-bill-cloud-autosave-v1-';
  const CLOUD_AUTOSAVE_PREFIX = 'autosave-';
  const defaultNoteFor = brand => {
    const name = brand?.companyName?.trim();
    return name
      ? `Thank you for partnering with ${name}. All listed deliverables and feature milestones have been executed to specification.`
      : 'Thank you for partnering with us. All listed deliverables and feature milestones have been executed to specification.';
  };

  const fieldIds = [
    'invoiceNumber', 'invoiceDate', 'dueDate', 'currency', 'docStatus',
    'clientName', 'clientContact', 'clientOrg', 'clientTax',
    'projectName', 'discountType', 'discountValue', 'taxRate', 'includeTax',
    'consultancyNote', 'paymentNote'
  ];

  let db = null;
  let currentId = null;
  let activeDraftId = null;
  let isDirty = false;
  let toastTimer = null;
  let draftTimer = null;
  let currentZoom = 0.9;
  let pdfDensity = (() => {
    try {
      const saved = localStorage.getItem(DENSITY_KEY);
      return saved === 'normal' || saved === 'compact' ? saved : 'auto';
    } catch (_) {
      return 'auto';
    }
  })();
  let activeVerifyUrl = '';
  let cachedBills = [];
  let cloudDrafts = [];
  let cloudDeletedDraftIds = new Set();
  let cloudDraftSyncQueue = Promise.resolve();
  let cloudMode = false;
  let currentBrand = null;
  let activeInvoiceMetadata = null;
  let initializedCloudUserId = null;
  let vaultStatus = 'ALL';
  let isSuppressingDirty = false;
  let pendingModalAction = null;

  const today = () => {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  const getCurrency = (code = $('currency').value) =>
    code === 'USD'
      ? { code: 'USD', symbol: '$', locale: 'en-US' }
      : { code: 'INR', symbol: '₹', locale: 'en-IN' };

  const formatMoney = (n, code) => {
    const c = getCurrency(code);
    return c.symbol + (Number(n) || 0).toLocaleString(c.locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  };

  const amount = n => formatMoney(n, $('currency').value);
  const number = v => Math.max(0, Number(v) || 0);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  const makeId = () => {
    const stamp = Date.now().toString(36).toUpperCase().slice(-4);
    const bytes = crypto.getRandomValues(new Uint8Array(4));
    const rand = [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
    return `SD-${new Date().getFullYear()}-${stamp}${rand}`;
  };
  const makeVerifyCode = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
  };

  const formatDisplayDate = iso => {
    if (!iso) return '—';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso).trim());
    if (!m) return String(iso);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const mon = months[Number(m[2]) - 1];
    return mon ? `${Number(m[3])} ${mon} ${m[1]}` : String(iso);
  };

  function integerToWords(n, indian = true) {
    n = Math.floor(Math.max(0, Number(n) || 0));
    if (n === 0) return 'ZERO';
    const ones = ['', 'ONE', 'TWO', 'THREE', 'FOUR', 'FIVE', 'SIX', 'SEVEN', 'EIGHT', 'NINE',
      'TEN', 'ELEVEN', 'TWELVE', 'THIRTEEN', 'FOURTEEN', 'FIFTEEN', 'SIXTEEN', 'SEVENTEEN', 'EIGHTEEN', 'NINETEEN'];
    const tens = ['', '', 'TWENTY', 'THIRTY', 'FORTY', 'FIFTY', 'SIXTY', 'SEVENTY', 'EIGHTY', 'NINETY'];
    const twoDigits = num => (num < 20 ? ones[num] : tens[Math.floor(num / 10)] + (num % 10 ? ' ' + ones[num % 10] : ''));
    const threeDigits = num => {
      const h = Math.floor(num / 100);
      const rem = num % 100;
      return (h ? ones[h] + ' HUNDRED' + (rem ? ' ' : '') : '') + (rem ? twoDigits(rem) : '');
    };
    if (indian) {
      const parts = [];
      const crore = Math.floor(n / 10000000);
      n %= 10000000;
      const lakh = Math.floor(n / 100000);
      n %= 100000;
      const thousand = Math.floor(n / 1000);
      const rest = n % 1000;
      if (crore) parts.push(`${integerToWords(crore, true)} CRORE`);
      if (lakh) parts.push(`${twoDigits(lakh)} LAKH`);
      if (thousand) parts.push(`${twoDigits(thousand)} THOUSAND`);
      if (rest) parts.push(threeDigits(rest));
      return parts.join(' ').trim();
    }
    const scales = ['', 'THOUSAND', 'MILLION', 'BILLION', 'TRILLION'];
    const parts = [];
    let scaleIdx = 0;
    while (n > 0 && scaleIdx < scales.length) {
      const chunk = n % 1000;
      if (chunk) parts.unshift(threeDigits(chunk) + (scales[scaleIdx] ? ' ' + scales[scaleIdx] : ''));
      n = Math.floor(n / 1000);
      scaleIdx++;
    }
    return parts.join(' ').trim();
  }

  function amountToWords(value, code = 'INR') {
    const cents = Math.round(Math.max(0, Number(value) || 0) * 100);
    const whole = Math.floor(cents / 100);
    const frac = cents % 100;
    const isInr = code !== 'USD';
    const major = isInr ? 'RUPEES' : 'DOLLARS';
    const minor = isInr ? 'PAISE' : 'CENTS';
    const wholeWords = integerToWords(whole, isInr);
    if (!frac) return `${code} · ${wholeWords} ${major} ONLY`;
    const fracWords = integerToWords(frac, isInr);
    return `${code} · ${wholeWords} ${major} AND ${fracWords} ${minor} ONLY`;
  }

  const relativeTime = iso => {
    const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 45) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    return new Date(iso).toLocaleDateString();
  };

  function openDB() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains(STORE)) {
          const s = d.createObjectStore(STORE, { keyPath: 'invoiceNumber' });
          s.createIndex('updatedAt', 'updatedAt');
        }
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }

  function request(r) {
    return new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }

  const store = mode => db.transaction(STORE, mode).objectStore(STORE);

  function text(id, value) { $(id).textContent = value; }

  function setDirty(dirty) {
    isDirty = Boolean(dirty);
    $('dirtyDot').hidden = !isDirty;
    const badge = $('modeBadge');
    badge.classList.toggle('editing', Boolean(currentId));
    text('modeText', currentId ? `EDITING · ${currentId}` : 'NEW DRAFT');
    if (isDirty) scheduleAutosave();
  }

  function scheduleAutosave() {
    clearTimeout(draftTimer);
    const accountId = cloudMode ? window.SDBillCloud.currentUser()?.id : null;
    const snapshot = {
      currentId,
      activeDraftId,
      data: collect(),
      accountId,
      savedAt: new Date().toISOString()
    };
    try {
      localStorage.setItem(getAutosaveStorageKey(accountId), JSON.stringify(snapshot));
    } catch (_) { /* ignore storage quota errors */ }
    if (!cloudMode) return;
    draftTimer = setTimeout(() => {
      if (!isDirty || window.SDBillCloud.currentUser()?.id !== accountId) return;
      const entry = {
        draftId: `${CLOUD_AUTOSAVE_PREFIX}${accountId}`,
        savedAt: snapshot.savedAt,
        sourceId: currentId,
        data: snapshot.data
      };
      window.SDBillCloud.upsertDraft(entry, accountId).catch(error => {
        if (!isDirty || window.SDBillCloud.currentUser()?.id !== accountId) return;
        status(`Autosave is local, but cloud sync failed: ${error.message}`, true);
      });
    }, 350);
  }

  function clearAutosave() {
    clearTimeout(draftTimer);
    const accountId = cloudMode ? window.SDBillCloud.currentUser()?.id : null;
    try { localStorage.removeItem(getAutosaveStorageKey(accountId)); } catch (_) { /* noop */ }
    if (cloudMode && accountId) {
      window.SDBillCloud.deleteDraft(`${CLOUD_AUTOSAVE_PREFIX}${accountId}`, accountId).catch(() => {
        /* ignore background cleanup errors after save/reset */
      });
    }
  }

  /* ================= NAMED DRAFTS BOX (localStorage) ================= */
  function getDrafts() {
    if (cloudMode) return cloudDrafts;
    try {
      const raw = localStorage.getItem(DRAFTS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function setDrafts(list) {
    const previous = cloudMode ? cloudDrafts : [];
    if (cloudMode) cloudDrafts = list;
    try {
      if (cloudMode) {
        const nextIds = new Set(list.map(item => item.draftId));
        previous.forEach(item => {
          if (!nextIds.has(item.draftId)) cloudDeletedDraftIds.add(item.draftId);
        });
        list.forEach(item => cloudDeletedDraftIds.delete(item.draftId));
        saveCloudDraftBackup();
      } else {
        localStorage.setItem(DRAFTS_KEY, JSON.stringify(list));
      }
    } catch (e) {
      notify('Could not save draft: ' + e.message, true);
    }
    updateDraftsBadge(list.length);
    if (cloudMode) {
      const ownerId = window.SDBillCloud.currentUser().id;
      const deleteIds = [...cloudDeletedDraftIds];
      const snapshot = list.slice();
      cloudDraftSyncQueue = cloudDraftSyncQueue.then(async () => {
        if (window.SDBillCloud.currentUser()?.id !== ownerId) return;
        for (const draftId of deleteIds) {
          await window.SDBillCloud.deleteDraft(draftId, ownerId);
          if (window.SDBillCloud.currentUser()?.id !== ownerId) return;
          cloudDeletedDraftIds.delete(draftId);
          saveCloudDraftBackup(ownerId);
        }
        for (const entry of snapshot) {
          if (window.SDBillCloud.currentUser()?.id !== ownerId) return;
          await window.SDBillCloud.upsertDraft(entry, ownerId);
        }
        saveCloudDraftBackup(ownerId);
      }).catch(error => {
        if (window.SDBillCloud.currentUser()?.id === ownerId) {
          status(`Draft is saved locally, but cloud sync failed: ${error.message}`, true);
        }
      });
    }
  }

  function getAutosaveStorageKey(accountId = null) {
    if (!cloudMode) return DRAFT_KEY;
    const id = accountId || window.SDBillCloud.currentUser()?.id;
    return id ? `${CLOUD_AUTOSAVE_KEY_PREFIX}${id}` : DRAFT_KEY;
  }

  function saveCloudDraftBackup(accountId = null) {
    if (!cloudMode) return;
    const user = window.SDBillCloud.currentUser();
    const ownerId = accountId || user?.id;
    if (!ownerId || ownerId !== user?.id) return;
    localStorage.setItem(`${CLOUD_DRAFTS_KEY_PREFIX}${ownerId}`, JSON.stringify({
      accountId: ownerId,
      drafts: cloudDrafts,
      deletedIds: [...cloudDeletedDraftIds]
    }));
  }

  function updateDraftsBadge(count = getDrafts().length) {
    const badge = $('draftsCount');
    if (!badge) return;
    badge.textContent = count > 99 ? '99+' : String(count);
    badge.hidden = count <= 0;
  }

  function addCurrentToDrafts() {
    const data = collect();
    const list = getDrafts();
    const draftId = activeDraftId || `drf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const entry = {
      draftId,
      savedAt: new Date().toISOString(),
      sourceId: currentId,
      data
    };
    const filtered = list.filter(d =>
      d.draftId !== draftId &&
      !(data.invoiceNumber && d.data?.invoiceNumber === data.invoiceNumber)
    );
    filtered.unshift(entry);
    setDrafts(filtered);
    return entry;
  }

  function removeDraftById(draftId) {
    if (!draftId) return;
    const filtered = getDrafts().filter(d => d.draftId !== draftId);
    setDrafts(filtered);
    if (activeDraftId === draftId) activeDraftId = null;
  }

  function renderDraftsList() {
    const list = getDrafts();
    const host = $('draftsList');
    const clearBtn = $('clearDraftsBtn');
    clearBtn.hidden = list.length === 0;
    host.innerHTML = '';
    if (!list.length) {
      host.innerHTML = '<div class="draft-empty">No saved drafts yet. Unsaved invoices you save to drafts will appear here across reloads.</div>';
      return;
    }
    const frag = document.createDocumentFragment();
    list.forEach(item => {
      const d = item.data || {};
      const itemCount = (d.features || []).filter(f => f.title || f.price > 0).length;
      const el = document.createElement('div');
      el.className = 'draft-item';
      el.innerHTML = `
        <div class="draft-item-meta">
          <strong>${esc(d.invoiceNumber || 'Untitled draft')}</strong>
          <small>${esc(d.clientName?.trim() || 'No client')} · ${esc(formatMoney(d.grandTotal || 0, d.currency))} · ${itemCount} ${itemCount === 1 ? 'item' : 'items'} · ${esc(relativeTime(item.savedAt))}</small>
        </div>
        <div class="draft-item-actions">
          <button class="btn secondary mini-btn" type="button" data-resume>Resume</button>
          <button class="btn danger-outline mini-btn" type="button" data-del-draft aria-label="Delete draft">×</button>
        </div>
      `;
      el.querySelector('[data-resume]').onclick = () => {
        closeDraftsModal();
        guardUnsaved(() => {
          activeDraftId = item.draftId;
          clearAutosave();
          const source = item.sourceId
            ? cachedBills.find(invoice => invoice.invoiceNumber === item.sourceId)
            : null;
          const restored = source ? { ...source, ...d, brand: d.brand || source.brand } : d;
          fill(restored, { loadedId: item.sourceId || null, dirty: true });
          status(`Resumed draft ${d.invoiceNumber || ''}.`);
          notify('Draft loaded');
        });
      };
      el.querySelector('[data-del-draft]').onclick = () => {
        removeDraftById(item.draftId);
        renderDraftsList();
        notify('Draft removed');
      };
      frag.append(el);
    });
    host.append(frag);
  }

  async function openDraftsModal() {
    if (cloudMode) {
      try {
        const user = window.SDBillCloud.currentUser();
        if (!user) throw new Error('You are no longer signed in.');
        const allDrafts = await window.SDBillCloud.fetchDrafts(user.id);
        if (window.SDBillCloud.currentUser()?.id !== user.id) return;
        cloudDrafts = allDrafts.filter(draft => draft.draftId !== `${CLOUD_AUTOSAVE_PREFIX}${user.id}`);
        updateDraftsBadge(cloudDrafts.length);
      } catch (error) {
        status(`Could not refresh drafts: ${error.message}`, true);
      }
    }
    renderDraftsList();
    $('draftsModal').hidden = false;
    $('closeDraftsBtn').focus();
  }

  function closeDraftsModal() {
    $('draftsModal').hidden = true;
  }

  /* ================= UNSAVED CHANGES MODAL ================= */
  function closeUnsavedModal() {
    $('unsavedModal').hidden = true;
    pendingModalAction = null;
  }

  function guardUnsaved(actionFn) {
    if (!isDirty) {
      actionFn();
      return;
    }
    const d = collect();
    const itemCount = d.features.filter(f => f.title || f.price > 0).length;
    $('unsavedSummary').innerHTML = `
      <div>
        <strong>${esc(d.invoiceNumber || 'Untitled invoice')}</strong>
        <small>${esc(d.clientName.trim() || 'No client yet')} · ${itemCount} ${itemCount === 1 ? 'item' : 'items'}</small>
      </div>
      <b>${esc(formatMoney(d.grandTotal, d.currency))}</b>
    `;
    pendingModalAction = actionFn;
    $('unsavedModal').hidden = false;
    $('modalDraftBtn').focus();
  }

  function autoResizeTextarea(el) {
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }

  function syncSegments() {
    const curVal = $('currency').value;
    $('currencySegment').querySelectorAll('button').forEach(btn => {
      const active = btn.dataset.value === curVal;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', String(active));
    });
    const stVal = $('docStatus').value;
    $('statusSegment').querySelectorAll('button').forEach(btn => {
      const active = btn.dataset.value === stVal;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', String(active));
    });
  }

  function updateRowButtons() {
    const rows = [...$('featureList').querySelectorAll('.feature')];
    const count = rows.length;
    text('featureCount', `${count} ${count === 1 ? 'item' : 'items'}`);
    rows.forEach((row, idx) => {
      row.querySelector('.move-up').disabled = idx === 0;
      row.querySelector('.move-down').disabled = idx === count - 1;
      row.classList.toggle('is-paid', row.querySelector('.f-paid').checked);
    });
  }

  function getFeatures() {
    return [...$('featureList').querySelectorAll('.feature')].map(row => ({
      title: row.querySelector('.f-title').value.trim(),
      description: row.querySelector('.f-desc').value.trim(),
      deliveryDate: row.querySelector('.f-date').value,
      price: number(row.querySelector('.f-price').value),
      paid: row.querySelector('.f-paid').checked
    }));
  }

  function addFeature(item = {}, markDirty = true) {
    const row = $('featureTemplate').content.firstElementChild.cloneNode(true);
    const titleEl = row.querySelector('.f-title');
    const descEl = row.querySelector('.f-desc');
    const dateEl = row.querySelector('.f-date');
    const priceEl = row.querySelector('.f-price');
    const paidEl = row.querySelector('.f-paid');

    titleEl.value = item.title || '';
    descEl.value = item.description || '';
    dateEl.value = item.deliveryDate || '';
    priceEl.value = item.price !== undefined && item.price !== '' ? item.price : '';
    paidEl.checked = Boolean(item.paid);
    row.querySelector('.symbol').textContent = getCurrency().symbol;

    row.querySelector('.remove').onclick = () => {
      row.remove();
      if (!$('featureList').children.length) addFeature({}, true);
      else {
        updateRowButtons();
        onUserEdit();
      }
    };

    row.querySelector('.move-up').onclick = () => {
      const prev = row.previousElementSibling;
      if (prev) {
        $('featureList').insertBefore(row, prev);
        updateRowButtons();
        onUserEdit();
      }
    };

    row.querySelector('.move-down').onclick = () => {
      const next = row.nextElementSibling;
      if (next) {
        $('featureList').insertBefore(next, row);
        updateRowButtons();
        onUserEdit();
      }
    };

    row.querySelector('.dup-item').onclick = () => {
      const copy = {
        title: titleEl.value.trim() ? `${titleEl.value.trim()} (Copy)` : '',
        description: descEl.value.trim(),
        deliveryDate: dateEl.value,
        price: priceEl.value,
        paid: paidEl.checked
      };
      const clone = addFeature(copy, true);
      $('featureList').insertBefore(clone, row.nextElementSibling);
      updateRowButtons();
      onUserEdit();
    };

    descEl.addEventListener('input', () => autoResizeTextarea(descEl));

    priceEl.addEventListener('blur', () => {
      if (priceEl.value !== '' && Number(priceEl.value) < 0) {
        priceEl.value = '0';
        onUserEdit();
      }
    });

    row.querySelectorAll('input, textarea').forEach(el => {
      el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => {
        if (el === paidEl) updateRowButtons();
        onUserEdit();
      });
    });

    $('featureList').append(row);
    autoResizeTextarea(descEl);
    updateRowButtons();
    if (markDirty && !isSuppressingDirty) onUserEdit();
    else render();
    return row;
  }

  function calculate() {
    const features = getFeatures();
    const subtotal = features.reduce((sum, f) => sum + f.price, 0);
    const raw = number($('discountValue').value);
    const discount = $('discountType').value === 'percent'
      ? subtotal * Math.min(raw, 100) / 100
      : Math.min(raw, subtotal);
    const taxable = Math.max(0, subtotal - discount);
    const tax = $('includeTax').checked
      ? taxable * Math.min(number($('taxRate').value), 100) / 100
      : 0;
    return { features, subtotal, discount, tax, grand: taxable + tax };
  }

  function allocateTotal(features, total) {
    const totalCents = Math.round(total * 100);
    const subtotal = features.reduce((sum, feature) => sum + feature.price, 0);
    if (!subtotal || !totalCents) return features.map(() => 0);
    const portions = features.map((feature, index) => {
      const exact = totalCents * feature.price / subtotal;
      return { index, cents: Math.floor(exact), fraction: exact - Math.floor(exact) };
    });
    let unallocated = totalCents - portions.reduce((sum, portion) => sum + portion.cents, 0);
    portions.slice().sort((a, b) => b.fraction - a.fraction).forEach(portion => {
      if (unallocated > 0) {
        portions[portion.index].cents++;
        unallocated--;
      }
    });
    return portions.map(portion => portion.cents);
  }

  function syncDensityControls() {
    const host = $('densityControls');
    if (!host) return;
    host.querySelectorAll('button').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.density === pdfDensity);
    });
  }

  function createContinuationShell(pageIndex, totalPages, compact) {
    const el = document.createElement('article');
    el.className = `paper paper-continuation${compact ? ' paper-compact' : ''}`;
    const brandName = $('pBrandName').textContent || 'Invoice Studio';
    const logoSrc = $('pLogo').getAttribute('src') || './logo-mark.png';
    const invNum = $('pNumber').textContent || '—';
    const client = $('pClient').textContent || 'Client name';
    const partial = $('docStatus').value === 'PARTIAL';
    const showWatermark = !window.SDBillCloud?.currentProfile?.()?.is_admin;

    el.innerHTML = `
      <div class="paper-accent"></div>
      ${showWatermark ? '<img class="paper-watermark" src="./logo-mark.png" alt="" aria-hidden="true">' : ''}
      <div class="paper-cont-head">
        <div class="paper-cont-brand">
          <img src="${esc(logoSrc)}" alt="">
          <div>
            <b>${esc(brandName)}</b>
            <small>INVOICE CONTINUATION · ${esc(client)}</small>
          </div>
        </div>
        <div class="paper-cont-meta">
          <b>${esc(invNum)}</b>
          <span>PAGE ${pageIndex + 1} OF ${totalPages}</span>
        </div>
      </div>
      <section class="receipt-table${partial ? ' partial-mode' : ''}">
        <div class="p-items-cont"></div>
      </section>
      <div class="paper-id">
        <span>${esc($('pPaperIdLabel').textContent)}</span>
        <span class="paper-id-right">
          <span>PAGE ${pageIndex + 1} OF ${totalPages}</span>
          <span>${esc(invNum)}</span>
        </span>
      </div>
    `;
    const headClone = $('invoicePaper').querySelector('.table-head').cloneNode(true);
    headClone.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    el.querySelector('.receipt-table').prepend(headClone);
    const contImg = el.querySelector('.paper-cont-brand img');
    if (contImg && /^https?:/i.test(logoSrc) && !logoSrc.startsWith(location.origin)) {
      contImg.crossOrigin = 'anonymous';
    }
    return el;
  }

  function stripCloneIds(root) {
    root.querySelectorAll('[id]').forEach(node => {
      if (node.id === 'paperVerifyLink') node.setAttribute('data-verify-link', '1');
      if (node.id === 'paperVerifyQr') node.setAttribute('data-verify-qr', '1');
      node.removeAttribute('id');
    });
    return root;
  }

  function paginatePaper() {
    const stack = $('paperStack');
    const paper = $('invoicePaper');
    const badge = $('pageFitBadge');
    if (!stack || !paper) return 1;

    // Reset previous pagination & scale so getBoundingClientRect() measures true 1:1 CSS pixels
    stack.style.transform = 'none';
    stack.style.marginBottom = '0';
    stack.querySelectorAll('.paper-continuation').forEach(node => node.remove());
    paper.classList.remove('is-paginated-first', 'paper-compact', 'is-measuring');
    const items = [...$('pItems').querySelectorAll('.p-item')];
    items.forEach(item => item.classList.remove('p-item-hidden'));
    text('pFooterPage', '');

    const previewEl = paper.closest('.preview');
    if (previewEl && getComputedStyle(previewEl).display === 'none') {
      return 1;
    }

    const A4_MAX = 1118;
    paper.classList.add('is-measuring');
    const compact = pdfDensity === 'compact' ||
      (pdfDensity === 'auto' && paper.scrollHeight > A4_MAX && paper.scrollHeight <= 1280);
    if (compact) paper.classList.add('paper-compact');

    if (paper.scrollHeight <= A4_MAX) {
      paper.classList.remove('is-measuring');
      if (badge) {
        badge.classList.remove('overflow');
        badge.textContent = compact ? '1 PAGE · COMPACT' : '1 PAGE · A4 FIT';
      }
      return 1;
    }

    // Measure exact layout heights for multi-page splitting
    const cs = getComputedStyle(paper);
    const padBottom = parseFloat(cs.paddingBottom) || 24;
    const itemHeights = items.map(el => el.getBoundingClientRect().height);
    const page1ItemsTop = $('pItems').offsetTop;
    const idBarHeight = (paper.querySelector('.paper-id')?.getBoundingClientRect().height || 26) + 14;
    const bottomAreaEl = paper.querySelector('.paper-bottom-area');
    const footerEl = paper.querySelector('.paper-footer');
    const verifyEl = $('paperVerification');
    const bottomBlockHeight =
      (bottomAreaEl?.getBoundingClientRect().height || 0) + 26 +
      (footerEl?.getBoundingClientRect().height || 0) + 24 +
      (verifyEl && !verifyEl.hidden ? verifyEl.getBoundingClientRect().height + 12 : 0);

    const page1RowBudget = Math.max(120, A4_MAX - page1ItemsTop - idBarHeight - padBottom);

    // Probe continuation header height once in DOM
    const probe = createContinuationShell(1, 2, compact);
    probe.classList.add('is-measuring');
    stack.append(probe);
    const contItemsTop = probe.querySelector('.p-items-cont').offsetTop;
    probe.remove();
    const contRowBudget = Math.max(180, A4_MAX - contItemsTop - idBarHeight - padBottom);

    const buckets = [[]];
    let used = 0;
    let limit = page1RowBudget;
    items.forEach((_, idx) => {
      const h = itemHeights[idx] || 48;
      if (buckets[buckets.length - 1].length > 0 && used + h > limit) {
        buckets.push([idx]);
        used = h;
        limit = contRowBudget;
      } else {
        buckets[buckets.length - 1].push(idx);
        used += h;
      }
    });

    const lastTop = buckets.length === 1 ? page1ItemsTop : contItemsTop;
    const lastAvailable = A4_MAX - lastTop - idBarHeight - padBottom - used;
    if (bottomBlockHeight > lastAvailable) {
      const lastBucket = buckets[buckets.length - 1];
      if (lastBucket.length > 1) {
        const moved = lastBucket.pop();
        buckets.push([moved]);
      } else {
        buckets.push([]);
      }
    }

    const totalPages = buckets.length;
    if (totalPages <= 1) {
      paper.classList.remove('is-measuring');
      if (badge) {
        badge.classList.remove('overflow');
        badge.textContent = compact ? '1 PAGE · COMPACT' : '1 PAGE · A4 FIT';
      }
      return 1;
    }

    const page1Set = new Set(buckets[0]);
    items.forEach((el, idx) => {
      if (!page1Set.has(idx)) el.classList.add('p-item-hidden');
    });
    paper.classList.add('is-paginated-first');
    paper.classList.remove('is-measuring');
    text('pFooterPage', `PAGE 1 OF ${totalPages}`);

    for (let p = 1; p < totalPages; p++) {
      const cont = createContinuationShell(p, totalPages, compact);
      const contHost = cont.querySelector('.p-items-cont');
      buckets[p].forEach(idx => {
        const itemClone = items[idx].cloneNode(true);
        itemClone.classList.remove('p-item-hidden');
        contHost.append(itemClone);
      });
      if (p === totalPages - 1) {
        const contIdBar = cont.querySelector('.paper-id');
        if (bottomAreaEl) cont.insertBefore(stripCloneIds(bottomAreaEl.cloneNode(true)), contIdBar);
        if (footerEl) cont.insertBefore(stripCloneIds(footerEl.cloneNode(true)), contIdBar);
        if (verifyEl && !verifyEl.hidden) {
          cont.append(stripCloneIds(verifyEl.cloneNode(true)));
        }
      }
      stack.append(cont);
    }

    if (badge) {
      badge.classList.add('overflow');
      badge.textContent = `MULTI-PAGE · ${totalPages} PAGES`;
    }
    return totalPages;
  }

  function render() {
    const c = getCurrency(), v = calculate();
    const st = $('docStatus').value;
    const partial = st === 'PARTIAL';
    applyBrand(currentBrand);
    renderVerificationFooter(activeInvoiceMetadata);

    $('featureList').classList.toggle('partial-mode', partial);
    $('pItems').parentElement.classList.toggle('partial-mode', partial);
    $('pPaymentHead').classList.toggle('hide', !partial);
    text('pAmountHead', partial ? 'TOTAL SHARE' : 'AMOUNT');
    document.querySelectorAll('.feature .symbol').forEach(el => { el.textContent = c.symbol; });

    text('eSubtotal', amount(v.subtotal));
    text('eDiscount', '−' + amount(v.discount));
    text('eTax', amount(v.tax));
    text('eGrand', amount(v.grand));

    const id = $('invoiceNumber').value.trim() || '—';
    text('pNumber', id);
    text('pFooterNumber', id);

    const badge = $('pStatusBadge');
    badge.className = 'doc-badge ' + (st === 'DUE' ? 'due' : st === 'PARTIAL' ? 'partial' : '');
    badge.textContent = st === 'DUE' ? 'DUE ON RECEIPT' : st === 'PARTIAL' ? 'PARTIAL ADVANCE' : 'PAID · SETTLED';

    text('pClient', $('clientName').value.trim() || 'Client name');
    text('pContact', $('clientContact').value.trim());
    text('pOrg', $('clientOrg').value.trim());
    text('pTax', $('clientTax').value.trim());
    $('pContactRow').classList.toggle('hide', !$('clientContact').value.trim());
    $('pOrgRow').classList.toggle('hide', !$('clientOrg').value.trim());
    $('pTaxRow').classList.toggle('hide', !$('clientTax').value.trim());

    text('pDate', formatDisplayDate($('invoiceDate').value));
    const dueVal = $('dueDate').value;
    $('pDueRow').classList.toggle('hide', !dueVal);
    text('pDue', formatDisplayDate(dueVal));
    text('pProject', $('projectName').value.trim() || 'Project name');
    text('pCurrency', `${c.code} · ${c.symbol}`);

    const noteVal = $('consultancyNote').value.trim() || defaultNoteFor(currentBrand);
    text('pConsultancyNote', noteVal);
    const payNote = $('paymentNote').value.trim();
    $('pPaymentNoteBox').classList.toggle('hide', !payNote);
    text('pPaymentNote', payNote);

    const host = $('pItems');
    host.innerHTML = '';
    const itemAmounts = allocateTotal(v.features, v.grand);
    const frag = document.createDocumentFragment();
    v.features.forEach((f, index) => {
      const row = document.createElement('div');
      row.className = 'p-item';
      row.innerHTML = `
        <div>
          <div class="p-title-wrap">
            <span class="p-num">${String(index + 1).padStart(2, '0')}</span>
            <strong>${esc(f.title || 'Untitled feature')}</strong>
          </div>
          ${f.description ? `<p>${esc(f.description)}</p>` : ''}
        </div>
        <span class="p-date">${esc(formatDisplayDate(f.deliveryDate))}</span>
        <span class="p-payment ${f.paid ? 'paid' : 'remaining'}">${f.paid ? 'PAID' : 'REMAINING'}</span>
        <span class="p-price">${amount(partial ? itemAmounts[index] / 100 : f.price)}</span>
      `;
      row.querySelector('.p-payment').classList.toggle('hide', !partial);
      frag.append(row);
    });
    host.append(frag);

    const discVal = number($('discountValue').value);
    const taxVal = number($('taxRate').value);
    text('pDiscountLabel', $('discountType').value === 'percent' && discVal > 0 ? `Discount (${Math.min(discVal, 100)}%)` : 'Discount');
    text('pTaxLabel', $('includeTax').checked && taxVal > 0 ? `Tax / GST (${Math.min(taxVal, 100)}%)` : 'Tax / GST');

    text('pSubtotal', amount(v.subtotal));
    text('pDiscount', '−' + amount(v.discount));
    text('pTaxAmount', amount(v.tax));
    $('pTaxAmountRow').classList.toggle('hide', v.tax <= 0);
    text('pGrand', amount(v.grand));

    const paidCents = v.features.reduce((sum, feature, index) =>
      sum + (feature.paid ? itemAmounts[index] : 0), 0);
    const totalCents = Math.round(v.grand * 100);
    const remainingCents = Math.max(0, totalCents - paidCents);

    $('pPaidRow').classList.toggle('hide', !partial);
    $('pRemainingRow').classList.toggle('hide', !partial);
    $('ePaidRow').classList.toggle('hide', !partial);
    $('eRemainingRow').classList.toggle('hide', !partial);
    text('pPaid', amount(paidCents / 100));
    text('pRemaining', amount(remainingCents / 100));
    text('ePaid', amount(paidCents / 100));
    text('eRemaining', amount(remainingCents / 100));
    text('pWords', partial
      ? `${amountToWords(remainingCents / 100, c.code)} · REMAINING`
      : amountToWords(v.grand, c.code));

    text('mGrand', partial ? `${amount(remainingCents / 100)} due` : amount(v.grand));
    const mBadge = $('mStatusBadge');
    mBadge.className = st === 'DUE' ? 'due' : st === 'PARTIAL' ? 'partial' : '';
    mBadge.textContent = st === 'PARTIAL' ? 'PARTIAL · REMAINING' : st;

    paginatePaper();
    applyZoom(currentZoom);
  }

  function onUserEdit() {
    if (!isSuppressingDirty) setDirty(true);
    render();
  }

  function applyZoom(scale) {
    currentZoom = scale;
    const stack = $('paperStack');
    const stage = $('paperStage');
    if (!stack || !stage) return;
    const fitScale = Math.max(0.25, Math.min(1, (stage.clientWidth - 24) / 794));
    const targetScale = scale === 'fit'
      ? fitScale
      : (window.innerWidth < 1200 ? Math.min(1, fitScale * (scale / 0.75)) : scale);
    const stackHeight = stack.offsetHeight || 1122;
    stack.style.transform = `scale(${targetScale})`;
    stack.style.marginBottom = `${(targetScale - 1) * stackHeight}px`;
    stage.style.overflowX = targetScale > fitScale + 0.01 ? 'auto' : 'hidden';
    document.querySelectorAll('.zoom-controls:not(#densityControls) button').forEach(btn => {
      const bz = btn.dataset.zoom === 'fit' ? 'fit' : Number(btn.dataset.zoom);
      btn.classList.toggle('active', bz === scale);
    });
  }

  function collect() {
    const data = {};
    fieldIds.forEach(id => {
      data[id] = id === 'includeTax' ? $(id).checked : $(id).value;
    });
    data.invoiceNumber = data.invoiceNumber.trim();
    data.features = getFeatures();
    const c = calculate();
    Object.assign(data, {
      subtotal: c.subtotal,
      discountAmount: c.discount,
      taxAmount: c.tax,
      grandTotal: c.grand
    });
    data.brand = currentBrand || window.SDBillCloud.brandSnapshot();
    return data;
  }

  function setImgWithCors(img, src) {
    if (/^https?:/i.test(src) && !src.startsWith(location.origin)) {
      img.crossOrigin = 'anonymous';
    } else {
      img.removeAttribute('crossorigin');
    }
    img.src = src;
  }

  function applyBrand(brand) {
    if (!brand) return;
    const companyName = brand.companyName?.trim() || 'Invoice Studio';
    $('pBrandName').textContent = companyName;
    $('pBrandFooterName').textContent = companyName;
    $('pPaperIdLabel').textContent = `${companyName.toUpperCase()} · OFFICIAL PROJECT RECEIPT`;
    document.title = `SD-Bill | ${companyName}`;
    if ($('studioBrandTag')) $('studioBrandTag').textContent = companyName.toUpperCase();
    if ($('editorFooterBrand')) $('editorFooterBrand').textContent = companyName.toUpperCase();
    const logoImg = $('pLogo');
    setImgWithCors(logoImg, brand.logoUrl || './logo-mark.png');
    logoImg.alt = `${companyName} logo`;
    const watermark = $('pWatermark');
    if (watermark) {
      watermark.hidden = Boolean(window.SDBillCloud?.currentProfile?.()?.is_admin);
    }
    const signatureImage = $('signatureImage');
    const signatureLabel = $('signatureWrap').querySelector('span');
    if (brand.signatureUrl) {
      signatureImage.hidden = false;
      signatureLabel.hidden = false;
      setImgWithCors(signatureImage, brand.signatureUrl);
    } else {
      signatureImage.hidden = true;
      signatureLabel.hidden = true;
      signatureImage.removeAttribute('src');
      signatureImage.removeAttribute('crossorigin');
    }
  }

  function renderVerificationFooter(invoice) {
    const footer = $('paperVerification');
    const link = $('paperVerifyLink');
    const hashNode = $('paperVerifyHash');
    const qrBox = $('paperVerifyQr');
    const copyBtn = $('copyVerifyBtn');
    if (!invoice?.verifyCode || !invoice?.lastExportedHash) {
      activeVerifyUrl = '';
      footer.hidden = true;
      if (qrBox) { qrBox.innerHTML = ''; qrBox.hidden = true; }
      if (copyBtn) copyBtn.hidden = true;
      return;
    }
    const url = new URL(location.pathname, location.origin);
    url.searchParams.set('verify', invoice.invoiceNumber);
    url.searchParams.set('code', invoice.verifyCode);
    url.searchParams.set('hash', invoice.lastExportedHash);
    activeVerifyUrl = url.href;
    link.href = url.href;
    link.textContent = `${url.origin}${url.pathname}?verify=${invoice.invoiceNumber}`;
    link.setAttribute('data-verify-link', '1');
    hashNode.textContent = `SHA-256 ${invoice.lastExportedHash.slice(0, 16)} · CODE ${invoice.verifyCode}`;
    if (qrBox) {
      if (typeof window.qrcode === 'function') {
        try {
          const qr = window.qrcode(0, 'M');
          qr.addData(url.href);
          qr.make();
          qrBox.innerHTML = qr.createSvgTag({ cellSize: 2, margin: 0 });
          qrBox.hidden = false;
          qrBox.setAttribute('data-verify-qr', '1');
        } catch (_) {
          qrBox.innerHTML = '';
          qrBox.hidden = true;
        }
      } else {
        qrBox.innerHTML = '';
        qrBox.hidden = true;
      }
    }
    if (copyBtn) copyBtn.hidden = false;
    footer.hidden = false;
  }

  function canonicalV1(d) {
    return {
      invoiceNumber: d.invoiceNumber, invoiceDate: d.invoiceDate, currency: d.currency,
      clientName: d.clientName, clientContact: d.clientContact, clientOrg: d.clientOrg,
      clientTax: d.clientTax, projectName: d.projectName, features: d.features,
      discountType: d.discountType, discountValue: d.discountValue, taxRate: d.taxRate,
      includeTax: d.includeTax,
      subtotal: d.subtotal, discountAmount: d.discountAmount, taxAmount: d.taxAmount,
      grandTotal: d.grandTotal
    };
  }

  function canonicalV2(d) {
    return {
      invoiceNumber: String(d.invoiceNumber ?? '').trim(),
      invoiceDate: d.invoiceDate ?? '',
      dueDate: d.dueDate ?? '',
      currency: d.currency ?? 'INR',
      docStatus: d.docStatus ?? 'PAID',
      clientName: d.clientName ?? '',
      clientContact: d.clientContact ?? '',
      clientOrg: d.clientOrg ?? '',
      clientTax: d.clientTax ?? '',
      projectName: d.projectName ?? '',
      features: (d.features || []).map(f => ({
        title: f.title ?? '',
        description: f.description ?? '',
        deliveryDate: f.deliveryDate ?? '',
        price: Number(f.price) || 0,
        paid: Boolean(f.paid)
      })),
      discountType: d.discountType ?? 'percent',
      discountValue: d.discountValue ?? '',
      taxRate: d.taxRate ?? '',
      includeTax: Boolean(d.includeTax),
      consultancyNote: d.consultancyNote ?? '',
      paymentNote: d.paymentNote ?? '',
      subtotal: Number(d.subtotal) || 0,
      discountAmount: Number(d.discountAmount) || 0,
      taxAmount: Number(d.taxAmount) || 0,
      grandTotal: Number(d.grandTotal) || 0
    };
  }

  function canonicalV3(d) {
    return {
      ...canonicalV2(d),
      brand: {
        companyName: d.brand?.companyName ?? '',
        logoUrl: d.brand?.logoUrl ?? '',
        signatureUrl: d.brand?.signatureUrl ?? ''
      }
    };
  }

  async function hash(d, version = 2) {
    if (!window.crypto?.subtle) throw Error('Web Crypto requires localhost or HTTPS.');
    const payload = version === 1
      ? canonicalV1(d)
      : version === 2 ? canonicalV2(d) : canonicalV3(d);
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function fill(d, { loadedId = null, dirty = false } = {}) {
    currentBrand = d.brand || window.SDBillCloud.brandSnapshot();
    activeInvoiceMetadata = loadedId ? d : null;
    isSuppressingDirty = true;
    fieldIds.forEach(id => {
      if (id === 'includeTax') $(id).checked = d[id] === undefined ? true : Boolean(d[id]);
      else if (id === 'consultancyNote') $(id).value = d[id] ?? '';
      else if (d[id] !== undefined) $(id).value = d[id];
      else $(id).value = '';
    });
    $('notesDrawer').open = Boolean(
      (d.consultancyNote && d.consultancyNote.trim()) ||
      (d.paymentNote && d.paymentNote.trim())
    );
    $('featureList').innerHTML = '';
    (d.features?.length ? d.features : [{}]).forEach(item => addFeature(item, false));
    currentId = loadedId;
    syncSegments();
    isSuppressingDirty = false;
    setDirty(dirty);
    render();
    if (!$('savedBills').hidden) refreshHistory();
  }

  function showVerifyCard(state, title, detail, hashHex = '') {
    const card = $('verifyCard');
    card.className = `verify-card ${state}`;
    card.hidden = false;
    const shortHash = hashHex ? `SHA-256: ${hashHex.slice(0, 16)}…${hashHex.slice(-12)}` : '';
    card.innerHTML = `
      <div class="verify-card-top">
        <span>${esc(title)}</span>
        <small>${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</small>
      </div>
      <div>${esc(detail)}</div>
      ${shortHash ? `<code>${esc(shortHash)}</code>` : ''}
    `;
  }

  async function loadCache(ownerId = null) {
    if (cloudMode) {
      cachedBills = await window.SDBillCloud.fetchInvoices(ownerId || window.SDBillCloud.currentUser()?.id);
    } else {
      if (!db) return [];
      cachedBills = await request(store('readonly').getAll());
    }
    cachedBills.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    refreshClientPresets();
    return cachedBills;
  }

  function refreshClientPresets() {
    const select = $('clientPreset');
    const seen = new Map();
    cachedBills.forEach(b => {
      const name = (b.clientName || '').trim();
      if (!name) return;
      const key = `${name.toLowerCase()}|${(b.clientOrg || '').trim().toLowerCase()}`;
      if (!seen.has(key)) {
        seen.set(key, {
          clientName: name,
          clientContact: b.clientContact || '',
          clientOrg: b.clientOrg || '',
          clientTax: b.clientTax || ''
        });
      }
    });
    select.innerHTML = '<option value="">Saved clients…</option>';
    [...seen.entries()].forEach(([key, client]) => {
      const opt = document.createElement('option');
      opt.value = key;
      opt.textContent = client.clientOrg ? `${client.clientName} (${client.clientOrg})` : client.clientName;
      opt.dataset.client = JSON.stringify(client);
      select.append(opt);
    });
    select.hidden = seen.size === 0;
  }

  async function save() {
    const cloudOwnerId = cloudMode ? window.SDBillCloud.currentUser()?.id : null;
    const d = collect();
    if (cloudMode && !cloudOwnerId) {
      status('Your session ended. Sign in again before saving.', true);
      return false;
    }
    if (!d.invoiceNumber) {
      status('Enter a receipt number.', true);
      notify('Enter a receipt number', true);
      $('invoiceNumber').focus();
      return false;
    }
    if (!d.clientName.trim()) {
      status('Enter the client name.', true);
      notify('Enter the client name', true);
      $('clientName').focus();
      return false;
    }
    if (!d.features.some(f => f.title)) {
      status('Add at least one named feature.', true);
      notify('Add at least one feature title', true);
      return false;
    }
    if (d.discountType === 'flat' && d.discountAmount > d.subtotal) {
      status('Discount cannot exceed subtotal.', true);
      notify('Discount exceeds subtotal', true);
      return false;
    }
    if (!db && !cloudMode) {
      status('Local database unavailable.', true);
      return false;
    }

    let localSaved = false;
    let cloudSaved = false;
    try {
      const localExisting = db && !cloudMode
        ? await request(store('readonly').get(d.invoiceNumber))
        : null;
      const cloudExisting = cloudMode
        ? cachedBills.find(invoice => invoice.invoiceNumber === d.invoiceNumber)
        : null;
      const existing = cloudMode ? cloudExisting : localExisting;
      const previousLocalVersion = currentId === d.invoiceNumber ? localExisting : null;
      const expectedUpdatedAt = currentId === d.invoiceNumber
        ? activeInvoiceMetadata?.updatedAt
        : null;
      if (existing && currentId !== d.invoiceNumber) {
        status('Receipt number exists. Load it first to edit, or generate a new ID.', true);
        notify('Receipt number already exists', true);
        return false;
      }
      d.brand = currentBrand || window.SDBillCloud.brandSnapshot();
      d.verifyCode = existing?.verifyCode || previousLocalVersion?.verifyCode || makeVerifyCode();
      d.hashVersion = 3;
      d.integrityHash = await hash(d, 3);
      d.createdAt = existing?.createdAt || previousLocalVersion?.createdAt || new Date().toISOString();
      d.updatedAt = new Date().toISOString();
      d.lastExportedAt = existing?.lastExportedAt || previousLocalVersion?.lastExportedAt || null;
      d.lastExportedHash = existing?.lastExportedHash || previousLocalVersion?.lastExportedHash || null;
      if (db && !cloudMode) {
        await request(store('readwrite').put(d));
        localSaved = true;
      }
      currentId = d.invoiceNumber;
      if (cloudMode) {
        window.SDBillCloud.setSyncStatus('SYNCING…', 'syncing');
        await window.SDBillCloud.upsertInvoice(d, expectedUpdatedAt, cloudOwnerId);
        cloudSaved = true;
      }
      clearAutosave();
      if (activeDraftId) removeDraftById(activeDraftId);
      setDirty(false);
      await loadCache(cloudOwnerId);
      activeInvoiceMetadata = cachedBills.find(invoice => invoice.invoiceNumber === d.invoiceNumber) || d;
      window.SDBillCloud.setSyncStatus('CLOUD VAULT', 'ready');
      render();
      status(`Saved ${d.invoiceNumber} with a SHA-256 integrity hash${cloudMode ? ' and synced to your cloud vault' : ' locally'}.`);
      if (!$('savedBills').hidden) refreshHistory();
      notify('Invoice saved');
      return true;
    } catch (e) {
      window.SDBillCloud.setSyncStatus('SYNC ERROR', 'error');
      const message = cloudMode
        ? cloudSaved
          ? `Invoice is saved in the cloud, but the vault could not refresh: ${e.message}`
          : `Cloud save failed; your in-progress work remains in this browser's autosave: ${e.message}`
        : `${localSaved ? 'Invoice is saved on this device, but cloud sync failed' : 'Could not save invoice'}: ${e.message}`;
      status(message, true);
      notify(cloudSaved ? 'Vault refresh failed' : cloudMode ? 'Cloud save failed' : localSaved ? 'Cloud sync failed' : 'Save failed', true);
      return false;
    }
  }

  async function performLoad(id) {
    try {
      if (cloudMode) await loadCache(window.SDBillCloud.currentUser()?.id);
      const d = cloudMode
        ? cachedBills.find(invoice => invoice.invoiceNumber === id)
        : await request(store('readonly').get(id));
      if (!d) {
        showVerifyCard('missing', 'NOT FOUND', `No saved receipt matches "${id}".`);
        return status('NOT FOUND — no saved receipt matches that ID.', true);
      }
      activeDraftId = null;
      clearAutosave();
      fill(d, { loadedId: d.invoiceNumber, dirty: false });
      $('lookupId').value = d.invoiceNumber;
      $('verifyCard').hidden = true;
      status(`Loaded ${d.invoiceNumber}.`);
      notify(`Loaded ${d.invoiceNumber}`);
    } catch (e) { status(e.message, true); }
  }

  function load(id, skipConfirm = false) {
    id = String(id || '').trim();
    if (!id) return status('Enter a receipt number to load.', true);
    if (skipConfirm) return performLoad(id);
    guardUnsaved(() => performLoad(id));
  }

  async function verify(id) {
    id = String(id || '').trim() || currentId || '';
    if (!id) {
      showVerifyCard('missing', 'NO RECEIPT SELECTED', 'Enter a receipt number or load a bill to verify.');
      return status('Enter a receipt number to verify.', true);
    }
    $('lookupId').value = id;
    try {
      if (cloudMode) await loadCache(window.SDBillCloud.currentUser()?.id);
      const d = cloudMode
        ? cachedBills.find(invoice => invoice.invoiceNumber === id)
        : await request(store('readonly').get(id));
      if (!d) {
        showVerifyCard('missing', 'NOT FOUND', `No saved receipt matches "${id}".`);
        return status('NOT FOUND — no saved receipt matches that ID.', true);
      }
      const ver = d.hashVersion === 3 ? 3 : d.hashVersion === 2 ? 2 : 1;
      const actual = await hash(d, ver);
      if (actual === d.integrityHash) {
        const note = ver < 3 ? ' (legacy hash — save to upgrade to v3)' : '';
        showVerifyCard('valid', 'VERIFIED · AUTHENTIC', `${d.invoiceNumber} matches its SHA-256 hash${note}.`, actual);
        status(`VERIFIED — ${d.invoiceNumber} matches its SHA-256 hash.`);
        notify('Receipt verified');
      } else {
        showVerifyCard('tampered', 'INTEGRITY FAILURE', `${d.invoiceNumber} data does not match stored hash.`, actual);
        status('INTEGRITY FAILURE — saved data was altered.', true);
        notify('Integrity failure', true);
      }
    } catch (e) { status(e.message, true); }
  }

  async function remove(id) {
    if (!confirm(`Delete receipt ${id}? This cannot be undone.`)) return;
    const cloudOwnerId = cloudMode ? window.SDBillCloud.currentUser()?.id : null;
    try {
      if (cloudMode) {
        if (!cloudOwnerId) throw new Error('Your session ended. Sign in again before deleting.');
        window.SDBillCloud.setSyncStatus('SYNCING…', 'syncing');
        await window.SDBillCloud.deleteInvoice(id, cloudOwnerId);
      }
      if (db && !cloudMode) await request(store('readwrite').delete(id));
      if (currentId === id) {
        clearAutosave();
        resetToNewInvoice();
      }
      await loadCache(cloudOwnerId);
      window.SDBillCloud.setSyncStatus('CLOUD VAULT', 'ready');
      refreshHistory();
      status(`Receipt ${id} deleted.`);
      notify('Receipt deleted');
    } catch (error) {
      window.SDBillCloud.setSyncStatus('SYNC ERROR', 'error');
      status(`Could not delete receipt ${id}: ${error.message}`, true);
      notify('Receipt delete failed', true);
    }
  }

  function duplicateInvoice(sourceData = null) {
    const run = () => {
      const base = sourceData ? structuredClone(sourceData) : collect();
      base.invoiceNumber = makeId();
      base.invoiceDate = today();
      base.brand = window.SDBillCloud.brandSnapshot();
      activeDraftId = null;
      activeInvoiceMetadata = null;
      clearAutosave();
      fill(base, { loadedId: null, dirty: true });
      status(`Duplicated as new draft ${base.invoiceNumber}.`);
      notify('Duplicated as new draft');
    };
    if (sourceData) guardUnsaved(run);
    else run();
  }

  function refreshHistory() {
    if ($('savedBills').hidden) return;
    const q = $('filterText').value.trim().toLowerCase();
    const list = cachedBills.filter(d => {
      if (vaultStatus !== 'ALL' && (d.docStatus || 'PAID') !== vaultStatus) return false;
      if (!q) return true;
      return [d.invoiceNumber, d.clientName, d.clientOrg, d.projectName]
        .some(val => String(val || '').toLowerCase().includes(q));
    });

    const host = $('history');
    host.innerHTML = '';
    if (!list.length) {
      host.innerHTML = `<p class="muted">${q || vaultStatus !== 'ALL' ? 'No matching saved receipts.' : 'No saved bills yet.'}</p>`;
      return;
    }

    const items = document.createDocumentFragment();
    list.forEach(d => {
      const st = d.docStatus || 'PAID';
      const badgeClass = st === 'DUE' ? 'due' : st === 'PARTIAL' ? 'partial' : '';
      const el = document.createElement('div');
      el.className = 'history-item' + (currentId === d.invoiceNumber ? ' is-active' : '');
      el.innerHTML = `
        <div class="history-meta">
          <div class="history-title-line">
            <strong>${esc(d.invoiceNumber)}</strong>
            <span class="h-badge ${badgeClass}">${esc(st)}</span>
          </div>
          <small>${esc(d.clientName || 'Unnamed')} · ${esc(formatMoney(d.grandTotal || 0, d.currency))}</small>
        </div>
        <div class="history-actions">
          <button type="button" data-open title="Open receipt">Open</button>
          <button type="button" data-dup title="Duplicate as new draft">Dup</button>
          <button type="button" data-delete title="Delete receipt" aria-label="Delete ${esc(d.invoiceNumber)}">×</button>
        </div>
      `;
      el.querySelector('[data-open]').onclick = () => load(d.invoiceNumber);
      el.querySelector('[data-dup]').onclick = () => duplicateInvoice(d);
      el.querySelector('[data-delete]').onclick = () => remove(d.invoiceNumber);
      items.append(el);
    });
    host.append(items);
  }

  function resetToNewInvoice() {
    isSuppressingDirty = true;
    currentId = null;
    activeDraftId = null;
    activeInvoiceMetadata = null;
    currentBrand = window.SDBillCloud.brandSnapshot();
    clearAutosave();
    fieldIds.forEach(id => {
      if (id === 'invoiceNumber') $(id).value = makeId();
      else if (id === 'invoiceDate') $(id).value = today();
      else if (id === 'currency') $(id).value = 'INR';
      else if (id === 'docStatus') $(id).value = 'PAID';
      else if (id === 'discountType') $(id).value = 'percent';
      else if (id === 'includeTax') $(id).checked = true;
      else $(id).value = '';
    });
    $('notesDrawer').open = false;
    $('clientPreset').value = '';
    $('verifyCard').hidden = true;
    $('featureList').innerHTML = '';
    addFeature({}, false);
    syncSegments();
    isSuppressingDirty = false;
    setDirty(false);
    render();
    if (!$('savedBills').hidden) refreshHistory();
    status('New invoice ready.');
  }

  function newInvoice(skipConfirm = false) {
    if (skipConfirm) resetToNewInvoice();
    else guardUnsaved(resetToNewInvoice);
  }

  function status(msg, error = false) {
    $('status').textContent = msg;
    $('status').className = 'status ' + (error ? 'error' : 'success');
  }

  function notify(msg, error = false) {
    const el = $('toast');
    el.textContent = msg;
    el.className = 'toast show' + (error ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.classList.remove('show'); }, 2400);
  }

  function setPdfBusy(busy) {
    [$('pdfBtn'), $('mPdfBtn')].forEach(btn => {
      if (!btn) return;
      btn.disabled = busy;
      btn.classList.toggle('is-busy', busy);
    });
    const label = $('pdfBtn')?.querySelector('span');
    if (label) label.textContent = busy ? 'Exporting PDF…' : 'Save & export PDF';
    if ($('mPdfBtn')) $('mPdfBtn').textContent = busy ? 'Exporting…' : 'Export PDF';
  }

  async function waitForPaperImages(container) {
    const imgs = [...container.querySelectorAll('img')].filter(img => !img.hidden && img.getAttribute('src'));
    await Promise.all(imgs.map(img => new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 4000);
      if (img.complete) {
        if (img.naturalWidth > 0 && typeof img.decode === 'function') img.decode().then(done).catch(done);
        else done();
      } else {
        img.addEventListener('load', () => {
          if (typeof img.decode === 'function') img.decode().then(done).catch(done);
          else done();
        }, { once: true });
        img.addEventListener('error', done, { once: true });
      }
    })));
  }

  function addPdfLinkAnnotation(pdf, pageEl, targetEl, pageNumber, url) {
    if (!targetEl || !url) return;
    const pageRect = pageEl.getBoundingClientRect();
    const linkRect = targetEl.getBoundingClientRect();
    if (pageRect.width <= 0 || pageRect.height <= 0 || linkRect.width <= 0 || linkRect.height <= 0) return;
    const xMm = ((linkRect.left - pageRect.left) / pageRect.width) * 210;
    const yMm = ((linkRect.top - pageRect.top) / pageRect.height) * 297;
    const wMm = (linkRect.width / pageRect.width) * 210;
    const hMm = (linkRect.height / pageRect.height) * 297;
    pdf.setPage(pageNumber);
    pdf.link(xMm, yMm, wMm, hMm, { url });
  }

  async function exportPDF() {
    const cloudOwnerId = cloudMode ? window.SDBillCloud.currentUser()?.id : null;
    if (!await save()) return;
    if (cloudMode) {
      try {
        if (!cloudOwnerId) throw new Error('Your session ended. Sign in again before exporting.');
        const invoice = cachedBills.find(item => item.invoiceNumber === currentId);
        if (!invoice) throw new Error('Saved invoice could not be retrieved for verification.');
        window.SDBillCloud.setSyncStatus('SYNCING…', 'syncing');
        const exportedAt = await window.SDBillCloud.recordExport(invoice, cloudOwnerId);
        invoice.lastExportedAt = exportedAt;
        invoice.lastExportedHash = invoice.integrityHash;
        activeInvoiceMetadata = invoice;
        if (db && !cloudMode) await request(store('readwrite').put(invoice));
        await loadCache();
        activeInvoiceMetadata = cachedBills.find(item => item.invoiceNumber === currentId) || invoice;
        window.SDBillCloud.setSyncStatus('CLOUD VAULT', 'ready');
      } catch (error) {
        window.SDBillCloud.setSyncStatus('SYNC ERROR', 'error');
        status(`Could not record this export for public verification: ${error.message}`, true);
        notify('Verification record could not be saved', true);
        return;
      }
    }

    const stack = $('paperStack');
    const prevTransform = stack.style.transform;
    const prevMargin = stack.style.marginBottom;
    const prevGap = stack.style.gap;
    const filename = `${$('invoiceNumber').value.trim() || 'SD-Bill'}.pdf`;

    setPdfBusy(true);

    if (window.html2pdf) {
      try {
        if (window.innerWidth <= 780) document.body.classList.add('pdf-exporting');
        render();
        stack.style.transform = 'none';
        stack.style.marginBottom = '0';
        stack.style.gap = '0';

        if (document.fonts?.ready) await document.fonts.ready;
        await waitForPaperImages(stack);

        const pages = [...stack.querySelectorAll('.paper')];
        const pageOpt = {
          margin: 0,
          filename,
          image: { type: 'png', quality: 1 },
          html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff', scrollY: 0 },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }
        };

        const pdf = await html2pdf().set(pageOpt).from(pages[0]).toPdf().get('pdf');
        for (let i = 1; i < pages.length; i++) {
          const imgData = await html2pdf().set(pageOpt).from(pages[i]).outputImg('datauristring');
          pdf.addPage();
          pdf.addImage(imgData, 'PNG', 0, 0, 210, 297);
        }

        const lastPage = pages[pages.length - 1];
        const verifyBox = lastPage?.querySelector('.paper-verification');
        const verifyLink = lastPage?.querySelector('[data-verify-link]');
        const verifyQr = lastPage?.querySelector('[data-verify-qr]');
        if (verifyBox && !verifyBox.hidden && activeVerifyUrl) {
          addPdfLinkAnnotation(pdf, lastPage, verifyLink, pages.length, activeVerifyUrl);
          if (verifyQr && !verifyQr.hidden) {
            addPdfLinkAnnotation(pdf, lastPage, verifyQr, pages.length, activeVerifyUrl);
          }
        }

        pdf.save(filename);
        notify(pages.length > 1 ? `Exported ${pages.length}-page PDF` : 'PDF exported');
      } catch (e) {
        status('PDF export failed: ' + e.message, true);
        notify('PDF export failed', true);
      } finally {
        document.body.classList.remove('pdf-exporting');
        stack.style.transform = prevTransform;
        stack.style.marginBottom = prevMargin;
        stack.style.gap = prevGap;
        render();
        setPdfBusy(false);
      }
    } else {
      render();
      stack.style.transform = 'none';
      stack.style.marginBottom = '0';
      window.print();
      stack.style.transform = prevTransform;
      stack.style.marginBottom = prevMargin;
      setPdfBusy(false);
    }
  }

  function exportVaultJSON() {
    if (!cachedBills.length) return notify('No saved bills to export', true);
    const payload = {
      app: 'SD-Bill',
      exportedAt: new Date().toISOString(),
      count: cachedBills.length,
      invoices: cachedBills
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `sd-bill-vault-${today()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    notify(`Exported ${cachedBills.length} bills`);
  }

  async function importVaultJSON(file) {
    if (!file || (!db && !cloudMode)) return;
    try {
      const textData = await file.text();
      const parsed = JSON.parse(textData);
      const list = Array.isArray(parsed) ? parsed : parsed?.invoices;
      if (!Array.isArray(list) || !list.length) {
        return notify('No valid invoices found in JSON', true);
      }
      let count = 0;
      const failures = [];
      const seen = new Set();
      for (const source of list) {
        if (!source?.invoiceNumber) continue;
        const item = structuredClone(source);
        item.invoiceNumber = String(item.invoiceNumber).trim();
        if (!item.invoiceNumber || seen.has(item.invoiceNumber)) {
          failures.push(String(source.invoiceNumber || 'unknown'));
          continue;
        }
        seen.add(item.invoiceNumber);
        if (cloudMode && cachedBills.some(invoice => invoice.invoiceNumber === item.invoiceNumber)) {
          failures.push(`${item.invoiceNumber} (already exists)`);
          continue;
        }
        try {
          item.brand = item.brand || window.SDBillCloud.brandSnapshot();
          item.verifyCode = item.verifyCode || makeVerifyCode();
          item.hashVersion = Number(item.hashVersion) || (item.integrityHash ? 2 : 3);
          if (!item.integrityHash || item.hashVersion === 3) {
            if (item.hashVersion === 3) item.integrityHash = await hash(item, 3);
            else item.integrityHash = await hash(item, item.hashVersion);
          }
          item.createdAt = item.createdAt || new Date().toISOString();
          item.updatedAt = new Date().toISOString();
          item.lastExportedAt = null;
          item.lastExportedHash = null;
          if (cloudMode) await window.SDBillCloud.upsertInvoice(item);
          if (db && !cloudMode) await request(store('readwrite').put(item));
          count++;
        } catch (error) {
          failures.push(`${item.invoiceNumber}: ${error.message}`);
        }
      }
      await loadCache();
      refreshHistory();
      status(`Imported ${count} receipts${cloudMode ? ' to your cloud vault' : ' locally'}${failures.length ? `; ${failures.length} skipped or failed` : ''}.`);
      notify(failures.length ? `Imported ${count}; ${failures.length} need attention` : `Imported ${count} receipts`, failures.length > 0);
    } catch (e) {
      status('Import failed: ' + e.message, true);
      notify('Import failed', true);
    } finally {
      $('importVaultFile').value = '';
    }
  }

  function bindSegmented(containerId, selectId) {
    $(containerId).querySelectorAll('button').forEach(btn => {
      btn.onclick = () => {
        if ($(selectId).value === btn.dataset.value) return;
        $(selectId).value = btn.dataset.value;
        syncSegments();
        onUserEdit();
      };
    });
  }

  function restoreAutosaveIfPresent() {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      const d = parsed?.data;
      if (!d) return false;
      const meaningful = Boolean(
        d.clientName?.trim() || d.projectName?.trim() || d.features?.some(f => f.title?.trim() || f.price > 0)
      );
      if (!meaningful) return false;
      activeDraftId = parsed.activeDraftId || null;
      fill(d, { loadedId: parsed.currentId || null, dirty: true });
      status('Restored unsaved work from last session.');
      notify('Unsaved work restored');
      return true;
    } catch (_) {
      return false;
    }
  }

  function isMeaningfulDraft(data) {
    return Boolean(
      data?.clientName?.trim() ||
      data?.projectName?.trim() ||
      data?.features?.some(feature => feature.title?.trim() || feature.price > 0)
    );
  }

  async function initializeCloudWorkspace(profile) {
    cloudMode = true;
    currentBrand = window.SDBillCloud.brandSnapshot(profile);
    const user = window.SDBillCloud.currentUser();
    if (!user) throw new Error('You are no longer signed in.');
    await loadCache(user.id);
    const allDrafts = await window.SDBillCloud.fetchDrafts(user.id);
    const autosaveId = `${CLOUD_AUTOSAVE_PREFIX}${user.id}`;
    const cloudAutosave = allDrafts.find(draft => draft.draftId === autosaveId);
    let localDraftBackup = null;
    try {
      const backup = JSON.parse(localStorage.getItem(`${CLOUD_DRAFTS_KEY_PREFIX}${user.id}`) || 'null');
      if (backup?.accountId === user.id) localDraftBackup = backup;
    } catch (error) {
      status(`Could not read the local draft sync backup: ${error.message}`, true);
    }
    cloudDeletedDraftIds = new Set(
      (localDraftBackup?.deletedIds || []).filter(id => typeof id === 'string')
    );
    const remoteDrafts = new Map(allDrafts.map(draft => [draft.draftId, draft]));
    for (const draftId of [...cloudDeletedDraftIds]) {
      try {
        await window.SDBillCloud.deleteDraft(draftId, user.id);
        cloudDeletedDraftIds.delete(draftId);
        remoteDrafts.delete(draftId);
      } catch (error) {
        status(`Draft deletion is pending cloud sync: ${error.message}`, true);
      }
    }
    for (const draft of localDraftBackup?.drafts || []) {
      if (cloudDeletedDraftIds.has(draft.draftId)) continue;
      const remote = remoteDrafts.get(draft.draftId);
      if (!remote || Date.parse(draft.savedAt) > Date.parse(remote.savedAt)) {
        try {
          await window.SDBillCloud.upsertDraft(draft, user.id);
          remoteDrafts.set(draft.draftId, draft);
          cloudDeletedDraftIds.delete(draft.draftId);
        } catch (error) {
          status(`Draft is available locally, but cloud sync failed: ${error.message}`, true);
          remoteDrafts.set(draft.draftId, draft);
        }
      }
    }
    const syncedDrafts = [...remoteDrafts.values()];
    let localAutosave = null;
    try {
      localAutosave = JSON.parse(localStorage.getItem(`${CLOUD_AUTOSAVE_KEY_PREFIX}${user.id}`) || 'null');
    } catch (error) {
      status(`Could not read the local cloud-sync backup: ${error.message}`, true);
    }
    cloudDrafts = syncedDrafts.filter(draft =>
      draft.draftId !== autosaveId && !cloudDeletedDraftIds.has(draft.draftId)
    );
    try { saveCloudDraftBackup(user.id); } catch (error) {
      status(`Could not save the local draft sync backup: ${error.message}`, true);
    }
    updateDraftsBadge(cloudDrafts.length);

    if (initializedCloudUserId !== user.id) {
      initializedCloudUserId = user.id;
      const localIsNewer = localAutosave?.accountId === user.id &&
        isMeaningfulDraft(localAutosave.data) &&
        (!cloudAutosave || Date.parse(localAutosave.savedAt) > Date.parse(cloudAutosave.savedAt));
      const savedAutosave = localIsNewer
        ? {
            draftId: autosaveId,
            savedAt: localAutosave.savedAt,
            sourceId: localAutosave.currentId || null,
            data: localAutosave.data
          }
        : cloudAutosave;
      if (savedAutosave && isMeaningfulDraft(savedAutosave.data)) {
        activeDraftId = null;
        const source = savedAutosave.sourceId
          ? cachedBills.find(invoice => invoice.invoiceNumber === savedAutosave.sourceId)
          : null;
        const restored = source
          ? { ...source, ...savedAutosave.data, brand: savedAutosave.data.brand || source.brand }
          : savedAutosave.data;
        fill(restored, {
          loadedId: savedAutosave.sourceId || null,
          dirty: true
        });
        if (cloudAutosave) {
          try { localStorage.removeItem(`${CLOUD_AUTOSAVE_KEY_PREFIX}${user.id}`); } catch (_) { /* noop */ }
        }
        status('Restored your cloud autosave.');
      } else {
        resetToNewInvoice();
        status('Cloud vault ready.');
      }
    } else if (!currentId && !isDirty) {
      currentBrand = window.SDBillCloud.brandSnapshot(profile);
      render();
    }

    window.SDBillCloud.setSyncStatus('CLOUD VAULT', 'ready');
    if (!$('savedBills').hidden) refreshHistory();
    applyZoom(window.innerWidth < 1200 ? 0.75 : 0.9);
  }

  function publicVerificationSummary(title, message, result, valid = false) {
    $('publicVerifyTitle').textContent = title;
    const content = $('publicVerifyContent');
    const state = valid ? 'valid' : 'invalid';
    const summary = result?.found
      ? `<dl>
          <dt>Invoice</dt><dd>${esc(result.invoiceNumber || '—')}</dd>
          <dt>Status</dt><dd>${esc(result.docStatus || '—')}</dd>
          <dt>Total</dt><dd>${esc(formatMoney(result.grandTotal, result.currency || 'INR'))}</dd>
          <dt>Integrity hash</dt><dd>${esc(result.integrityHash || '—')}</dd>
          ${result.exportedAt ? `<dt>Exported</dt><dd>${esc(new Date(result.exportedAt).toLocaleString())}</dd>` : ''}
        </dl>`
      : '';
    content.innerHTML = `<div class="public-verify-result ${state}"><strong>${esc(message)}</strong>${summary}</div>`;
  }

  function renderVerifiedPayload(payload) {
    const rows = [
      ['Issued by', payload.brand?.companyName],
      ['Invoice', payload.invoiceNumber],
      ['Client', payload.clientName],
      ['Organization', payload.clientOrg],
      ['Contact', payload.clientContact],
      ['PAN / GST', payload.clientTax],
      ['Project', payload.projectName],
      ['Issue date', payload.invoiceDate],
      ['Due date', payload.dueDate],
      ['Payment status', payload.docStatus],
      ['Subtotal', formatMoney(payload.subtotal, payload.currency)],
      ['Discount', formatMoney(payload.discountAmount, payload.currency)],
      ['Tax', formatMoney(payload.taxAmount, payload.currency)],
      ['Total', formatMoney(payload.grandTotal, payload.currency)],
      ['Consultancy note', payload.consultancyNote],
      ['Payment details', payload.paymentNote]
    ];
    const details = rows.map(([label, value]) =>
      `<dt>${esc(label)}</dt><dd>${esc(value || '—')}</dd>`
    ).join('');
    const features = (payload.features || []).map(feature =>
      `<li><strong>${esc(feature.title || 'Untitled item')}</strong> · ${esc(formatMoney(feature.price, payload.currency))}${feature.deliveryDate ? ` · ${esc(feature.deliveryDate)}` : ''}${feature.description ? `<br>${esc(feature.description)}` : ''}</li>`
    ).join('');
    return `<dl>${details}</dl>${features ? `<h2>Items</h2><ul class="public-invoice-items">${features}</ul>` : ''}`;
  }

  async function showPublicVerification() {
    document.querySelector('.app').hidden = true;
    $('authGate').hidden = true;
    $('settingsModal').hidden = true;
    $('publicVerification').hidden = false;
    document.body.classList.add('public-verification-mode');
    if (!await window.SDBillCloud.initialize()) {
      publicVerificationSummary('Setup unavailable', 'Public verification is not configured yet.', null);
      return;
    }

    const params = new URLSearchParams(location.search);
    try {
      const result = await window.SDBillCloud.verifyPublic(
        params.get('verify'),
        params.get('code'),
        params.get('hash')
      );
      if (!result?.found) {
        publicVerificationSummary('Invoice not found', 'No saved invoice matches this verification link.', result);
        return;
      }
      if (result.exportFound === false) {
        publicVerificationSummary('Export snapshot not found', 'This exported PDF hash is not in the verification history.', result);
        return;
      }
      if (!result.authorizedDetail || !result.payload) {
        publicVerificationSummary(
          'Invoice found · details protected',
          'The summary is shown below. A valid verification code is required to reveal invoice details.',
          result
        );
        return;
      }

      const computedHash = await hash(result.payload, Number(result.hashVersion));
      const valid = computedHash === result.integrityHash;
      $('publicVerifyTitle').textContent = valid ? 'VERIFIED · AUTHENTIC' : 'INTEGRITY CHECK FAILED';
      $('publicVerifyContent').innerHTML = `
        <div class="public-verify-result ${valid ? 'valid' : 'invalid'}">
          <strong>${valid ? 'The saved invoice matches its SHA-256 integrity hash.' : 'The invoice data does not match its stored hash.'}</strong>
          ${renderVerifiedPayload(result.payload)}
          <dl><dt>SHA-256</dt><dd>${esc(result.integrityHash)}</dd></dl>
        </div>`;
    } catch (error) {
      publicVerificationSummary('Could not verify invoice', error.message, null);
    }
  }

  function bind() {
    fieldIds.forEach(id => {
      const field = $(id);
      if (!field) return;
      const evt = field.type === 'checkbox' || field.tagName === 'SELECT' ? 'change' : 'input';
      field.addEventListener(evt, () => {
        if (id === 'discountValue' || id === 'taxRate') {
          if (field.value !== '' && Number(field.value) < 0) field.value = '0';
        }
        onUserEdit();
      });
    });

    bindSegmented('currencySegment', 'currency');
    bindSegmented('statusSegment', 'docStatus');

    $('regenIdBtn').onclick = () => {
      $('invoiceNumber').value = makeId();
      onUserEdit();
      notify('Generated new receipt ID');
    };

    $('clientPreset').onchange = e => {
      const opt = e.target.selectedOptions[0];
      if (!opt?.dataset.client) return;
      const client = JSON.parse(opt.dataset.client);
      $('clientName').value = client.clientName || '';
      $('clientContact').value = client.clientContact || '';
      $('clientOrg').value = client.clientOrg || '';
      $('clientTax').value = client.clientTax || '';
      onUserEdit();
      notify(`Filled ${client.clientName}`);
    };

    $('addFeature').onclick = () => addFeature({}, true);
    $('saveBtn').onclick = save;
    $('pdfBtn').onclick = exportPDF;
    $('mSaveBtn').onclick = save;
    $('mPdfBtn').onclick = exportPDF;
    $('duplicateBtn').onclick = () => duplicateInvoice();
    $('newBtn').onclick = () => newInvoice(false);
    $('loadBtn').onclick = () => load($('lookupId').value);
    $('verifyBtn').onclick = () => verify($('lookupId').value);
    $('printBtn').onclick = () => window.print();

    // Drafts modal & Unsaved confirmation modal
    $('draftsBtn').onclick = openDraftsModal;
    $('closeDraftsBtn').onclick = closeDraftsModal;
    $('saveCurrentDraftBtn').onclick = () => {
      addCurrentToDrafts();
      renderDraftsList();
      notify('Current form added to drafts');
    };
    $('clearDraftsBtn').onclick = () => {
      setDrafts([]);
      activeDraftId = null;
      renderDraftsList();
      notify('Cleared all drafts');
    };
    $('draftsModal').onclick = e => {
      if (e.target === $('draftsModal')) closeDraftsModal();
    };

    $('modalDraftBtn').onclick = () => {
      const action = pendingModalAction;
      addCurrentToDrafts();
      closeUnsavedModal();
      clearAutosave();
      notify('Saved to drafts');
      if (action) action();
    };
    $('modalDiscardBtn').onclick = () => {
      const action = pendingModalAction;
      closeUnsavedModal();
      clearAutosave();
      if (action) action();
    };
    $('modalCancelBtn').onclick = closeUnsavedModal;
    $('unsavedModal').onclick = e => {
      if (e.target === $('unsavedModal')) closeUnsavedModal();
    };

    $('searchBtn').onclick = async () => {
      await loadCache();
      refreshHistory();
      notify('Vault refreshed');
    };

    $('exportVaultBtn').onclick = exportVaultJSON;
    $('importVaultBtn').onclick = () => $('importVaultFile').click();
    $('importVaultFile').onchange = e => importVaultJSON(e.target.files[0]);

    $('filterText').addEventListener('input', refreshHistory);
    $('vaultStatusFilter').querySelectorAll('button').forEach(btn => {
      btn.onclick = () => {
        vaultStatus = btn.dataset.status;
        $('vaultStatusFilter').querySelectorAll('button').forEach(b => b.classList.toggle('active', b === btn));
        refreshHistory();
      };
    });

    $('historyToggle').onclick = async () => {
      const opening = $('savedBills').hidden;
      $('savedBills').hidden = !opening;
      $('historyToggle').setAttribute('aria-expanded', String(opening));
      $('historyToggle').textContent = opening ? 'Hide saved bills' : 'Show saved bills';
      if (opening) {
        $('filterText').value = '';
        $('history').innerHTML = '<p class="muted">Loading saved bills…</p>';
        await loadCache();
        refreshHistory();
      } else {
        $('history').innerHTML = '';
      }
    };

    $('lookupId').addEventListener('keydown', e => { if (e.key === 'Enter') load(e.target.value); });
    window.addEventListener('resize', () => {
      paginatePaper();
      applyZoom(currentZoom);
    });

    syncDensityControls();
    $('densityControls')?.querySelectorAll('button').forEach(btn => {
      btn.onclick = () => {
        pdfDensity = btn.dataset.density;
        try { localStorage.setItem(DENSITY_KEY, pdfDensity); } catch (_) { /* noop */ }
        syncDensityControls();
        paginatePaper();
        applyZoom(currentZoom);
      };
    });

    $('copyVerifyBtn')?.addEventListener('click', async () => {
      if (!activeVerifyUrl) return;
      try {
        await navigator.clipboard.writeText(activeVerifyUrl);
        notify('Verification link copied');
      } catch (_) {
        notify('Could not copy link', true);
      }
    });

    document.querySelectorAll('.zoom-controls:not(#densityControls) button').forEach(btn => {
      btn.onclick = () => applyZoom(btn.dataset.zoom === 'fit' ? 'fit' : Number(btn.dataset.zoom));
    });

    window.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (!$('unsavedModal').hidden) closeUnsavedModal();
        else if (!$('draftsModal').hidden) closeDraftsModal();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        exportPDF();
      }
    });

    window.addEventListener('beforeunload', e => {
      if (isDirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  $('signatureImage').addEventListener('error', () => $('signatureImage').parentElement.classList.add('fallback'));
  $('signatureImage').addEventListener('load', () => $('signatureImage').parentElement.classList.remove('fallback'));

  (async () => {
    bind();
    updateDraftsBadge();
    try {
      db = await openDB();
    } catch (e) {
      status('Could not open local database: ' + e.message, true);
    }

    if (new URLSearchParams(location.search).has('verify')) {
      await showPublicVerification();
      return;
    }

    try {
      await window.SDBillCloud.start(initializeCloudWorkspace);
    } catch (error) {
      status(`Could not start the cloud vault: ${error.message}`, true);
    }
  })();
})();
