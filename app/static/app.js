const $ = s => document.querySelector(s);
let poller = null;
let MAX_UPLOAD_MB = 500;

$("#year").textContent = new Date().getFullYear();

(async () => {
  try {
    const r = await fetch("/api/config");
    if (r.ok) {
      const c = await r.json();
      MAX_UPLOAD_MB = c.max_upload_mb || MAX_UPLOAD_MB;
      $("#max-upload").textContent = MAX_UPLOAD_MB;
    }
  } catch (_) {}
})();

document.querySelectorAll(".tab").forEach(b => b.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach(x => x.classList.toggle("active", x === b));
  $("#video-panel").classList.toggle("hidden", b.dataset.tab !== "video");
  $("#audio-panel").classList.toggle("hidden", b.dataset.tab !== "audio");
}));

function showResult(title, msg) {
  $("#result").classList.remove("hidden");
  $("#result-title").textContent = title;
  $("#result-message").textContent = msg;
  $("#download-result").classList.add("hidden");
  $("#spinner").className = "spinner";
  $("#progress-bar").style.width = "0%";
  $("#progress-value").textContent = "0%";
  $("#progress-state").textContent = "EN ATTENTE";
}

async function parseJson(resp) {
  try { return await resp.json(); } catch (_) { return { detail: `Erreur HTTP ${resp.status}` }; }
}

function monitor(id) {
  if (poller) clearInterval(poller);
  let count = 0;
  poller = setInterval(async () => {
    try {
      const r = await fetch(`/api/jobs/${id}`);
      const j = await parseJson(r);
      const p = Number(j.progress || 0);
      $("#progress-bar").style.width = p + "%";
      $("#progress-value").textContent = p + "%";
      $("#progress-state").textContent = (j.status || "").toUpperCase();
      if (j.status === "completed") {
        clearInterval(poller);
        $("#spinner").className = "spinner done";
        $("#result-title").textContent = "Votre fichier est prêt";
        $("#result-message").textContent = "Le traitement est terminé.";
        const a = $("#download-result");
        a.href = j.download_url || `/api/jobs/${id}/download`;
        a.classList.remove("hidden");
      } else if (j.status === "failed") {
        clearInterval(poller);
        $("#spinner").className = "spinner error";
        $("#result-title").textContent = "Le traitement a échoué";
        $("#result-message").textContent = j.error || "Une erreur est survenue.";
      } else if (++count > 300) {
        clearInterval(poller);
        $("#result-message").textContent = "Le traitement prend plus de temps que prévu. Actualisez la page dans quelques instants.";
      }
    } catch (e) {
      clearInterval(poller);
      $("#result-message").textContent = "Impossible de suivre le traitement.";
    }
  }, 2000);
}

$("#video-form").addEventListener("submit", async e => {
  e.preventDefault();
  const btn = e.submitter;
  btn.disabled = true;
  showResult("Téléchargement en préparation", "Vérification du lien…");
  try {
    const r = await fetch("/api/download", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: $("#video-url").value, quality: $("#video-quality").value }),
    });
    const d = await parseJson(r);
    if (!r.ok) throw new Error(d.detail || "Demande impossible");
    showResult("Téléchargement en cours", "Votre demande a été ajoutée à la file.");
    monitor(d.id);
  } catch (err) {
    $("#result-title").textContent = "Impossible de démarrer";
    $("#result-message").textContent = err.message;
    $("#spinner").className = "spinner error";
  } finally {
    btn.disabled = false;
  }
});

$("#audio-form").addEventListener("submit", async e => {
  e.preventDefault();
  const btn = e.submitter;
  const file = $("#video-file").files[0];
  if (!file) return;
  if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
    showResult("Fichier trop volumineux", `La taille maximale est de ${MAX_UPLOAD_MB} Mo.`);
    $("#spinner").className = "spinner error";
    return;
  }
  btn.disabled = true;
  showResult("Envoi du fichier", "Transfert vers le serveur…");
  try {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("quality", $("#audio-quality").value);
    const r = await fetch("/api/convert", { method: "POST", body: fd });
    const d = await parseJson(r);
    if (!r.ok) throw new Error(d.detail || "Envoi impossible");
    showResult("Conversion en cours", "Votre vidéo est en cours de conversion.");
    monitor(d.id);
  } catch (err) {
    $("#result-title").textContent = "Impossible de démarrer";
    $("#result-message").textContent = err.message;
    $("#spinner").className = "spinner error";
  } finally {
    btn.disabled = false;
  }
});