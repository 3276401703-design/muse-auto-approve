(() => {
  "use strict";

  if (globalThis.__museAutoApproveV1) return;
  globalThis.__museAutoApproveV1 = true;

  const APPROVAL_LABELS = new Set([
    "允许一次", "批准一次", "同意一次",
    "allow once", "approve once", "allow one time", "allow one-time"
  ]);
  const BUTTONS = "button, [role='button'], input[type='button'], input[type='submit']";
  const RETRY_MS = 15000;
  const SETTLE_MS = 1800;
  const attempts = new WeakMap();
  const fingerprints = new Map();
  let enabled = false;
  let delayMs = 700;
  let pendingScan = null;
  let observer = null;
  let heartbeat = null;
  let lastClick = 0;
  let lastError = "";

  function normalize(value) {
    return String(value || "")
      .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function labelOf(button) {
    if (button instanceof HTMLInputElement) return normalize(button.value);
    const text = normalize(button.textContent);
    if (APPROVAL_LABELS.has(text)) return text;
    // A screen-reader label may include the dropdown arrow's description.
    const accessible = normalize(button.getAttribute("aria-label"));
    return APPROVAL_LABELS.has(accessible) ? accessible : text;
  }

  function usable(button) {
    if (!button.isConnected || button.disabled ||
        button.getAttribute("aria-disabled") === "true") return false;
    if (button.closest(
      "[hidden], [inert], [aria-hidden='true'], pre, code, " +
      "[contenteditable='true'], [role='textbox']"
    )) return false;
    if (button.closest("fieldset:disabled")) return false;
    const style = getComputedStyle(button);
    if (style.display === "none" || style.visibility !== "visible" ||
        Number(style.opacity) === 0 || style.pointerEvents === "none") return false;
    const rect = button.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function fingerprintOf(button) {
    let container = button.parentElement;
    for (let depth = 0; container && depth < 7; depth += 1) {
      const controls = container.querySelectorAll(BUTTONS);
      const hasDecline = [...controls].some((control) =>
        /^(拒绝|取消|deny|decline|reject|cancel)$/.test(labelOf(control))
      );
      if (hasDecline) {
        return normalize(container.textContent)
          .replace(/总是允许此站点|始终允许此站点|always allow this site/g, "")
          .replace(/允许一次|批准一次|同意一次|allow once|approve once|allow one time/g, "")
          .replace(/拒绝|取消|deny|decline|reject|cancel/g, "")
          .replace(/\s+/g, " ").trim().slice(0, 1500);
      }
      container = container.parentElement;
    }
    return "";
  }

  function cancelScan() {
    clearTimeout(pendingScan?.timer);
    pendingScan = null;
  }

  async function schedule(minimumWait = 0) {
    if (!enabled || pendingScan) return;
    const wait = Math.max(delayMs, minimumWait);
    const job = {};
    pendingScan = job;

    function run() {
      if (pendingScan !== job) return;
      pendingScan = null;
      scan();
    }

    if (document.hidden) {
      try {
        const response = await chrome.runtime.sendMessage({
          type: "MUSE_WAIT_TO_SCAN", delayMs: wait
        });
        if (response?.ok) {
          run();
          return;
        }
      } catch {
        // Fall back to a page timer if the extension worker is unavailable.
      }
    }

    if (pendingScan === job) job.timer = setTimeout(run, wait);
  }

  function scan() {
    if (!enabled) return;
    const now = Date.now();
    const remainingSettleTime = SETTLE_MS - (now - lastClick);
    if (remainingSettleTime > 0) {
      schedule(remainingSettleTime);
      return;
    }
    for (const [key, time] of fingerprints) {
      if (now - time >= RETRY_MS) fingerprints.delete(key);
    }

    for (const button of document.querySelectorAll(BUTTONS)) {
      const label = labelOf(button);
      if (!APPROVAL_LABELS.has(label) || !usable(button)) continue;
      const fingerprint = fingerprintOf(button);
      const prior = attempts.get(button);
      if (prior && prior.fingerprint === fingerprint &&
          now - prior.time < RETRY_MS) continue;
      if (fingerprint && fingerprints.has(fingerprint)) continue;

      attempts.set(button, { fingerprint, time: now });
      if (fingerprint) fingerprints.set(fingerprint, now);
      lastClick = now;
      try {
        button.click();
        lastError = "";
        const eventId = globalThis.crypto.randomUUID();
        chrome.runtime.sendMessage({
          type: "MUSE_CLICKED", eventId, label
        }).catch(() => {});
        console.debug("[Muse 自动审批] 已点击", label);
      } catch (error) {
        lastError = error.message;
      }
      schedule(SETTLE_MS);
      break;
    }
  }

  function applyConfig(config) {
    enabled = Boolean(config?.sites?.[location.origin]);
    delayMs = Math.min(5000, Math.max(450, Number(config?.delayMs) || 700));
    if (!enabled) {
      observer?.disconnect();
      observer = null;
      cancelScan();
      clearInterval(heartbeat);
      heartbeat = null;
      return;
    }
    if (!observer) {
      observer = new MutationObserver(() => schedule());
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["disabled", "aria-disabled", "hidden", "aria-hidden", "class", "style"]
      });
    }
    if (!heartbeat) heartbeat = setInterval(() => schedule(), 2000);
    schedule();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.museConfig) {
      applyConfig(changes.museConfig.newValue);
    }
  });
  chrome.runtime.onMessage.addListener((message, _sender, respond) => {
    if (message?.type !== "MUSE_STATUS") return false;
    respond({ enabled, lastClick, lastError });
    return false;
  });
  function reschedule() {
    cancelScan();
    schedule();
  }

  document.addEventListener("visibilitychange", reschedule);
  document.addEventListener("resume", reschedule);
  chrome.storage.local.get("museConfig")
    .then(({ museConfig }) => applyConfig(museConfig))
    .catch((error) => { lastError = error.message; });
})();
