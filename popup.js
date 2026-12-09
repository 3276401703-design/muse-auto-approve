const byId = (id) => document.getElementById(id);
let origin = "";
let pattern = "";
let enabled = false;
let busy = false;

async function render() {
  const { museConfig = { sites: {} }, museStats = { total: 0, sites: {}, recent: [] } } =
    await chrome.storage.local.get(["museConfig", "museStats"]);
  enabled = Boolean(museConfig.sites?.[origin]);
  byId("toggle").textContent = enabled ? "关闭自动审批" : "在此网站开启";
  byId("toggle").classList.toggle("enabled", enabled);
  byId("toggle").disabled = busy || !origin;
  byId("dot").classList.toggle("enabled", enabled);
  byId("status").textContent = enabled ? "正在等待审批卡" : "尚未开启";
  byId("site-count").textContent = (museStats.sites?.[origin] || 0).toLocaleString();
  byId("total-count").textContent = (museStats.total || 0).toLocaleString();

  const records = (museStats.recent || []).filter((record) => record.origin === origin).slice(0, 5);
  byId("empty").hidden = records.length > 0;
  byId("records").replaceChildren();
  for (const record of records) {
    const row = document.createElement("li");
    const label = document.createElement("span");
    label.textContent = `已点击「${record.label}」`;
    const time = document.createElement("time");
    time.dateTime = new Date(record.time).toISOString();
    time.textContent = new Date(record.time).toLocaleTimeString("zh-CN", { hour12: false });
    row.append(label, time);
    byId("records").append(row);
  }
}

byId("toggle").addEventListener("click", async () => {
  if (busy || !origin) return;
  busy = true;
  byId("toggle").disabled = true;
  byId("message").textContent = "";
  const nextEnabled = !enabled;
  try {
    if (nextEnabled) {
      // Request in the click handler so Chrome retains the user gesture.
      const granted = await chrome.permissions.request({ origins: [pattern] });
      if (!granted) {
        byId("message").textContent = "网站访问权限尚未授予，开关保持关闭。";
        return;
      }
    }
    const result = await chrome.runtime.sendMessage({
      type: "MUSE_SET_SITE", origin, enabled: nextEnabled
    });
    if (!result?.ok) throw new Error(result?.error || "保存失败，请重试。");
  } catch (error) {
    byId("message").textContent = error.message;
  } finally {
    busy = false;
    await render();
  }
});

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    const url = new URL(tab?.url);
    if (!["https:", "http:"].includes(url.protocol)) throw new Error("网页类型不匹配");
    origin = url.origin;
    pattern = `${url.protocol}//${url.hostname}/*`;
    byId("origin").textContent = url.host;
  } catch {
    byId("origin").textContent = "请先打开 Muse 网页";
  }
  await render();
}

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === "local") render().catch(console.error);
});
init().catch((error) => { byId("message").textContent = error.message; });
