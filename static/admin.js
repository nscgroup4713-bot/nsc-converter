const $ = s => document.querySelector(s);
let currentRows = [];

async function check() {
  const r = await fetch("/api/admin/me");
  const d = await r.json();
  $("#login-box").classList.toggle("hidden", d.authenticated);
  $("#dashboard").classList.toggle("hidden", !d.authenticated);
  if (d.authenticated) load();
}

async function load() {
  const q = encodeURIComponent($("#search").value.trim());
  const status = $("#filter-status").value;
  const kind = $("#filter-kind").value;
  const url = `/api/admin/jobs?q=${q}&status=${status}&kind=${kind}`;
  const r = await fetch(url);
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
      <td>${escapeHtml(x.source_name || "—")}</td>
      <td><span class="status ${x.status}">${x.status}</span></td>
      <td>${Number(x.progress || 0)}%</td>
      <td>${x.created_at ? new Date(x.created_at).toLocaleString("fr-FR") : "—"}</td>
    </tr>`).join("") || '<tr><td colspan="5">Aucun traitement enregistré.</td></tr>';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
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
    check();
  } else {
    const d = await r.json().catch(() => ({}));
    $("#login-error").textContent = d.detail || "Connexion refusée";
  }
});

$("#refresh").addEventListener("click", load);
$("#search").addEventListener("input", () => load());
$("#filter-status").addEventListener("change", load);
$("#filter-kind").addEventListener("change", load);
$("#logout").addEventListener("click", async () => {
  await fetch("/api/admin/logout", { method: "POST" });
  check();
});

check();