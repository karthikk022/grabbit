const express = require('express');
const cors = require('cors');
const { spawn } = require('child_process');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 9000;
// Portable python resolution: env override -> local known path -> PATH fallback
// Keeps working on this machine (D:\Python313) AND on Render/Railway/Linux (python3)
const fs = require('fs');
function resolvePython() {
  if (process.env.PYTHON_BIN) return process.env.PYTHON_BIN;
  const localWin = 'D:\\Python313\\python.exe';
  try { if (fs.existsSync(localWin)) return localWin; } catch {}
  return process.platform === 'win32' ? 'python' : 'python3';
}
const PY = resolvePython();

// Allowed quality keys -> yt-dlp -f selectors.
// Prefer H.264 (avc1) + AAC (mp4a) so files open in Windows Media Player / Movies & TV.
// AV1 (av01) + Opus only plays in VLC/Chrome — WMP throws 0xC00D5212. Fallbacks keep old behavior.
const QUALITY_MAP = {
  best:  'bv*[vcodec^=avc1]+ba[acodec^=mp4a]/bv*+ba/b',
  '1080p': 'bv*[height<=1080][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=1080]+ba/b[height<=1080]/b',
  '720p':  'bv*[height<=720][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=720]+ba/b[height<=720]/b',
  '480p':  'bv*[height<=480][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=480]+ba/b[height<=480]/b',
  '360p':  'bv*[height<=360][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<=360]+ba/b[height<=360]/b',
  audio:  'bestaudio[acodec^=mp4a]/bestaudio/bestaudio*',
};
function mapQuality(q) {
  if (!q) return QUALITY_MAP.best;
  if (QUALITY_MAP[q]) return QUALITY_MAP[q];
  // backward-compat: allow old raw values like "b[height<=720]/b" but strictly validate
  if (/^[a-z0-9\[\]<=>+_\/]+$/i.test(q) && q.length < 60) return q;
  return QUALITY_MAP.best;
}
function sanitizeTitle(s, fallback = 'video') {
  if (!s) return fallback;
  return String(s).replace(/[\\/:*?"<>|]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || fallback;
}

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function runYtDlp(args, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const p = spawn(PY, ['-m', 'yt_dlp', ...args]);
    let out = '', err = '';
    const t = setTimeout(() => { p.kill(); reject(new Error('yt-dlp timeout')); }, timeoutMs);
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => err += d);
    p.on('close', code => {
      clearTimeout(t);
      if (code === 0) resolve({ out, err });
      else reject(new Error(err.slice(0, 2000) || ('exit ' + code)));
    });
    p.on('error', e => { clearTimeout(t); reject(e); });
  });
}

// POST { url, quality } -> title, thumbnail, formats
app.post('/api/info', async (req, res) => {
  const { url } = req.body || {};
  if (!url || !/^https?:\/\//.test(url)) return res.status(400).json({ error: 'paste a valid https:// link' });
  try {
    const { out } = await runYtDlp(['--dump-json', '--no-playlist', '--no-warnings', url]);
    const j = JSON.parse(out);
    res.json({
      title: j.title,
      uploader: j.uploader || j.channel,
      duration: j.duration,
      thumbnail: j.thumbnail,
      extractor: j.extractor,
      // keep it small for frontend picker
      formats: (j.formats || []).filter(f => f.url).slice(-12).map(f => ({
        id: f.format_id,
        ext: f.ext,
        res: f.resolution || `${f.width || ''}x${f.height || ''}`,
        vcodec: f.vcodec, acodec: f.acodec, filesize: f.filesize
      }))
    });
  } catch (e) {
    res.status(500).json({ error: String(e.message).slice(0, 500) });
  }
});

// GET /api/dl?url=...&quality=720p&title=... -> download to temp (merge via ffmpeg), then stream
app.get('/api/dl', async (req, res) => {
  const url = req.query.url;
  const quality = mapQuality(req.query.quality || req.query.format || 'best');
  if (!url || !/^https?:\/\//.test(url)) return res.status(400).send('bad url');
  // title can be passed from /api/info to avoid a 2nd yt-dlp call; fallback to generic
  let safeTitle = sanitizeTitle(req.query.title || 'video');
  const isAudio = (req.query.quality || req.query.format || '') === 'audio';
  const ext = isAudio ? 'm4a' : 'mp4';
  // Fix: quoted filename="" must be ascii/latin1 — emoji like 😂 throws ERR_INVALID_CHAR
  // and kills the request (browser sees "Failed to fetch"). Use ascii fallback + utf8 filename*.
  const fullUtf8 = `${safeTitle}.${ext}`;
  const asciiBase = safeTitle.replace(/[^\x20-\x7E]/g, '').replace(/"/g, '').trim().slice(0, 60) || 'video';
  const asciiFile = `${asciiBase}.${ext}`;
  try {
    res.setHeader('Content-Disposition', `attachment; filename="${asciiFile}"; filename*=UTF-8''${encodeURIComponent(fullUtf8)}`);
  } catch (e) {
    res.setHeader('Content-Disposition', 'attachment; filename="video.mp4"');
  }
  res.setHeader('Content-Type', isAudio ? 'audio/mp4' : 'video/mp4');
  res.setHeader('X-Quality', quality);
  // Download to temp file first (allows ffmpeg merge for Shorts), then stream.
  // Piping stdout directly fails for Shorts: no combined format exists, merge needs a file.
  // Temp lives on D: (116GB free) — C: only has ~3GB, too tight for 1hr videos.
  const os = require('os');
  const TMPDIR = process.env.GRABBIT_TMP || 'D:\\grabbit\\tmp';
  try { fs.mkdirSync(TMPDIR, { recursive: true }); } catch {}
  const tmp = path.join(TMPDIR, `grabbit-${Date.now()}-${Math.round(Math.random()*1e6)}.%(ext)s`);
  // video: merge bv+ba -> mp4 (needs ffmpeg). audio: extract -> m4a (merge-output-format m4a is invalid).
  const args = isAudio
    ? ['-f', quality, '--no-playlist', '--no-warnings', '--extract-audio', '--audio-format', 'm4a', '--audio-quality', '0', '-o', tmp, url]
    : ['-f', quality, '--no-playlist', '--no-warnings', '--merge-output-format', 'mp4', '-o', tmp, url];
  let stderr = '';
  const p = spawn(PY, ['-m', 'yt_dlp', ...args]);
  p.stderr.on('data', d => { stderr += d; });
  req.on('close', () => { try { p.kill(); } catch {} });
  p.on('error', () => { if (!res.headersSent) res.status(500).send('dl spawn failed'); });
  p.on('close', (code) => {
    if (code !== 0) {
      const msg = stderr.slice(0, 600);
      console.error('yt-dlp dl failed:', msg);
      if (!res.headersSent) {
        if (/Requested format is not available/i.test(msg)) return res.status(400).send('That quality is not available for this video. Try best or audio.');
        if (/ffmpeg|ffprobe|merge/i.test(msg)) return res.status(500).send('ffmpeg is missing — install ffmpeg to merge Shorts/HD (winget install ffmpeg).');
        if (/Private video|Login required|cookies/i.test(msg)) return res.status(400).send('This video needs login/cookies.');
        return res.status(500).send('Download failed: ' + msg.slice(0, 200));
      }
      try { res.end(); } catch {}
      return;
    }
    // find the temp file (ext is known after merge)
    const dir = TMPDIR;
    let file = null;
    try {
      const base = path.basename(tmp).split('.%')[0];
      file = fs.readdirSync(dir).filter(f => f.startsWith(base)).map(f => path.join(dir, f)).sort((a,b)=>fs.statSync(b).mtimeMs-fs.statSync(a).mtimeMs)[0];
    } catch {}
    if (!file || !fs.existsSync(file)) { if (!res.headersSent) res.status(500).send('temp file missing'); return; }
    try {
      const stat = fs.statSync(file);
      res.setHeader('Content-Length', stat.size);
      const stream = fs.createReadStream(file);
      stream.pipe(res);
      stream.on('close', () => { try { fs.unlinkSync(file); } catch {} });
    } catch (e) { if (!res.headersSent) res.status(500).send('stream failed'); }
  });
});

app.listen(PORT, () => console.log(`grabbit running -> http://localhost:${PORT}/ (PY=${PY})`));
