const $ = s => document.querySelector(s);
let currentRows = [];
let timer = null;
$("#year").textContent = new Date().getFullYear();

const LABELS = { queued: "En file", processing: "En cours", completed: "Terminé", failed: "Échec" };

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

async function check() {
  const r = await fetch("/api/admin/me");
  const d = await r.json();
  $("#login-box").classList.toggle("hidden", d.authenticated);
  $("#dashboard").classList.toggle("hidden", !d.authenticated);
  clearInterval(timer);
  if (d.authenticated) {
    load();
    loadSystem();
    timer = setInterval(() => { if (!document.hidden) load(); }, 10000);
  }
}

async function loadSystem() {
  try {
    const h = await (await fetch("/health")).json();
    const runtimes = (h.js_runtimes || []).join(", ");
    const items = [
      ["yt-dlp", h.yt_dlp || "inconnu", true],
      ["Moteur JavaScript", runtimes || "Aucun (YouTube peut échouer)", !!runtimes],
      ["Cookies YouTube", h.youtube_cookies ? "Configurés" : "Non configurés", true],
      ["Stockage Supabase", h.supabase ? "Connecté" : "Disque local", !!h.supabase],
    ];
    $("#sys").innerHTML = items.map(([k, v, ok]) =>
      `<div class="${ok ? "good" : "warn"}">${escapeHtml(k)}<b>${escapeHtml(v)}</b></div>`).join("");
  } catch (_) {}
}

async function load() {
  const q = encodeURIComponent($("#search").value.trim());
  const status = $("#filter-status").value;
  const kind = $("#filter-kind").value;
  const r = await fetch(`/api/admin/jobs?q=${q}&status=${status}&kind=${kind}`);
  if (r.status === 401) { check(); return; }
  if (!r.ok) return;
  const d = await r.json();
  currentRows = d.jobs || [];
  render();
}

function render() {
  const rows = currentRows;
  $("#total").textContent = rows.length;
  $("#videos").textContent = rows.filter(x => x.kind === "video").length;
  $("#mp3s").textContent = rows.filter(x => x.kind === "mp3").length;
  $("#done").textContent = rows.filter(x => x.status === "completed").length;
  $("#failed").textContent = rows.filter(x => x.status === "failed").length;
  $("#jobs").innerHTML = rows.map(x => `
    <tr>
      <td>${x.kind === "mp3" ? "MP3" : "Vidéo"}</td>
      <td class="wrap">${escapeHtml(x.source_name || "—")}${x.error ? `<span class="err-line">${escapeHtml(x.error)}</span>` : ""}</td>
      <td><span class="status ${escapeHtml(x.status)}">${escapeHtml(LABELS[x.status] || x.status)}</span></td>
      <td>${Number(x.progress || 0)} %</td>
      <td>${x.created_at ? new Date(x.created_at).toLocaleString("fr-FR") : "—"}</td>
    </tr>`).join("") || '<tr><td colspan="5">Aucun traitement enregistré.</td></tr>';
}

$("#login-form").addEventListener("submit", async e => {
  e.preventDefault();
  const r = await fetch("/api/admin/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: $("#password").value }),
  });
  if (r.ok) {
    $("#login-error").textContent = "";
    $("#password").value = "";
    check();
  } else {
    const d = await r.json().catch(() => ({}));
    $("#login-error").textContent = d.detail || "Connexion refusée";
  }
});

let debounce;
$("#refresh").addEventListener("click", load);
$("#search").addEventListener("input", () => { clearTimeout(debounce); debounce = setTimeout(load, 300); });
$("#filter-status").addEventListener("change", load);
$("#filter-kind").addEventListener("change", load);
$("#logout").addEventListener("click", async () => {
  await fetch("/api/admin/logout", { method: "POST" });
  check();
});

check();
