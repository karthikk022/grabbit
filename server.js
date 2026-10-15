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

// Allowed quality keys -> yt-dlp -f selectors (single-file, no ffmpeg merge needed)
const QUALITY_MAP = {
  best:  'b',
  '1080p': 'b[height<=1080]/b',
  '720p':  'b[height<=720]/b',
  '480p':  'b[height<=480]/b',
  '360p':  'b[height<=360]/b',
  audio:  'bestaudio/b',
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

// GET /api/dl?url=...&quality=720p&title=... -> stream single file with audio+video (no ffmpeg merge needed)
app.get('/api/dl', async (req, res) => {
  const url = req.query.url;
  const quality = mapQuality(req.query.quality || req.query.format || 'best');
  if (!url || !/^https?:\/\//.test(url)) return res.status(400).send('bad url');
  // title can be passed from /api/info to avoid a 2nd yt-dlp call; fallback to generic
  let safeTitle = sanitizeTitle(req.query.title || 'video');
  const isAudio = (req.query.quality || req.query.format || '') === 'audio';
  const ext = isAudio ? 'm4a' : 'mp4';
  const filename = `${safeTitle}.${ext}`;
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('Content-Type', isAudio ? 'audio/mp4' : 'video/mp4');
  res.setHeader('X-Quality', quality);
  const p = spawn(PY, ['-m', 'yt_dlp', '-f', quality, '--no-playlist', '--no-warnings', '-o', '-', url]);
  let stderr = '';
  p.stderr.on('data', d => { stderr += d; });
  p.on('error', (e) => { if (!res.headersSent) return res.status(500).send('dl spawn failed'); try { res.end(); } catch {} });
  // if client cancels download, kill yt-dlp
  req.on('close', () => { try { p.kill(); } catch {} });
  p.on('close', (code) => {
    if (code !== 0 && !res.writableEnded) {
      console.error('yt-dlp dl failed:', stderr.slice(0, 500));
    }
    try { res.end(); } catch {}
  });
  p.stdout.pipe(res);
});

app.listen(PORT, () => console.log(`cobalt-clone running -> http://localhost:${PORT}/ (PY=${PY})`));
