/* SD-Bill: browser-only invoice manager. Data is stored in IndexedDB. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const DB_NAME = 'sd-bill-local', STORE = 'invoices', DB_VERSION = 1;
  const fieldIds = [
    'invoiceNumber', 'invoiceDate', 'currency', 'docStatus',
    'clientName', 'clientContact', 'clientOrg', 'clientTax',
    'projectName', 'discountType', 'discountValue', 'taxRate', 'includeTax'
  ];
  let db, currentId = null, toastTimer, currentZoom = 0.9;

  const today = () => new Date().toISOString().slice(0, 10);
  const currency = () => $('currency').value === 'USD' ? { code: 'USD', symbol: '$' } : { code: 'INR', symbol: '₹' };
  const amount = n => currency().symbol + (Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const number = v => Math.max(0, Number(v) || 0);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const makeId = () => `SD-${new Date().getFullYear()}-${String(Date.now()).slice(-7)}`;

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

  function getFeatures() {
    return [...$('featureList').querySelectorAll('.feature')].map(row => ({
      title: row.querySelector('.f-title').value.trim(),
      description: row.querySelector('.f-desc').value.trim(),
      deliveryDate: row.querySelector('.f-date').value,
      price: number(row.querySelector('.f-price').value),
      paid: row.querySelector('.f-paid').checked
    }));
  }

  function addFeature(item = {}) {
    const row = $('featureTemplate').content.firstElementChild.cloneNode(true);
    row.querySelector('.f-title').value = item.title || '';
    row.querySelector('.f-desc').value = item.description || '';
    row.querySelector('.f-date').value = item.deliveryDate || '';
    row.querySelector('.f-price').value = item.price ?? '';
    row.querySelector('.f-paid').checked = Boolean(item.paid);
    row.querySelector('.symbol').textContent = currency().symbol;
    row.querySelector('.remove').onclick = () => {
      row.remove();
      if (!$('featureList').children.length) addFeature();
      render();
    };
    row.querySelectorAll('input').forEach(el => {
      el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', render);
    });
    $('featureList').append(row);
    render();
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

  function text(id, value) { $(id).textContent = value; }

  function render() {
    const c = currency(), v = calculate();
    const partial = $('docStatus').value === 'PARTIAL';
    $('featureList').classList.toggle('partial-mode', partial);
    $('pItems').parentElement.classList.toggle('partial-mode', partial);
    $('pPaymentHead').classList.toggle('hide', !partial);
    text('pAmountHead', partial ? 'TOTAL SHARE' : 'AMOUNT');
    document.querySelectorAll('.symbol').forEach(el => el.textContent = c.symbol);

    text('eSubtotal', amount(v.subtotal));
    text('eDiscount', '−' + amount(v.discount));
    text('eTax', amount(v.tax));
    text('eGrand', amount(v.grand));

    const id = $('invoiceNumber').value || '—';
    text('pNumber', id);
    text('pFooterNumber', id);

    // Document status badge
    const st = $('docStatus').value;
    const badge = $('pStatusBadge');
    badge.className = 'doc-badge ' + (st === 'DUE' ? 'due' : st === 'PARTIAL' ? 'partial' : '');
    badge.textContent = st === 'DUE' ? 'DUE ON RECEIPT' : st === 'PARTIAL' ? 'PARTIAL ADVANCE' : 'PAID · SETTLED';

    text('pClient', $('clientName').value || 'Client name');
    text('pContact', $('clientContact').value);
    text('pOrg', $('clientOrg').value);
    text('pTax', $('clientTax').value);
    $('pContactRow').classList.toggle('hide', !$('clientContact').value);
    $('pOrgRow').classList.toggle('hide', !$('clientOrg').value);
    $('pTaxRow').classList.toggle('hide', !$('clientTax').value);

    text('pDate', $('invoiceDate').value || '—');
    text('pProject', $('projectName').value || 'Project name');
    text('pCurrency', `${c.code} · ${c.symbol}`);

    const host = $('pItems');
    host.innerHTML = '';
    const itemAmounts = allocateTotal(v.features, v.grand);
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
      host.append(row);
    });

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
    text('pPaid', amount(paidCents / 100));
    text('pRemaining', amount(remainingCents / 100));
    text('pWords', partial
      ? `${c.code} · ${amount(remainingCents / 100)} REMAINING`
      : `${c.code} · TOTAL PAYABLE ${amount(v.grand)}`);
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

  function applyZoom(scale) {
    currentZoom = scale;
    const paper = $('invoicePaper');
    const stage = $('paperStage');
    const fitScale = Math.max(0.2, Math.min(1, (stage.clientWidth - 16) / 794));
    const displayScale = window.innerWidth < 1200 ? fitScale * (scale / 0.75) : scale;
    paper.style.transform = `scale(${displayScale})`;
    paper.style.marginBottom = `${(displayScale - 1) * 1123}px`;
    stage.style.overflowX = displayScale > fitScale ? 'auto' : 'hidden';
    document.querySelectorAll('.zoom-controls button').forEach(btn => {
      btn.classList.toggle('active', Number(btn.dataset.zoom) === scale);
    });
  }

  function collect() {
    const data = {};
    fieldIds.forEach(id => {
      data[id] = id === 'includeTax' ? $(id).checked : $(id).value;
    });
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

  function canonical(d) {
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

  async function hash(d) {
    if (!window.crypto?.subtle) throw Error('Web Crypto requires localhost or HTTPS.');
    const bytes = new TextEncoder().encode(JSON.stringify(canonical(d)));
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  }

  function fill(d) {
    fieldIds.forEach(id => {
      if (id === 'includeTax') $(id).checked = d[id] === undefined ? true : Boolean(d[id]);
      else if (d[id] !== undefined) $(id).value = d[id];
    });
    $('featureList').innerHTML = '';
    (d.features?.length ? d.features : [{}]).forEach(addFeature);
    currentId = d.invoiceNumber;
    render();
  }

  async function save() {
    const d = collect();
    if (!d.invoiceNumber.trim()) {
      status('Enter a receipt number.', true);
      return false;
    }
    if (!d.clientName.trim()) {
      status('Enter the client name.', true);
      return false;
    }
    if (!d.features.some(f => f.title)) {
      status('Add at least one named feature.', true);
      return false;
    }
    if (d.discountType === 'flat' && d.discountAmount > d.subtotal) {
      status('Discount cannot exceed subtotal.', true);
      return false;
    }
    try {
      const existing = await request(store('readonly').get(d.invoiceNumber));
      if (existing && currentId !== d.invoiceNumber) {
        status('Receipt number exists. Load it first to edit.', true);
        return false;
      }
      d.integrityHash = await hash(d);
      d.createdAt = existing?.createdAt || new Date().toISOString();
      d.updatedAt = new Date().toISOString();
      await request(store('readwrite').put(d));
      currentId = d.invoiceNumber;
      status('Saved locally with SHA-256 integrity hash.');
      if (!$('savedBills').hidden) {
        try {
          await refreshHistory($('filterText').value);
        } catch (e) {
          status(`Invoice saved, but the saved-bills list could not refresh: ${e.message}`, true);
        }
      }
      notify('Invoice saved');
      return true;
    } catch (e) {
      status(e.message, true);
      return false;
    }
  }

  async function load(id) {
    id = id.trim();
    if (!id) return status('Enter a receipt number to load.', true);
    try {
      const d = await request(store('readonly').get(id));
      if (!d) return status('NOT FOUND — no saved receipt matches that ID.', true);
      fill(d);
      status(`Loaded ${d.invoiceNumber}.`);
      notify('Receipt loaded');
    } catch (e) { status(e.message, true); }
  }

  async function verify(id) {
    id = id.trim();
    if (!id) return status('Enter a receipt number to verify.', true);
    try {
      const d = await request(store('readonly').get(id));
      if (!d) return status('NOT FOUND — no saved receipt matches that ID.', true);
      const actual = await hash(d);
      if (actual === d.integrityHash) status('VERIFIED — receipt data matches its SHA-256 hash.');
      else status('INTEGRITY FAILURE — saved data was altered.', true);
    } catch (e) { status(e.message, true); }
  }

  async function remove(id) {
    if (!confirm(`Delete receipt ${id}? This cannot be undone.`)) return;
    await request(store('readwrite').delete(id));
    if (currentId === id) newInvoice();
    await refreshHistory($('filterText').value);
    status('Receipt deleted.');
  }

  async function refreshHistory(query = '') {
    if ($('savedBills').hidden) return;
    const all = await request(store('readonly').getAll());
    const q = query.toLowerCase();
    const list = all
      .filter(d => d.invoiceNumber.toLowerCase().includes(q) || String(d.clientName || '').toLowerCase().includes(q))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const host = $('history');
    host.innerHTML = '';
    if (!list.length) {
      host.innerHTML = `<p class="muted">${q ? 'No matching saved receipts.' : 'No saved bills yet.'}</p>`;
      return;
    }
    const items = document.createDocumentFragment();
    list.forEach(d => {
      const el = document.createElement('div');
      el.className = 'history-item';
      el.innerHTML = `
        <div>
          <strong>${esc(d.invoiceNumber)}</strong>
          <small>${esc(d.clientName || '')} · ${esc(d.currency)} ${Number(d.grandTotal || 0).toFixed(2)}</small>
        </div>
        <div>
          <button data-open>Open</button>
          <button data-delete>×</button>
        </div>
      `;
      el.querySelector('[data-open]').onclick = () => load(d.invoiceNumber);
      el.querySelector('[data-delete]').onclick = () => remove(d.invoiceNumber);
      items.append(el);
    });
    host.append(items);
  }

  function newInvoice() {
    currentId = null;
    fieldIds.forEach(id => {
      if (id === 'invoiceNumber') $(id).value = makeId();
      else if (id === 'invoiceDate') $(id).value = today();
      else if (id === 'currency') $(id).value = 'INR';
      else if (id === 'docStatus') $(id).value = 'PAID';
      else if (id === 'discountType') $(id).value = 'percent';
      else if (id === 'includeTax') $(id).checked = true;
      else if (id === 'discountValue' || id === 'taxRate') $(id).value = '';
      else $(id).value = '';
    });
    $('featureList').innerHTML = '';
    addFeature();
    status('New invoice ready.');
  }

  function status(msg, error = false) {
    $('status').textContent = msg;
    $('status').className = 'status ' + (error ? 'error' : 'success');
  }

  function notify(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  async function exportPDF() {
    if (!await save()) return;
    render();
    const paper = $('invoicePaper');
    const prevTransform = paper.style.transform;
    const prevMargin = paper.style.marginBottom;

    // Reset zoom temporarily so html2pdf captures crisp 1:1 A4 dimensions
    paper.style.transform = 'none';
    paper.style.marginBottom = '0';

    if (window.html2pdf) {
      try {
        if (window.innerWidth <= 780) document.body.classList.add('pdf-exporting');
        await html2pdf().set({
          margin: 0,
          filename: `${$('invoiceNumber').value || 'SD-Bill'}.pdf`,
          image: { type: 'jpeg', quality: 0.99 },
          html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff', scrollY: 0 },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' }
        }).from(paper).save();
        notify('PDF exported');
      } catch (e) {
        status('PDF export failed: ' + e.message, true);
      } finally {
        document.body.classList.remove('pdf-exporting');
        paper.style.transform = prevTransform;
        paper.style.marginBottom = prevMargin;
      }
    } else {
      window.print();
      paper.style.transform = prevTransform;
      paper.style.marginBottom = prevMargin;
    }
  }

  function bind() {
    fieldIds.forEach(id => {
      const field = $(id);
      field.addEventListener(field.type === 'checkbox' || field.tagName === 'SELECT' ? 'change' : 'input', render);
    });
    $('addFeature').onclick = () => addFeature();
    $('saveBtn').onclick = save;
    $('pdfBtn').onclick = exportPDF;
    $('newBtn').onclick = () => { if (confirm('Start a new invoice? Unsaved changes will be lost.')) newInvoice(); };
    $('loadBtn').onclick = () => load($('lookupId').value);
    $('verifyBtn').onclick = () => verify($('lookupId').value);
    $('searchBtn').onclick = () => refreshHistory($('filterText').value);
    $('filterText').addEventListener('input', () => refreshHistory($('filterText').value));
    $('historyToggle').onclick = async () => {
      const opening = $('savedBills').hidden;
      $('savedBills').hidden = !opening;
      $('historyToggle').setAttribute('aria-expanded', String(opening));
      $('historyToggle').textContent = opening ? 'Hide saved bills' : 'Show saved bills';
      if (opening) {
        $('filterText').value = '';
        $('history').innerHTML = '<p class="muted">Loading saved bills…</p>';
        await refreshHistory();
      } else {
        $('history').innerHTML = '';
      }
    };
    $('lookupId').addEventListener('keydown', e => { if (e.key === 'Enter') load(e.target.value); });
    window.addEventListener('resize', () => applyZoom(currentZoom));
    document.querySelectorAll('.zoom-controls button').forEach(btn => {
      btn.onclick = () => applyZoom(Number(btn.dataset.zoom));
    });
  }

  $('signatureImage').addEventListener('error', () => $('signatureImage').parentElement.classList.add('fallback'));
  $('signatureImage').addEventListener('load', () => $('signatureImage').parentElement.classList.remove('fallback'));

  (async () => {
    try {
      db = await openDB();
      bind();
      newInvoice();
      applyZoom(window.innerWidth < 1200 ? 0.75 : 0.9);
    } catch (e) {
      bind();
      newInvoice();
      status('Could not open local database: ' + e.message, true);
    }
  })();
})();