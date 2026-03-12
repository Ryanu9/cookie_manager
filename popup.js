document.addEventListener('DOMContentLoaded', init);

let currentDomain = '';
let currentUrl = '';
let currentStoreId = undefined;
let currentTab = 'current';

async function init() {
  const tab = await getCurrentTab();
  if (tab?.url) {
    try {
      const url = new URL(tab.url);
      currentDomain = url.hostname;
      currentUrl = `${url.protocol}//${url.hostname}${url.pathname}`;
    } catch {
      currentDomain = '';
      currentUrl = '';
    }
  }

  // 获取当前 Tab 的 Cookie Store ID（匿名窗口 vs 普通窗口）
  if (tab?.id) {
    const stores = await chrome.cookies.getAllCookieStores();
    for (const store of stores) {
      if (store.tabIds.includes(tab.id)) {
        currentStoreId = store.id;
        break;
      }
    }
  }

  document.getElementById('currentDomain').textContent = currentDomain || '无法获取域名';
  document.getElementById('saveBtn').addEventListener('click', saveProfile);
  document.getElementById('goIncognitoBtn').addEventListener('click', goIncognito);
  document.getElementById('unbindBtn').addEventListener('click', unbindCurrentTab);

  // 查询当前 Tab 的绑定状态
  if (tab?.id) {
    chrome.runtime.sendMessage({ action: 'getTabBinding', tabId: tab.id }, (resp) => {
      if (resp?.binding) {
        showBindingStatus(resp.binding.profileName);
      }
    });
  }

  // Tab 切换
  document.querySelectorAll('.tab-bar .tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab-bar .tab').forEach(t => t.classList.remove('active'));
      tab.classList.add('active');
      currentTab = tab.dataset.tab;

      const profileList = document.getElementById('profileList');
      const editorView = document.getElementById('editorView');

      const saveSection = document.querySelector('.save-section');
      if (currentTab === 'editor') {
        profileList.style.display = 'none';
        editorView.style.display = 'flex';
        saveSection.style.display = 'none';
        loadEditorCookies();
      } else {
        profileList.style.display = 'block';
        editorView.style.display = 'none';
        saveSection.style.display = 'block';
        renderProfiles();
      }
    });
  });

  // Editor 搜索
  document.getElementById('editorSearch').addEventListener('input', (e) => {
    filterEditorCookies(e.target.value.trim().toLowerCase());
  });

  // Editor 工具栏
  document.getElementById('editorAdd').addEventListener('click', showAddCookieForm);
  document.getElementById('editorDeleteAll').addEventListener('click', deleteAllCookies);
  document.getElementById('editorExport').addEventListener('click', exportCookies);
  document.getElementById('editorImport').addEventListener('click', () => {
    document.getElementById('editorImportFile').click();
  });
  document.getElementById('editorImportFile').addEventListener('change', importCookies);

  renderProfiles();
}

// ========== Tab 操作 ==========

async function getCurrentTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

// ========== Cookie 操作 ==========

async function getCookiesForUrl(url) {
  const opts = { url };
  if (currentStoreId) opts.storeId = currentStoreId;
  return chrome.cookies.getAll(opts);
}

async function removeCookiesForUrl(url) {
  const cookies = await chrome.cookies.getAll({ url });
  await Promise.allSettled(cookies.map(cookie => {
    const protocol = cookie.secure ? 'https' : 'http';
    const cookieUrl = `${protocol}://${cookie.domain.replace(/^\./, '')}${cookie.path}`;
    return chrome.cookies.remove({ url: cookieUrl, name: cookie.name });
  }));
}

async function setCookies(cookies) {
  const now = Math.floor(Date.now() / 1000);
  const thirtyDays = 30 * 24 * 60 * 60;

  const results = await Promise.allSettled(cookies.map(cookie => {
    const details = {
      url: `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path}`,
      name: cookie.name,
      value: cookie.value,
      domain: cookie.domain,
      path: cookie.path,
      secure: cookie.secure,
      httpOnly: cookie.httpOnly,
      sameSite: cookie.sameSite === 'unspecified' ? 'lax' : cookie.sameSite
    };
    if (cookie.expirationDate) {
      details.expirationDate = cookie.expirationDate > now ? cookie.expirationDate : now + thirtyDays;
    }
    return chrome.cookies.set(details);
  }));

  const failed = results.filter(r => r.status === 'rejected' || (r.status === 'fulfilled' && !r.value));
  if (failed.length > 0) {
    console.warn(`Cookie Switcher: ${failed.length}/${cookies.length} cookies failed to set`);
  }
}

// ========== Storage 操作 ==========

async function getProfiles() {
  const result = await chrome.storage.local.get('cookieProfiles');
  return result.cookieProfiles || [];
}

async function saveProfiles(profiles) {
  await chrome.storage.local.set({ cookieProfiles: profiles });
}

// ========== 核心功能 ==========

async function saveProfile() {
  const nameInput = document.getElementById('profileName');
  const name = nameInput.value.trim();

  if (!name) {
    showToast('请输入配置名称');
    return;
  }
  if (!currentDomain) {
    showToast('无法获取当前域名');
    return;
  }

  const cookies = await getCookiesForUrl(currentUrl);
  if (cookies.length === 0) {
    showToast('当前域名没有 Cookie');
    return;
  }

  const profile = {
    id: Date.now().toString(),
    name,
    domain: currentDomain,
    url: currentUrl,
    cookies: cookies.map(c => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
      expirationDate: c.expirationDate,
      sameSite: c.sameSite
    })),
    createdAt: new Date().toISOString(),
    cookieCount: cookies.length
  };

  const profiles = await getProfiles();
  profiles.unshift(profile);
  await saveProfiles(profiles);

  nameInput.value = '';
  showToast(`已保存 "${name}"（${cookies.length} 条 Cookie）`);
  renderProfiles();
  const tab = await getCurrentTab();
  if (tab) chrome.runtime.sendMessage({ action: 'updateBadge', tabId: tab.id });
}

async function goIncognito() {
  if (!currentUrl) {
    showToast('无法获取当前页面地址');
    return;
  }

  const cookies = await getCookiesForUrl(currentUrl);
  await Promise.allSettled(cookies.map(c => {
    const url = `${c.secure ? 'https' : 'http'}://${c.domain.replace(/^\./, '')}${c.path}`;
    const opts = { url, name: c.name };
    if (currentStoreId) opts.storeId = currentStoreId;
    return chrome.cookies.remove(opts);
  }));

  const tab = await getCurrentTab();
  if (tab?.id) {
    await chrome.tabs.reload(tab.id);
  }
  showToast(`已清除 ${cookies.length} 条 Cookie`);
}

function showBindingStatus(profileName) {
  const el = document.getElementById('bindingStatus');
  const label = document.getElementById('bindingLabel');
  label.textContent = `🔒 已绑定: ${profileName}`;
  el.style.display = 'flex';
}

async function unbindCurrentTab() {
  const tab = await getCurrentTab();
  if (tab?.id) {
    chrome.runtime.sendMessage({ action: 'unbindTab', tabId: tab.id });
  }
  document.getElementById('bindingStatus').style.display = 'none';
  showToast('已解除绑定');
}

async function switchProfile(profileId) {
  const profiles = await getProfiles();
  const profile = profiles.find(p => p.id === profileId);
  if (!profile) {
    showToast('配置不存在');
    return;
  }

  showToast('正在切换...');

  if (currentTab === 'all') {
    // 所有配置 tab：打开新标签页加载对应 URL
    const newTab = await chrome.tabs.create({ url: profile.url, active: true });
    chrome.runtime.sendMessage({
      action: 'switchProfile',
      profile: { ...profile, url: profile.url },
      tabId: newTab.id
    }, (result) => {
      if (result?.success) {
        showToast(`已在新标签页切换 "${profile.name}"`);
      } else {
        showToast(`切换失败: ${result?.error || '未知错误'}`);
      }
    });
  } else {
    // 当前域名 tab：在当前标签页切换
    const tab = await getCurrentTab();
    const switchUrl = tab?.url || profile.url;
    chrome.runtime.sendMessage({
      action: 'switchProfile',
      profile: { ...profile, url: switchUrl },
      tabId: tab?.id
    }, (result) => {
      if (result?.success) {
        showToast(`已切换 "${profile.name}"（${result.succeeded}/${result.total} 成功）`);
        showBindingStatus(profile.name);
      } else {
        showToast(`切换失败: ${result?.error || '未知错误'}`);
      }
    });
  }
}

async function deleteProfile(profileId) {
  const profiles = await getProfiles();
  const idx = profiles.findIndex(p => p.id === profileId);
  if (idx === -1) return;

  const name = profiles[idx].name;
  const confirmed = await showConfirm(`确定要删除配置 "${name}" 吗？`);
  if (!confirmed) return;

  profiles.splice(idx, 1);
  await saveProfiles(profiles);

  showToast(`已删除 "${name}"`);
  renderProfiles();
  const tab = await getCurrentTab();
  if (tab) chrome.runtime.sendMessage({ action: 'updateBadge', tabId: tab.id });
}

// ========== 渲染 ==========

async function renderProfiles() {
  const listEl = document.getElementById('profileList');
  const profiles = await getProfiles();
  const displayProfiles = currentTab === 'current'
    ? profiles.filter(p => p.domain === currentDomain)
    : profiles;

  if (displayProfiles.length === 0) {
    listEl.innerHTML = '<p class="empty-tip">暂无已保存的配置</p>';
    return;
  }

  listEl.innerHTML = displayProfiles.map(profile => `
    <div class="profile-item" data-id="${profile.id}">
      <div class="profile-header">
        <span class="profile-name">${escapeHtml(profile.name)}</span>
        ${currentTab === 'all' ? `<span class="profile-domain">${escapeHtml(profile.domain)}</span>` : ''}
      </div>
      <div class="profile-meta">
        <div class="profile-info">
          <span>${profile.cookieCount} 条 Cookie</span>
          <span>${formatTime(profile.createdAt)}</span>
        </div>
        <div class="profile-actions">
          <button class="btn btn-view" data-action="view" data-id="${profile.id}">查看</button>
          <button class="btn btn-switch" data-action="switch" data-id="${profile.id}">切换</button>
          <button class="btn btn-delete" data-action="delete" data-id="${profile.id}">删除</button>
        </div>
      </div>
      <div class="cookie-detail" id="detail-${profile.id}" style="display:none"></div>
    </div>
  `).join('');

  listEl.querySelectorAll('[data-action="view"]').forEach(btn => {
    btn.addEventListener('click', () => toggleDetail(btn.dataset.id));
  });

  listEl.querySelectorAll('[data-action="switch"]').forEach(btn => {
    btn.addEventListener('click', () => switchProfile(btn.dataset.id));
  });

  listEl.querySelectorAll('[data-action="delete"]').forEach(btn => {
    btn.addEventListener('click', () => deleteProfile(btn.dataset.id));
  });
}

async function toggleDetail(profileId) {
  const el = document.getElementById(`detail-${profileId}`);
  const viewBtn = document.querySelector(`[data-action="view"][data-id="${profileId}"]`);
  if (el.style.display !== 'none') {
    el.style.display = 'none';
    if (viewBtn) viewBtn.textContent = '查看';
    return;
  }
  if (viewBtn) viewBtn.textContent = '收起';

  const profiles = await getProfiles();
  const profile = profiles.find(p => p.id === profileId);
  if (!profile) return;

  el.innerHTML = `
    <div class="cookie-detail-list">
      ${profile.cookies.map(c => `
        <div class="cookie-detail-item">
          <span class="cd-name">${escapeHtml(c.name)}</span>
          <span class="cd-value" title="${escapeHtml(c.value)}">${escapeHtml(c.value.length > 50 ? c.value.substring(0, 50) + '...' : c.value)}</span>
        </div>`).join('')}
    </div>
  `;
  el.style.display = 'block';
}

// ========== 工具函数 ==========

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function formatTime(isoString) {
  const d = new Date(isoString);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function showToast(message) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 2000);
}

function showConfirm(message) {
  return new Promise(resolve => {
    const overlay = document.getElementById('confirmOverlay');
    document.getElementById('confirmMessage').textContent = message;
    overlay.style.display = 'flex';

    const ok = document.getElementById('confirmOk');
    const cancel = document.getElementById('confirmCancel');

    const cleanup = (result) => {
      overlay.style.display = 'none';
      ok.removeEventListener('click', onOk);
      cancel.removeEventListener('click', onCancel);
      resolve(result);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);

    ok.addEventListener('click', onOk);
    cancel.addEventListener('click', onCancel);
  });
}

// ========== Cookie Editor ==========

let editorCookies = [];

async function loadEditorCookies() {
  editorCookies = await getCookiesForUrl(currentUrl);
  editorCookies.sort((a, b) => a.name.localeCompare(b.name));
  renderEditorCookies(editorCookies);
}

function filterEditorCookies(query) {
  if (!query) {
    renderEditorCookies(editorCookies);
    return;
  }
  const filtered = editorCookies.filter(c =>
    c.name.toLowerCase().includes(query) ||
    c.value.toLowerCase().includes(query) ||
    c.domain.toLowerCase().includes(query)
  );
  renderEditorCookies(filtered);
}

function renderEditorCookies(cookies) {
  const listEl = document.getElementById('editorCookieList');
  if (cookies.length === 0) {
    listEl.innerHTML = '<p class="empty-tip">无 Cookie</p>';
    return;
  }

  listEl.innerHTML = cookies.map((c, i) => `
    <div class="ec-item" data-index="${i}">
      <div class="ec-header">
        <span class="ec-arrow">▶</span>
        <span class="ec-name">${escapeHtml(c.name)}</span>
        <button class="ec-del" data-idx="${i}" title="删除">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
        </button>
      </div>
      <div class="ec-detail" style="display:none">
        <form class="ec-form" data-idx="${i}">
          <div class="ec-action-btns">
            <button type="button" class="ec-btn-del" data-idx="${i}">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
            </button>
            <button type="submit" class="ec-btn-save">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg>
            </button>
          </div>
          <div class="ec-field">
            <label>Name</label>
            <input type="text" name="name" value="${escapeHtml(c.name)}">
          </div>
          <div class="ec-field">
            <label>Value</label>
            <textarea name="value">${escapeHtml(c.value)}</textarea>
          </div>
          <button type="button" class="ec-adv-toggle">显示高级 ▼</button>
          <div class="ec-advanced" style="display:none">
            <div class="ec-field">
              <label>Domain</label>
              <input type="text" name="domain" value="${escapeHtml(c.domain)}">
            </div>
            <div class="ec-field">
              <label>Path</label>
              <input type="text" name="path" value="${escapeHtml(c.path)}">
            </div>
            <div class="ec-field">
              <label>Expiration</label>
              <input type="text" name="expiration" value="${c.expirationDate ? new Date(c.expirationDate * 1000).toLocaleString() : ''}">
            </div>
            <div class="ec-field">
              <label>SameSite</label>
              <select name="sameSite">
                <option value="lax"${c.sameSite === 'lax' ? ' selected' : ''}>Lax</option>
                <option value="strict"${c.sameSite === 'strict' ? ' selected' : ''}>Strict</option>
                <option value="no_restriction"${(c.sameSite === 'no_restriction' || c.sameSite === 'none') ? ' selected' : ''}>None</option>
              </select>
            </div>
            <div class="ec-checks">
              <label><input type="checkbox" name="secure"${c.secure ? ' checked' : ''}> Secure</label>
              <label><input type="checkbox" name="httpOnly"${c.httpOnly ? ' checked' : ''}> HttpOnly</label>
              <label><input type="checkbox" name="session"${!c.expirationDate ? ' checked' : ''}> Session</label>
            </div>
          </div>
        </form>
      </div>
    </div>
  `).join('');

  // 折叠/展开
  listEl.querySelectorAll('.ec-header').forEach(header => {
    header.addEventListener('click', (e) => {
      if (e.target.closest('.ec-del')) return;
      const item = header.parentElement;
      const detail = item.querySelector('.ec-detail');
      const arrow = header.querySelector('.ec-arrow');
      if (detail.style.display === 'none') {
        detail.style.display = 'block';
        arrow.textContent = '▼';
      } else {
        detail.style.display = 'none';
        arrow.textContent = '▶';
      }
    });
  });

  // Header 上的快捷删除
  listEl.querySelectorAll('.ec-header .ec-del').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const cookie = cookies[parseInt(btn.dataset.idx)];
      if (!cookie) return;
      const url = `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path}`;
      const opts = { url, name: cookie.name };
      if (currentStoreId) opts.storeId = currentStoreId;
      await chrome.cookies.remove(opts);
      showToast(`已删除 ${cookie.name}`);
      loadEditorCookies();
    });
  });

  // 高级选项切换
  listEl.querySelectorAll('.ec-adv-toggle').forEach(btn => {
    btn.addEventListener('click', () => {
      const adv = btn.nextElementSibling;
      if (adv.style.display === 'none') {
        adv.style.display = 'block';
        btn.textContent = '隐藏高级 ▲';
      } else {
        adv.style.display = 'none';
        btn.textContent = '显示高级 ▼';
      }
    });
  });

  // 表单内删除按钮
  listEl.querySelectorAll('.ec-btn-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      const cookie = cookies[parseInt(btn.dataset.idx)];
      if (!cookie) return;
      const url = `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path}`;
      const opts = { url, name: cookie.name };
      if (currentStoreId) opts.storeId = currentStoreId;
      await chrome.cookies.remove(opts);
      showToast(`已删除 ${cookie.name}`);
      loadEditorCookies();
    });
  });

  // 表单提交保存
  listEl.querySelectorAll('.ec-form').forEach(form => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const idx = parseInt(form.dataset.idx);
      const cookie = cookies[idx];
      if (!cookie) return;

      const fd = new FormData(form);
      const newName = fd.get('name').trim();
      const newValue = fd.get('value');
      const newDomain = fd.get('domain').trim();
      const newPath = fd.get('path').trim() || '/';
      const newSameSite = fd.get('sameSite');
      const isSecure = form.querySelector('[name=secure]').checked;
      const isHttpOnly = form.querySelector('[name=httpOnly]').checked;
      const isSession = form.querySelector('[name=session]').checked;

      // 删除旧 cookie
      const oldUrl = `${cookie.secure ? 'https' : 'http'}://${cookie.domain.replace(/^\./, '')}${cookie.path}`;
      const removeOpts = { url: oldUrl, name: cookie.name };
      if (currentStoreId) removeOpts.storeId = currentStoreId;
      await chrome.cookies.remove(removeOpts);

      // 设置新 cookie
      const now = Math.floor(Date.now() / 1000);
      const setUrl = `${isSecure ? 'https' : 'http'}://${newDomain.replace(/^\./, '')}${newPath}`;
      const details = {
        url: setUrl,
        name: newName,
        value: newValue,
        domain: newDomain,
        path: newPath,
        secure: isSecure,
        httpOnly: isHttpOnly,
        sameSite: newSameSite === 'no_restriction' ? 'no_restriction' : newSameSite
      };
      if (!isSession) {
        const expStr = fd.get('expiration').trim();
        if (expStr) {
          const expTime = Math.floor(new Date(expStr).getTime() / 1000);
          details.expirationDate = expTime > now ? expTime : now + 30 * 24 * 60 * 60;
        } else {
          details.expirationDate = cookie.expirationDate && cookie.expirationDate > now ? cookie.expirationDate : now + 30 * 24 * 60 * 60;
        }
      }
      if (currentStoreId) details.storeId = currentStoreId;

      try {
        await chrome.cookies.set(details);
        showToast('已保存');
      } catch (err) {
        showToast(`保存失败: ${err.message}`);
      }
      loadEditorCookies();
    });
  });
}

async function deleteAllCookies() {
  const cookies = await getCookiesForUrl(currentUrl);
  await Promise.allSettled(cookies.map(c => {
    const url = `${c.secure ? 'https' : 'http'}://${c.domain.replace(/^\./, '')}${c.path}`;
    const opts = { url, name: c.name };
    if (currentStoreId) opts.storeId = currentStoreId;
    return chrome.cookies.remove(opts);
  }));
  showToast(`已删除 ${cookies.length} 条 Cookie`);
  loadEditorCookies();
}

async function exportCookies() {
  const cookies = await getCookiesForUrl(currentUrl);
  const json = JSON.stringify(cookies, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${currentDomain}_cookies.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('已导出');
}

async function importCookies(e) {
  const file = e.target.files[0];
  if (!file) return;

  try {
    const text = await file.text();
    const cookies = JSON.parse(text);
    if (!Array.isArray(cookies)) {
      showToast('JSON 格式错误');
      return;
    }

    const now = Math.floor(Date.now() / 1000);
    const thirtyDays = 30 * 24 * 60 * 60;
    let count = 0;

    for (const c of cookies) {
      const details = {
        url: `${c.secure ? 'https' : 'http'}://${(c.domain || '').replace(/^\./, '')}${c.path || '/'}`,
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        sameSite: (!c.sameSite || c.sameSite === 'unspecified') ? 'lax' : (c.sameSite === 'no_restriction' ? 'no_restriction' : c.sameSite)
      };
      if (c.expirationDate) {
        details.expirationDate = c.expirationDate > now ? c.expirationDate : now + thirtyDays;
      }
      if (currentStoreId) details.storeId = currentStoreId;

      try {
        await chrome.cookies.set(details);
        count++;
      } catch {}
    }

    e.target.value = '';
    showToast(`已导入 ${count}/${cookies.length} 条 Cookie`);
    loadEditorCookies();
  } catch (err) {
    showToast(`导入失败: ${err.message}`);
  }
}

function showAddCookieForm() {
  const listEl = document.getElementById('editorCookieList');
  if (document.getElementById('addCookieForm')) return;

  const form = document.createElement('div');
  form.id = 'addCookieForm';
  form.className = 'ec-add-form';
  form.innerHTML = `
    <div class="ec-field"><label>Name</label><input id="acName" type="text"></div>
    <div class="ec-field"><label>Value</label><textarea id="acValue"></textarea></div>
    <div class="ec-field"><label>Domain</label><input id="acDomain" type="text" value=".${currentDomain}"></div>
    <div class="ec-field"><label>Path</label><input id="acPath" type="text" value="/"></div>
    <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:6px;">
      <button class="btn btn-delete btn-sm" id="acCancel">取消</button>
      <button class="btn btn-primary btn-sm" id="acSave">保存</button>
    </div>
  `;
  listEl.insertBefore(form, listEl.firstChild);

  document.getElementById('acSave').addEventListener('click', async () => {
    const name = document.getElementById('acName').value.trim();
    const value = document.getElementById('acValue').value;
    const domain = document.getElementById('acDomain').value.trim();
    const path = document.getElementById('acPath').value.trim() || '/';

    if (!name) { showToast('请输入名称'); return; }

    const details = {
      url: `https://${domain.replace(/^\./, '')}${path}`,
      name, value, domain, path,
      secure: true,
      sameSite: 'lax'
    };
    if (currentStoreId) details.storeId = currentStoreId;

    try {
      await chrome.cookies.set(details);
      showToast(`已添加 ${name}`);
      loadEditorCookies();
    } catch (err) {
      showToast(`添加失败: ${err.message}`);
    }
  });

  document.getElementById('acCancel').addEventListener('click', () => {
    form.remove();
  });
}
