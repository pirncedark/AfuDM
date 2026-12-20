"""yt-dlp sarmalayici: video/ses indirme, kalite secimi, playlist.

Indirme motoru olarak aria2c'yi kullandirir (--downloader), boylece video
siteleri de cok parcali indirilir. Ilerleme, yt-dlp'nin progress-template
ciktisindan satir satir okunur.
"""
from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import tempfile
import urllib.request
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path

from core import lang, netcheck, paths
from core import proxy as _proxy
from . import mp4mux

CREATE_NO_WINDOW = 0x08000000
PROGRESS_TAG = "AFUDM"
PROGRESS_TEMPLATE = (
    PROGRESS_TAG
    + "|%(progress.downloaded_bytes)s|%(progress.total_bytes)s"
    + "|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s"
)

# ffmpeg VARKEN: en iyi video + en iyi ses ayri inip mp4'e birlestirilir.
QUALITY_FORMATS = {
    "best": "bestvideo*+bestaudio/best",
    "2160": "bestvideo[height<=2160]+bestaudio/best[height<=2160]",
    "1440": "bestvideo[height<=1440]+bestaudio/best[height<=1440]",
    "1080": "bestvideo[height<=1080]+bestaudio/best[height<=1080]",
    "720": "bestvideo[height<=720]+bestaudio/best[height<=720]",
    "480": "bestvideo[height<=480]+bestaudio/best[height<=480]",
    "audio": "bestaudio/best",
}

# ffmpeg YOKKEN: yt-dlp birlestiremez ama BIZ birlestirebiliriz (video/mp4mux.py).
# Bu yuzden iki izi de MP4 ailesinden isteriz — video mp4, ses m4a — yt-dlp ikisini
# ayri dosya olarak birakir, isi biz bitiririz.
# Son care olarak birlesik bir format, en sonda yt-dlp'nin kendi secimi durur;
# boylece hicbir kosulda sessiz video inmez.
_KENDI_MUX = ("bv*{h}[ext=mp4]+ba[ext=m4a]/"
              "best{h}[ext=mp4][acodec!=none][vcodec!=none]/"
              "best{h}[acodec!=none][vcodec!=none]/best{h}")
COMBINED_FORMATS = {
    "best": _KENDI_MUX.format(h=""),
    "2160": _KENDI_MUX.format(h="[height<=2160]"),
    "1440": _KENDI_MUX.format(h="[height<=1440]"),
    "1080": _KENDI_MUX.format(h="[height<=1080]"),
    "720": _KENDI_MUX.format(h="[height<=720]"),
    "480": _KENDI_MUX.format(h="[height<=480]"),
    "audio": "bestaudio[ext=m4a]/bestaudio/best",
}

_SPLIT_FILENAME_RE = re.compile(r"^(?P<stem>.+)\.f\d+(?P<ext>\.[^.]+)$", re.IGNORECASE)

# yt-dlp'nin ham hatasindan KULLANICIYA giden tek cumle.
# Kural: ham metin her zaman korunur (`error` alani + gunluk + `ham_hata`),
# ekranda gorunen metin ise "ne oldu + ne yapmali" (Afu basitlik kurali 4).
# SIRA ONEMLI: en ozel ipucu once denenir, yoksa genel olan yutar —
#   "Sign in to confirm you're not a bot" -> once "oturum", "gizli" degil
#   "Video unavailable. This video is private or deleted" -> once "bulunamadi"
# Metinler BILEREK ASCII (dosyanin gorunur uslubuna uyar; bkz. headless.py).
# Not: bu tablo yereldir; core/lang.py sozlugu + ui/i18n.js'e tasinmasi
# ayri bir gorev konusudur (core/lang.py bu gorevde yazilabilir degil).
_HATA_CUMLERI: tuple[tuple[tuple[str, ...], tuple[str, str]], ...] = (
    (("not a bot", "sign in to confirm", "confirm you"),
     ("Bot kontrolu istiyor; site oturumuyla tekrar deneyin.",
      "The site wants a bot check; sign in on the site and try again.")),
    (("unavailable", "does not exist", "no such video"),
     ("Video bulunamadi; adresi kontrol edip baska bir video deneyin.",
      "Video not found; check the link and try another video.")),
    (("has been removed", "removed by the uploader", "video was removed"),
     ("Video kaldirilmis; baska bir video deneyin.",
      "This video was removed; try another video.")),
    (("private", "sign in if you", "members-only", "join this channel"),
     ("Video gizli; siteye giris yapip tekrar deneyin.",
      "This video is private; sign in on the site and try again.")),
    (("age-restricted", "age restricted", "confirm your age"),
     ("Video yas sinirli; siteye giris yapip tekrar deneyin.",
      "This video is age restricted; sign in on the site and try again.")),
    (("not made this video available", "not available in your country",
      "blocked it in your country", "geo restricted", "geo-restricted"),
     ("Video bu bolgede kapali; VPN kullanip tekrar deneyin.",
      "This video is blocked in your country; use a VPN and try again.")),
    (("429", "too many requests", "rate limit"),
     ("Cok fazla istek gonderildi; biraz bekleyip tekrar deneyin.",
      "Too many requests; wait a moment and try again.")),
    (("403", "forbidden"),
     ("Site erisimi engelledi; baglantiyi yeniden kurup tekrar deneyin.",
      "The site blocked access; renew the connection and try again.")),
    (("is live", "live event", "premieres in", "post-live", "will begin in"),
     ("Video canli yayinda; yayin bitince tekrar indirin.",
      "This video is live; download it after the stream ends.")),
    (("500", "502", "503", "504", "internal server error", "bad gateway",
      "service unavailable", "timed out", "timeout", "connection",
      "unable to connect", "temporary failure", "name resolution",
      "getaddrinfo", "network is unreachable", "remote end closed",
      "ssl", "fragmented"),
     ("Baglantiyi kuramadik; interneti kontrol edip tekrar deneyin.",
      "Could not open the connection; check your internet and try again.")),
)
_HATA_VARSILAN = ("Video indirilemedi; adresi kontrol edip tekrar deneyin.",
                  "Could not download the video; check the link and try again.")


def birlesik_dosya_bul(dest_dir: str | Path, filename: str) -> Path | None:
    """Eski yt-dlp parca adindan diskteki birlesik ciktiyi bulur."""
    if not filename:
        return None
    klasor = Path(dest_dir)
    eslesme = _SPLIT_FILENAME_RE.match(filename)
    if not eslesme:
        mevcut = klasor / filename
        try:
            mevcut.resolve().relative_to(klasor.resolve())
        except (OSError, ValueError):
            return None
        return mevcut if mevcut.is_file() else None
    govde = eslesme.group("stem")
    adaylar = []
    for uzanti in (".mp4", ".mkv", ".webm"):
        aday = klasor / (govde + uzanti)
        try:
            aday.resolve().relative_to(klasor.resolve())
        except (OSError, ValueError):
            continue
        if aday.is_file():
            adaylar.append(aday)
    if not adaylar:
        return None
    oncelik = {".mp4": 2, ".mkv": 1, ".webm": 0}
    return max(adaylar, key=lambda p: (p.stat().st_mtime_ns, oncelik[p.suffix.lower()]))


def ffmpeg_hazir() -> bool:
    """engine/ffmpeg.exe (veya sistemdeki ffmpeg) var mi?"""
    return Path(paths.ffmpeg_exe()).exists()


def format_secimi(quality: str, audio_only: bool, birlestirilebilir: bool) -> str:
    """yt-dlp'ye verilecek -f ifadesi.

    birlestirilebilir=False ise ayri video+ses ISTENMEZ; yoksa kullanici
    sessiz video indirir. Bu, ffmpeg'siz (cekirdek) kurulumun davranisidir.
    """
    if audio_only or quality == "audio":
        quality = "audio"
    if quality and quality.isdigit() and quality not in QUALITY_FORMATS:
        # Video panelinden gelen keyfi yukseklik (360, 540...): tabloda yoksa
        # "best"e DUSMESIN, o yukseklige gore sec.
        h = f"[height<={int(quality)}]"
        if birlestirilebilir:
            return f"bestvideo{h}+bestaudio/best{h}"
        return _KENDI_MUX.format(h=h)
    tablo = QUALITY_FORMATS if birlestirilebilir else COMBINED_FORMATS
    return tablo.get(quality, tablo["best"])


def guvenli_ad(ad: str, sinir: int = 150) -> str:
    """Windows dosya adinda yasak karakterleri at, sonundaki nokta/bosluk kirp."""
    temiz = "".join("_" if ch in '<>:"/\|?*' or ord(ch) < 32 else ch for ch in ad)
    temiz = " ".join(temiz.split())[:sinir].rstrip(". ")
    return temiz or "video"


def ytdlp_path() -> str:
    """Portable: engine/yt-dlp.exe; yoksa sistemdeki yt-dlp."""
    return paths.ytdlp_exe()


def available() -> bool:
    try:
        subprocess.run(
            [ytdlp_path(), "--version"],
            capture_output=True,
            timeout=20,
            creationflags=CREATE_NO_WINDOW,
        )
        return True
    except (OSError, subprocess.SubprocessError):
        return False


def version() -> str:
    try:
        out = subprocess.run(
            [ytdlp_path(), "--version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
            creationflags=CREATE_NO_WINDOW,
        )
        return out.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def is_video_site(url: str) -> bool:
    """Dosya linki mi, video sayfasi mi? Kaba ama pratik ayrim."""
    lowered = url.lower().split("?")[0]
    if lowered.endswith(
        (
            ".zip", ".rar", ".7z", ".exe", ".msi", ".iso", ".pdf", ".apk",
            ".dmg", ".tar", ".gz", ".torrent", ".deb", ".rpm", ".img",
        )
    ):
        return False
    if url.startswith("magnet:"):
        return False
    hints = (
        "youtube.com", "youtu.be", "instagram.com", "tiktok.com", "twitter.com",
        "x.com", "facebook.com", "vimeo.com", "dailymotion.com", "twitch.tv",
        "reddit.com", "soundcloud.com", "bilibili.com", "odnoklassniki",
        "vk.com", "pinterest.com", "linkedin.com", "threads.net", "rumble.com",
    )
    if any(h in lowered for h in hints):
        return True
    return ".m3u8" in lowered or ".mpd" in lowered


def _head_boyut(fmt: dict) -> int | None:
    """Bicim URL'sine HEAD atip Content-Length'i okur (3 sn)."""
    url = fmt.get("url") or ""
    if not url.startswith(("http://", "https://")):
        return None
    try:
        req = urllib.request.Request(url, method="HEAD", headers=fmt.get("http_headers") or {})
        with urllib.request.urlopen(req, timeout=3) as resp:
            n = int(resp.headers.get("Content-Length") or 0)
        return n or None
    except Exception:
        return None


def _boyut_doldur(formats: list, ham: list, duration) -> None:
    """filesize bos kalan bicimleri sirayla tbr*sure/8 ve HEAD ile doldurur (tahmin: filesize_approx)."""
    eksik = []
    for out, fmt in zip(formats, ham):
        if out.get("filesize"):
            continue
        tbr = fmt.get("tbr")
        if tbr and duration:
            out["filesize"] = int(float(tbr) * 1000 * float(duration) / 8)
            out["filesize_approx"] = True
        else:
            eksik.append((out, fmt))
    eksik = eksik[:6]
    if not eksik:
        return
    with ThreadPoolExecutor(max_workers=6) as ex:
        for (out, _), n in zip(eksik, ex.map(lambda e: _head_boyut(e[1]), eksik)):
            if n:
                out["filesize"] = n
                out["filesize_approx"] = True


def probe(url: str, timeout: float = 90.0) -> dict:
    """Video bilgisi + format listesi (indirmeden once kalite secimi icin)."""
    cmd = [
        ytdlp_path(), "-J", "--no-warnings", "--no-playlist",
        # --encoding OLMADAN yt-dlp ciktisini Windows konsol kod sayfasiyla yazar
        # ve Turkce harfler '?' olur ("KANALI GERI" -> "KANALI GER?"); OLCULDU.
        "--encoding", "utf-8",
        "--flat-playlist", url,
    ]
    proc = subprocess.run(
        cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=timeout, creationflags=CREATE_NO_WINDOW,
    )
    if proc.returncode != 0:
        raise RuntimeError((proc.stderr or "yt-dlp bilgi alamadi").strip()[:500])
    data = json.loads(proc.stdout)
    formats = []
    for fmt in data.get("formats") or []:
        formats.append(
            {
                "id": fmt.get("format_id"),
                "ext": fmt.get("ext"),
                "height": fmt.get("height"),
                # Genislik de lazim: genis ekran videoda yukseklik 606 gibi
                # cikiyor ve "606p" kullaniciya hicbir sey anlatmiyor.
                "width": fmt.get("width"),
                "fps": fmt.get("fps"),
                "vcodec": fmt.get("vcodec"),
                "acodec": fmt.get("acodec"),
                "filesize": fmt.get("filesize") or fmt.get("filesize_approx"),
                "note": fmt.get("format_note"),
            }
        )
        if not fmt.get("filesize") and formats[-1]["filesize"]:
            formats[-1]["filesize_approx"] = True
    _boyut_doldur(formats, data.get("formats") or [], data.get("duration"))
    return {
        "title": data.get("title") or url,
        "duration": data.get("duration"),
        "thumbnail": data.get("thumbnail"),
        "uploader": data.get("uploader"),
        "is_playlist": data.get("_type") == "playlist",
        "entries": len(data.get("entries") or []) if data.get("entries") else 0,
        "formats": formats,
    }


@dataclass
class VideoJob:
    """Calisan bir yt-dlp indirmesi. aria2 GID'i yoktur; id'si 'yt:<n>' olur."""

    job_id: str
    url: str
    dest_dir: str
    quality: str = "best"
    audio_only: bool = False
    playlist: bool = False
    title: str = ""
    proc: subprocess.Popen | None = None
    status: str = "active"          # active | paused | complete | error | removed
    error: str = ""
    # yt-dlp'nin ham ciktisi; `error` ham metni korur (gunluk/ayiklama sozlesmesi),
    # `kullanici_hata()` bu metinden tek cumle uretir. Birlestirme/ffmpeg notu
    # gibi elle yazilan hatalarda ham_hata BOS kalir ve kullanici metni gecer.
    ham_hata: str = ""
    downloaded: int = 0
    total: int = 0
    speed: int = 0
    eta: int = 0
    filename: str = ""
    dil: str = "auto"               # hata metinleri bu dilde yazilir
    parca_dosyalari: list[str] = field(default_factory=list)  # ffmpeg'siz birlestirme icin
    ffmpeg_vardi: bool = True       # is baslarken ffmpeg var miydi (hata metni icin)
    cookie_file: str = ""           # tarayicidan gelen oturum cerezleri (core/cerez.py)
    user_agent: str = ""
    headers: dict = field(default_factory=dict)  # Referer vb. (gomulu oynaticilar ister)
    proxy: str = ""                 # yt-dlp --proxy girisi (Network Core); bossa dogrudan
    dosya_adi: str = ""             # sayfa basligi; bossa yt-dlp'nin basligi
    # --- v1.6 Video Pro --------------------------------------------------
    # Hepsi varsayilan BOS/False: dolular haric komut uretimine HICBIR etkisi
    # yoktur (eski build_cmd ciktisi birebir korunur).
    altyazi_diller: str = ""        # --write-subs --sub-langs <deger> (orn. "tr,en")
    oto_altyazi: bool = False       # --write-auto-subs (otomatik .vtt altyazilari)
    altyazi_goem: bool = False      # --embed-subs (ffmpeg ister; yoksa atlanir)
    kucuk_resim: str = ""           # "goem" => --embed-thumbnail, "dosya" => --write-thumbnail
    ustveri_goem: bool = False      # --embed-metadata (ffmpeg ister; yoksa atlanir)
    bolumler: str = ""              # "goem" => --embed-chapters, "ayir" => --split-chapters
    sponsorblock: str = ""          # --sponsorblock-remove <deger> (orn. "sponsor,selfpromo")
    bolum_araligi: str = ""         # --download-sections "*<deger>" (orn. "00:01:00-00:02:30")
    kapsayici: str = ""             # --merge-output-format <deger> (bossa mevcut "mp4")
    ses_formati: str = ""           # audio_only --audio-format <deger> (bossa "mp3")
    dosya_sablonu: str = ""         # -o sablonu (bossa MEVCUT davranis aynen)
    tarayici_cerezi: str = ""       # --cookies-from-browser <deger>; cookie_file ile ayni anda degil
    started_at: float = field(default_factory=time.time)
    finished_at: float = 0.0
    _thread: threading.Thread | None = None
    _stop: bool = False
    # aria2c dis indirici dusunce yt-dlp'nin KENDI indiricisiyle bir kez daha denenir
    _yedek_denendi: bool = False
    # 403'te tarayici cerezleri olmadan bir kez daha denenir (bkz. _pump)
    _cerezsiz_denendi: bool = False
    _aria2c: str | None = None

    # --- komut kurulumu ---------------------------------------------------
    def build_cmd(self, aria2c: str | None = None, ffmpeg_var: bool | None = None,
                  dis_indirici: bool = True, cerezsiz: bool = False) -> list[str]:
        aria2c = (aria2c or str(paths.ARIA2C)) if dis_indirici else ""
        # ffmpeg yoksa birlestirme de mp3'e cevirme de yapilamaz; format secimi buna gore.
        ffmpeg_var = ffmpeg_hazir() if ffmpeg_var is None else ffmpeg_var
        self.ffmpeg_vardi = ffmpeg_var
        fmt = format_secimi(self.quality, self.audio_only, ffmpeg_var)
        govde = "%(title).150B"
        if self.dosya_adi:
            # Sablonda % ozel: kullanici metnindeki % iki katlanir.
            govde = guvenli_ad(self.dosya_adi).replace("%", "%%")
        out_tpl = str(Path(self.dest_dir) / f"{govde}.%(ext)s")
        if self.playlist:
            out_tpl = str(
                Path(self.dest_dir)
                / "%(playlist_title).80B"
                / "%(playlist_index)03d - %(title).120B.%(ext)s"
            )
        if self.dosya_sablonu:
            # Kullanici sablonu HAM gider: "%(...)s" yer degistiricileri
            # guvenli_ad'in % kacisindan GECMEZ (yoksa sablon bozulur).
            out_tpl = self.dosya_sablonu
        cmd = [
            ytdlp_path(),
            "--newline",
            "--no-warnings",
            # Ciktinin kodlamasi: bkz. probe(). Dosya adi satiri buradan okunuyor.
            "--encoding", "utf-8",
            "--progress",
            "--progress-template", PROGRESS_TEMPLATE,
            "--continue",
            "--no-overwrites",
            "--retries", "10",
            "--fragment-retries", "10",
            "--concurrent-fragments", "8",
            "-o", out_tpl,
            "-f", fmt,
        ]
        if ffmpeg_var:
            cmd += ["--ffmpeg-location", paths.ffmpeg_dir()]
            if self.audio_only or self.quality == "audio":
                # v1.6: ses bicimi secilebilir; bossa mevcut mp3 kalir.
                ses = self.ses_formati or "mp3"
                cmd += ["--extract-audio", "--audio-format", ses, "--audio-quality", "0"]
            else:
                # v1.6: kapsayici secilebilir; bossa mevcut mp4 kalir.
                kab = self.kapsayici or "mp4"
                cmd += ["--merge-output-format", kab]
        # --- v1.6 Video Pro bayraklari (hepsi BOS olmadikca eklenmez) ------
        if self.altyazi_diller:
            cmd += ["--write-subs", "--sub-langs", self.altyazi_diller]
        if self.oto_altyazi:
            cmd += ["--write-auto-subs"]
        # --embed-* ffmpeg ister; is basarili kalsin ama kayda gorunur not dus.
        if not ffmpeg_var and (
            self.altyazi_goem or self.kucuk_resim == "goem"
            or self.ustveri_goem or self.bolumler == "goem"
        ):
            self.error = lang.t("note.ffmpegEmbedSkipped", self.dil)
        if ffmpeg_var and self.altyazi_goem:
            cmd += ["--embed-subs"]
        if ffmpeg_var and self.kucuk_resim == "goem":
            cmd += ["--embed-thumbnail"]
        elif self.kucuk_resim == "dosya":
            cmd += ["--write-thumbnail"]
        if ffmpeg_var and self.ustveri_goem:
            cmd += ["--embed-metadata"]
        if ffmpeg_var and self.bolumler == "goem":
            cmd += ["--embed-chapters"]
        elif self.bolumler == "ayir":
            cmd += ["--split-chapters"]
        if self.sponsorblock:
            cmd += ["--sponsorblock-remove", self.sponsorblock]
        if self.bolum_araligi:
            cmd += ["--download-sections", "*" + self.bolum_araligi]
        cmd += ["--yes-playlist"] if self.playlist else ["--no-playlist"]
        if self.cookie_file and not cerezsiz:
            cmd += ["--cookies", self.cookie_file]
        elif self.tarayici_cerezi and not cerezsiz:
            # cookie_file onceliklidir; tarayici cerezi yalniz o bosken gider.
            cmd += ["--cookies-from-browser", self.tarayici_cerezi]
        if self.user_agent and not cerezsiz:
            cmd += ["--user-agent", self.user_agent]
        for anahtar, deger in ({} if cerezsiz else (self.headers or {})).items():
            if anahtar.lower() == "referer":
                cmd += ["--referer", str(deger)]
            elif anahtar.lower() not in ("cookie", "user-agent"):
                cmd += ["--add-header", f"{anahtar}:{deger}"]
        if aria2c and Path(aria2c).exists():
            # Video parcalarini da cok baglantili indir.
            # IPv6 yoksa aria2c AAAA adresini deneyip "network unreachable" ile
            # indirmeyi iptal eder; bayrak calisma aninda olculur (netcheck).
            extra = " ".join(netcheck.aria2_ipv6_args())
            args = "aria2c:-x16 -s16 -k1M --file-allocation=none --console-log-level=error"
            if extra:
                args += " " + extra
            if self.proxy:
                # aria2c dis indiricinin de proxy'den gecmesi gerekir; yt-dlp'nin
                # kendi --proxy'si indiriciye aktarilmaz.
                try:
                    p = _proxy.parcala(self.proxy)
                    args += " " + _proxy.komut_secenekleri(p)
                except ValueError:
                    pass  # gecersiz ise indirici prostysiz calisir; yt-dlp hatayi kendisi verir
            cmd += ["--downloader", aria2c, "--downloader-args", args]
        if self.proxy:
            cmd += ["--proxy", self.proxy]
        cmd.append(self.url)
        return cmd

    # --- calistirma -------------------------------------------------------
    def start(self, aria2c: str | None = None, on_update=None,
              ffmpeg_var: bool | None = None) -> None:
        Path(self.dest_dir).mkdir(parents=True, exist_ok=True)
        self._aria2c = aria2c
        self._yedek_denendi = False
        self._cerezsiz_denendi = False
        self.proc = subprocess.Popen(
            self.build_cmd(aria2c, ffmpeg_var),
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            creationflags=CREATE_NO_WINDOW,
        )
        self._thread = threading.Thread(
            target=self._pump, args=(on_update,), daemon=True
        )
        self._thread.start()

    _DEST_RE = re.compile(
        r"\[(?P<tag>download|Merger|VideoRemuxer|VideoConvertor|ExtractAudio|Fixup[^\]]*)\]"
        r"(?:"
        r".*(?:(?:Destination:|\bto\b|\binto\b)\s*(?P<target>.+)"
        r"|\bof\s+(?P<quoted>\"[^\"]+\"))"
        r"|(?P<already>.+?)\s+has already been downloaded)$"
    )
    # aria2c dis indirici olarak calisirken yt-dlp kendi ilerleme satirini
    # BASMAZ; aktaran aria2c oldugu icin ilerleme onun ozet satirindan gelir:
    #   [#da19cb 2.8MiB/9.7MiB(29%) CN:10 DL:3.3MiB ETA:2s]
    _ARIA_RE = re.compile(
        r"\[#\w+\s+(?P<done>[\d.]+)(?P<du>[KMGT]?i?B)"
        r"/(?P<total>[\d.]+)(?P<tu>[KMGT]?i?B)"
        r"\((?P<pct>\d+)%\)"
        r"(?:\s+CN:(?P<cn>\d+))?"
        r"(?:\s+DL:(?P<dl>[\d.]+)(?P<su>[KMGT]?i?B))?"
        r"(?:\s+ETA:(?P<eta>\S+?))?\]"
    )
    _UNITS = {"B": 1, "KiB": 1024, "MiB": 1024**2, "GiB": 1024**3, "TiB": 1024**4,
              "KB": 1000, "MB": 1000**2, "GB": 1000**3, "TB": 1000**4}

    @classmethod
    def _bytes(cls, amount: str, unit: str) -> int:
        try:
            return int(float(amount) * cls._UNITS.get(unit, 1))
        except ValueError:
            return 0

    @staticmethod
    def _eta_seconds(text: str | None) -> int:
        """aria2c ETA'si '2s', '1m30s', '1h2m' bicimlerinde gelir."""
        if not text:
            return 0
        total = 0
        for value, unit in re.findall(r"(\d+)([hms])", text):
            total += int(value) * {"h": 3600, "m": 60, "s": 1}[unit]
        return total

    def _parse_aria(self, line: str) -> bool:
        match = self._ARIA_RE.search(line)
        if not match:
            return False
        data = match.groupdict()
        self.downloaded = self._bytes(data["done"], data["du"])
        self.total = self._bytes(data["total"], data["tu"]) or self.total
        if data.get("dl"):
            self.speed = self._bytes(data["dl"], data["su"])
        self.eta = self._eta_seconds(data.get("eta"))
        return True

    def _pump(self, on_update) -> None:
        """Cikti okunur; aria2c ile dusen is yt-dlp'nin KENDI indiricisiyle tekrarlanir.

        aria2c dis indirici bazi CDN'lerde (olculdu: googlevideo) 403 alip
        "exited with code 22" diyor; ayni adres yt-dlp'nin kendi indiricisiyle
        sorunsuz iniyor. Kullaniciya hata gostermeden once bir kez daha denenir:
        hiz icin aria2c, olmazsa calisan yol."""
        while True:
            code, tail = self._akisi_oku(on_update)
            if self._stop:
                self.status = "removed"
                break
            if code == 0:
                if not self.ffmpeg_vardi:
                    self._kendi_birlestir(on_update)
                self._birlesik_dosya_kontrol()
                self.status = "complete"
                if self.total:
                    self.downloaded = self.total
                break
            # Yalniz BELLI hatalarda tekrarla: "video yok/ozel" gibi kalici
            # hatalarda ikinci kosu bosuna zaman kaybi olur.
            karar = self.yedek_karari(
                " ".join(tail[-6:]),
                aria2c_var=self._dis_indirici_vardi(),
                cerez_var=bool(self.cookie_file or self.tarayici_cerezi),
                aria_denendi=self._yedek_denendi,
                cerezsiz_denendi=self._cerezsiz_denendi,
            )
            if karar:
                if karar == "aria2c":
                    self._yedek_denendi = True
                else:
                    self._cerezsiz_denendi = True
                self.downloaded = 0
                self.speed = 0
                self.parca_dosyalari.clear()
                try:
                    self.proc = subprocess.Popen(
                        self.build_cmd(self._aria2c, self.ffmpeg_vardi,
                                       dis_indirici=not self._yedek_denendi,
                                       cerezsiz=self._cerezsiz_denendi),
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        bufsize=1,
                        creationflags=CREATE_NO_WINDOW,
                    )
                    if on_update:
                        on_update(self)
                    continue
                except OSError:
                    pass                      # yedek de baslatilamadi: hatayi yaz
            self.status = "error"
            ham = " / ".join(tail[-3:])[:500] or f"yt-dlp cikis kodu {code}"
            self.ham_hata = ham
            self.error = self.anlasilir_hata(ham)
            break
        self.speed = 0
        self.finished_at = time.time()
        if on_update:
            on_update(self)

    @staticmethod
    def yedek_karari(metin: str, aria2c_var: bool, cerez_var: bool,
                     aria_denendi: bool, cerezsiz_denendi: bool) -> str:
        """Dusen kosudan sonra NE denenecek: "aria2c" | "cerezsiz" | "" (pes et).

        Yalniz BU IKI hatada tekrar denenir; "video yok/ozel/silinmis" gibi
        kalici hatalarda ikinci kosu bosuna beklemedir (olculdu: 2 sn).
          - aria2c dis indirici 403 alip "exited with code 22" diyor
            -> yt-dlp'nin kendi indiricisiyle tekrar
          - tarayici cerezleriyle YouTube 403 veriyor (olculdu; cerezsiz ayni
            video iniyor) -> cerezsiz tekrar. Cerezi kaldirmiyoruz: giris
            gerektiren sitelerde SART.
        """
        if aria2c_var and not aria_denendi and "aria2c exited" in metin:
            return "aria2c"
        if cerez_var and not cerezsiz_denendi and "403" in metin:
            return "cerezsiz"
        return ""

    def _dis_indirici_vardi(self) -> bool:
        """Dusen kosuda aria2c dis indirici kullanildi mi?"""
        yol = self._aria2c or str(paths.ARIA2C)
        return bool(yol) and Path(yol).exists()

    def _akisi_oku(self, on_update) -> tuple[int, list[str]]:
        assert self.proc is not None
        tail: list[str] = []
        buffer = ""
        stream = self.proc.stdout
        assert stream is not None
        while True:
            chunk = stream.read(256)
            if not chunk:
                break
            buffer += chunk
            # aria2c ilerlemeyi \r ile gunceller, yt-dlp \n kullanir: ikisini de bol
            parts = re.split(r"[\r\n]", buffer)
            buffer = parts.pop()
            for line in parts:
                line = line.strip()
                if not line:
                    continue
                if line.startswith(PROGRESS_TAG + "|"):
                    self._parse_progress(line)
                    if on_update:
                        on_update(self)
                    continue
                if self._parse_aria(line):
                    if on_update:
                        on_update(self)
                    continue
                self._hedef_satirini_isle(line)
                tail.append(line)
                del tail[:-30]
        if buffer.strip():
            kalan = buffer.strip()
            if not self._parse_aria(kalan):
                self._hedef_satirini_isle(kalan)
                tail.append(kalan)
        return self.proc.wait(), tail

    def _hedef_satirini_isle(self, line: str) -> None:
        match = self._DEST_RE.search(line)
        if not match:
            return
        hedef = (match.group("target") or match.group("quoted")
                 or match.group("already") or "").strip()
        if len(hedef) >= 2 and hedef[0] == hedef[-1] == '"':
            hedef = hedef[1:-1]
        if not hedef:
            return
        self.filename = Path(hedef).name
        if match.group("tag") == "download" and hedef not in self.parca_dosyalari:
            self.parca_dosyalari.append(hedef)

    def _birlesik_dosya_kontrol(self) -> None:
        """Eksik parca adi kaldiysa son birlesik dosyaya don."""
        bulunan = birlesik_dosya_bul(self.dest_dir, self.filename)
        if not bulunan:
            return
        size = bulunan.stat().st_size
        self.filename = bulunan.name
        self.total = size
        self.downloaded = size

    @staticmethod
    def _num(value: str) -> int:
        try:
            if value in ("NA", "None", ""):
                return 0
            return int(float(value))
        except (TypeError, ValueError):
            return 0

    def _parse_progress(self, line: str) -> None:
        parts = line.split("|")
        if len(parts) < 6:
            return
        _, done, total, total_est, speed, eta = parts[:6]
        self.downloaded = self._num(done)
        self.total = self._num(total) or self._num(total_est) or self.total
        self.speed = self._num(speed)
        self.eta = self._num(eta)

    def _kendi_birlestir(self, on_update=None) -> None:
        """ffmpeg yokken iki izi KENDI birlestiricimizle tek mp4'e cevirir.

        yt-dlp ffmpeg bulamayinca "formatlar birlestirilmeyecek" deyip iki dosyayi
        (ornegin Baslik.f137.mp4 + Baslik.f140.m4a) OLDUGU GIBI birakir. Burasi o
        iki dosyayi alip tek dosya yapar ve parcalari siler.

        Basarisiz olursa indirmeyi HATAYA DUSURMEZ: parcalar diskte kalir, kullanici
        en azindan videoya ve sese ayri ayri sahiptir."""
        if len(self.parca_dosyalari) != 2:
            return
        yollar = [Path(d) for d in self.parca_dosyalari]
        if not all(y.exists() for y in yollar):
            return
        try:
            izler = [(y, mp4mux.izi_oku(y)) for y in yollar]
        except Exception:
            return          # MP4 ailesinden degil (webm vb.) — dokunma
        video = next((y for y, iz in izler if iz.tur == "vide"), None)
        ses = next((y for y, iz in izler if iz.tur == "soun"), None)
        if video is None or ses is None:
            return
        # "Baslik.f137.mp4" -> "Baslik.mp4"
        taban = re.sub(r"\.f\d+$", "", video.stem)

        def aday(sayi: int) -> Path:
            if sayi == 0:
                return video.with_name(taban + ".mp4")
            ek = " (birlesik)" if sayi == 1 else " (birlesik %d)" % sayi
            return video.with_name(taban + ek + ".mp4")

        # Var olan birlesik cikti EZILMEZ: numaralandirilmis bos ad ara
        # ("Baslik (birlesik).mp4" doluysa "Baslik (birlesik 2).mp4").
        hedef = aday(0)
        for sayi in range(1, 1000):
            if not hedef.exists() and hedef not in (video, ses):
                break
            hedef = aday(sayi)
        gecici: Path | None = None
        try:
            # Once bos gecici dosyaya yaz, sonra ATOMIK olarak hedefe tasi:
            # yazma yarida kesilirse onceki dosya bozulmaz.
            tutamak = tempfile.NamedTemporaryFile(
                dir=str(hedef.parent), prefix=taban[:40] + ".", suffix=".yarim",
                delete=False)
            gecici = Path(tutamak.name)
            tutamak.close()
            mp4mux.birlestir(video, ses, gecici)
            os.replace(gecici, hedef)
            gecici = None
            for y in (video, ses):
                try:
                    y.unlink()
                except OSError:
                    pass
            self.filename = hedef.name
            if on_update:
                on_update(self)
        except Exception as exc:
            # Parcalar duruyor; kullanici kaybetmesin diye sessizce birak.
            self.error = "birlestirilemedi: %s" % str(exc)[:160]
        finally:
            if gecici is not None:
                try:
                    gecici.unlink()
                except OSError:
                    pass

    def anlasilir_hata(self, ham: str) -> str:
        """yt-dlp'nin ham hatasini kullanicinin anlayacagi cumleye cevirir.

        En sik durum: ffmpeg yokken YouTube'dan video istemek. YouTube artik
        ses+video birlesik format VERMIYOR (2026 olcumu), bu yuzden birlestirici
        olmadan istenen format bulunamiyor. Ham mesaj ("Requested format is not
        available") kullaniciya hicbir sey anlatmiyor.

        SOZLESME: ffmpeg disi her ham metin OLDU GIBI doner (tests/format_test.py
        bunu zorunlu kilar); yalniz gunluge yazilir. Ekranda gosterilecek tek
        cumleyi `kullanici_hata()` uretir."""
        if "requested format is not available" in ham.lower() and not self.ffmpeg_vardi:
            anahtar = "err.needFfmpegAudio" if self.audio_only else "err.needFfmpeg"
            return lang.t(anahtar, self.dil)
        if ham:
            logging.getLogger(__name__).warning("yt-dlp hatasi: %s", ham)
        return ham

    def kullanici_hata(self) -> str:
        """Kullaniciya giden HATA METNI: tek cumle, ne oldu + ne yapmali.

        `ham_hata` doluysa (gercek yt-dlp hatasi) ipucuna gore metin secilir;
        `ham_hata` bos ise elle yazilmis hata (birlestirme, ffmpeg notu)
        oldugu gibi gecer."""
        if not self.ham_hata or not self.error:
            return self.error
        if self.error != self.ham_hata:
            return self.error          # zaten anlasilir metne cevrildi (ffmpeg notu)
        kucuk = self.ham_hata.lower()
        for ipuclari, (tr_metin, en_metin) in _HATA_CUMLERI:
            if any(ipuc in kucuk for ipuc in ipuclari):
                return tr_metin if lang.resolve(self.dil) == "tr" else en_metin
        return _HATA_VARSILAN[0] if lang.resolve(self.dil) == "tr" else _HATA_VARSILAN[1]

    # --- kontrol ----------------------------------------------------------
    def stop(self) -> None:
        self._stop = True
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        self.status = "removed"

    def display_title(self) -> str:
        """Gosterilecek baslik: yt-dlp cikti sablonu "%(title)s.%(ext)s" oldugu
        icin dosya adinin govdesi videonun GERCEK basligidir. Dosya adi daha
        bilinmiyorsa eklerken tahmin edilen ada, o da yoksa URL'e duseriz."""
        if self.filename:
            stem = Path(self.filename).stem
            if stem:
                return stem
        return self.title or self.url

    def to_dict(self) -> dict:
        total = self.total or 0
        done = self.downloaded or 0
        # Anlik hiz her tiklamada ziplar; basindan ortalama hiz ve gecen sure
        # kullanicinin "ne kadar indi / ne kadar surecak" sorusunu sabit cevaplar.
        elapsed = max(time.time() - self.started_at, 1.0)
        avg_speed = int(done / elapsed) if done else 0
        return {
            "gid": self.job_id,
            "kind": "video",
            "status": self.status,
            "title": self.display_title(),
            "filename": self.filename,
            "totalLength": total,
            "completedLength": self.downloaded,
            "downloadSpeed": self.speed,
            "avgSpeed": avg_speed,
            "elapsed": int(elapsed),
            "remaining": max(total - done, 0),
            "uploadSpeed": 0,
            "connections": 0,
            "numSeeders": 0,
            "eta": self.eta,
            "dir": self.dest_dir,
            "errorMessage": self.kullanici_hata(),
            "source": self.url,
        }
