/* =====================================================================
   KITCHEN TOOLS
   1. Scan a packet: barcode photo → Open Food Facts → allergy + diet check
   2. What can I cook? photo → Claude names the ingredients → recipe ideas
      (only shown when the server has an AI key)
   3. Internet on/off notices
   ===================================================================== */

/* ---------- barcode reading (BarcodeDetector when the phone has it, else ZXing) ---------- */
let zxingP = null;
function loadZXing(){
  if(window.ZXing) return Promise.resolve();
  return zxingP || (zxingP = new Promise((resolve, reject)=>{
    const s = document.createElement("script");
    s.src = "vendor/zxing.min.js?v=0.21.3";
    s.onload = resolve;
    s.onerror = ()=>{ zxingP = null; s.remove(); reject(new Error("zxing_load")); };
    document.head.appendChild(s);
  }));
}
function loadImage(src){
  return new Promise((resolve, reject)=>{ const img = new Image(); img.onload = ()=>resolve(img); img.onerror = reject; img.src = src; });
}
function drawScaled(img, max, rot=0){
  const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.max(1, Math.round(img.naturalWidth*k)), h = Math.max(1, Math.round(img.naturalHeight*k));
  const c = document.createElement("canvas");
  c.width = rot ? h : w; c.height = rot ? w : h;
  const g = c.getContext("2d");
  if(rot){ g.translate(h, 0); g.rotate(Math.PI/2); }
  g.drawImage(img, 0, 0, w, h);
  return c;
}
const validCode = s => /^\d{8,14}$/.test(s);
async function decodeBarcode(dataUrl){
  const img = await loadImage(dataUrl);
  if("BarcodeDetector" in window){
    try{
      const supported = await BarcodeDetector.getSupportedFormats();
      const want = ["ean_13","ean_8","upc_a","upc_e"].filter(f=>supported.includes(f));
      if(want.length){
        const found = await new BarcodeDetector({formats:want}).detect(img);
        const hit = found.map(b=>b.rawValue).find(validCode);
        if(hit) return hit;
      }
    }catch(e){}
  }
  await loadZXing();
  const Z = window.ZXing;
  const hints = new Map();
  hints.set(Z.DecodeHintType.POSSIBLE_FORMATS, [Z.BarcodeFormat.EAN_13, Z.BarcodeFormat.EAN_8, Z.BarcodeFormat.UPC_A, Z.BarcodeFormat.UPC_E]);
  hints.set(Z.DecodeHintType.TRY_HARDER, true);
  const reader = new Z.MultiFormatReader(); reader.setHints(hints);
  for(const max of [1000, 1400, 700]){
    for(const rot of [0, 1]){
      try{
        const bmp = new Z.BinaryBitmap(new Z.HybridBinarizer(new Z.HTMLCanvasElementLuminanceSource(drawScaled(img, max, rot))));
        const txt = reader.decode(bmp).getText();
        if(validCode(txt)) return txt;
      }catch(e){ /* not found at this size, try the next */ }
    }
  }
  return null;
}

/* ---------- product lookup (server when connected, else Open Food Facts directly) ---------- */
const OFF_FIELDS = "product_name,product_name_en,product_name_hi,brands,quantity,allergens_tags,traces_tags,ingredients_analysis_tags,nutriscore_grade,nutriments";
const PROD_CACHE = "cv_products";
async function fetchProduct(code){
  const cache = store.get(PROD_CACHE, {});
  if(API.online){
    try{ const r = await api("/product/"+code, {timeout:15000}); cacheProduct(code, r.product); return r.product; }
    catch(e){ if(e.status===404) return null; /* server can't reach it: try directly below */ }
  }
  try{
    const res = await fetch(`https://world.openfoodfacts.org/api/v2/product/${code}.json?fields=${OFF_FIELDS}&app_name=CookMateAI`, {signal: AbortSignal.timeout(12000)});
    const j = await res.json().catch(()=>null);
    if(res.status===404 || (j && j.status===0)) return null;
    if(!res.ok || !j || !j.product) throw new Error("off_"+res.status);
    cacheProduct(code, j.product);
    return j.product;
  }catch(e){
    if(cache[code]) return cache[code].p;   // scanned before: works offline too
    throw e;
  }
}
function cacheProduct(code, p){
  const c = store.get(PROD_CACHE, {});
  c[code] = {p, ts:Date.now()};
  const keys = Object.keys(c).sort((a,b)=>c[b].ts-c[a].ts);
  keys.slice(40).forEach(k=>delete c[k]);   // keep the last 40 scans
  store.set(PROD_CACHE, c);
}

// Open Food Facts allergen tags → CookMate allergy keys
const OFF_ALLERGENS = {"en:milk":"dairy","en:nuts":"nuts","en:peanuts":"peanut","en:gluten":"gluten","en:eggs":"egg","en:soybeans":"soy","en:sesame-seeds":"sesame","en:fish":"fish","en:mustard":"mustard"};
function checkProduct(p){
  const mine = prefs().allergies || [];
  const map = tags => [...new Set((tags||[]).map(x=>OFF_ALLERGENS[x]).filter(Boolean))];
  const contains = map(p.allergens_tags), traces = map(p.traces_tags).filter(a=>!contains.includes(a));
  const an = p.ingredients_analysis_tags || [];
  const diet = prefs().diet || "any";
  let dietBad = false;
  if(["veg","eggetarian","jain"].includes(diet) && an.includes("en:non-vegetarian")) dietBad = true;
  if(diet==="vegan" && (an.includes("en:non-vegan") || an.includes("en:non-vegetarian"))) dietBad = true;
  const n = p.nutriments || {};
  const kcal = p.kcal_100g ?? n["energy-kcal_100g"], protein = p.protein_100g ?? n.proteins_100g;
  return {
    name: (S.lang==="hi" && p.product_name_hi) || p.product_name || p.product_name_en || "",
    brand: String(p.brands||"").split(",")[0].trim(), qty: p.quantity || "",
    contains, traces,
    hits: contains.filter(a=>mine.includes(a)), traceHits: traces.filter(a=>mine.includes(a)),
    dietBad, diet, knownAllergens: Array.isArray(p.allergens_tags),
    kcal: typeof kcal==="number" ? Math.round(kcal) : null,
    protein: typeof protein==="number" ? Math.round(protein*10)/10 : null,
    grade: /^[a-e]$/.test(p.nutriscore_grade||"") ? p.nutriscore_grade.toUpperCase() : ""
  };
}

/* ---------- the tool dialog ---------- */
function toolBody(html){ $("#tool-body").innerHTML = html; if($("#tool-modal").hidden) openModal("tool-modal"); }
function toolBusy(msg){ toolBody(`<div class="tool-busy"><span class="spinner" aria-hidden="true"></span><p>${esc(msg)}</p></div>`); }
function codeForm(msg){
  return `${msg ? `<p class="muted">${esc(msg)}</p>` : ""}
    <form id="code-form" class="add-item" style="margin-top:.6rem">
      <input class="input" id="code-input" inputmode="numeric" pattern="[0-9]*" maxlength="14" autocomplete="off" placeholder="${esc(t("typeCodePh"))}" aria-label="${esc(t("typeCodePh"))}">
      <button class="btn primary">${esc(t("check"))}</button>
    </form>`;
}
const photoLabels = () => ({header:t("photoHeader"), camera:t("photoCamera"), gallery:t("photoGallery"), cancel:t("cancel")});

async function startScan(){
  const url = await NATIVE.takePhoto(photoLabels());
  if(!url){ toolBody(`<h3>${esc(t("scanTitle"))}</h3>${codeForm(t("scanHow"))}`); return; }
  toolBusy(t("reading"));
  let code = null;
  try{ code = await decodeBarcode(url); }catch(e){ code = null; }
  if(!code){ NATIVE.buzz("warning"); toolBody(`<h3>${esc(t("scanTitle"))}</h3>${codeForm(t("scanFail"))}${scanAgainBtn()}`); return; }
  lookupCode(code);
}
const scanAgainBtn = () => `<div class="modal-actions"><button class="btn" data-close="tool-modal">${esc(t("close"))}</button><button class="btn primary" id="scan-again"><svg class="icon"><use href="#i-scan"/></svg>${esc(t("scanAgain"))}</button></div>`;

async function lookupCode(code){
  if(!validCode(code)){ toolBody(`<h3>${esc(t("scanTitle"))}</h3>${codeForm(t("badCode"))}`); return; }
  toolBusy(t("lookingUp"));
  let p;
  try{ p = await fetchProduct(code); }
  catch(e){
    const online = await NATIVE.isOnline();
    toolBody(`<h3>${esc(t("scanTitle"))}</h3><p class="verdict warn">${esc(online ? t("lookupFail") : t("netOff"))}</p>${scanAgainBtn()}`); return;
  }
  if(!p){ toolBody(`<h3>${esc(t("scanTitle"))}</h3><p class="verdict warn">${esc(t("prodNotFound"))} <span class="mono">${esc(code)}</span></p>${codeForm("")}${scanAgainBtn()}`); return; }
  const r = checkProduct(p);
  const names = a => a.map(x=>t("al_"+x)).join(", ");
  let verdict;
  if(r.hits.length) verdict = `<p class="verdict bad" role="alert"><svg class="icon"><use href="#i-alert"/></svg><span><b>${esc(t("allergyBanner"))}</b> ${esc(names(r.hits))}</span></p>`;
  else if(r.traceHits.length) verdict = `<p class="verdict warn" role="alert"><svg class="icon"><use href="#i-alert"/></svg><span><b>${esc(t("mayContain"))}</b> ${esc(names(r.traceHits))}</span></p>`;
  else if(!(prefs().allergies||[]).length) verdict = `<p class="verdict info">${esc(t("noAllergiesSet"))}</p>`;
  else if(!r.knownAllergens) verdict = `<p class="verdict warn">${esc(t("allergensUnknown"))}</p>`;
  else verdict = `<p class="verdict ok"><svg class="icon"><use href="#i-check"/></svg><span>${esc(t("prodSafe"))}</span></p>`;
  const dietLine = r.dietBad ? `<p class="verdict bad"><svg class="icon"><use href="#i-alert"/></svg><span>${esc(t("notForDiet"))}</span></p>` : "";
  const others = r.contains.filter(a=>!r.hits.includes(a));
  const facts = [
    r.kcal!=null ? `<span><b class="mono">${r.kcal}</b> kcal</span>` : "",
    r.protein!=null ? `<span><b class="mono">${r.protein} g</b> ${esc(t("protein"))}</span>` : "",
    r.grade ? `<span class="nscore g-${r.grade.toLowerCase()}">Nutri-Score ${r.grade}</span>` : ""
  ].filter(Boolean).join("");
  NATIVE.buzz(r.hits.length || r.dietBad ? "warning" : "success");
  S.lastProduct = {name: r.name || code};
  toolBody(`
    <h3 style="margin-bottom:.1rem">${esc(r.name || t("unnamedProduct"))}</h3>
    <p class="muted small" style="margin:0 0 .7rem">${esc([r.brand, r.qty].filter(Boolean).join(" · "))} <span class="mono">${esc(code)}</span></p>
    ${verdict}${dietLine}
    ${others.length ? `<p class="small"><b>${esc(t("contains"))}:</b> ${esc(names(others))}</p>` : ""}
    ${facts ? `<div class="facts"><span class="muted small">${esc(t("per100"))}</span>${facts}</div>` : ""}
    <p class="muted small">${esc(t("labelNote"))} <a href="https://world.openfoodfacts.org/product/${esc(code)}" target="_blank" rel="noopener">Open Food Facts</a></p>
    <div class="modal-actions">
      <button class="btn" id="prod-add">${esc(t("addToList"))}</button>
      <button class="btn primary" id="scan-again"><svg class="icon"><use href="#i-scan"/></svg>${esc(t("scanAgain"))}</button>
    </div>`);
}

/* ---------- photo → ingredients → recipe ideas ---------- */
async function shrinkPhoto(dataUrl){
  const img = await loadImage(dataUrl);
  return drawScaled(img, 1024).toDataURL("image/jpeg", 0.8);
}
async function photoToDishes(){
  if(!(API.online && API.ai)){ toast(t("needsServer")); return; }
  const url = await NATIVE.takePhoto(photoLabels());
  if(!url) return;
  toolBusy(t("lookingAtPhoto"));
  let ings = [];
  try{
    const r = await api("/vision/ingredients", {method:"POST", timeout:50000, body:{image: await shrinkPhoto(url)}});
    ings = (r.ingredients||[]).filter(k=>ING[k]);
  }catch(e){
    toolBody(`<h3>${esc(t("photoTitle"))}</h3><p class="verdict warn">${esc(e.status===429 ? t("tooMany") : t("photoFail"))}</p><div class="modal-actions"><button class="btn" data-close="tool-modal">${esc(t("close"))}</button></div>`); return;
  }
  if(!ings.length){ toolBody(`<h3>${esc(t("photoTitle"))}</h3><p class="verdict warn">${esc(t("photoNothing"))}</p><div class="modal-actions"><button class="btn" data-close="tool-modal">${esc(t("close"))}</button><button class="btn primary" id="photo-cook">${esc(t("tryAgain"))}</button></div>`); return; }
  closeModal("tool-modal");
  NATIVE.buzz("success");
  showView("kitchen");
  const text = t("photoSaw") + " " + ings.map(k=>L(ING[k])).join(", ");
  addMsg("user", esc(text));
  await act({type:"have", ings, q:text, via:"photo"});
}

/* ---------- events ---------- */
document.addEventListener("click", (e)=>{
  const el = e.target.closest("button"); if(!el) return;
  if(el.id==="scan-btn" || el.id==="scan-again") startScan();
  else if(el.id==="photo-cook"){ photoToDishes(); }
  else if(el.id==="prod-add" && S.lastProduct){ addToList(null, "", null, S.lastProduct.name); el.disabled = true; toast("✓ " + t("addToList")); }
});
document.addEventListener("submit", (e)=>{
  if(e.target.id!=="code-form") return;
  e.preventDefault();
  lookupCode(($("#code-input").value||"").replace(/\D/g,""));
});

/* ---------- internet on / off ---------- */
NATIVE.onNetwork(async (on)=>{
  if(!S.user) return;
  toast(on ? t("netOn") : t("netOff"));
  if(on && API.base != null && !API.online){
    await initBackend();
    if(S.view==="dash") renderDashboard();
  }
});
