/* AfuDM link yakalayici — indirmeyi tarayicidan alir, AfuDM'e devreder.

   Akis:
     1. Tarayici bir indirme baslatinca (downloads.onCreated) AfuDM'e sor.
     2. AfuDM ayakta ve dosya turu bize uygunsa: tarayici indirmesini iptal et,
        isi AfuDM'e ver.
     3. AfuDM kapaliysa hicbir seye dokunma — tarayici kendi isini yapar.
     4. Sayfadaki video/m3u8 istekleri kaydedilir; kullanici sag tik veya
        açılır pencereden "AfuDM ile indir" der.
     5. Giris gerektiren siteler icin tarayicinin O ADRESE gonderecegi cerezler
        ve tarayici kimligi (User-Agent) de yollanir; AfuDM bunlari diske/
        veritabanina yazmaz (core/cerez.py).
*/

importScripts("header-policy.js", "download-handoff.js");

const DEFAULTS = {
  enabled: true,
  port: 6811,
  token: "",
  minSizeMB: 0,
  skipExtensions: "",
  downloadContract: 0,
  videoCatch: true,
  sendCookies: true,
  /* ANA ANAHTAR: kapaliyken uzanti HICBIR SEYE dokunmaz — indirme devralmaz,
     medya izlemez, video dugmesi cizmez. `enabled` yalniz DEVRALMAYI kapatir;
     kullanici "eklentiyi kapat" deyince kastettigi bu. */
  uzantiAcik: true,
  /* Video dugmesinin yeri. Varsayilan "ust-sag": videonun USTUNDE, disarida,
     saga dayali — oynaticinin kendi dugmelerinin hicbirini kapatmaz. */
  panelKonum: "ust-sag",
  /* Kullanicinin surukleyip biraktigi yer, SITE BAZINDA:
     {"https://ornek.com": {x: 0.82, y: -0.08}} — video kutusuna oranli. */
  panelOzel: {},
};

/* webRequest dinleyicileri SENKRON calisir: storage'i orada bekleyemeyiz.
   Ana anahtar bu yuzden bellekte tutulur ve degisince tazelenir. */
let uzantiAcik = true;
chrome.storage.local.get({ uzantiAcik: true }, (c) => { uzantiAcik = c.uzantiAcik !== false; });
chrome.storage.onChanged.addListener((degisen) => {
  if (degisen.uzantiAcik) uzantiAcik = degisen.uzantiAcik.newValue !== false;
});


async function config() {
  const stored = await chrome.storage.local.get(DEFAULTS);
  if (stored.downloadContract !== 1) {
    Object.assign(stored, { minSizeMB: 0, skipExtensions: "", downloadContract: 1 });
    await chrome.storage.local.set({ minSizeMB: 0, skipExtensions: "", downloadContract: 1 });
  }
  return { ...DEFAULTS, ...stored };
}

function endpoint(cfg, path) {
  return `http://127.0.0.1:${cfg.port}${path}`;
}

/* AfuDM'in API portu SABIT DEGIL: 6811 doluysa (onceki calismanin TIME_WAIT
   artigi, ikinci kopya, baska bir program) LocalAPI bir sonraki porta gecer.
   Uzanti kayitli portu kullandigi icin uygulama ACIKKEN "AfuDM kapali" derdi.
   Cozum: kayitli port cevap vermezse araligi tara, bulunani KAYDET. */
const PORT_ILK = 6811;
const PORT_SON = 6820;
// Kapali bir porta baglanti Windows'ta ~2 sn surer: sure sinirlanmazsa ve
// portlar SIRAYLA denense tarama 20 sn'yi bulur ve arayuz "AfuDM kapali" der.
const PING_MS = 1200;

async function ping(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/ping`,
      { method: "GET", signal: AbortSignal.timeout(PING_MS) });
    return response.ok;
  } catch (_) {
    return false;
  }
}

/* Butun araligi AYNI ANDA dener, cevap verenlerin en kucugunu secer.

   Yalniz kayitli port AfuDM'in KENDI araligindaysa taranir: kullanici bilerek
   baska bir port yazdiysa (ornegin baska makineye tunel) onun secimi ezilmez. */
async function portTara(cfg) {
  if (cfg.port < PORT_ILK || cfg.port > PORT_SON) return false;
  const portlar = [];
  for (let port = PORT_ILK; port <= PORT_SON; port++) portlar.push(port);
  const sonuc = await Promise.all(portlar.map(ping));
  const bulunan = portlar.find((_, i) => sonuc[i]);
  if (bulunan === undefined) return false;
  cfg.port = bulunan;                                // cagiran hemen kullansin
  await chrome.storage.local.set({ port: bulunan });
  return true;
}

async function afudmAlive(cfg) {
  if (await ping(cfg.port)) return true;
  return portTara(cfg);
}

/* Tarayicinin BU adrese gonderecegi cerezler. getAll({url}) alan adi, yol ve
   secure eslesmesini tarayicinin kendisi gibi yapar: baska siteye cerez gitmez. */
async function cookiesFor(cfg, url) {
  if (!cfg.sendCookies || !/^https?:/i.test(url || "")) return [];
  try {
    const list = await chrome.cookies.getAll({ url });
    return list.map(({ name, value, domain, path, secure, hostOnly, expirationDate }) =>
      ({ name, value, domain, path, secure, hostOnly, expirationDate }));
  } catch (_) {
    return [];
  }
}

async function reportHandoffError(cfg, error) {
  // Best effort: the API may be unreachable; never replace the original error.
  try {
    if (!(await ping(cfg.port))) await portTara(cfg);
    await fetch(endpoint(cfg, "/handoff/error"), {
      method: "POST",
      signal: AbortSignal.timeout(3000),
      headers: { "Content-Type": "application/json", "X-AfuDM-Token": cfg.token },
      body: JSON.stringify({ error_type: error.handoffType || handoffErrorType(error) }),
    });
  } catch (_) {}
}

function handoffErrorType(error) {
  if (error?.handoffType) return error.handoffType;
  if (error?.name === "TimeoutError" || error?.name === "AbortError" || /timed out|timeout/i.test(String(error?.message || error))) return "timeout";
  if (error instanceof TypeError || /failed to fetch|network|connection refused/i.test(String(error?.message || error))) return "unavailable";
  return "rejected";
}

const handoffNotificationActions = new Map();
chrome.notifications.onClicked?.addListener((id) => {
  const action = handoffNotificationActions.get(id);
  handoffNotificationActions.delete(id);
  if (action === "open-app") {
    chrome.tabs.create({ url: "afudm://" });
  } else if (action === "retry") {
    chrome.tabs.create({ url: chrome.runtime.getURL("popup.html") });
  }
});

const afudmSendActive = new Map();
const afudmSendRecent = new Map();
async function sendToAfudm(cfg, body) {
  let url = (body.url || "").trim();
  try { const parsed = new URL(url); parsed.hash = ""; url = parsed.href; } catch (_) {}
  const key = `${cfg.port}:${url}`;
  const now = Date.now();
  for (const [seen, entry] of afudmSendRecent) {
    if (now - entry.at >= 10000) afudmSendRecent.delete(seen);
  }
  if (afudmSendRecent.has(key)) return afudmSendRecent.get(key).result;
  if (afudmSendActive.has(key)) return afudmSendActive.get(key);
  const operation = sendToAfudmOnce(cfg, body);
  afudmSendActive.set(key, operation);
  try {
    const result = await operation;
    afudmSendRecent.set(key, { at: Date.now(), result });
    return result;
  } finally {
    if (afudmSendActive.get(key) === operation) afudmSendActive.delete(key);
  }
}

async function sendToAfudmOnce(cfg, body) {
  /* interactive: AfuDM indirmeyi HEMEN baslatmaz, once kaydetme penceresini
     acar (klasor/ad/kategori secimi). Ayar kapaliysa uygulama yok sayar ve
     dogrudan baslatir; karar AfuDM'in, uzantinin degil. */
  try {
    const payload = { user_agent: navigator.userAgent, interactive: true, ...body };
    if (!payload.cookies) payload.cookies = await cookiesFor(cfg, payload.url);
    // Port kaymis olabilir: gondermeden once dogrula (tarama gerekirse cfg.port guncellenir)
    if (!(await ping(cfg.port))) await portTara(cfg);
    const response = await fetch(endpoint(cfg, "/add"), {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json", "X-AfuDM-Token": cfg.token },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.ok !== true) {
      const error = new Error(data?.error || chrome.i18n.getMessage("msgNoResponse", [String(response.status)]));
      error.handoffType = !response.ok && response.status >= 500 ? "server"
        : !response.ok && response.status < 400 ? "unavailable" : "rejected";
      throw error;
    }
    return data;
  } catch (error) {
    await reportHandoffError(cfg, error);
    throw error;
  }
}

// Page-owned objects travel in bounded messages; never send their URL to aria2.
const blobExtensions = new Map(Object.entries({
  "image/png":"png", "image/jpeg":"jpg", "image/gif":"gif", "image/webp":"webp",
  "image/svg+xml":"svg", "image/avif":"avif", "image/bmp":"bmp", "image/tiff":"tif",
  "application/pdf":"pdf", "application/zip":"zip", "application/json":"json",
  "application/gzip":"gz", "application/x-7z-compressed":"7z",
  "text/plain":"txt", "text/csv":"csv", "text/html":"html",
  "video/mp4":"mp4", "video/webm":"webm", "audio/mpeg":"mp3", "audio/wav":"wav",
  "audio/ogg":"ogg", "audio/mp4":"m4a"
}));

async function sendLocalFile(cfg, download, url) {
  let body;
  const limit = 512 * 1024 * 1024;
  try {
    if (/^data:/i.test(url)) {
      if (url.length > 48 * 1024 * 1024) throw new Error("Dosya çok büyük; tarayıcıdan kaydedin.");
      body = await (await fetch(url)).blob();
      if (body.size > 32 * 1024 * 1024) throw new Error("Dosya çok büyük; tarayıcıdan kaydedin.");
    } else {
      const tabs = await chrome.tabs.query({});
      let source;
      for (const tab of tabs) {
        const frames = await chrome.webNavigation.getAllFrames({tabId:tab.id}).catch(() => []);
        for (const frame of frames || []) {
          const reply = await chrome.tabs.sendMessage(tab.id, {type:"afudmBlobOpen", url}, {frameId:frame.frameId}).catch(() => null);
          if (reply?.ok) { source = {tabId:tab.id, frameId:frame.frameId, ...reply}; break; }
        }
        if (source) break;
      }
      if (!source || source.size > limit) throw new Error("Görsel alınamadı; tarayıcıdan kaydedin.");
      const chunks = [];
      try {
        for (let offset = 0; offset < source.size; offset += 256 * 1024) {
          const chunk = await chrome.tabs.sendMessage(source.tabId, {type:"afudmBlobRead", id:source.id, offset}, {frameId:source.frameId});
          if (!chunk?.ok || chunk.bytes.length !== Math.min(256 * 1024, source.size-offset)) throw new Error("Görsel alınamadı; tarayıcıdan kaydedin.");
          chunks.push(new Uint8Array(chunk.bytes));
        }
        body = new Blob(chunks, {type:source.mime || ""});
      } finally {
        await chrome.tabs.sendMessage(source.tabId, {type:"afudmBlobClose", id:source.id}, {frameId:source.frameId}).catch(() => {});
      }
    }
    const extension = [body.type, download.mime]
      .map(type => blobExtensions.get((type || "").split(";")[0].trim().toLowerCase()))
      .find(Boolean) || "bin";
    const filename = download.filename?.split(/[\\/]/).pop() || ("download." + extension);
    const response = await fetch(endpoint(cfg, "/add_blob?filename=" + encodeURIComponent(filename)), {
      method:"POST", headers:{"X-AfuDM-Token":cfg.token, "Content-Type":"application/octet-stream"}, body,
      signal:AbortSignal.timeout(120000),
    });
    const result = await response.json();
    if (!response.ok || result.ok !== true) throw new Error(result.error || "Görsel alınamadı; tarayıcıdan kaydedin.");
    return result;
  } catch (error) { await reportHandoffError(cfg, error); throw error; }
}

function notify(message, title = "AfuDM", id) {
  const options = {
    type: "basic",
    iconUrl: "icon128.png",
    title,
    message,
  };
  if (id) chrome.notifications.create(id, options);
  else chrome.notifications.create(options);
}
function sayfaToast(tabId, baslik, mesaj) {
  if (!tabId || tabId < 0) return;
  chrome.tabs.sendMessage(tabId, { type: "afudmToast", baslik, mesaj }).catch(() => {});
}

/* Sekme/sayfadaki linkleri dogrudan indirme AKISINA degil, masaustundeki
   LinkGrabber paneline devreder: kullanici panelde filtreleyip topluca
   indirir. /add'tan farkli olarak istegi SONLANDIRMAZ — panel onayini bekler. */
async function sendGrabber(cfg, metin) {
  if (!(await ping(cfg.port))) await portTara(cfg);
  const response = await fetch(endpoint(cfg, "/linkgrabber"), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-AfuDM-Token": cfg.token },
    body: JSON.stringify({ metin }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) {
    throw new Error(data.error || chrome.i18n.getMessage("msgNoResponse", [String(response.status)]));
  }
  return data;
}


function extensionOf(url) {
  try {
    const path = new URL(url).pathname.toLowerCase();
    const dot = path.lastIndexOf(".");
    return dot === -1 ? "" : path.slice(dot + 1);
  } catch (_) {
    return "";
  }
}

/* --- 1a) Ikinci yol: AfuDM indiremezse dosyayi tarayici kendisi alir ----
   AfuDM devraldiktan sonra is "error" durumuna duserse (401/403, cerez,
   oturum...) eklenti ayni adresi tarayici baglaminda ceker ve /add_blob ile
   AfuDM'in klasorune koyar. Kullanici sildiyse ya da duraklattiysa dokunmaz.
   Kayitlar storage.session'da: MV3 service worker uyusa da kaybolmaz.
   Chrome'in kendi indirmesi GERI BASLATILMAZ; bu yol chrome.downloads kullanmaz. */
const IKINCI_YOL_ALARMI = "afudm-ikinci-yol";
const IKINCI_YOL_SINIR_MS = 24 * 60 * 60 * 1000;
const IKINCI_YOL_ANAHTAR = "ikinciYolIzleme";
const IKINCI_YOL_MAKS_BYTE = 512 * 1024 * 1024;
let ikinciYolZinciri = Promise.resolve();

function ikinciYolSirala(islem) {
  const sonuc = ikinciYolZinciri.then(islem);
  ikinciYolZinciri = sonuc.catch(() => {});
  return sonuc;
}

async function ikinciYolListesi() {
  return (await chrome.storage.session.get(IKINCI_YOL_ANAHTAR))[IKINCI_YOL_ANAHTAR] || [];
}

function ikinciYolDosyaAdi(url, filename) {
  let ad = String(filename || "").split(/[\\/]/).pop();
  if (!ad) {
    try { ad = decodeURIComponent(new URL(url).pathname.split("/").pop() || ""); } catch (_) { ad = ""; }
  }
  return (ad || "download").replace(/[\\/:\x00]/g, "_");
}

function ikinciYolEkle(url, referrer, filename) {
  return ikinciYolSirala(async () => {
    const liste = (await ikinciYolListesi()).filter((kayit) => kayit.url !== url);
    liste.push({ url, referrer: referrer || "", filename: ikinciYolDosyaAdi(url, filename),
                 ts: Date.now(), goruldu: false });
    await chrome.storage.session.set({ [IKINCI_YOL_ANAHTAR]: liste });
    chrome.alarms.create(IKINCI_YOL_ALARMI, { periodInMinutes: 0.5 });
  });
}

/* AfuDM'e bakar. Yalniz "error" olan kayitlari dondurur (ve listeden cikarir).
   AfuDM kapaliysa kayitlar oldugu gibi kalir. */
function ikinciYolKontrol() {
  return ikinciYolSirala(async () => {
    const liste = await ikinciYolListesi();
    if (!liste.length) { chrome.alarms.clear(IKINCI_YOL_ALARMI); return { cfg: null, indirilecek: [] }; }
    const cfg = await config();
    if (!cfg.uzantiAcik || !cfg.enabled) return { cfg, indirilecek: [] };
    let snapshot;
    try {
      const yanit = await fetch(endpoint(cfg, "/snapshot"), {
        headers: { "X-AfuDM-Token": cfg.token }, signal: AbortSignal.timeout(5000),
      });
      if (!yanit.ok) return { cfg, indirilecek: [] };
      snapshot = await yanit.json();
      if (!Array.isArray(snapshot?.items)) return { cfg, indirilecek: [] };
    } catch (_) {
      return { cfg, indirilecek: [] };
    }
    const kalan = [];
    const indirilecek = [];
    for (const kayit of liste) {
      if (Date.now() - kayit.ts > IKINCI_YOL_SINIR_MS) continue;
      const satir = (snapshot.items || []).find((item) => item.source === kayit.url);
      if (!satir) {
        // Once gorulup sonra kaybolan: kullanici silmistir ya da tamamlanip temizlenmistir.
        // Hic gorulmediyse henuz onay bekliyordur: kayit kalir.
        if (!kayit.goruldu) kalan.push(kayit);
        continue;
      }
      if (satir.status === "error") { indirilecek.push(kayit); continue; }
      if (satir.status === "complete") continue;
      kalan.push({ ...kayit, goruldu: true });   // indiriyor ya da duraklatilmis: dokunma
    }
    await chrome.storage.session.set({ [IKINCI_YOL_ANAHTAR]: kalan });
    if (!kalan.length) chrome.alarms.clear(IKINCI_YOL_ALARMI);
    return { cfg, indirilecek };
  });
}

async function ikinciYolIndir(cfg, kayit) {
  notify("İndirme ikinci yoldan sürüyor.");
  try {
    const yanit = await fetch(kayit.url, {
      credentials: "include",
      referrer: kayit.referrer || undefined,
    });
    if (!yanit.ok) throw new Error("HTTP " + yanit.status);
    const govde = await yanit.blob();
    if (govde.size > IKINCI_YOL_MAKS_BYTE) throw new Error("Dosya çok büyük; tarayıcıdan kaydedin.");
    if (!(await ping(cfg.port))) await portTara(cfg);
    const cevap = await fetch(endpoint(cfg, "/add_blob?filename=" + encodeURIComponent(kayit.filename)), {
      method: "POST",
      headers: { "X-AfuDM-Token": cfg.token, "Content-Type": "application/octet-stream" },
      body: govde,
    });
    const veri = await cevap.json().catch(() => ({}));
    if (!cevap.ok || veri.ok !== true) throw new Error(veri.error || "HTTP " + cevap.status);
  } catch (_) {
    notify("İkinci yol da indiremedi; dosyayı tarayıcıdan kaydedin.");
  }
}

async function ikinciYolTurla() {
  const { cfg, indirilecek } = await ikinciYolKontrol();
  for (const kayit of indirilecek) await ikinciYolIndir(cfg, kayit);
}

/* --- 1) Tarayici indirmesini devral --------------------------------- */
chrome.downloads.onCreated.addListener((item) => {
  // Extension fully disabled means no pause, no inspection, and no takeover.
  if (!uzantiAcik) return;
  AfuDownloadHandoff.handle(item, {
    pause: (id) => new Promise((resolve, reject) => chrome.downloads.pause(id, () => {
      const error = chrome.runtime.lastError;
      error ? reject(new Error(error.message)) : resolve();
    })),
    state: (id) => new Promise((resolve) => chrome.downloads.search({ id }, (rows) => resolve(rows[0] || {}))),
    cancel: (id) => new Promise((resolve, reject) => chrome.downloads.cancel(id, () => {
      const error = chrome.runtime.lastError;
      error ? reject(new Error(error.message)) : resolve();
    })),
    removeFile: (id) => new Promise((resolve, reject) => chrome.downloads.removeFile(id, () => {
      const error = chrome.runtime.lastError;
      error ? reject(new Error(error.message)) : resolve();
    })),
    erase: (id) => new Promise((resolve, reject) => chrome.downloads.erase({ id }, () => {
      const error = chrome.runtime.lastError;
      error ? reject(new Error(error.message)) : resolve();
    })),
    resume: (id) => new Promise((resolve, reject) => chrome.downloads.resume(id, () => {
      const error = chrome.runtime.lastError;
      error ? reject(new Error(error.message)) : resolve();
    })),
    download: (download, url) => new Promise((resolve, reject) => chrome.downloads.download({
      url,
    }, (id) => {
      const error = chrome.runtime.lastError;
      error ? reject(new Error(error.message)) : resolve(id);
    })),
    eligible: async (download, url) => {
      const cfg = await config();
      if (!cfg.uzantiAcik || !cfg.enabled) return false;
      // file:// gibi AfuDM'in acamayacagi adresler tarayicida kalsin (yerel PDF indirilemiyordu).
      if (!/^(https?|ftp|magnet|blob|data):/i.test(url)) return false;
      const skip = cfg.skipExtensions.split(",").map((s) => s.trim()).filter(Boolean);
      if (skip.includes(extensionOf(url))) return false;
      if (download.fileSize > 0 && download.fileSize < cfg.minSizeMB * 1048576) return false;
      return (await afudmAlive(cfg)) ? cfg : false;
    },
    timeoutMs: 120000,
    send: async (download, url) => {
      const cfg = await config();
      const sonuc = /^(blob|data):/i.test(url) ? await sendLocalFile(cfg, download, url) : await sendToAfudm(cfg, {
        url, kind: /^magnet:/i.test(url) || /\.torrent(?:\?|$)/i.test(url) ? "torrent" : "http",
        filename: download.filename ? download.filename.split(/[\\/]/).pop()
          : (String(download.mime || "").toLowerCase() === "application/pdf" ? "download.pdf" : undefined),
        headers: download.referrer ? { Referer: download.referrer, Origin: new URL(download.referrer).origin } : {},
      });
      // Kayit hatasi devri bozmasin: AfuDM kabul etti, Chrome kopyasi silinecek.
      if (/^https?:/i.test(url)) await ikinciYolEkle(url, download.referrer, download.filename).catch(() => {});
      notify(sonuc.pending ? chrome.i18n.getMessage("msgPending")
        : (chrome.i18n.getUILanguage().startsWith("tr") ? "İndirme başladı." : "Download started."));
      return true;
    },
  }).catch((error) => {
    notify("AfuDM indirmeyi alamadı; tarayıcıdaki indirmeyi kontrol edin.");
  });
});

/* --- 2) Sayfadaki medyayi izle ------------------------------------- */
/* Yakalananlar chrome.storage.session'da: MV3 service worker ~30 sn bosta
   kalinca KAPANIR, bellekteki liste gider. Kullanici videoyu izleyip dakikalar
   sonra "indir" dediginde adresler hala burada olmali. */
const MEDYA_SINIRI = 40;
// HLS/DASH parcalari ve yan dosyalar: tek basina ise yaramaz
const PARCA = /\.(ts|m4s|aac|vtt|webvtt|srt|key|jpg|jpeg|png|gif|webp)(\?|$)/i;
let yazmaZinciri = Promise.resolve();

function medyaTuru(url, icerikTuru = "") {
  const tur = icerikTuru.toLowerCase();
  if (/mpegurl/.test(tur) || /\.m3u8(\?|$)/i.test(url)) return "hls";
  if (/dash\+xml/.test(tur) || /\.mpd(\?|$)/i.test(url)) return "dash";
  if (/^(video|audio)\//.test(tur) || /\.(mp4|webm|mkv|mp3|m4a|flv|mov)(\?|$)/i.test(url)) return "file";
  return "";
}

async function medyaListesi(tabId) {
  const anahtar = "medya:" + tabId;
  return (await chrome.storage.session.get(anahtar))[anahtar] || [];
}

function medyaKaydet(details, tur, boyut = 0) {
  // Ayni anda gelen istekler birbirinin yazdigini ezmesin: sirayla yaz.
  yazmaZinciri = yazmaZinciri.then(async () => {
    const anahtar = "medya:" + details.tabId;
    const liste = await medyaListesi(details.tabId);
    const mevcut = liste.find((kayit) => kayit.url === details.url);
    if (mevcut) {
      if (boyut && !mevcut.size) mevcut.size = boyut;
    } else {
      liste.unshift({ url: details.url, kind: tur, type: details.type, frameId: details.frameId,
                      size: boyut, ts: Date.now() });
    }
    await chrome.storage.session.set({ [anahtar]: liste.slice(0, MEDYA_SINIRI) });
  }).catch(() => {});
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (!uzantiAcik || details.tabId < 0 || PARCA.test(details.url)) return;
    const tur = medyaTuru(details.url);
    if (tur) medyaKaydet(details, tur);
  },
  { urls: ["<all_urls>"] }
);

// Uzantisi olmayan adresler (ornegin /playlist?id=3) icerik turunden taninir.
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (!uzantiAcik || details.tabId < 0 || PARCA.test(details.url)) return;
    const baslik = (ad) => (details.responseHeaders || [])
      .find((h) => h.name.toLowerCase() === ad)?.value || "";
    // Aralik istegi (206) toplam boyutu Content-Range'de tasir.
    const aralik = baslik("content-range").match(/\/(\d+)$/);
    const boyut = Number(aralik ? aralik[1] : baslik("content-length")) || 0;
    /* Kullanici (2026-09-19): "400 MB ustunde olanlari da film olarak
       algilayabilir". medyaTuru() yalnizca TANIDIGI icerik turunu ya da
       uzantiyi kabul ediyor; uzantisiz bir adres application/octet-stream ile
       gelirse kayda HIC girmiyordu, dolayisiyla asagidaki boyut suzgeci onu
       zaten goremiyordu. Boyut tek basina yeterli bir ipucu: sayfa varliklari
       bu esigin yanindan bile gecmez. */
    const tur = medyaTuru(details.url, baslik("content-type"))
      || (boyut >= BUYUK_DOSYA ? "file" : "");
    if (!tur) return;
    if (tur === "file" && boyut && boyut < 256 * 1024) return; // simge / ses efekti
    medyaKaydet(details, tur, boyut);
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove("medya:" + tabId));
// Sekme yeni sayfaya gecince eski sayfanin medyasi karismasin.
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId === 0) chrome.storage.session.remove("medya:" + details.tabId);
});

/* --- 2b) Kendiliginden eslesme ------------------------------------ */
/* AfuDM'in "Chrome'a ekle" otomasyonu kurulumdan ONCE eslestirme penceresini
   acar; uzanti kurulur kurulmaz anahtari alir, kullanici hicbir sey yapmaz.
   Pencere kapaliysa /pair reddeder (403) — anahtar yalniz o sirada verilir.
   Service worker uyuyabilecegi icin tekrar denemeler chrome.alarms ile. */
const ESLESME_ALARMI = "afudm-eslesme";
const ESLESME_SURESI_MS = 10 * 60 * 1000;

async function kendiligindenEslesme() {
  const cfg = await config();
  if (cfg.token) {
    chrome.alarms.clear(ESLESME_ALARMI);
    return true;
  }
  for (let port = 6811; port <= 6820; port++) {
    try {
      const yanit = await fetch(`http://127.0.0.1:${port}/pair`);
      const veri = await yanit.json();
      if (veri.ok && veri.token) {
        await chrome.storage.local.set({ port, token: veri.token, enabled: true });
        chrome.alarms.clear(ESLESME_ALARMI);
        notify(chrome.i18n.getMessage("msgPaired"));
        return true;
      }
    } catch (_) { /* bu portta AfuDM yok */ }
  }
  const { eslesmeBitis = 0 } = await chrome.storage.local.get("eslesmeBitis");
  if (Date.now() > eslesmeBitis) chrome.alarms.clear(ESLESME_ALARMI);
  return false;
}

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.storage.local.set({ eslesmeBitis: Date.now() + ESLESME_SURESI_MS });
  chrome.alarms.create(ESLESME_ALARMI, { periodInMinutes: 0.5 });
  kendiligindenEslesme();
});
chrome.runtime.onStartup.addListener(() => { kendiligindenEslesme(); });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ESLESME_ALARMI) kendiligindenEslesme();
  if (alarm.name === IKINCI_YOL_ALARMI) ikinciYolTurla();
});

/* --- 3) Sag tik menusu -------------------------------------------- */
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "afudm-link",
    title: chrome.i18n.getMessage("menuLink"),
    contexts: ["link", "image", "video", "audio"],
  });
  chrome.contextMenus.create({
    id: "afudm-selection",
    title: chrome.i18n.getMessage("menuSelection"),
    contexts: ["selection"],
  });
  chrome.contextMenus.create({
    id: "afudm-page-video",
    title: chrome.i18n.getMessage("menuPageVideo"),
    contexts: ["page", "video"],
  });
  chrome.contextMenus.create({
    id: "afudm-grabber-page",
    title: chrome.i18n.getMessage("menuGrabberPage"),
    contexts: ["page"],
  });
  chrome.contextMenus.create({
    id: "afudm-grabber-selection",
    title: chrome.i18n.getMessage("menuGrabberSelection"),
    contexts: ["selection"],
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const cfg = await config();
  if (!cfg.uzantiAcik) {
    notify(chrome.i18n.getMessage("msgKapali"));
    return;
  }
  if (!(await afudmAlive(cfg))) {
    notify(chrome.i18n.getMessage("notifyNotRunning"));
    return;
  }
  if (info.menuItemId === "afudm-grabber-selection" || info.menuItemId === "afudm-grabber-page") {
    // Sayfa/sekme linklerini LinkGrabber paneline devret: toplu inceleme +
    // filtre + tek onay. Izgaradaki 500 satiri asan sayfalar kirpilir;
    // kullanici gerekeni panelde secer.
    let metin = "";
    try {
      if (info.menuItemId === "afudm-grabber-selection") {
        const resp = await chrome.tabs.sendMessage(tab?.id ?? -1, { type: "seciliLinkleriAl" })
          .catch(() => null);
        metin = (resp?.links || []).join("\n");
      } else {
        const resp = await chrome.tabs.sendMessage(tab?.id ?? -1, { type: "sayfaLinkleriAl" })
          .catch(() => null);
        metin = (resp?.links || []).join("\n");
      }
    } catch (_) {
      metin = "";
    }
    if (!metin.trim()) {
      notify(chrome.i18n.getMessage("notifyNoAddress"));
      return;
    }
    try {
      await sendGrabber(cfg, metin);
      const n = metin.split("\n").filter((s) => s.trim()).length;
      const msg = chrome.i18n.getMessage("msgGrabberSent", [String(n)]);
      notify(msg);
      sayfaToast(tab?.id, "AfuDM", msg);
    } catch (error) {
      notify(chrome.i18n.getMessage("notifyAddFailed") + error.message);
    }
    return;
  }

  if (info.menuItemId === "afudm-selection") {
    try {
      const resp = await chrome.tabs.sendMessage(tab?.id ?? -1, { type: "seciliLinkleriAl" }).catch(() => null);
      const links = resp?.links || [];
      if (!links.length) {
        notify(chrome.i18n.getMessage("notifyNoAddress"));
        return;
      }
      let eklenen = 0;
      for (const link of links) {
        try {
          await sendToAfudm(cfg, { url: link, kind: "http", headers: tab?.url ? { Referer: tab.url } : {} });
          eklenen++;
        } catch (_) {}
      }
      const msg = chrome.i18n.getMessage("msgToastSent", [String(eklenen)]);
      notify(msg);
      sayfaToast(tab?.id, "AfuDM", msg);
    } catch (error) {
      notify(chrome.i18n.getMessage("notifyAddFailed") + error.message);
    }
    return;
  }

  let target = "";
  let kind;
  if (info.menuItemId === "afudm-link") {
    target = info.linkUrl || info.srcUrl || "";
  } else {
    const media = await medyaListesi(tab?.id ?? -1);
    target = media.length ? media[0].url : (tab?.url || "");
    kind = media.length ? "http" : "video";
  }
  if (!target) {
    notify(chrome.i18n.getMessage("notifyNoAddress"));
    return;
  }
  try {
    const sonuc = await sendToAfudm(cfg, { url: target, kind, headers: tab?.url ? { Referer: tab.url } : {} });
    notify(chrome.i18n.getMessage(sonuc.pending ? "msgPending" : "msgQueued"));
    sayfaToast(tab?.id, "AfuDM", chrome.i18n.getMessage("msgToastSingle"));
  } catch (error) {
    notify(chrome.i18n.getMessage("notifyAddFailed") + error.message);
  }
});

/* --- 4) Video paneli (content.js) --------------------------------- */
function insanBoyut(bayt) {
  if (!bayt) return "";
  const birim = ["B", "KB", "MB", "GB"];
  let i = 0;
  while (bayt >= 1024 && i < birim.length - 1) { bayt /= 1024; i++; }
  return bayt.toFixed(i > 1 ? 1 : 0) + " " + birim[i];
}

function mbps(bit) {
  return bit ? (bit / 1e6).toFixed(bit < 1e7 ? 1 : 0) + " Mbps" : "";
}

/* HLS ana listesi: her kalite bir #EXT-X-STREAM-INF satiri. Tek kalite listesi
   (medya listesi) ise #EXTINF parcalari icerir; o zaman tek secenek vardir. */
function hlsKaliteleri(metin) {
  const kaliteler = new Map(); // yukseklik -> en yuksek bant genisligi
  for (const satir of metin.split(/\r?\n/)) {
    if (!satir.startsWith("#EXT-X-STREAM-INF")) continue;
    const boy = Number((satir.match(/RESOLUTION=\d+x(\d+)/) || [])[1]) || 0;
    const bant = Number((satir.match(/[:,]BANDWIDTH=(\d+)/) || [])[1]) || 0;
    if (boy && bant >= (kaliteler.get(boy) || 0)) kaliteler.set(boy, bant);
  }
  return kaliteler;
}

function dashKaliteleri(metin) {
  const kaliteler = new Map();
  for (const temsil of metin.match(/<Representation\b[^>]*>/g) || []) {
    const boy = Number((temsil.match(/height="(\d+)"/) || [])[1]) || 0;
    const bant = Number((temsil.match(/bandwidth="(\d+)"/) || [])[1]) || 0;
    if (boy && bant >= (kaliteler.get(boy) || 0)) kaliteler.set(boy, bant);
  }
  return kaliteler;
}

/* Yuksekligin yaninda ne oldugu da yazilsin: 2160p/1440p/1080p60 gibi bir ad
   ve yanina bicim + boyut (ya da bant genisligi). Kullanici hangi cozunurlugun
   inecegini SECMEDEN once gormeli. */
const VIDEO_UZANTI = /\.(mp4|webm|mkv|mov|flv|avi|m4v)(\?|$)/i;
// Ses dosyasi: yalniz BUYUK olanlar listelenir (arayuz sesleri elenir)
const SES_UZANTI = /\.(mp3|m4a|aac|flac|wav|ogg|opus|wma)(\?|$)/i;
// Bu boyutun ustundeki her dosya, turu/uzantisi ne olursa olsun indirilmeye
// deger sayilir (film, arsiv, kalip). Tek yerde dursun: yakalama ve suzgec
// ayni esigi kullanir, yoksa "kaydedildi ama gosterilmedi" durumu olusur.
const BUYUK_DOSYA = 400 * 1024 * 1024;

function dosyaAdi(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split("/").pop() || "").slice(0, 40);
  } catch (_) {
    return "";
  }
}

/* Standart yukseklikler "1080p" diye yazilir; genis ekran videoda yukseklik
   606 gibi cikar ve "606p" hicbir sey anlatmaz — orada "1440x606" gosterilir. */
const STANDART = [144, 240, 360, 480, 720, 1080, 1440, 2160, 4320];

function kaliteAdi(boy, fps, en) {
  const ad = STANDART.includes(boy) || !en ? boy + "p" : en + "×" + boy;
  return fps && fps >= 50 ? ad + " " + Math.round(fps) : ad;
}

function kaliteSecenekleri(kaynak, kaliteler, referer, ekBaslik) {
  const secenekler = [...kaliteler.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([boy, bilgi]) => {
      // bilgi: sayi (bant genisligi, HLS/DASH) ya da {fps, ext, filesize} (yt-dlp)
      const sayi = typeof bilgi === "number";
      const ayrinti = sayi
        ? mbps(bilgi)
        : [bilgi.ext, insanBoyut(bilgi.filesize)].filter(Boolean).join(" · ");
      return { label: kaliteAdi(boy, sayi ? 0 : bilgi.fps, sayi ? 0 : bilgi.width),
               detail: ayrinti, url: kaynak,
               kind: "video", quality: String(boy), referer, ekBaslik };
    });
  secenekler.push({ label: chrome.i18n.getMessage("vpAudio"), detail: "mp3", url: kaynak, kind: "video",
                    quality: "audio", audio_only: true, referer, ekBaslik });
  return secenekler;
}

/* yt-dlp format listesini "1080p60 · mp4 · 248 MB" satirlarina indirger:
   her yukseklikten TEK satir, buyukten kucuge. */
function kaliteListesi(info) {
  const enIyi = new Map();
  for (const bicim of info.formats || []) {
    // vcodec BILINMIYOR olabilir (archive.org gibi kaynaklar bildirmiyor):
    // o zaman atmak kalite listesini komple bosaltiyordu. Yalniz ACIKCA
    // "none" diyen (ses-only) bicim atlanir. OLCULDU 2026-09-18.
    if (!bicim.height || bicim.vcodec === "none") continue;
    const onceki = enIyi.get(bicim.height);
    if (onceki && onceki.filesize && !bicim.filesize) continue;
    enIyi.set(bicim.height, bicim);
  }
  return [...enIyi.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([boy, bicim]) => ({
      height: boy,
      label: kaliteAdi(boy, bicim.fps, bicim.width),
      detail: [bicim.ext, insanBoyut(bicim.filesize)].filter(Boolean).join(" · "),
    }));
}

/* Kayitli anahtar AfuDM'inkiyle uyusmuyorsa (yeniden kurulum/eski kopya) uzanti
   "bu siteyi tanimiyor" der. Eski anahtari at; eslesme alarmi yenisini alir. */
async function eskiAnahtariTemizle() {
  await chrome.storage.local.remove("token");
  await chrome.storage.local.set({ eslesmeBitis: Date.now() + 10 * 60 * 1000 });
  chrome.alarms.create("afudm-eslesme", { periodInMinutes: 0.5 });
  kendiligindenEslesme();
}

async function afudmGet(cfg, yol) {
  const yanit = await fetch(endpoint(cfg, yol), { headers: { "X-AfuDM-Token": cfg.token } });
  const veri = await yanit.json().catch(() => ({}));
  if (veri.code === "GECERSIZ_TOKEN") await eskiAnahtariTemizle();
  if (!yanit.ok || veri.ok === false) {
    throw new Error(veri.error || chrome.i18n.getMessage("msgNoResponse", [String(yanit.status)]));
  }
  return veri;
}

/* Once videonun oldugu cercevenin istekleri (gomulu oynatici), sonra en yenisi. */
async function siraliMedya(sender) {
  const medya = await medyaListesi(sender.tab?.id ?? -1);
  const ayniCerceve = (m) => (m.frameId === sender.frameId ? 1 : 0);
  return medya.sort((a, b) => ayniCerceve(b) - ayniCerceve(a) || b.ts - a.ts);
}

/* Oynatma listesi metni: once content.js'in oynatici cercevesinden okudugu
   (dogru Referer + cerezler — hotlink korumali siteler service worker'in
   Referer'siz istegini 403 ile reddeder), yoksa service worker kendisi dener. */
async function listeMetni(kayit, metinler) {
  if (metinler && typeof metinler[kayit.url] === "string") return metinler[kayit.url];
  const yanit = await fetch(kayit.url, { credentials: "include" });
  if (!yanit.ok) throw new Error(String(yanit.status));
  return yanit.text();
}

async function videoSecenekleri(cfg, sender, frameUrl, metinler, oynaticiBasliklari) {
  if (!cfg.uzantiAcik) {
    return { ok: false, error: chrome.i18n.getMessage("msgKapali") };
  }
  if (!(await afudmAlive(cfg))) {
    return { ok: false, error: chrome.i18n.getMessage("notifyNotRunning") };
  }
  const referer = frameUrl || sender.url || sender.tab?.url || "";
  const medya = await siraliMedya(sender);

  const secenekler = [];
  let tekKaliteEklendi = false;
  /* Bos sonucun SEBEBINI tasiyalim: "video bulunamadi" demek kullaniciyi
     bosuna ugrastiriyordu (oynatici baska cercevede mi, liste korumali mi,
     yoksa sayfa hic video istegi yapmadi mi -- hepsi ayni metni veriyordu). */
  let listeVar = false;          // sekmede HLS/DASH ana listesi yakalandi mi
  let listeOkunamadi = false;    // yakalandi ama metni alinamadi (403/CORS)
  let probeDenendi = false;      // AfuDM'e (yt-dlp) soruldu mu
  let probeBilmiyor = false;     // soruldu, tanimadi
  for (const kayit of medya.filter((m) => m.kind === "hls" || m.kind === "dash").slice(0, 6)) {
    listeVar = true;
    try {
      const metin = await listeMetni(kayit, metinler);
      const kaliteler = kayit.kind === "hls" ? hlsKaliteleri(metin) : dashKaliteleri(metin);
      if (kaliteler.size) {
        secenekler.push(...kaliteSecenekleri(kayit.url, kaliteler, referer));
        break; // ana liste bulundu: tek kalite listeleri onun parcasidir
      }
      if (kayit.kind === "hls" && /#EXTINF/.test(metin) && !tekKaliteEklendi) {
        tekKaliteEklendi = true;
        secenekler.push({ label: "HLS", detail: chrome.i18n.getMessage("vpStream"), url: kayit.url,
                          kind: "video", quality: "best", referer,
                          ekBaslik: (oynaticiBasliklari || {})[kayit.url] });
      }
    } catch (_) {
      listeOkunamadi = true;     /* erisilemeyen liste: siradakine gec */
    }
  }
  const dosyaSecenekleri = [];
  const dosyalar = new Set();
  let videoDosyasiVar = false;
  let adOkunmaz = false;         // CDN'in rastgele ad verdigi dosya var (Instagram/Facebook)
  for (const kayit of medya.filter((m) => m.kind === "file").slice(0, 8)) {
    if (dosyalar.has(kayit.url) || dosyalar.size >= 4) continue;
    dosyalar.add(kayit.url);
    if (VIDEO_UZANTI.test(kayit.url)) videoDosyasiVar = true;
    // Dosya ADI yazilsin: YouTube'da yakalananlarin hepsi ".mp3" oldugu icin
    // eski etiket ("Dosya · MP3") DORT KEZ AYNI gorunuyordu.
    const ad = dosyaAdi(kayit.url);
    /* Instagram/Facebook CDN adlari rastgele karakter yigini ("AQOyYiPC...").
       Uzantisiz ad okunmaz; yerine "Video" yaz. Ayni ad tekrar gelirse atla. */
    const okunur = /\.[a-z0-9]{2,4}$/i.test(ad);
    if (!okunur) adOkunmaz = true;
    const etiket = okunur ? ad : (SES_UZANTI.test(kayit.url) ? "Ses" : "Video");
    if (!okunur && dosyaSecenekleri.some((d) => d.label === etiket && d.boyut === (Number(kayit.size) || 0))) continue;
    dosyaSecenekleri.push({
      label: etiket || chrome.i18n.getMessage("vpFile"),
      detail: insanBoyut(kayit.size), url: kayit.url, kind: "http", referer,
      boyut: Number(kayit.size) || 0,
    });
  }

  /* Ham sayfa istekleri COZUNURLUGU SOYLEMEZ. YouTube'da yakalananlar
     arayuzun uyari sesleridir (success.mp3, open.mp3, no_input.mp3...):
     kullanici kalite listesi yerine dort tane ayni "Dosya · MP3" goruyordu.
     Gercek cozunurluk listesi yt-dlp'den gelir — HLS/DASH ana listesi de
     indirilebilir bir VIDEO dosyasi da yoksa sayfayi AfuDM'e sor. */
  if (!secenekler.length && (!videoDosyasiVar || adOkunmaz)) {
    /* Ham dosya adi okunmuyorsa ("AQMRKq...") menu ona birakilmaz: kalite satirlari yt-dlp'den gelir. */
    const sayfa = sender.tab?.url || referer;
    probeDenendi = true;
    try {
      const { info } = await afudmGet(cfg, "/probe?url=" + encodeURIComponent(sayfa));
      const kaliteler = new Map();
      for (const bicim of info.formats || []) {
        // vcodec bildirmeyen kaynaklar da listelensin (bkz. kaliteListesi)
        if (!bicim.height || bicim.vcodec === "none") continue;
        // Ayni yukseklikten birden cok bicim gelir; boyutu BILINENI yegle.
        const onceki = kaliteler.get(bicim.height);
        if (onceki && onceki.filesize && !bicim.filesize) continue;
        kaliteler.set(bicim.height,
          { fps: bicim.fps, ext: bicim.ext, filesize: bicim.filesize, width: bicim.width });
      }
      if (kaliteler.size) secenekler.push(...kaliteSecenekleri(sayfa, kaliteler, referer));
      else probeBilmiyor = true;
    } catch (_) {
      probeBilmiyor = true;      /* yt-dlp bu sayfayi bilmiyor: yalniz ham dosyalar kalir */
    }
  }
  /* Kullanici (2026-09-18): "mp3 ve video formati disindaki seyler indirme
     cubugunda gozukmesin". Sayfalar kendi arayuz seslerini (success.mp3,
     open.mp3, no_input.mp3...) ve kucuk onizleme dosyalarini yayinliyor;
     bunlar kalite listesinin altinda indirilebilir gibi duruyordu.
       - gercek KALITE listesi varsa ham dosyalar HIC gosterilmez
       - yoksa yalniz video dosyalari ve 1 MB ustu ses dosyalari kalir
         (arayuz sesleri birkac yuz KB'dir) */
  /* Kullanici (2026-09-19): "400 MB ustunde olanlari da film olarak algilayabilir".
     Uzantiya bakan suzgec, adresinde uzanti OLMAYAN buyuk dosyalari (indirme
     betikleri, /download/<kimlik> bicimli adresler, uzantisiz CDN yollari)
     boyutu ne olursa olsun gizliyordu. Boyut tek basina yeterli bir ipucu:
     arayuz sesleri ve onizlemeler birkac yuz KB'dir, bu esigin yanindan bile
     gecmez. Uzantiyi DEGISTIRMIYORUZ, yalnizca bir yol daha aciyoruz. */
  const KUCUK = 1024 * 1024;
  const temiz = secenekler.length
    ? []
    : dosyaSecenekleri.filter(
        (s) => VIDEO_UZANTI.test(s.url)
            || (SES_UZANTI.test(s.url) && (s.boyut || 0) >= KUCUK)
            || (s.boyut || 0) >= BUYUK_DOSYA);
  const sonuc = [...secenekler, ...temiz];
  return { ok: true, options: sonuc, reason: sonuc.length ? "" : bosSebep() };

  /* Sirala: EN BELIRLEYICI sebep once. Liste yakalandigi halde okunamadiysa
     sorun sayfada degil erisimde; hic medya yakalanmadiysa cogu zaman video
     henuz baslatilmamistir ya da oynatici erisemedigimiz bir cercevededir. */
  function bosSebep() {
    if (listeOkunamadi) return "vpNoneProtected";
    if (listeVar) return "vpNoneNoQuality";
    if (dosyaSecenekleri.length) return "vpNoneFiltered";
    if (probeDenendi && probeBilmiyor) return "vpNoneUnknownSite";
    return "vpNoneNotStarted";
  }
}

function temizBaslik(torba) {
  if (!torba || typeof torba !== "object") return {};
  return AfuDMHeaderPolicy.temizle(Object.entries(torba));
}

async function videoIndir(cfg, sender, secenek, frameUrl) {
  if (!secenek || !/^https?:/i.test(secenek.url || "")) {
    return { ok: false, error: chrome.i18n.getMessage("notifyNoAddress") };
  }
  const referer = secenek.referer || frameUrl || sender.tab?.url || "";
  try {
    const sonuc = await sendToAfudm(cfg, {
      url: secenek.url,
      kind: secenek.kind,
      quality: secenek.quality,
      audio_only: !!secenek.audio_only,
      // HLS adresinde yt-dlp anlamli baslik bulamaz ("master"): sekme basligi kullanilir.
      title: secenek.kind === "video" && /\.(m3u8|mpd)(\?|$)/i.test(secenek.url) ? (sender.tab?.title || "") : undefined,
      /* Oynaticinin listeye gonderdigi ek basliklar (imza, Origin, X-*):
         parcalar da AYNI basliklarla istenmezse 403 doner. Cerez ve kimlik
         basliklari maestro tarafinda zaten ayiklanir. */
      headers: { ...(referer ? { Referer: referer } : {}), ...temizBaslik(secenek.ekBaslik) },
    });
    return { ok: true, pending: !!sonuc.pending };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/* --- 5) Acilir pencere istekleri ---------------------------------- */
const preflightActive = new Map();
const preflightRecent = new Map();
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  (async () => {
    const cfg = await config();
    if (message.type === "downloadPreflight") {
      const url = String(message.payload?.url || '');
      if (!cfg.enabled || !cfg.uzantiAcik || !/^(https?:|magnet:)/i.test(url)) {
        reply({ok:false}); return;
      }
      const key = `${sender.tab?.id}:${sender.frameId}:${url}`;
      const recent = preflightRecent.get(key);
      if (recent && Date.now() - recent.at < 5000) {reply(recent.result); return;}
      let operation = preflightActive.get(key);
      if (!operation) {
        operation = (async () => {
          try {
            const result = await sendToAfudm(cfg, {
              url, interactive:true, request_id:message.payload?.request_id,
              filename:message.payload?.filename,
              kind:/^magnet:/i.test(url) || /\.torrent(?:\?|$)/i.test(url) ? 'torrent' : 'http',
              headers:sender.url ? {Referer:sender.url, Origin:new URL(sender.url).origin} : {},
            });
            const accepted = {ok:true,...result};
            preflightRecent.set(key,{at:Date.now(),result:accepted});
            for (const [old, value] of preflightRecent) if (Date.now()-value.at > 5000) preflightRecent.delete(old);
            return accepted;
          } catch (error) {
            const type = handoffErrorType(error);
            const key = type === "unavailable" ? "handoffUnavailable"
              : type === "timeout" ? "handoffTimeout"
              : type === "server" ? "handoffServer"
              : type === "rejected" ? "handoffRejected" : "handoffRetry";
            const id = "afudm-handoff-error";
            handoffNotificationActions.set(id, type === "unavailable" ? "open-app" : "retry");
            notify(chrome.i18n.getMessage(key), "AfuDM", id);
            return {ok:false,retryable:true};
          }
        })();
        preflightActive.set(key,operation);
      }
      try {reply(await operation);} finally {if (preflightActive.get(key)===operation) preflightActive.delete(key);}
    } else if (message.type === "status") {
      reply({ alive: await afudmAlive(cfg), cfg });
    } else if (message.type === "media") {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      reply({ media: await medyaListesi(tab?.id ?? -1), pageUrl: tab?.url || "" });
    } else if (message.type === "add") {
      try {
        const result = await sendToAfudm(cfg, message.payload);
        reply({ ok: true, result, pending: !!result.pending });
      } catch (error) {
        reply({ ok: false, error: error.message });
      }
    } else if (message.type === "probe") {
      // Acilir pencere: bu adreste GERCEKTEN hangi cozunurlukler var?
      if (!(await afudmAlive(cfg))) {
        reply({ ok: false, error: chrome.i18n.getMessage("notifyNotRunning") });
      } else {
        try {
          const { info } = await afudmGet(cfg, "/probe?url=" + encodeURIComponent(message.url));
          reply({ ok: true, qualities: kaliteListesi(info), title: info.title || "" });
        } catch (error) {
          reply({ ok: false, error: error.message });
        }
      }
    } else if (message.type === "panelAyar") {
      /* content.js her cercevede calisir; dugmeyi cizmeden once ANA ANAHTARI,
         konumu ve bu sitenin kaydedilmis ozel yerini buradan alir. */
      reply({
        acik: cfg.uzantiAcik !== false && cfg.videoCatch !== false,
        konum: cfg.panelKonum || "ust-sag",
        ozel: (cfg.panelOzel || {})[message.origin] || null,
      });
    } else if (message.type === "panelYer") {
      // Surukleyip birakilan yer: SITE BAZINDA saklanir (her sitenin oynaticisi ayri).
      const kaynak = String(message.origin || "");
      const yerler = { ...(cfg.panelOzel || {}) };
      if (message.sil || !kaynak) {
        delete yerler[kaynak];
      } else {
        yerler[kaynak] = { x: Number(message.x) || 0, y: Number(message.y) || 0 };
      }
      // Sinirsiz buyumesin: en eski kayitlar dusurulur.
      const anahtarlar = Object.keys(yerler);
      for (const eski of anahtarlar.slice(0, Math.max(0, anahtarlar.length - 50))) {
        delete yerler[eski];
      }
      await chrome.storage.local.set({ panelOzel: yerler });
      reply({ ok: true });
    } else if (message.type === "videoPlaylists") {
      reply({ playlists: (await siraliMedya(sender))
        .filter((m) => m.kind === "hls" || m.kind === "dash").slice(0, 6).map((m) => m.url) });
    } else if (message.type === "videoOptions") {
      reply(await videoSecenekleri(cfg, sender, message.frameUrl, message.texts, message.headers));
    } else if (message.type === "videoGrab") {
      reply(await videoIndir(cfg, sender, message.option, message.frameUrl));
    } else if (message.type === "save") {
      await chrome.storage.local.set(message.cfg);
      reply({ ok: true });
    }
  })();
  return true; // asenkron yanit
});
