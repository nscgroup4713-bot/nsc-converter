const $ = s => document.querySelector(s);
let poller = null;
let MAX_UPLOAD_MB = 500;
let previewTimer = null;
let previewSeq = 0;
let chosenFile = null;

$("#year").textContent = new Date().getFullYear();

const STATE_LABELS = {
  queued: "En file d'attente",
  processing: "Traitement en cours",
  completed: "Terminé",
  failed: "Échec",
};

// ---------- Utilitaires ----------
function fmtSize(bytes) {
  if (!bytes) return "";
  const u = ["o", "Ko", "Mo", "Go"];
  let i = 0, n = Number(bytes);
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0).replace(".", ",")} ${u[i]}`;
}
function fmtDuration(sec) {
  if (!sec) return "";
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const pad = x => String(x).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
async function parseJson(resp) {
  try { return await resp.json(); } catch (_) { return { detail: `Erreur ${resp.status}` }; }
}
function store(key, val) { try { localStorage.setItem(key, val); } catch (_) {} }
function recall(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }

// ---------- Configuration ----------
(async () => {
  try {
    const r = await fetch("/api/config");
    if (r.ok) {
      const c = await r.json();
      MAX_UPLOAD_MB = c.max_upload_mb || MAX_UPLOAD_MB;
      $("#max-upload").textContent = MAX_UPLOAD_MB;
    }
  } catch (_) {}
  const q = recall("nsc_quality");
  if (q && [...$("#video-quality").options].some(o => o.value === q)) $("#video-quality").value = q;
})();

// ---------- Onglets (accessibles au clavier) ----------
const tabs = [...document.querySelectorAll(".tab")];
function selectTab(btn, focus) {
  tabs.forEach(t => {
    const on = t === btn;
    t.classList.toggle("active", on);
    t.setAttribute("aria-selected", on);
    t.tabIndex = on ? 0 : -1;
  });
  $("#video-panel").classList.toggle("hidden", btn.dataset.tab !== "video");
  $("#audio-panel").classList.toggle("hidden", btn.dataset.tab !== "audio");
  if (focus) btn.focus();
}
tabs.forEach((b, i) => {
  b.addEventListener("click", () => selectTab(b));
  b.addEventListener("keydown", e => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      selectTab(tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length], true);
    }
  });
});

// ---------- Résultat ----------
function setState(kind) {
  const icon = $("#state-icon"), card = $("#result");
  icon.className = "state" + (kind ? " " + kind : "");
  icon.innerHTML = kind === "done" ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>' : kind === "error" ? '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v8m0 4v.01" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>' : '<i class="spin"></i>';
  card.classList.toggle("is-done", kind === "done");
  card.classList.toggle("is-error", kind === "error");
}
function setProgress(p, label) {
  p = Math.max(0, Math.min(100, Math.round(p)));
  $("#progress-bar").style.width = p + "%";
  $("#progress").setAttribute("aria-valuenow", p);
  $("#progress-value").textContent = p + " %";
  if (label) $("#progress-state").textContent = label;
}
function showResult(title, msg) {
  const card = $("#result");
  card.classList.remove("hidden");
  $("#result-title").textContent = title;
  $("#result-message").textContent = msg;
  $("#download-result").classList.add("hidden");
  $("#again-btn").classList.add("hidden");
  $("#file-info").classList.add("hidden");
  setState(null);
  setProgress(0, STATE_LABELS.queued);
  card.scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function showFailure(title, msg) {
  $("#result").classList.remove("hidden");
  $("#result-title").textContent = title;
  $("#result-message").textContent = msg;
  $("#download-result").classList.add("hidden");
  $("#file-info").classList.add("hidden");
  $("#again-btn").classList.remove("hidden");
  setState("error");
  setProgress(0, STATE_LABELS.failed);
}
$("#again-btn").addEventListener("click", () => {
  $("#result").classList.add("hidden");
  const target = $("#video-panel").classList.contains("hidden") ? $("#video-file") : $("#video-url");
  target.focus?.();
  window.scrollTo({ top: 0, behavior: "smooth" });
});

function monitor(id) {
  if (poller) clearInterval(poller);
  let count = 0, errors = 0;
  poller = setInterval(async () => {
    try {
      const r = await fetch(`/api/jobs/${id}`);
      const j = await parseJson(r);
      if (!r.ok) throw new Error(j.detail || "Suivi impossible");
      errors = 0;
      setProgress(Number(j.progress || 0), STATE_LABELS[j.status] || j.status);
      if (j.status === "completed") {
        clearInterval(poller);
        setState("done");
        $("#result-title").textContent = "Votre fichier est prêt";
        $("#result-message").textContent = "Le traitement est terminé. Le lien reste valable 1 heure.";
        const a = $("#download-result");
        a.href = `/api/jobs/${id}/download`;
        if (j.filename) a.setAttribute("download", j.filename);
        a.classList.remove("hidden");
        $("#again-btn").classList.remove("hidden");
        if (j.filename) {
          $("#file-name").textContent = j.filename;
          $("#file-size").textContent = fmtSize(j.file_size);
          $("#file-info").classList.remove("hidden");
        }
      } else if (j.status === "failed") {
        clearInterval(poller);
        showFailure("Le traitement a échoué", j.error || "Une erreur est survenue.");
      } else if (++count > 450) {
        clearInterval(poller);
        $("#result-message").textContent = "Le traitement prend plus de temps que prévu. Actualisez la page dans quelques instants.";
      } else {
        $("#result-title").textContent = j.status === "queued" ? "En file d'attente" : "Traitement en cours";
        $("#result-message").textContent = j.status === "queued"
          ? "Votre demande démarre dans un instant…" : "Merci de patienter, ne fermez pas cette page.";
      }
    } catch (e) {
      if (++errors >= 4) {
        clearInterval(poller);
        showFailure("Suivi interrompu", "Impossible de suivre le traitement. Vérifiez votre connexion puis réessayez.");
      }
    }
  }, 2000);
}

// ---------- Téléchargement vidéo : aperçu automatique ----------
const urlInput = $("#video-url");
function looksLikeUrl(v) { return /^https?:\/\/\S+\.\S+/i.test(v.trim()); }
function clearPreview() {
  $("#preview").classList.add("hidden");
  $("#preview").classList.remove("loading");
  $("#preview-error").classList.add("hidden");
}
async function loadPreview() {
  const url = urlInput.value.trim();
  if (!looksLikeUrl(url)) { clearPreview(); return; }
  const seq = ++previewSeq;
  $("#preview-error").classList.add("hidden");
  $("#preview").classList.remove("hidden");
  $("#preview").classList.add("loading");
  $("#preview-title").textContent = "Vérification du lien…";
  $("#preview-meta").textContent = "";
  $("#preview-thumb").removeAttribute("src");
  try {
    const r = await fetch("/api/preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    const d = await parseJson(r);
    if (seq !== previewSeq) return;
    if (!r.ok) throw new Error(d.detail || "Lien non reconnu");
    $("#preview").classList.remove("loading");
    $("#preview-title").textContent = d.title;
    $("#preview-meta").textContent = [d.uploader, fmtDuration(d.duration)].filter(Boolean).join(" | ");
    if (d.thumbnail) $("#preview-thumb").src = d.thumbnail;
  } catch (err) {
    if (seq !== previewSeq) return;
    $("#preview").classList.add("hidden");
    $("#preview-error").textContent = err.message;
    $("#preview-error").classList.remove("hidden");
  }
}
urlInput.addEventListener("input", () => {
  clearTimeout(previewTimer);
  previewSeq++;
  clearPreview();
  previewTimer = setTimeout(loadPreview, 700);
});
$("#paste-btn").addEventListener("click", async () => {
  try {
    const t = await navigator.clipboard.readText();
    if (t) { urlInput.value = t.trim(); urlInput.dispatchEvent(new Event("input")); }
  } catch (_) { urlInput.focus(); }
});
$("#video-quality").addEventListener("change", e => store("nsc_quality", e.target.value));

$("#video-form").addEventListener("submit", async e => {
  e.preventDefault();
  const btn = $("#video-submit");
  if (!looksLikeUrl(urlInput.value)) {
    $("#preview-error").textContent = "Collez un lien complet commençant par https://";
    $("#preview-error").classList.remove("hidden");
    urlInput.focus();
    return;
  }
  btn.disabled = true;
  showResult("Téléchargement en préparation", "Vérification du lien…");
  try {
    const r = await fetch("/api/download", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: urlInput.value.trim(), quality: $("#video-quality").value }),
    });
    const d = await parseJson(r);
    if (!r.ok) throw new Error(d.detail || "Demande impossible");
    showResult("En file d'attente", "Votre demande démarre dans un instant…");
    monitor(d.id);
  } catch (err) {
    showFailure("Impossible de démarrer", err.message);
  } finally {
    btn.disabled = false;
  }
});

// ---------- Conversion MP3 : glisser-déposer ----------
const drop = $("#drop"), fileInput = $("#video-file");
const EXT_OK = /\.(mp4|mkv|avi|mov|webm)$/i;
function setFile(file) {
  chosenFile = null;
  drop.classList.remove("has-file");
  $("#drop-title").innerHTML = "<b>Choisissez un fichier</b> ou glissez-le ici";
  if (!file) return;
  if (!EXT_OK.test(file.name)) {
    showFailure("Format non pris en charge", "Formats acceptés : MP4, MKV, AVI, MOV et WEBM.");
    return;
  }
  if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
    showFailure("Fichier trop volumineux", `La taille maximale est de ${MAX_UPLOAD_MB} Mo (votre fichier : ${fmtSize(file.size)}).`);
    return;
  }
  $("#result").classList.add("hidden");
  chosenFile = file;
  drop.classList.add("has-file");
  const b = document.createElement("b");
  b.textContent = file.name;
  $("#drop-title").replaceChildren(b, document.createTextNode(` (${fmtSize(file.size)})`));
}
fileInput.addEventListener("change", () => setFile(fileInput.files[0]));
["dragenter", "dragover"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", e => {
  const f = e.dataTransfer.files[0];
  if (f) { try { const dt = new DataTransfer(); dt.items.add(f); fileInput.files = dt.files; } catch (_) {} setFile(f); }
});

function upload(url, formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", url);
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch (_) {}
      xhr.status >= 200 && xhr.status < 300 ? resolve(data) : reject(new Error(data.detail || `Erreur ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error("Connexion perdue pendant l'envoi."));
    xhr.send(formData);
  });
}

$("#audio-form").addEventListener("submit", async e => {
  e.preventDefault();
  if (!chosenFile) {
    showFailure("Aucun fichier", "Choisissez d'abord une vidéo à convertir.");
    return;
  }
  const btn = $("#audio-submit");
  btn.disabled = true;
  showResult("Envoi du fichier", "Transfert vers le serveur…");
  try {
    const fd = new FormData();
    fd.append("file", chosenFile);
    fd.append("quality", $("#audio-quality").value);
    const d = await upload("/api/convert", fd, f => {
      setProgress(f * 100, "Envoi");
      $("#result-message").textContent = `Transfert vers le serveur… ${Math.round(f * 100)} %`;
    });
    showResult("Conversion en cours", "Votre vidéo est en cours de conversion.");
    monitor(d.id);
  } catch (err) {
    showFailure("Impossible de démarrer", err.message);
  } finally {
    btn.disabled = false;
  }
});
