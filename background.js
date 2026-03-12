// ========== Tab-Profile 绑定（Cookie 隔离核心） ==========
// tabId -> { profileId, profileName, domain, url, cookies }
const tabProfiles = new Map();
// 正在恢复的 tabId 集合（防止同一 tab 并发恢复）
const restoringTabs = new Set();

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'switchProfile') {
    handleSwitch(message.profile, message.tabId).then(result => {
      // 切换成功后绑定 Tab
      if (result.success && message.tabId && message.profile) {
        tabProfiles.set(message.tabId, {
          profileId: message.profile.id,
          profileName: message.profile.name,
          domain: message.profile.domain,
          url: message.profile.url,
          cookies: message.profile.cookies
        });
        updateBadgeForTab(message.tabId);
      }
      sendResponse(result);
    });
    return true;
  }
  if (message.action === 'updateBadge') {
    updateBadgeForTab(message.tabId);
  }
  if (message.action === 'unbindTab') {
    tabProfiles.delete(message.tabId);
    updateBadgeForTab(message.tabId);
    sendResponse({ success: true });
    return true;
  }
  if (message.action === 'getTabBinding') {
    const binding = tabProfiles.get(message.tabId);
    sendResponse({ binding: binding || null });
    return true;
  }
});

// Badge: 显示当前域名的配置数量或绑定状态
async function updateBadgeForTab(tabId) {
  try {
    const tab = tabId ? await chrome.tabs.get(tabId) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    if (!tab?.url) { chrome.action.setBadgeText({ text: '', tabId: tab?.id }); return; }

    const binding = tabProfiles.get(tab.id);
    if (binding) {
      // 显示绑定的配置名首字
      const label = binding.profileName?.charAt(0) || '🔒';
      chrome.action.setBadgeText({ text: label, tabId: tab.id });
      chrome.action.setBadgeBackgroundColor({ color: '#52c41a', tabId: tab.id });
      return;
    }

    const hostname = new URL(tab.url).hostname;
    const data = await chrome.storage.local.get('cookieProfiles');
    const profiles = data.cookieProfiles || [];
    const count = profiles.filter(p => p.domain === hostname).length;
    chrome.action.setBadgeText({ text: count > 0 ? String(count) : '', tabId: tab.id });
    chrome.action.setBadgeBackgroundColor({ color: '#F5A623', tabId: tab.id });
  } catch {}
}

// Tab 激活时恢复绑定的 Cookie
chrome.tabs.onActivated.addListener(async (info) => {
  updateBadgeForTab(info.tabId);
  await restoreTabProfile(info.tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === 'complete') updateBadgeForTab(tabId);
  // 页面开始加载时也尝试恢复 Cookie
  if (changeInfo.status === 'loading') {
    restoreTabProfile(tabId);
  }
});

// Tab 关闭时清理绑定
chrome.tabs.onRemoved.addListener((tabId) => {
  tabProfiles.delete(tabId);
});

// 导航前恢复 Cookie（尽量在请求发出前完成）
chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
  if (details.frameId !== 0) return;
  await restoreTabProfile(details.tabId);
});

// 从绑定 Tab 打开的新标签页继承绑定
chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  const source = tabProfiles.get(details.sourceTabId);
  if (!source) return;
  tabProfiles.set(details.tabId, { ...source });
  updateBadgeForTab(details.tabId);
});

// 恢复某个 Tab 绑定的 Cookie 配置
async function restoreTabProfile(tabId) {
  const profile = tabProfiles.get(tabId);
  if (!profile) return;
  if (restoringTabs.has(tabId)) return;

  // 检查当前 Tab URL 是否匹配绑定域名
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab?.url) return;
    const hostname = new URL(tab.url).hostname;
    if (hostname !== profile.domain && !hostname.endsWith('.' + profile.domain)) return;
  } catch { return; }

  const storeId = await getStoreIdForTab(tabId);
  const getOpts = { url: profile.url };
  if (storeId) getOpts.storeId = storeId;

  // 快速检查：如果关键 Cookie 已经正确就跳过
  const currentCookies = await chrome.cookies.getAll(getOpts);
  const profileMap = new Map(profile.cookies.map(c => [c.name, c.value]));
  const needRestore = profile.cookies.some(c => {
    const cur = currentCookies.find(cc => cc.name === c.name);
    return !cur || cur.value !== c.value;
  }) || currentCookies.length !== profile.cookies.length;

  if (!needRestore) return;

  restoringTabs.add(tabId);
  try {
    // 清除当前 Cookie
    await Promise.allSettled(currentCookies.map(c => {
      const url = `${c.secure ? 'https' : 'http'}://${c.domain.replace(/^\./, '')}${c.path}`;
      const opts = { url, name: c.name };
      if (storeId) opts.storeId = storeId;
      return chrome.cookies.remove(opts);
    }));

    // 恢复绑定的 Cookie
    const now = Math.floor(Date.now() / 1000);
    const thirtyDays = 30 * 24 * 60 * 60;
    await Promise.allSettled(profile.cookies.map(cookie => {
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
      if (storeId) details.storeId = storeId;
      return chrome.cookies.set(details);
    }));
  } finally {
    restoringTabs.delete(tabId);
  }
}

async function getStoreIdForTab(tabId) {
  const stores = await chrome.cookies.getAllCookieStores();
  for (const store of stores) {
    if (store.tabIds.includes(tabId)) {
      return store.id;
    }
  }
  return undefined;
}

async function handleSwitch(profile, tabId) {
  try {
    // 检测正确的 Cookie Store（普通 vs 匿名窗口）
    const storeId = tabId ? await getStoreIdForTab(tabId) : undefined;
    console.log('[CookieSwitcher] === 开始切换 ===');
    console.log('[CookieSwitcher] 目标 URL:', profile.url);
    console.log('[CookieSwitcher] Cookie Store ID:', storeId ?? '默认');
    console.log('[CookieSwitcher] Cookie 总数:', profile.cookies.length);

    // 1. 清除当前 Cookie（指定 storeId）
    const getOpts = { url: profile.url };
    if (storeId) getOpts.storeId = storeId;
    const currentCookies = await chrome.cookies.getAll(getOpts);
    console.log('[CookieSwitcher] 当前需清除的 Cookie 数:', currentCookies.length);

    await Promise.allSettled(currentCookies.map(cookie => {
      const protocol = cookie.secure ? 'https' : 'http';
      const url = `${protocol}://${cookie.domain.replace(/^\./, '')}${cookie.path}`;
      const opts = { url, name: cookie.name };
      if (storeId) opts.storeId = storeId;
      return chrome.cookies.remove(opts);
    }));

    // 2. 设置保存的 Cookie（指定 storeId）
    const now = Math.floor(Date.now() / 1000);
    const thirtyDays = 30 * 24 * 60 * 60;
    let succeeded = 0;
    const failedItems = [];

    for (const cookie of profile.cookies) {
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
      if (storeId) details.storeId = storeId;

      try {
        const result = await chrome.cookies.set(details);
        if (result) {
          succeeded++;
        } else {
          console.error(`[CookieSwitcher] FAIL ${cookie.name}`, details);
          failedItems.push({ name: cookie.name, error: '返回 null' });
        }
      } catch (err) {
        console.error(`[CookieSwitcher] ERROR ${cookie.name}: ${err.message}`);
        failedItems.push({ name: cookie.name, error: err.message });
      }
    }

    console.log(`[CookieSwitcher] 设置结果: ${succeeded}/${profile.cookies.length} 成功`);
    if (failedItems.length > 0) console.table(failedItems);

    // 3. 验证
    const afterCookies = await chrome.cookies.getAll(getOpts);
    console.log('[CookieSwitcher] 切换后 Cookie 数:', afterCookies.length);
    console.log('[CookieSwitcher] === 切换完成 ===');

    // 4. 刷新页面
    await new Promise(r => setTimeout(r, 200));
    if (tabId) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          func: () => location.reload()
        });
      } catch {
        await chrome.tabs.reload(tabId);
      }
    }

    return { success: true, succeeded, failed: failedItems.length, total: profile.cookies.length };
  } catch (err) {
    console.error('[CookieSwitcher] 致命错误:', err);
    return { success: false, error: err.message };
  }
}
