const DEFAULTS = { backendUrl: "http://localhost:8787", showTrace: false };
const $ = (id) => document.getElementById(id);

async function loadSettings() {
  const r = await chrome.storage.local.get("kupol_settings");
  const s = { ...DEFAULTS, ...(r.kupol_settings || {}) };
  $("trace").checked = !!s.showTrace;
  $("backend").value = (s.backendUrl || DEFAULTS.backendUrl).trim();
}
async function saveSettings() {
  await chrome.storage.local.set({
    kupol_settings: { showTrace: $("trace").checked, backendUrl: $("backend").value.trim() || DEFAULTS.backendUrl },
  });
}

$("trace").addEventListener("change", saveSettings);
$("backend").addEventListener("change", saveSettings);

loadSettings();
