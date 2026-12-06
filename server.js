const express = require('express');
const cors = require('cors');
const path = require('path');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');

const app = express();
const PORT = process.env.PORT || 3000;
const YTDLP_PATH = process.env.YTDLP_PATH || (process.platform === 'win32' ? path.join(__dirname, 'yt-dlp.exe') : 'yt-dlp');
const YTDLP_PROXY = (process.env.YTDLP_PROXY || '').trim();
const YTDLP_PLAYER_CLIENT = (process.env.YTDLP_PLAYER_CLIENT || '').trim();
const COOKIES_PATH = path.join(__dirname, 'cookies.txt');

/** Inspect YouTube auth cookie presence without exposing secret cookie values. */
function inspectCookiesStatus() {
  if (!fs.existsSync(COOKIES_PATH)) {
    return { exists: false, hasYoutubeLoginInfo: false, hasYoutubeSid: false };
  }
  try {
    const lines = fs.readFileSync(COOKIES_PATH, 'utf8').split(/\r?\n/);
    let hasYoutubeLoginInfo = false;
    let hasYoutubeSid = false;
    for (const line of lines) {
      let raw = line;
      if (raw.startsWith('#HttpOnly_')) {
        raw = raw.slice('#HttpOnly_'.length);
      } else if (!raw || raw.startsWith('#')) {
        continue;
      }
      const parts = raw.split('\t');
      if (parts.length < 7) continue;
      const domain = parts[0];
      const name = parts[5];
      if (domain === '.youtube.com' || domain === 'www.youtube.com' || domain === 'youtube.com') {
        if (name === 'LOGIN_INFO') hasYoutubeLoginInfo = true;
        if (name === 'SAPISID' || name === '__Secure-1PAPISID' || name === '__Secure-3PAPISID') {
          hasYoutubeSid = true;
        }
      }
    }
    return { exists: true, hasYoutubeLoginInfo, hasYoutubeSid };
  } catch (e) {
    return { exists: true, hasYoutubeLoginInfo: false, hasYoutubeSid: false };
  }
}

/** Copy cookies.txt to a per-request temp file so yt-dlp cannot overwrite or corrupt the source file. */
function prepareCookieCopy(tempId) {
  if (!fs.existsSync(COOKIES_PATH)) return null;
  const tempCookiePath = path.join(os.tmpdir(), `donat_cookies_${tempId}.txt`);
  try {
    fs.copyFileSync(COOKIES_PATH, tempCookiePath);
    return tempCookiePath;
  } catch (e) {
    return null;
  }
}

function removeFileQuietly(filePath) {
  if (!filePath) return;
  fs.unlink(filePath, () => {});
}

function buildBaseYtdlpArgs(tempCookiePath) {
  const args = [
    '--no-playlist',
    '--js-runtimes', 'deno',
    '--js-runtimes', `node:${process.execPath}`,
    '--remote-components', 'ejs:github'
  ];
  if (tempCookiePath) {
    args.push('--cookies', tempCookiePath);
  }
  if (YTDLP_PROXY) {
    args.push('--proxy', YTDLP_PROXY);
  }
  if (YTDLP_PLAYER_CLIENT) {
    args.push('--extractor-args', `youtube:player_client=${YTDLP_PLAYER_CLIENT}`);
  }
  return args;
}

/** Map yt-dlp stderr to an actionable Indonesian message without leaking cookie secrets. */
function classifyYtdlpError(stderr, errMsg, mode) {
  const errOutput = (stderr || '') + (errMsg || '');
  if (errOutput.includes("Sign in to confirm you’re not a bot") || errOutput.includes("confirm you're not a bot")) {
    const status = inspectCookiesStatus();
    if (!status.exists) {
      return 'YouTube mendeteksi bot pada IP server (cookies.txt belum tersedia).';
    }
    if (!status.hasYoutubeLoginInfo || !status.hasYoutubeSid) {
      return 'YouTube menolak akses karena cookies.txt belum memiliki sesi login .youtube.com (LOGIN_INFO). Ekspor ulang via Incognito youtube.com/robots.txt dengan akun cadangan.';
    }
    return 'YouTube mendeteksi bot pada IP server. Perbarui cookies via Incognito youtube.com/robots.txt atau gunakan YTDLP_PROXY residensial.';
  }
  if (
    errOutput.includes('Requested format is not available') ||
    errOutput.includes('SABR') ||
    errOutput.includes('n challenge solving failed')
  ) {
    return 'Format media tidak tersedia atau dibatasi YouTube (SABR/JS challenge). Pastikan yt-dlp, runtime JS, dan cookies aktif.';
  }
  if (errOutput.includes('This video is unavailable') || errOutput.includes('Video unavailable')) {
    return 'Video tidak tersedia atau telah dihapus oleh pemiliknya.';
  }
  if (errOutput.includes('Private video')) {
    return 'Video ini bersifat privat (Private video).';
  }
  return mode === 'download'
    ? 'Gagal mengonversi file. Silakan coba link lain.'
    : 'Gagal mengambil informasi link. Pastikan link publik dan benar.';
}

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  }
}));

// Helper sanitize URL (bersihkan parameter playlist/tracking agar tidak error)
function sanitizeUrl(inputUrl) {
  if (!inputUrl) return '';
  let str = inputUrl.trim();
  try {
    const u = new URL(str);
    if (u.hostname.includes('youtube.com') && u.searchParams.has('v')) {
      return `https://www.youtube.com/watch?v=${u.searchParams.get('v')}`;
    }
    if (u.hostname === 'youtu.be') {
      const vid = u.pathname.replace(/^\//, '').split('?')[0];
      if (vid) return `https://www.youtube.com/watch?v=${vid}`;
    }
  } catch (e) {}
  return str;
}

// Helper sanitize filename for iOS Safari / Windows
function sanitizeFilename(name) {
  return name.replace(/[\\/:*?"<>|]/g, '').trim() || 'donat_file';
}

// Format duration seconds to mm:ss
function formatDuration(sec) {
  if (!sec) return '00:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

// 0. Endpoint: Health & diagnostic status cookies (tanpa membocorkan nilai cookie)
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    service: 'donat',
    cookies: inspectCookiesStatus(),
    proxyConfigured: Boolean(YTDLP_PROXY)
  });
});

// 1. Endpoint: Ambil Info Video / Audio
app.get('/api/info', (req, res) => {
  const targetUrl = sanitizeUrl(req.query.url);
  if (!targetUrl) {
    return res.status(400).json({ error: 'URL harus diisi' });
  }

  const tempId = Date.now() + '_' + Math.floor(Math.random() * 100000);
  const tempCookiePath = prepareCookieCopy(tempId);

  // Jalankan yt-dlp untuk dump JSON metadata
  const infoArgs = ['--dump-single-json', ...buildBaseYtdlpArgs(tempCookiePath), targetUrl];
  execFile(YTDLP_PATH, infoArgs, { maxBuffer: 1024 * 1024 * 15 }, (err, stdout, stderr) => {
    removeFileQuietly(tempCookiePath);
    if (err) {
      console.error('yt-dlp info error:', stderr);
      return res.status(500).json({ error: classifyYtdlpError(stderr, err.message, 'info') });
    }

    try {
      const data = JSON.parse(stdout);
      
      // Deteksi platform
      let platform = 'Web';
      let host = data.extractor_key || '';
      if (/youtube/i.test(host)) platform = 'YouTube';
      else if (/tiktok/i.test(host)) platform = 'TikTok';
      else if (/instagram/i.test(host)) platform = 'Instagram';

      // Deteksi rasio video vertikal (Shorts, Reels, TikTok)
      const isVertical = Boolean(
        (data.width && data.height && data.height > data.width) ||
        targetUrl.includes('/shorts/') ||
        targetUrl.includes('/reel/') ||
        platform === 'TikTok' ||
        platform === 'Instagram'
      );

      res.json({
        id: data.id,
        title: data.title || 'Video Tanpa Judul',
        author: data.uploader || data.channel || platform,
        duration: formatDuration(data.duration),
        rawDuration: data.duration || 0,
        thumbnail: data.thumbnail || '',
        platform: platform,
        isVertical: isVertical
      });
    } catch (parseErr) {
      res.status(500).json({ error: 'Gagal membaca respon metadata.' });
    }
  });
});

// 2. Endpoint: Download & Stream langsung ke browser (iPhone / PC)
app.get('/api/download', (req, res) => {
  const targetUrl = sanitizeUrl(req.query.url);
  const { type, quality, title } = req.query;

  if (!targetUrl) {
    return res.status(400).send('URL diperlukan');
  }

  const cleanTitle = sanitizeFilename(title || 'donat_download');
  const tempId = Date.now() + '_' + Math.floor(Math.random() * 100000);
  const tempDir = os.tmpdir();
  const tempCookiePath = prepareCookieCopy(tempId);

  let args = buildBaseYtdlpArgs(tempCookiePath);
  let ext = 'mp4';
  let contentType = 'video/mp4';

  if (type === 'audio') {
    ext = 'mp3';
    contentType = 'audio/mpeg';
    const bitrate = quality === '320k' ? '320K' : (quality === '256k' ? '256K' : '128K');
    args.push('-x', '--audio-format', 'mp3', '--audio-quality', bitrate);
  } else {
    // Video (Support Horizontal 16:9 DAN Vertical 9:16 Shorts/Reels/TikTok)
    ext = 'mp4';
    contentType = 'video/mp4';

    let targetRes = 1080;
    let maxDim = 1920; // 1920x1080 (horizontal) atau 1080x1920 (vertikal)
    if (quality === '720p') {
      targetRes = 720;
      maxDim = 1280; // 1280x720 (horizontal) atau 720x1280 (vertikal)
    } else if (quality === '480p') {
      targetRes = 480;
      maxDim = 854;  // 854x480 (horizontal) atau 480x854 (vertikal)
    } else if (quality === '360p') {
      targetRes = 360;
      maxDim = 640;
    }

    // Prioritaskan H.264 (avc1) dan AAC (mp4a) dengan faststart agar 100% PASTI BISA DIPUTAR di iPhone, Android, dan PC
    args.push(
      '-S', `res:${targetRes},vcodec:h264,acodec:aac`,
      '-f', `bv*[height<=?${maxDim}][width<=?${maxDim}][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=?${maxDim}][width<=?${maxDim}]+ba/b[height<=?${maxDim}][width<=?${maxDim}]/bv*+ba/b`,
      '--merge-output-format', 'mp4',
      '--recode-video', 'mp4',
      '--postprocessor-args', 'Merger:-c:a aac -movflags +faststart'
    );
  }

  const outputPattern = path.join(tempDir, `donat_${tempId}.%(ext)s`);
  args.push('-o', outputPattern, targetUrl);

  console.log(`[DONAT] Processing ${type} ${quality} for: ${targetUrl}`);

  // Jalankan proses download ke temporary file di server
  const proc = spawn(YTDLP_PATH, args);
  let stderrTail = '';

  proc.stderr.on('data', (d) => {
    stderrTail = (stderrTail + d.toString()).slice(-8192);
  });

  proc.on('error', (spawnErr) => {
    removeFileQuietly(tempCookiePath);
    console.error('[DONAT] Failed to spawn yt-dlp:', spawnErr);
    if (!res.headersSent) {
      res.status(500).send('Gagal menjalankan proses konversi di server.');
    }
  });

  proc.on('close', (code) => {
    removeFileQuietly(tempCookiePath);
    if (code !== 0) {
      console.error('[DONAT] Error during yt-dlp execution code:', code, stderrTail);
      if (!res.headersSent) {
        return res.status(500).send(classifyYtdlpError(stderrTail, '', 'download'));
      }
      return;
    }

    // Cek keberadaan file output
    fs.readdir(tempDir, (err, files) => {
      const found = !err && Array.isArray(files)
        ? files.find(f => f.startsWith(`donat_${tempId}`))
        : null;
      if (!found) {
        if (!res.headersSent) res.status(500).send('File hasil konversi tidak ditemukan.');
        return;
      }

      const filePath = path.join(tempDir, found);
      const actualExt = path.extname(filePath).replace('.', '') || ext;
      const downloadFilename = `[DONAT] ${cleanTitle}.${actualExt}`;

      // Set headers attachment agar iPhone Safari langsung memunculkan tombol "Download"
      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(downloadFilename)}"; filename*=UTF-8''${encodeURIComponent(downloadFilename)}`);
      res.setHeader('Content-Type', actualExt === 'mp3' ? 'audio/mpeg' : 'video/mp4');

      const fileStream = fs.createReadStream(filePath);
      fileStream.pipe(res);

      fileStream.on('close', () => {
        // Hapus file sementara setelah terkirim ke iPhone/klien
        fs.unlink(filePath, () => {});
      });

      fileStream.on('error', (streamErr) => {
        console.error('Stream error:', streamErr);
        fs.unlink(filePath, () => {});
      });
    });
  });
});

// Jalankan di semua interface (0.0.0.0) agar bisa diakses iPhone dari WiFi
app.listen(PORT, '0.0.0.0', () => {
  console.log(`=======================================================`);
  console.log(`🚀 DONAT (Download and Convert) aktif!`);
  console.log(`🌐 Domain Target : donat.bangkit.io`);
  console.log(`💻 Local Akses   : http://localhost:${PORT}`);
  console.log(`📱 iPhone Akses  : http://10.15.30.93:${PORT} (1 WiFi)`);
  console.log(`=======================================================`);
});
