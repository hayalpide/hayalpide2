Fero.feature({
  id: "deneme",
  name: "Deneme",
  version: "1.0.0",
  about: "Kısa not tutar",
  color: "yesil",
  css: `.dn { max-width: 720px; margin: 0 auto; padding: 24px; } .dn textarea { width: 100%; min-height: 160px; padding: 14px; border: 1px solid #cbd5e1; border-radius: 14px; font-size: 16px; }`,
  page(root, app) {
    root.className = "dn";
    root.innerHTML = `<h1 style="font-size:20px;font-weight:800;margin-bottom:12px">Deneme</h1><textarea aria-label="Not" placeholder="Notunuz">${app.esc(app.store.get("not", ""))}</textarea>`;
    app.on(root, "input", ev => app.store.set("not", ev.target.value));
  }
});
