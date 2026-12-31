(() => {
  const state = {
    currentView: 'overview',
    senders: [],
    lists: [],
    campaigns: [],
    presets: [],
    activeModalCampaignId: null,
    adminToken: localStorage.getItem('eb_admin_token') || '',
  };

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showFlash(message, kind = 'info') {
    const el = document.getElementById('global-flash');
    if (!el) return;
    el.className = 'notice';
    if (kind === 'error') el.classList.add('notice-error');
    else if (kind === 'success') el.classList.add('notice-success');
    else if (kind === 'warn') el.classList.add('notice-warn');
    el.textContent = message;
    el.classList.remove('hidden');
    clearTimeout(showFlash._timer);
    showFlash._timer = setTimeout(() => {
      el.classList.add('hidden');
    }, 6500);
  }

  async function apiFetch(url, options = {}) {
    const headers = Object.assign(
      { 'Content-Type': 'application/json' },
      options.headers || {}
    );
    if (state.adminToken) {
      headers['X-Admin-Token'] = state.adminToken;
    }

    const res = await fetch(url, { ...options, headers });
    if (res.status === 401) {
      const entered = window.prompt('Server ini dilindungi ADMIN_ACCESS_TOKEN. Masukkan token akses:');
      if (entered !== null) {
        state.adminToken = entered.trim();
        localStorage.setItem('eb_admin_token', state.adminToken);
        return apiFetch(url, options);
      }
    }

    const data = await res.json().catch(() => ({ ok: false, error: res.statusText }));
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  function statusBadge(status) {
    const s = String(status || '').toUpperCase();
    if (s === 'SENT' || s === 'COMPLETED') return `<span class="badge badge-green">${escapeHtml(s)}</span>`;
    if (s === 'SENDING') return `<span class="badge badge-blue">${escapeHtml(s)}</span>`;
    if (s === 'FAILED') return `<span class="badge badge-red">${escapeHtml(s)}</span>`;
    return `<span class="badge badge-yellow">${escapeHtml(s)}</span>`;
  }

  function authLabel(authType) {
    if (authType === 'gmail_oauth') return 'OAuth 2.0 API';
    if (authType === 'service_account') return 'Workspace DWD';
    if (authType === 'smtp_app_password') return 'App Password SMTP';
    return authType;
  }

  window.switchView = function switchView(viewName) {
    state.currentView = viewName;
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });
    document.querySelectorAll('.view-pane').forEach((pane) => {
      pane.classList.toggle('active', pane.id === `view-${viewName}`);
    });

    if (viewName === 'overview') void loadOverview();
    if (viewName === 'senders') void loadSenders();
    if (viewName === 'audiences') void loadAudiences();
    if (viewName === 'campaigns') void loadCampaignsView();
  };

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => window.switchView(btn.dataset.view));
  });

  document.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === '1') window.switchView('overview');
    if (e.key === '2') window.switchView('senders');
    if (e.key === '3') window.switchView('audiences');
    if (e.key === '4') window.switchView('campaigns');
    if (e.key === 'Escape') window.closeModal();
  });

  function updateWorkerPill(sendingCount) {
    const pill = document.getElementById('worker-pill');
    const text = document.getElementById('worker-pill-text');
    if (!pill || !text) return;
    if (sendingCount > 0) {
      pill.classList.add('sending');
      text.textContent = `MENGIRIM (${sendingCount} AKTIF)`;
    } else {
      pill.classList.remove('sending');
      text.textContent = 'WORKER SIAGA';
    }
  }

  // --- VIEW 1: OVERVIEW ---
  async function loadOverview() {
    try {
      const data = await apiFetch('/api/overview');
      document.getElementById('stat-senders').textContent = data.senders.length;
      document.getElementById('stat-contacts').textContent = data.lists.totalContacts;
      document.getElementById('stat-lists').textContent = data.lists.totalLists;
      document.getElementById('stat-sent').textContent = data.campaigns.totalSent;
      document.getElementById('stat-sending').textContent = data.campaigns.sending;
      document.getElementById('stat-failed').textContent = data.campaigns.totalFailed;
      document.getElementById('oauth-redirect-uri').textContent = data.oauthRedirectUri;

      updateWorkerPill(data.campaigns.sending);

      const campWrap = document.getElementById('overview-campaigns');
      if (!data.recentCampaigns.length) {
        campWrap.innerHTML = `<div class="empty-state"><strong>Belum ada kampanye pengiriman</strong>Tambahkan Profil Pengirim Gmail dan Daftar Audiens terlebih dahulu, lalu buat kampanye baru.</div>`;
      } else {
        campWrap.innerHTML = `<div class="divider-list">${data.recentCampaigns
          .map((c) => {
            const total = Number(c.total_recipients || 0);
            const done = Number(c.sent_count || 0) + Number(c.failed_count || 0);
            const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
            return `<div class="divider-item">
              <div style="flex:1;min-width:240px;">
                <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
                  <strong>${escapeHtml(c.name)}</strong>
                  ${statusBadge(c.status)}
                </div>
                <div class="muted" style="font-size:12.5px;">
                  Pengirim: <span class="mono">${escapeHtml(c.sender_email)}</span> &middot; Audiens: ${escapeHtml(c.list_name)}
                </div>
                ${c.pause_reason ? `<div style="margin-top:6px;font-size:12px;color:var(--pastel-yellow-fg);">${escapeHtml(c.pause_reason)}</div>` : ''}
                <div style="margin-top:10px;">
                  <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
                  <div class="mono muted" style="font-size:11px;margin-top:4px;">
                    ${c.sent_count} terkirim / ${c.failed_count} gagal / ${total} total (${pct}%)
                  </div>
                </div>
              </div>
              <div class="btn-row">
                <button type="button" class="btn btn-sm" onclick="window.openCampaignModal(${c.id})">Kontrol &amp; Log</button>
              </div>
            </div>`;
          })
          .join('')}</div>`;
      }

      const quotaWrap = document.getElementById('overview-quotas');
      if (!data.senders.length) {
        quotaWrap.innerHTML = `<div class="empty-state"><strong>Belum ada akun Gmail</strong>Daftarkan profil pengirim pada tab Pengirim Gmail.</div>`;
      } else {
        quotaWrap.innerHTML = `<div class="divider-list">${data.senders
          .map((s) => {
            const pct = Math.min(100, Math.round((s.sentLast24h / Math.max(1, s.dailyQuota)) * 100));
            return `<div class="divider-item">
              <div style="width:100%;">
                <div style="display:flex;justify-content:space-between;gap:8px;">
                  <strong>${escapeHtml(s.name)}</strong>
                  <span class="mono" style="font-size:12px;">${s.sentLast24h} / ${s.dailyQuota}</span>
                </div>
                <div class="mono muted" style="font-size:11.5px;margin-bottom:8px;">
                  ${escapeHtml(s.senderEmail)} &middot; ${s.ratePerMinute}/mnt
                </div>
                <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
              </div>
            </div>`;
          })
          .join('')}</div>`;
      }
    } catch (err) {
      showFlash(err.message, 'error');
    }
  }

  // --- VIEW 2: SENDER PROFILES ---
  const authTypeSelect = document.getElementById('sp-auth-type');
  authTypeSelect.addEventListener('change', () => {
    const val = authTypeSelect.value;
    document.getElementById('auth-box-oauth').classList.toggle('hidden', val !== 'gmail_oauth');
    document.getElementById('auth-box-smtp').classList.toggle('hidden', val !== 'smtp_app_password');
    document.getElementById('auth-box-sa').classList.toggle('hidden', val !== 'service_account');
  });

  window.applyQuotaPreset = function applyQuotaPreset(quota, rate) {
    document.getElementById('sp-quota').value = String(quota);
    document.getElementById('sp-rate').value = String(rate);
  };

  async function loadSenders() {
    try {
      const data = await apiFetch('/api/senders');
      state.senders = data.senders;
      document.getElementById('oauth-redirect-uri').textContent = data.oauthRedirectUri;

      const wrap = document.getElementById('senders-list');
      if (!data.senders.length) {
        wrap.innerHTML = `<div class="empty-state"><strong>Daftar pengirim kosong</strong>Tambahkan akun Gmail atau Google Workspace di formulir sebelah kiri.</div>`;
        return;
      }

      wrap.innerHTML = `<div class="divider-list">${data.senders
        .map((s) => {
          let credBadge = '';
          if (s.authType === 'gmail_oauth') {
            credBadge = s.credentialSummary.hasRefreshToken
              ? `<span class="badge badge-green">OAUTH TERHUBUNG</span>`
              : `<span class="badge badge-red">PERLU OTORISASI OAUTH</span>`;
          } else {
            credBadge = `<span class="badge badge-green">SIAP DIGUNAKAN</span>`;
          }

          const oauthBtn =
            s.authType === 'gmail_oauth'
              ? `<a class="btn btn-sm" href="/api/oauth/google/start/${s.id}">Hubungkan Akun Google</a>`
              : '';

          return `<div class="divider-item">
            <div style="flex:1;min-width:220px;">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
                <strong>${escapeHtml(s.name)}</strong>
                <span class="badge badge-blue">${escapeHtml(authLabel(s.authType))}</span>
                ${credBadge}
              </div>
              <div class="mono muted" style="font-size:12px;">
                ${escapeHtml(s.senderName)} &lt;${escapeHtml(s.senderEmail)}&gt;
              </div>
              <div class="mono muted" style="font-size:11.5px;margin-top:4px;">
                Terpakai 24j: ${s.sentLast24h}/${s.dailyQuota} &middot; Throttle: ${s.ratePerMinute} email/menit
              </div>
            </div>
            <div class="btn-row">
              ${oauthBtn}
              <button type="button" class="btn btn-sm" onclick="window.testSenderProfile(${s.id}, '${escapeHtml(s.senderEmail)}')">Uji Kirim</button>
              <button type="button" class="btn btn-sm btn-danger" onclick="window.deleteSenderProfile(${s.id})">Hapus</button>
            </div>
          </div>`;
        })
        .join('')}</div>`;
    } catch (err) {
      showFlash(err.message, 'error');
    }
  }

  document.getElementById('sender-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const authType = document.getElementById('sp-auth-type').value;
    const payload = {
      name: document.getElementById('sp-name').value,
      senderName: document.getElementById('sp-sender-name').value,
      senderEmail: document.getElementById('sp-email').value,
      replyTo: document.getElementById('sp-reply').value,
      authType,
      dailyQuota: Number(document.getElementById('sp-quota').value),
      ratePerMinute: Number(document.getElementById('sp-rate').value),
      credentials: {
        clientId: document.getElementById('sp-client-id').value,
        clientSecret: document.getElementById('sp-client-secret').value,
        refreshToken: document.getElementById('sp-refresh-token').value,
        appPassword: document.getElementById('sp-app-password').value,
        serviceAccountJson: document.getElementById('sp-sa-json').value,
      },
    };

    try {
      await apiFetch('/api/senders', { method: 'POST', body: JSON.stringify(payload) });
      e.target.reset();
      document.getElementById('sp-quota').value = '1800';
      document.getElementById('sp-rate').value = '25';
      authTypeSelect.dispatchEvent(new Event('change'));
      showFlash('Profil pengirim berhasil disimpan.', 'success');
      await loadSenders();
    } catch (err) {
      showFlash(err.message, 'error');
    }
  });

  window.testSenderProfile = async function testSenderProfile(id, defaultEmail) {
    const target = window.prompt('Masukkan alamat email tujuan untuk uji koneksi:', defaultEmail || '');
    if (!target) return;
    try {
      showFlash('Mengirim email uji koneksi ke Google...', 'info');
      const res = await apiFetch(`/api/senders/${id}/test`, {
        method: 'POST',
        body: JSON.stringify({ toEmail: target.trim() }),
      });
      showFlash(`Email uji berhasil terkirim (${res.transport}, ID: ${res.messageId}).`, 'success');
      await loadSenders();
    } catch (err) {
      showFlash(err.message, 'error');
    }
  };

  window.deleteSenderProfile = async function deleteSenderProfile(id) {
    if (!window.confirm('Hapus profil pengirim ini?')) return;
    try {
      await apiFetch(`/api/senders/${id}`, { method: 'DELETE' });
      showFlash('Profil pengirim dihapus.', 'success');
      await loadSenders();
    } catch (err) {
      showFlash(err.message, 'error');
    }
  };

  // --- VIEW 3: AUDIENCES & MYSQL BACKUP IMPORTER ---
  window.switchImportTab = function switchImportTab(tab) {
    document.getElementById('tab-btn-csv').classList.toggle('active', tab === 'csv');
    document.getElementById('tab-btn-mysql').classList.toggle('active', tab === 'mysql');
    document.getElementById('csv-import-form').classList.toggle('hidden', tab !== 'csv');
    document.getElementById('mysql-import-form').classList.toggle('hidden', tab !== 'mysql');
  };

  document.getElementById('csv-file').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      document.getElementById('csv-text').value = String(reader.result || '');
      const nameInput = document.getElementById('csv-list-name');
      if (!nameInput.value) {
        nameInput.value = file.name.replace(/\.[^.]+$/, '');
      }
    };
    reader.readAsText(file, 'utf-8');
  });

  document.getElementById('csv-import-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = document.getElementById('csv-list-name').value;
    const csvText = document.getElementById('csv-text').value;
    try {
      const res = await apiFetch('/api/lists/import-csv', {
        method: 'POST',
        body: JSON.stringify({ name, csvText }),
      });
      e.target.reset();
      showFlash(
        `Berhasil menyimpan ${res.inserted} kontak unik (dilewati duplikat: ${res.skippedDuplicate}, invalid: ${res.skippedInvalid}).`,
        'success'
      );
      await loadAudiences();
    } catch (err) {
      showFlash(err.message, 'error');
    }
  });

  async function ensurePresetsLoaded() {
    if (state.presets.length) return;
    const data = await apiFetch('/api/mysql/presets');
    state.presets = data.presets || [];
    const sel = document.getElementById('mysql-preset');
    sel.innerHTML =
      state.presets
        .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.label)}</option>`)
        .join('') + `<option value="custom">Query Kustom (Proyek Lain)</option>`;

    sel.addEventListener('change', () => {
      const found = state.presets.find((p) => p.id === sel.value);
      if (found) {
        document.getElementById('mysql-sql').value = found.sql;
      }
    });

    if (state.presets[0]) {
      document.getElementById('mysql-sql').value = state.presets[0].sql;
    }
  }

  document.getElementById('btn-mysql-preview').addEventListener('click', async () => {
    const payload = {
      host: document.getElementById('mysql-host').value,
      port: Number(document.getElementById('mysql-port').value),
      user: document.getElementById('mysql-user').value,
      password: document.getElementById('mysql-pass').value,
      database: document.getElementById('mysql-db').value,
      sql: document.getElementById('mysql-sql').value,
    };
    const box = document.getElementById('mysql-preview-box');
    try {
      const res = await apiFetch('/api/mysql/preview', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!res.previewRows.length) {
        box.innerHTML = `<div class="notice notice-warn">Query berhasil dijalankan, tetapi mengembalikan 0 baris.</div>`;
      } else {
        const cols = res.columns;
        box.innerHTML = `<div class="table-wrap"><table class="data-table">
          <thead><tr>${cols.map((c) => `<th class="mono">${escapeHtml(c)}</th>`).join('')}</tr></thead>
          <tbody>${res.previewRows
            .map(
              (r) =>
                `<tr>${cols.map((c) => `<td>${escapeHtml(r[c] ?? '')}</td>`).join('')}</tr>`
            )
            .join('')}</tbody>
        </table></div>`;
      }
      box.classList.remove('hidden');
    } catch (err) {
      showFlash(err.message, 'error');
    }
  });

  document.getElementById('mysql-import-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      listName: document.getElementById('mysql-list-name').value,
      host: document.getElementById('mysql-host').value,
      port: Number(document.getElementById('mysql-port').value),
      user: document.getElementById('mysql-user').value,
      password: document.getElementById('mysql-pass').value,
      database: document.getElementById('mysql-db').value,
      sql: document.getElementById('mysql-sql').value,
    };
    try {
      const res = await apiFetch('/api/lists/import-mysql', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      showFlash(
        `Berhasil menarik ${res.inserted} kontak unik dari MySQL lokal (duplikat: ${res.skippedDuplicate}, invalid: ${res.skippedInvalid}).`,
        'success'
      );
      document.getElementById('mysql-list-name').value = '';
      await loadAudiences();
    } catch (err) {
      showFlash(err.message, 'error');
    }
  });

  async function loadAudiences() {
    try {
      await ensurePresetsLoaded();
      const data = await apiFetch('/api/lists');
      state.lists = data.lists;
      const wrap = document.getElementById('audiences-list');

      if (!data.lists.length) {
        wrap.innerHTML = `<div class="empty-state"><strong>Belum ada daftar audiens</strong>Impor file CSV atau tarik snapshot dari database backup MySQL lokal di sebelah kiri.</div>`;
        return;
      }

      wrap.innerHTML = `<div class="divider-list">${data.lists
        .map((l) => {
          const vars = (l.columns || []).map((c) => `<span class="badge mono">{{${escapeHtml(c)}}}</span>`).join(' ');
          return `<div class="divider-item">
            <div style="flex:1;min-width:220px;">
              <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
                <strong>${escapeHtml(l.name)}</strong>
                <span class="badge badge-blue">${escapeHtml(l.sourceType)}</span>
                <span class="mono muted" style="font-size:12px;">${l.totalContacts} kontak</span>
              </div>
              <div class="muted" style="font-size:12px;margin-bottom:6px;">${escapeHtml(l.sourceNote || '')}</div>
              <div style="display:flex;gap:4px;flex-wrap:wrap;">${vars}</div>
            </div>
            <div class="btn-row">
              <button type="button" class="btn btn-sm" onclick="window.inspectAudience(${l.id})">Lihat Kontak</button>
              <button type="button" class="btn btn-sm btn-danger" onclick="window.deleteAudience(${l.id})">Hapus</button>
            </div>
          </div>`;
        })
        .join('')}</div>`;
    } catch (err) {
      showFlash(err.message, 'error');
    }
  }

  window.inspectAudience = async function inspectAudience(id) {
    try {
      const data = await apiFetch(`/api/lists/${id}?limit=100`);
      const cols = data.list.columns || ['email'];
      document.getElementById('modal-title').textContent = data.list.name;
      document.getElementById('modal-subtitle').textContent = `${data.list.totalContacts} kontak tersimpan (menampilkan maks. 100 baris pertama)`;
      document.getElementById('modal-body').innerHTML = `<div class="table-wrap"><table class="data-table">
        <thead><tr>${cols.map((c) => `<th class="mono">{{${escapeHtml(c)}}}</th>`).join('')}</tr></thead>
        <tbody>${data.contacts
          .map(
            (ct) =>
              `<tr>${cols.map((c) => `<td>${escapeHtml(ct.attributes[c] ?? (c === 'email' ? ct.email : ''))}</td>`).join('')}</tr>`
          )
          .join('')}</tbody>
      </table></div>`;
      document.getElementById('modal-root').classList.remove('hidden');
    } catch (err) {
      showFlash(err.message, 'error');
    }
  };

  window.deleteAudience = async function deleteAudience(id) {
    if (!window.confirm('Hapus daftar audiens beserta seluruh kontaknya?')) return;
    try {
      await apiFetch(`/api/lists/${id}`, { method: 'DELETE' });
      showFlash('Daftar audiens dihapus.', 'success');
      await loadAudiences();
    } catch (err) {
      showFlash(err.message, 'error');
    }
  };

  // --- VIEW 4: CAMPAIGNS ---
  function renderVariableChipsForSelectedList() {
    const listId = Number(document.getElementById('cp-list').value || 0);
    const list = state.lists.find((l) => l.id === listId);
    const cols = list && list.columns && list.columns.length ? list.columns : ['email', 'nama_pic', 'nama_institusi'];
    const wrap = document.getElementById('cp-var-chips');
    wrap.innerHTML = cols
      .map(
        (c) =>
          `<button type="button" class="var-chip" onclick="window.insertTemplateVar('${escapeHtml(c)}')">{{${escapeHtml(c)}}}</button>`
      )
      .join('');
  }

  window.insertTemplateVar = function insertTemplateVar(varName) {
    const ta = document.getElementById('cp-body');
    const token = `{{${varName}}}`;
    const start = ta.selectionStart || 0;
    const end = ta.selectionEnd || 0;
    const val = ta.value;
    ta.value = val.slice(0, start) + token + val.slice(end);
    ta.focus();
    ta.selectionStart = ta.selectionEnd = start + token.length;
    void refreshLivePreview();
  };

  async function refreshLivePreview() {
    try {
      const res = await apiFetch('/api/campaigns/preview', {
        method: 'POST',
        body: JSON.stringify({
          senderProfileId: Number(document.getElementById('cp-sender').value || 0),
          contactListId: Number(document.getElementById('cp-list').value || 0),
          subjectTemplate: document.getElementById('cp-subject').value,
          bodyHtmlTemplate: document.getElementById('cp-body').value,
          wrapEditorialLayout: document.getElementById('cp-wrap-layout').checked,
        }),
      });
      document.getElementById('preview-subject-text').textContent = res.subject || '(Tanpa subjek)';
      const iframe = document.getElementById('preview-iframe');
      iframe.srcdoc = res.html;
    } catch (err) {
      showFlash(err.message, 'error');
    }
  }

  document.getElementById('btn-refresh-preview').addEventListener('click', () => void refreshLivePreview());
  document.getElementById('cp-list').addEventListener('change', () => {
    renderVariableChipsForSelectedList();
    void refreshLivePreview();
  });
  document.getElementById('cp-sender').addEventListener('change', () => void refreshLivePreview());
  document.getElementById('cp-wrap-layout').addEventListener('change', () => void refreshLivePreview());

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Gagal membaca file lampiran.'));
      reader.readAsDataURL(file);
    });
  }

  async function loadCampaignsView() {
    try {
      const [sendersData, listsData, campaignsData] = await Promise.all([
        apiFetch('/api/senders'),
        apiFetch('/api/lists'),
        apiFetch('/api/campaigns'),
      ]);

      state.senders = sendersData.senders;
      state.lists = listsData.lists;
      state.campaigns = campaignsData.campaigns;

      const senderSel = document.getElementById('cp-sender');
      senderSel.innerHTML = state.senders.length
        ? state.senders
            .map((s) => `<option value="${s.id}">${escapeHtml(s.name)} (${escapeHtml(s.senderEmail)})</option>`)
            .join('')
        : `<option value="">-- Tambah Profil Pengirim terlebih dahulu --</option>`;

      const listSel = document.getElementById('cp-list');
      listSel.innerHTML = state.lists.length
        ? state.lists
            .map((l) => `<option value="${l.id}">${escapeHtml(l.name)} (${l.totalContacts} kontak)</option>`)
            .join('')
        : `<option value="">-- Tambah Daftar Audiens terlebih dahulu --</option>`;

      renderVariableChipsForSelectedList();
      void refreshLivePreview();

      const wrap = document.getElementById('campaigns-list');
      if (!state.campaigns.length) {
        wrap.innerHTML = `<div class="empty-state"><strong>Belum ada kampanye</strong>Susun subjek dan isi email di sebelah kiri untuk membuat kampanye pertama.</div>`;
        return;
      }

      wrap.innerHTML = `<div class="divider-list">${state.campaigns
        .map((c) => {
          const total = Number(c.total_recipients || 0);
          const done = Number(c.sent_count || 0) + Number(c.failed_count || 0);
          const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
          return `<div class="divider-item">
            <div style="flex:1;min-width:200px;">
              <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px;">
                <strong>${escapeHtml(c.name)}</strong>
                ${statusBadge(c.status)}
              </div>
              <div class="mono muted" style="font-size:11.5px;">
                ${c.sent_count}/${total} terkirim &middot; ${c.failed_count} gagal (${pct}%)
              </div>
            </div>
            <div class="btn-row">
              <button type="button" class="btn btn-sm" onclick="window.openCampaignModal(${c.id})">Detail &amp; Kontrol</button>
              ${c.status !== 'SENDING' ? `<button type="button" class="btn btn-sm btn-danger" onclick="window.deleteCampaign(${c.id})">Hapus</button>` : ''}
            </div>
          </div>`;
        })
        .join('')}</div>`;
    } catch (err) {
      showFlash(err.message, 'error');
    }
  }

  document.getElementById('campaign-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fileInput = document.getElementById('cp-attachment');
    const file = fileInput.files && fileInput.files[0];
    let attachment = null;
    if (file) {
      if (file.size > 10 * 1024 * 1024) {
        showFlash('Ukuran lampiran maksimal 10 MB.', 'error');
        return;
      }
      attachment = {
        filename: file.name,
        base64Content: await readFileAsBase64(file),
      };
    }

    try {
      const res = await apiFetch('/api/campaigns', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('cp-name').value,
          senderProfileId: Number(document.getElementById('cp-sender').value),
          contactListId: Number(document.getElementById('cp-list').value),
          subjectTemplate: document.getElementById('cp-subject').value,
          bodyHtmlTemplate: document.getElementById('cp-body').value,
          wrapEditorialLayout: document.getElementById('cp-wrap-layout').checked,
          attachment,
        }),
      });
      document.getElementById('cp-name').value = '';
      fileInput.value = '';
      showFlash(`Kampanye dibuat dengan ${res.totalRecipients} penerima (status DRAFT).`, 'success');
      await loadCampaignsView();
      await window.openCampaignModal(res.id);
    } catch (err) {
      showFlash(err.message, 'error');
    }
  });

  window.deleteCampaign = async function deleteCampaign(id) {
    if (!window.confirm('Hapus kampanye ini beserta log pengirimannya?')) return;
    try {
      await apiFetch(`/api/campaigns/${id}`, { method: 'DELETE' });
      showFlash('Kampanye dihapus.', 'success');
      await loadCampaignsView();
    } catch (err) {
      showFlash(err.message, 'error');
    }
  };

  // --- CAMPAIGN CONTROL & LIVE DELIVERY MODAL ---
  window.openCampaignModal = async function openCampaignModal(id) {
    state.activeModalCampaignId = id;
    document.getElementById('modal-root').classList.remove('hidden');
    await renderActiveCampaignModal();
  };

  window.closeModal = function closeModal() {
    state.activeModalCampaignId = null;
    document.getElementById('modal-root').classList.add('hidden');
  };

  async function renderActiveCampaignModal() {
    const id = state.activeModalCampaignId;
    if (!id) return;

    try {
      const data = await apiFetch(`/api/campaigns/${id}?limit=150`);
      const c = data.campaign;
      const total = Number(c.total_recipients || 0);
      const sent = Number(c.sent_count || 0);
      const failed = Number(c.failed_count || 0);
      const pending = Math.max(0, total - sent - failed);
      const pct = total > 0 ? Math.min(100, Math.round(((sent + failed) / total) * 100)) : 0;

      document.getElementById('modal-title').textContent = c.name;
      document.getElementById('modal-subtitle').textContent = `Pengirim: ${c.sender_email} (${c.rate_per_minute}/mnt, kuota 24j terpakai: ${c.senderSentLast24h}/${c.daily_quota}) | Audiens: ${c.list_name}`;

      const startBtn =
        c.status !== 'SENDING' && pending > 0
          ? `<button type="button" class="btn btn-primary" onclick="window.startCampaign(${c.id})">${c.status === 'PAUSED' ? 'Lanjutkan Blast' : 'Mulai Blast Sekarang'}</button>`
          : '';
      const pauseBtn =
        c.status === 'SENDING'
          ? `<button type="button" class="btn" onclick="window.pauseCampaign(${c.id})">Jeda Pengiriman</button>`
          : '';
      const retryBtn =
        failed > 0
          ? `<button type="button" class="btn" onclick="window.retryFailedCampaign(${c.id})">Retry ${failed} Gagal</button>`
          : '';

      const tokenParam = state.adminToken ? `?token=${encodeURIComponent(state.adminToken)}` : '';

      document.getElementById('modal-body').innerHTML = `
        <div style="margin-bottom:18px;">
          <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;flex-wrap:wrap;gap:8px;">
            <div style="display:flex;align-items:center;gap:8px;">
              ${statusBadge(c.status)}
              <span class="mono" style="font-size:12.5px;">${sent} SENT &middot; ${pending} PENDING &middot; ${failed} FAILED</span>
            </div>
            <span class="mono muted" style="font-size:12px;">${pct}% selesai</span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
          ${c.pause_reason ? `<div class="notice notice-warn" style="margin-top:12px;margin-bottom:0;">${escapeHtml(c.pause_reason)}</div>` : ''}
        </div>

        <div class="btn-row" style="margin-bottom:20px;">
          ${startBtn}
          ${pauseBtn}
          ${retryBtn}
          <button type="button" class="btn" onclick="window.sendCampaignTest(${c.id}, '${escapeHtml(c.sender_email)}')">Kirim Email Uji Coba</button>
          <a class="btn" href="/api/campaigns/${c.id}/export-csv${tokenParam}">Unduh Laporan CSV</a>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>Email Penerima</th>
                <th>Nama</th>
                <th>Status</th>
                <th>Percobaan</th>
                <th>Waktu / Detail</th>
              </tr>
            </thead>
            <tbody>
              ${data.deliveries
                .map(
                  (d) => `<tr>
                    <td class="mono">${escapeHtml(d.email)}</td>
                    <td>${escapeHtml(d.recipient_name || '-')}</td>
                    <td>${statusBadge(d.status)}</td>
                    <td class="mono">${d.attempts}</td>
                    <td class="mono" style="font-size:11.5px;color:${d.error_message ? 'var(--pastel-red-fg)' : 'var(--ink-muted)'};">
                      ${escapeHtml(d.error_message || d.sent_at || '-')}
                    </td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    } catch (err) {
      showFlash(err.message, 'error');
    }
  }

  window.startCampaign = async function startCampaign(id) {
    try {
      await apiFetch(`/api/campaigns/${id}/start`, { method: 'POST' });
      showFlash('Antrean blast dimulai.', 'success');
      await renderActiveCampaignModal();
      void loadOverview();
    } catch (err) {
      showFlash(err.message, 'error');
    }
  };

  window.pauseCampaign = async function pauseCampaign(id) {
    try {
      await apiFetch(`/api/campaigns/${id}/pause`, { method: 'POST' });
      showFlash('Kampanye dijeda.', 'warn');
      await renderActiveCampaignModal();
      void loadOverview();
    } catch (err) {
      showFlash(err.message, 'error');
    }
  };

  window.retryFailedCampaign = async function retryFailedCampaign(id) {
    try {
      const res = await apiFetch(`/api/campaigns/${id}/retry-failed`, { method: 'POST' });
      showFlash(`Mengulang pengiriman untuk ${res.retried} penerima gagal.`, 'success');
      await renderActiveCampaignModal();
    } catch (err) {
      showFlash(err.message, 'error');
    }
  };

  window.sendCampaignTest = async function sendCampaignTest(id, defaultEmail) {
    const target = window.prompt('Kirim pratinjau kampanye ini (menggunakan data kontak baris pertama) ke email:', defaultEmail || '');
    if (!target) return;
    try {
      showFlash('Mengirim email uji coba kampanye...', 'info');
      const res = await apiFetch(`/api/campaigns/${id}/test`, {
        method: 'POST',
        body: JSON.stringify({ toEmail: target.trim() }),
      });
      showFlash(`Email uji coba kampanye terkirim (ID: ${res.messageId}).`, 'success');
    } catch (err) {
      showFlash(err.message, 'error');
    }
  };

  // Live background polling every 2.5s when modal is open or overview/campaigns visible
  setInterval(async () => {
    if (state.activeModalCampaignId) {
      await renderActiveCampaignModal();
    }
    if (state.currentView === 'overview') {
      await loadOverview();
    }
  }, 2500);

  // Check URL query for OAuth callback success banner
  const params = new URLSearchParams(window.location.search);
  if (params.get('oauth') === 'connected') {
    window.history.replaceState({}, '', '/');
    window.switchView('senders');
    showFlash('Otorisasi Google OAuth berhasil! Refresh token telah disimpan terenkripsi.', 'success');
  } else {
    void loadOverview();
  }
})();
