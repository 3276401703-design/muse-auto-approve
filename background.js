const SCRIPT_ID = "muse-auto-approve";
let operationQueue = Promise.resolve();

function enqueue(operation) {
  const result = operationQueue.then(operation);
  operationQueue = result.catch(() => {});
  return result;
}

function sitePattern(origin) {
  const url = new URL(origin);
  if (!["https:", "http:"].includes(url.protocol)) {
    throw new Error("请在 Muse 网页中开启插件。");
  }
  return `${url.protocol}//${url.hostname}/*`;
}

async function readConfig() {
  const { museConfig } = await chrome.storage.local.get("museConfig");
  return {
    sites: {},
    delayMs: 700,
    ...museConfig
  };
}

async function syncScripts(config) {
  const patterns = [...new Set(
    Object.entries(config.sites)
      .filter(([, enabled]) => enabled)
      .map(([origin]) => sitePattern(origin))
  )];
  const granted = [];
  for (const pattern of patterns) {
    if (await chrome.permissions.contains({ origins: [pattern] })) {
      granted.push(pattern);
    }
  }

  const existing = await chrome.scripting.getRegisteredContentScripts({
    ids: [SCRIPT_ID]
  });

  if (!granted.length) {
    if (existing.length) {
      await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
    }
    return;
  }

  const script = {
    id: SCRIPT_ID,
    matches: granted,
    js: ["content.js"],
    runAt: "document_idle",
    allFrames: false,
    persistAcrossSessions: true
  };
  if (existing.length) {
    await chrome.scripting.updateContentScripts([script]);
  } else {
    await chrome.scripting.registerContentScripts([script]);
  }
}

async function setBadge(tabId, config) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const enabled = Boolean(
      tab.url && config.sites[new URL(tab.url).origin]
    );
    await chrome.action.setBadgeText({ tabId, text: enabled ? "ON" : "" });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#17654f" });
  } catch {
    // The tab may have closed or navigated while the operation was queued.
  }
}

async function applyToOpenTabs(config) {
  const tabs = await chrome.tabs.query({});
  await Promise.allSettled(tabs.map(async (tab) => {
    if (!tab.id) return;
    await setBadge(tab.id, config);
    if (!tab.url || !config.sites[new URL(tab.url).origin]) return;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content.js"]
      });
    } catch {
      // A loading or discarded tab will receive its registered script on load.
    }
  }));
}

async function changeSite(message) {
  const origin = new URL(message.origin).origin;
  const pattern = sitePattern(origin);
  const enabled = message.enabled === true;
  if (enabled && !(await chrome.permissions.contains({ origins: [pattern] }))) {
    throw new Error("请先授予当前网站的访问权限。");
  }
  const config = await readConfig();
  if (enabled) {
    config.sites[origin] = true;
  } else {
    delete config.sites[origin];
  }
  await chrome.storage.local.set({ museConfig: config });
  await syncScripts(config);
  await applyToOpenTabs(config);
  return { ok: true };
}

async function recordClick(message, sender) {
  if (!sender.tab?.id || sender.frameId !== 0) return { ok: false };
  const origin = new URL(sender.url).origin;
  const config = await readConfig();
  if (!config.sites[origin]) return { ok: false };
  const { museStats = { total: 0, sites: {}, recent: [] } } =
    await chrome.storage.local.get("museStats");

  const id = `${sender.tab.id}:${String(message.eventId).slice(0, 100)}`;
  if (museStats.recent.some((record) => record.id === id)) return { ok: true };
  museStats.total += 1;
  museStats.sites[origin] = (museStats.sites[origin] || 0) + 1;
  museStats.recent.unshift({
    id,
    origin,
    label: String(message.label).slice(0, 40),
    time: Date.now()
  });
  museStats.recent = museStats.recent.slice(0, 20);
  await chrome.storage.local.set({ museStats });
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === "MUSE_WAIT_TO_SCAN" && sender.tab &&
      sender.frameId === 0 && sender.url) {
    const delayMs = Number(message.delayMs);
    if (!Number.isFinite(delayMs) || delayMs < 450 || delayMs > 5000) {
      respond({ ok: false });
      return false;
    }
    readConfig().then((config) => {
      if (!config.sites[new URL(sender.url).origin]) {
        respond({ ok: false });
        return;
      }
      setTimeout(() => respond({ ok: true }), delayMs);
    }).catch(() => respond({ ok: false }));
    return true;
  }

  let work;
  if (message?.type === "MUSE_SET_SITE" && !sender.tab &&
      sender.url === chrome.runtime.getURL("popup.html")) {
    work = () => changeSite(message);
  } else if (message?.type === "MUSE_CLICKED") {
    work = () => recordClick(message, sender);
  } else {
    return false;
  }
  enqueue(work).then(respond, (error) => {
    respond({ ok: false, error: error.message });
  });
  return true;
});

function restore() {
  enqueue(async () => {
    const config = await readConfig();
    let changed = false;
    for (const origin of Object.keys(config.sites)) {
      if (!(await chrome.permissions.contains({ origins: [sitePattern(origin)] }))) {
        delete config.sites[origin];
        changed = true;
      }
    }
    if (changed) await chrome.storage.local.set({ museConfig: config });
    await syncScripts(config);
    await applyToOpenTabs(config);
  }).catch((error) => console.error("[Muse 自动审批]", error));
}

chrome.runtime.onInstalled.addListener(restore);
chrome.runtime.onStartup.addListener(restore);
chrome.permissions.onRemoved.addListener(restore);
chrome.tabs.onActivated.addListener(({ tabId }) => {
  readConfig().then((config) => setBadge(tabId, config));
});
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "complete" || change.url) {
    readConfig().then((config) => setBadge(tabId, config));
  }
});
