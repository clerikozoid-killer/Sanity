const DEFAULTS = { backendUrl: "http://localhost:8787", apiToken: "", debugToken: "", showTrace: false };
const $ = (id) => document.getElementById(id);

async function loadSettings() {
  const r = await chrome.storage.local.get("kupol_settings");
  const s = { ...DEFAULTS, ...(r.kupol_settings || {}) };
  $("trace").checked = !!s.showTrace;
  $("backend").value = (s.backendUrl || DEFAULTS.backendUrl).trim();
  $("apiToken").value = (s.apiToken || "").trim();
  $("debugToken").value = (s.debugToken || "").trim();
}
async function saveSettings() {
  await chrome.storage.local.set({
    kupol_settings: {
      showTrace: $("trace").checked,
      backendUrl: $("backend").value.trim() || DEFAULTS.backendUrl,
      apiToken: $("apiToken").value.trim(),
      debugToken: $("debugToken").value.trim(),
    },
  });
}

$("trace").addEventListener("change", saveSettings);
$("backend").addEventListener("change", saveSettings);
$("apiToken").addEventListener("change", saveSettings);
$("debugToken").addEventListener("change", saveSettings);

loadSettings();
