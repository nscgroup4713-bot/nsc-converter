const $ = s => document.querySelector(s);
let MAX_UPLOAD_MB = 500;
let YOUTUBE_ENABLED = false;
const MAX_FILES = 10;
let previewTimer = null, previewSeq = 0, lastPreviewTitle = "";
let chosenFiles = [];
const active = new Set();   // traitements en cours de suivi
let poller = null;

$("#year").textContent = new Date().getFullYear();

const STATE_LABELS = { queued: "En file d'attente", processing: "Traitement en cours", completed: "Terminé", failed: "Échec" };
const ICON_CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ICON_ALERT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v8m0 4v.01" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round"/></svg>';
const ICON_CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';
const ICON_FILM = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7Z" fill="currentColor"/></svg>';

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
function store(k, v) { try { localStorage.setItem(k, v); } catch (_) {} }
function recall(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }

// ---------- Configuration ----------
(async () => {
  try {
    const r = await fetch("/api/config");
    if (r.ok) {
      const c = await r.json();
      MAX_UPLOAD_MB = c.max_upload_mb || MAX_UPLOAD_MB;
      YOUTUBE_ENABLED = !!c.youtube_enabled;
      $("#max-upload").textContent = MAX_UPLOAD_MB;
    }
  } catch (_) {}
  const q = recall("nsc_audio_quality");
  if (q && [...$("#audio-quality").options].some(o => o.value === q)) $("#audio-quality").value = q;
  const v = recall("nsc_link_quality");
  if (v && [...$("#video-quality").options].some(o => o.value === v)) $("#video-quality").value = v;
})();

// ---------- Onglets accessibles au clavier ----------
const tabs = [...document.querySelectorAll(".tab")];
function selectTab(btn, focus) {
  tabs.forEach(t => {
    const on = t === btn;
    t.classList.toggle("active", on);
    t.setAttribute("aria-selected", on);
    t.tabIndex = on ? 0 : -1;
  });
  $("#file-panel").classList.toggle("hidden", btn.dataset.tab !== "file");
  $("#link-panel").classList.toggle("hidden", btn.dataset.tab !== "link");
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

// ---------- Liste des traitements ----------
function addJob(title, message) {
  $("#jobs-section").classList.remove("hidden");
  const li = document.createElement("li");
  li.className = "job";
  li.innerHTML = `
    <div class="job-top">
      <span class="state"><i class="spin"></i></span>
      <div class="job-txt"><b class="job-title"></b><p class="job-msg"></p></div>
      <div class="job-actions"><a class="primary sm hidden" download>Télécharger</a></div>
    </div>
    <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span></span></div>
    <div class="progress-meta"><span class="pv">0 %</span><span class="ps"></span></div>`;
  $("#jobs-list").prepend(li);
  const q = sel => li.querySelector(sel);
  const ctrl = {
    li, serverId: null, finished: false, errors: 0, ticks: 0,
    title(t) { q(".job-title").textContent = t; },
    message(m) { q(".job-msg").textContent = m; },
    progress(p, label) {
      p = Math.max(0, Math.min(100, Math.round(p)));
      q(".progress span").style.width = p + "%";
      q(".progress").setAttribute("aria-valuenow", p);
      q(".pv").textContent = p + " %";
      if (label) q(".ps").textContent = label;
    },
    done(id, j) {
      this.finished = true; active.delete(this);
      li.classList.add("is-done");
      q(".state").className = "state done"; q(".state").innerHTML = ICON_CHECK;
      this.progress(100, STATE_LABELS.completed);
      const name = j.filename || "";
      if (name) this.title(name);
      this.message([fmtSize(j.file_size), "Prêt à être téléchargé"].filter(Boolean).join(" | "));
      const a = q(".job-actions a");
      a.href = `/api/jobs/${id}/download`;
      if (name) a.setAttribute("download", name);
      a.classList.remove("hidden");
    },
    doneClient(name, size, href) {
      this.finished = true; active.delete(this);
      li.classList.add("is-done");
      q(".state").className = "state done"; q(".state").innerHTML = ICON_CHECK;
      this.progress(100, STATE_LABELS.completed);
      if (name) this.title(name);
      this.message([fmtSize(size), "Téléchargé depuis votre navigateur"].filter(Boolean).join(" | "));
      const a = q(".job-actions a");
      a.href = href;
      if (name) a.setAttribute("download", name);
      a.classList.remove("hidden");
    },
    fail(msg) {
      this.finished = true; active.delete(this);
      li.classList.add("is-error");
      q(".state").className = "state error"; q(".state").innerHTML = ICON_ALERT;
      this.message(msg || "Une erreur est survenue");
      this.progress(0, STATE_LABELS.failed);
    },
  };
  ctrl.title(title); ctrl.message(message); ctrl.progress(0, "");
  return ctrl;
}
$("#clear-jobs").addEventListener("click", () => {
  document.querySelectorAll("#jobs-list .job.is-done, #jobs-list .job.is-error").forEach(el => el.remove());
  if (!$("#jobs-list").children.length) $("#jobs-section").classList.add("hidden");
});

function track(ctrl, serverId) {
  ctrl.serverId = serverId;
  active.add(ctrl);
  if (!poller) poller = setInterval(pollAll, 2000);
}
async function pollOne(c) {
  try {
    const r = await fetch(`/api/jobs/${c.serverId}`);
    const j = await parseJson(r);
    if (!r.ok) throw new Error(j.detail || "Suivi impossible");
    c.errors = 0;
    if (j.status === "completed") { c.done(c.serverId, j); return; }
    if (j.status === "failed") { c.fail(j.error); return; }
    c.progress(Number(j.progress || 0), STATE_LABELS[j.status] || j.status);
    c.message(j.status === "queued" ? "En attente de traitement…" : "Traitement en cours, ne fermez pas cette page");
    if (++c.ticks > 900) c.fail("Le traitement prend trop de temps, réessayez avec un fichier plus court");
  } catch (_) {
    if (++c.errors >= 4) c.fail("Suivi interrompu, vérifiez votre connexion puis réessayez");
  }
}
async function pollAll() {
  await Promise.all([...active].map(pollOne));
  if (!active.size) { clearInterval(poller); poller = null; }
}

// ---------- Depuis un fichier ----------
const drop = $("#drop"), fileInput = $("#video-file");
const EXT_OK = /\.(mp4|mkv|avi|mov|webm)$/i;

function showFileError(msg) {
  const el = $("#file-error");
  el.textContent = msg || "";
  el.classList.toggle("hidden", !msg);
}
function renderFiles() {
  const list = $("#file-list");
  list.innerHTML = "";
  chosenFiles.forEach((f, i) => {
    const li = document.createElement("li");
    li.className = "file-item";
    li.innerHTML = `<span class="fi-ico">${ICON_FILM}</span><div class="fi-txt"><span class="fi-name"></span><span class="fi-size"></span></div><button type="button" class="icon-btn" aria-label="Retirer ce fichier">${ICON_CLOSE}</button>`;
    li.querySelector(".fi-name").textContent = f.name;
    li.querySelector(".fi-size").textContent = fmtSize(f.size);
    li.querySelector("button").addEventListener("click", () => { chosenFiles.splice(i, 1); renderFiles(); });
    list.appendChild(li);
  });
  list.classList.toggle("hidden", !chosenFiles.length);
  drop.classList.toggle("has-file", chosenFiles.length > 0);
  $("#trim").classList.toggle("hidden", chosenFiles.length !== 1);
  const n = chosenFiles.length;
  $("#audio-submit").textContent = n > 1 ? `Convertir ${n} fichiers en MP3` : "Convertir en MP3";
}
function addFiles(fileList) {
  const problems = [];
  for (const f of fileList) {
    if (chosenFiles.length >= MAX_FILES) { problems.push(`Maximum ${MAX_FILES} fichiers à la fois`); break; }
    if (!EXT_OK.test(f.name)) { problems.push(`${f.name} : format non pris en charge`); continue; }
    if (f.size > MAX_UPLOAD_MB * 1024 * 1024) { problems.push(`${f.name} : dépasse ${MAX_UPLOAD_MB} Mo (${fmtSize(f.size)})`); continue; }
    if (chosenFiles.some(c => c.name === f.name && c.size === f.size)) continue;
    chosenFiles.push(f);
  }
  showFileError(problems.join(" | "));
  renderFiles();
}
fileInput.addEventListener("change", () => { addFiles(fileInput.files); fileInput.value = ""; });
["dragenter", "dragover"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", e => addFiles(e.dataTransfer.files));
$("#audio-quality").addEventListener("change", e => store("nsc_audio_quality", e.target.value));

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
    xhr.onerror = () => reject(new Error("Connexion perdue pendant l'envoi"));
    xhr.send(formData);
  });
}

$("#audio-form").addEventListener("submit", async e => {
  e.preventDefault();
  if (!chosenFiles.length) { showFileError("Choisissez d'abord au moins une vidéo à convertir"); return; }
  showFileError("");
  const btn = $("#audio-submit");
  const files = [...chosenFiles];
  const quality = $("#audio-quality").value;
  const start = files.length === 1 ? $("#trim-start").value.trim() : "";
  const end = files.length === 1 ? $("#trim-end").value.trim() : "";
  btn.disabled = true;
  chosenFiles = []; renderFiles();
  $("#jobs-section").scrollIntoView({ behavior: "smooth", block: "nearest" });
  for (const f of files) {
    const ctrl = addJob(f.name, "Envoi du fichier…");
    try {
      const fd = new FormData();
      fd.append("file", f); fd.append("quality", quality);
      fd.append("start", start); fd.append("end", end);
      const d = await upload("/api/convert", fd, p => {
        ctrl.progress(p * 100, "Envoi");
        ctrl.message(`Envoi vers le serveur… ${Math.round(p * 100)} %`);
      });
      ctrl.progress(0, STATE_LABELS.queued);
      ctrl.message("En attente de conversion…");
      track(ctrl, d.id);
    } catch (err) {
      ctrl.fail(err.message);
    }
  }
  btn.disabled = false;
});

// ---------- Téléchargement par le navigateur (liens directs) ----------
const CLIENT_FETCH_MAX = 200 * 1024 * 1024;
const blobUrls = [];

// ---------- Application Android : enregistrement des fichiers créés dans le navigateur ----------
// Dans l'application, window.NSCAndroid existe : le site lui envoie le fichier par morceaux
const NATIVE = !!(window.NSCAndroid && typeof window.NSCAndroid.postMessage === "function");
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result).split(",")[1] || "");
    fr.onerror = () => reject(fr.error);
    fr.readAsDataURL(blob);
  });
}
async function nativeSave(blob, name) {
  const id = Math.random().toString(36).slice(2);
  const send = o => window.NSCAndroid.postMessage(JSON.stringify(o));
  const STEP = 768 * 1024;   // multiple de 3 : chaque morceau est un base64 complet
  send({ t: "begin", id, name, mime: blob.type || "application/octet-stream" });
  try {
    for (let o = 0; o < blob.size; o += STEP) {
      send({ t: "chunk", id, d: await blobToBase64(blob.slice(o, o + STEP)) });
    }
    send({ t: "end", id });
  } catch (e) {
    send({ t: "abort", id });
    throw e;
  }
}
// Bouton « Télécharger » d'un fichier en mémoire : on l'enregistre via l'application
document.addEventListener("click", async e => {
  const a = NATIVE && e.target.closest ? e.target.closest('a[href^="blob:"]') : null;
  if (!a) return;
  e.preventDefault();
  try {
    const blob = await (await fetch(a.href)).blob();
    await nativeSave(blob, a.getAttribute("download") || "fichier");
  } catch (_) {}
});

function startFrameDownload(url) {
  // Le site d'origine envoie le fichier en pièce jointe : un cadre caché le télécharge sans quitter la page
  const f = document.createElement("iframe");
  f.style.display = "none";
  f.src = url;
  document.body.appendChild(f);
  setTimeout(() => f.remove(), 60000);
}

async function fetchDownload(ctrl, d) {
  const resp = await fetch(d.url, { mode: "cors", credentials: "omit", referrerPolicy: "no-referrer" });
  if (!resp.ok || !resp.body) throw new Error("refus du site d'origine");
  const total = d.size || Number(resp.headers.get("content-length")) || 0;
  const reader = resp.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.length;
    if (got > CLIENT_FETCH_MAX) { reader.cancel(); throw new Error("fichier trop volumineux pour le navigateur"); }
    chunks.push(value);
    if (total) {
      ctrl.progress((got / total) * 100, "Téléchargement");
      ctrl.message(`Téléchargement depuis votre navigateur… ${fmtSize(got)} sur ${fmtSize(total)}`);
    } else {
      ctrl.message(`Téléchargement depuis votre navigateur… ${fmtSize(got)}`);
    }
  }
  const blob = new Blob(chunks, { type: resp.headers.get("content-type") || "application/octet-stream" });
  const href = URL.createObjectURL(blob);
  blobUrls.push(href);
  if (NATIVE) {
    await nativeSave(blob, d.filename || "fichier");
  } else {
    const a = document.createElement("a");
    a.href = href; a.download = d.filename || "fichier";
    document.body.appendChild(a); a.click(); a.remove();
  }
  ctrl.doneClient(d.filename, got, href);
}

// Retourne true si le navigateur a pris en charge le téléchargement, false pour basculer sur le serveur
async function clientDownload(ctrl, d) {
  ctrl.message("Téléchargement directement depuis votre navigateur…");
  try {
    if (d.method === "fetch") {
      await fetchDownload(ctrl, d);
    } else {
      startFrameDownload(d.url);
      ctrl.doneClient(d.filename, d.size, d.url);
    }
    return true;
  } catch (_) {
    ctrl.progress(0, "");
    ctrl.message("Le téléchargement direct a échoué, le serveur prend le relais…");
    return false;
  }
}

async function postDownload(body) {
  const r = await fetch("/api/download", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const d = await parseJson(r);
  if (!r.ok) throw new Error(d.detail || "Demande impossible");
  return d;
}

// ---------- Depuis un lien ----------
const urlInput = $("#video-url");
function looksLikeUrl(v) { return /^https?:\/\/\S+\.\S+/i.test(v.trim()); }
function isYoutube(v) {
  try {
    const h = new URL(v.trim()).hostname.toLowerCase();
    return ["youtube.com", "youtu.be", "youtube-nocookie.com"].some(d => h === d || h.endsWith("." + d));
  } catch (_) { return false; }
}
function youtubeBlocked(v) { return !YOUTUBE_ENABLED && isYoutube(v); }
$("#goto-file").addEventListener("click", () => selectTab(tabs.find(t => t.dataset.tab === "file"), true));
function clearPreview() {
  $("#yt-notice").classList.add("hidden");
  $("#preview").classList.add("hidden");
  $("#preview").classList.remove("loading");
  $("#preview-error").classList.add("hidden");
  $("#quality-hint").classList.add("hidden");
  lastPreviewTitle = "";
}
async function loadPreview() {
  const url = urlInput.value.trim();
  if (!looksLikeUrl(url)) { clearPreview(); return; }
  if (youtubeBlocked(url)) { $("#yt-notice").classList.remove("hidden"); return; }
  const seq = ++previewSeq;
  $("#preview-error").classList.add("hidden");
  $("#preview").classList.remove("hidden");
  $("#preview").classList.add("loading");
  $(".thumb").classList.remove("has-img");
  $("#preview-title").textContent = "Vérification du lien…";
  $("#preview-meta").textContent = "";
  try {
    const r = await fetch("/api/preview", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    const d = await parseJson(r);
    if (seq !== previewSeq) return;
    if (!r.ok) throw new Error(d.detail || "Lien non reconnu");
    $("#preview").classList.remove("loading");
    lastPreviewTitle = d.title;
    $("#preview-title").textContent = d.title;
    const kind = d.kind === "direct" ? "Lien direct" : "";
    $("#preview-meta").textContent = [kind, d.uploader, fmtDuration(d.duration), fmtSize(d.size)].filter(Boolean).join(" | ");
    $("#quality-hint").classList.toggle("hidden", d.kind !== "direct");
    if (d.thumbnail) { $("#preview-thumb").src = d.thumbnail; $(".thumb").classList.add("has-img"); }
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
$("#video-quality").addEventListener("change", e => store("nsc_link_quality", e.target.value));

$("#video-form").addEventListener("submit", async e => {
  e.preventDefault();
  const btn = $("#video-submit");
  const url = urlInput.value.trim();
  if (!looksLikeUrl(url)) {
    $("#preview-error").textContent = "Collez un lien complet commençant par https://";
    $("#preview-error").classList.remove("hidden");
    urlInput.focus();
    return;
  }
  if (youtubeBlocked(url)) {
    $("#yt-notice").classList.remove("hidden");
    $("#yt-notice").scrollIntoView({ behavior: "smooth", block: "nearest" });
    return;
  }
  btn.disabled = true;
  let host = url;
  try { host = new URL(url).hostname; } catch (_) {}
  const ctrl = addJob(lastPreviewTitle || host, "Vérification du lien…");
  $("#jobs-section").scrollIntoView({ behavior: "smooth", block: "nearest" });
  try {
    const body = { url, quality: $("#video-quality").value };
    let d = await postDownload(body);
    if (d.mode === "client") {
      urlInput.value = ""; clearPreview();
      if (await clientDownload(ctrl, d)) return;
      d = await postDownload({ ...body, server: true });
      ctrl.progress(0, STATE_LABELS.queued);
      ctrl.message("En attente de traitement…");
      track(ctrl, d.id);
      return;
    }
    ctrl.progress(0, STATE_LABELS.queued);
    ctrl.message("En attente de traitement…");
    track(ctrl, d.id);
    urlInput.value = ""; clearPreview();
  } catch (err) {
    ctrl.fail(err.message);
  } finally {
    btn.disabled = false;
  }
});
