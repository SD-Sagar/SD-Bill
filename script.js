/* SD-Bill: browser-only invoice studio. Data is stored locally in IndexedDB & localStorage. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const DB_NAME = 'sd-bill-local', STORE = 'invoices', DB_VERSION = 1;
  const DRAFT_KEY = 'sd-bill-draft-v1';
  const DRAFTS_KEY = 'sd-bill-drafts-v1';
  const DEFAULT_NOTE = 'Thank you for partnering with SD-Dev Consultancy. All listed deliverables and feature milestones have been executed to specification.';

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
  let cachedBills = [];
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
    const rand = Math.random().toString(36).slice(2, 5).toUpperCase();
    return `SD-${new Date().getFullYear()}-${stamp}${rand}`;
  };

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
    draftTimer = setTimeout(() => {
      try {
        localStorage.setItem(DRAFT_KEY, JSON.stringify({
          currentId,
          activeDraftId,
          data: collect()
        }));
      } catch (_) { /* ignore storage quota errors */ }
    }, 350);
  }

  function clearAutosave() {
    clearTimeout(draftTimer);
    try { localStorage.removeItem(DRAFT_KEY); } catch (_) { /* noop */ }
  }

  /* ================= NAMED DRAFTS BOX (localStorage) ================= */
  function getDrafts() {
    try {
      const raw = localStorage.getItem(DRAFTS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function setDrafts(list) {
    try {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(list));
    } catch (e) {
      notify('Could not save draft: ' + e.message, true);
    }
    updateDraftsBadge(list.length);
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
          fill(d, { loadedId: item.sourceId || null, dirty: true });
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

  function openDraftsModal() {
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

  function updatePageFitBadge() {
    const paper = $('invoicePaper');
    const badge = $('pageFitBadge');
    if (!paper || !badge) return;
    const h = paper.scrollHeight;
    const pages = Math.max(1, Math.ceil((h - 12) / 1123));
    badge.classList.toggle('overflow', pages > 1);
    badge.textContent = pages > 1 ? `MULTI-PAGE · ${pages} PAGES` : '1 PAGE · A4 FIT';
  }

  function render() {
    const c = getCurrency(), v = calculate();
    const st = $('docStatus').value;
    const partial = st === 'PARTIAL';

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

    text('pDate', $('invoiceDate').value || '—');
    const dueVal = $('dueDate').value;
    $('pDueRow').classList.toggle('hide', !dueVal);
    text('pDue', dueVal || '—');
    text('pProject', $('projectName').value.trim() || 'Project name');
    text('pCurrency', `${c.code} · ${c.symbol}`);

    const noteVal = $('consultancyNote').value.trim() || DEFAULT_NOTE;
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
          <strong>${esc(f.title || 'Untitled feature')}</strong>
          ${f.description ? `<p>${esc(f.description)}</p>` : ''}
        </div>
        <span class="p-date">${esc(f.deliveryDate || '—')}</span>
        <span class="p-payment ${f.paid ? 'paid' : 'remaining'}">${f.paid ? 'PAID' : 'REMAINING'}</span>
        <span class="p-price">${amount(partial ? itemAmounts[index] / 100 : f.price)}</span>
      `;
      row.querySelector('.p-payment').classList.toggle('hide', !partial);
      frag.append(row);
    });
    host.append(frag);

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
      ? `${c.code} · ${amount(remainingCents / 100)} REMAINING`
      : `${c.code} · TOTAL PAYABLE ${amount(v.grand)}`);

    text('mGrand', partial ? `${amount(remainingCents / 100)} due` : amount(v.grand));
    const mBadge = $('mStatusBadge');
    mBadge.className = st === 'DUE' ? 'due' : st === 'PARTIAL' ? 'partial' : '';
    mBadge.textContent = st === 'PARTIAL' ? 'PARTIAL · REMAINING' : st;

    applyZoom(currentZoom);
    updatePageFitBadge();
  }

  function onUserEdit() {
    if (!isSuppressingDirty) setDirty(true);
    render();
  }

  function applyZoom(scale) {
    currentZoom = scale;
    const paper = $('invoicePaper');
    const stage = $('paperStage');
    if (!paper || !stage) return;
    const fitScale = Math.max(0.25, Math.min(1, (stage.clientWidth - 24) / 794));
    const targetScale = scale === 'fit'
      ? fitScale
      : (window.innerWidth < 1200 ? Math.min(1, fitScale * (scale / 0.75)) : scale);
    const paperHeight = paper.offsetHeight || 1123;
    paper.style.transform = `scale(${targetScale})`;
    paper.style.marginBottom = `${(targetScale - 1) * paperHeight}px`;
    stage.style.overflowX = targetScale > fitScale + 0.01 ? 'auto' : 'hidden';
    document.querySelectorAll('.zoom-controls button').forEach(btn => {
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
    return data;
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

  async function hash(d, version = 2) {
    if (!window.crypto?.subtle) throw Error('Web Crypto requires localhost or HTTPS.');
    const payload = version === 1 ? canonicalV1(d) : canonicalV2(d);
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function fill(d, { loadedId = null, dirty = false } = {}) {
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

  async function loadCache() {
    if (!db) return [];
    cachedBills = await request(store('readonly').getAll());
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
    const d = collect();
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
    if (!db) {
      status('Local database unavailable.', true);
      return false;
    }

    try {
      const existing = await request(store('readonly').get(d.invoiceNumber));
      if (existing && currentId !== d.invoiceNumber) {
        status('Receipt number exists. Load it first to edit, or generate a new ID.', true);
        notify('Receipt number already exists', true);
        return false;
      }
      d.hashVersion = 2;
      d.integrityHash = await hash(d, 2);
      d.createdAt = existing?.createdAt || new Date().toISOString();
      d.updatedAt = new Date().toISOString();
      await request(store('readwrite').put(d));
      currentId = d.invoiceNumber;
      clearAutosave();
      if (activeDraftId) removeDraftById(activeDraftId);
      setDirty(false);
      await loadCache();
      status(`Saved ${d.invoiceNumber} locally with SHA-256 integrity hash.`);
      if (!$('savedBills').hidden) refreshHistory();
      notify('Invoice saved');
      return true;
    } catch (e) {
      status(e.message, true);
      notify(e.message, true);
      return false;
    }
  }

  async function performLoad(id) {
    try {
      const d = await request(store('readonly').get(id));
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
      const d = await request(store('readonly').get(id));
      if (!d) {
        showVerifyCard('missing', 'NOT FOUND', `No saved receipt matches "${id}".`);
        return status('NOT FOUND — no saved receipt matches that ID.', true);
      }
      const ver = d.hashVersion === 2 ? 2 : 1;
      const actual = await hash(d, ver);
      if (actual === d.integrityHash) {
        const note = ver === 1 ? ' (legacy hash — save to upgrade to v2)' : '';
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
    await request(store('readwrite').delete(id));
    if (currentId === id) {
      clearAutosave();
      resetToNewInvoice();
    }
    await loadCache();
    refreshHistory();
    status(`Receipt ${id} deleted.`);
    notify('Receipt deleted');
  }

  function duplicateInvoice(sourceData = null) {
    const run = () => {
      const base = sourceData ? structuredClone(sourceData) : collect();
      base.invoiceNumber = makeId();
      base.invoiceDate = today();
      activeDraftId = null;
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

  async function exportPDF() {
    if (!await save()) return;
    render();
    const paper = $('invoicePaper');
    const prevTransform = paper.style.transform;
    const prevMargin = paper.style.marginBottom;

    setPdfBusy(true);
    paper.style.transform = 'none';
    paper.style.marginBottom = '0';

    if (window.html2pdf) {
      try {
        if (document.fonts?.ready) await document.fonts.ready;
        if (window.innerWidth <= 780) document.body.classList.add('pdf-exporting');
        await html2pdf().set({
          margin: 0,
          filename: `${$('invoiceNumber').value.trim() || 'SD-Bill'}.pdf`,
          image: { type: 'png', quality: 1 },
          html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff', scrollY: 0 },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
          pagebreak: { mode: ['avoid-all', 'css', 'legacy'] }
        }).from(paper).save();
        notify('PDF exported');
      } catch (e) {
        status('PDF export failed: ' + e.message, true);
        notify('PDF export failed', true);
      } finally {
        document.body.classList.remove('pdf-exporting');
        paper.style.transform = prevTransform;
        paper.style.marginBottom = prevMargin;
        setPdfBusy(false);
      }
    } else {
      window.print();
      paper.style.transform = prevTransform;
      paper.style.marginBottom = prevMargin;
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
    if (!file || !db) return;
    try {
      const textData = await file.text();
      const parsed = JSON.parse(textData);
      const list = Array.isArray(parsed) ? parsed : parsed?.invoices;
      if (!Array.isArray(list) || !list.length) {
        return notify('No valid invoices found in JSON', true);
      }
      let count = 0;
      for (const item of list) {
        if (!item?.invoiceNumber) continue;
        item.invoiceNumber = String(item.invoiceNumber).trim();
        await request(store('readwrite').put(item));
        count++;
      }
      await loadCache();
      refreshHistory();
      status(`Imported ${count} receipts into local vault.`);
      notify(`Imported ${count} receipts`);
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
    window.addEventListener('resize', () => applyZoom(currentZoom));

    document.querySelectorAll('.zoom-controls button').forEach(btn => {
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
    try {
      db = await openDB();
      bind();
      updateDraftsBadge();
      await loadCache();
      if (!restoreAutosaveIfPresent()) resetToNewInvoice();
      applyZoom(window.innerWidth < 1200 ? 0.75 : 0.9);
    } catch (e) {
      bind();
      updateDraftsBadge();
      if (!restoreAutosaveIfPresent()) resetToNewInvoice();
      status('Could not open local database: ' + e.message, true);
    }
  })();
})();
