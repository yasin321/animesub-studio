const state = {
  jobs: [],
  selectedJobId: null,
  activeDetail: null,
  sse: null,
  fsTargetInputId: null,
  fsParentDir: '',
};

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMs(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// Tabs
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

// Drag & Drop File Upload
const dropZone = document.getElementById('dropZone');
const dropFileInput = document.getElementById('dropFileInput');

async function handleDroppedFile(file) {
  const lower = file.name.toLowerCase();
  const base64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const idx = result.indexOf(',');
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });

  const uploaded = await api('/api/upload', {
    method: 'POST',
    body: JSON.stringify({ fileName: file.name, contentBase64: base64 }),
  });

  if (/\.(ttf|otf)$/i.test(lower)) {
    document.getElementById('fontPath').value = uploaded.filePath;
  } else if (/\.torrent$/i.test(lower)) {
    document.getElementById('sourceType').value = 'torrent_file';
    document.getElementById('sourceUri').value = uploaded.filePath;
    if (!document.getElementById('jobTitle').value.trim()) {
      document.getElementById('jobTitle').value = file.name.replace(/\.torrent$/i, '');
    }
  } else {
    if (document.getElementById('sourceType').value === 'local_video' && document.getElementById('sourceUri').value.trim()) {
      document.getElementById('subtitleFilePath').value = uploaded.filePath;
    } else {
      document.getElementById('sourceType').value = 'local_subtitle';
      document.getElementById('sourceUri').value = uploaded.filePath;
    }
    if (!document.getElementById('jobTitle').value.trim()) {
      document.getElementById('jobTitle').value = file.name.replace(/\.[^.]+$/, '');
    }
  }
}

dropZone.addEventListener('click', () => dropFileInput.click());
dropFileInput.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (file) {
    try {
      await handleDroppedFile(file);
    } catch (err) {
      alert(`خطا در آپلود فایل: ${err.message}`);
    }
  }
  dropFileInput.value = '';
});
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', async (e) => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  const file = e.dataTransfer?.files?.[0];
  if (file) {
    try {
      await handleDroppedFile(file);
    } catch (err) {
      alert(`خطا در آپلود فایل: ${err.message}`);
    }
  }
});

// Local Filesystem Explorer Modal
const fsModal = document.getElementById('fsModal');
async function browseDir(dir = '') {
  const data = await api(`/api/fs/browse?dir=${encodeURIComponent(dir)}`);
  state.fsParentDir = data.parentDir ?? '';
  document.getElementById('fsCurrentDir').value = data.currentDir || 'ریشه سیستم';

  document.getElementById('fsRoots').innerHTML = (data.roots || [])
    .map((r) => `<button type="button" class="btn small secondary fs-root-btn" data-dir="${escapeHtml(r.path)}">${escapeHtml(r.name)}</button>`)
    .join('');
  document.querySelectorAll('.fs-root-btn').forEach((b) => {
    b.addEventListener('click', () => browseDir(b.dataset.dir));
  });

  const listEl = document.getElementById('fsList');
  if (!data.currentDir && data.entries.length === 0) {
    listEl.innerHTML = '<div class="fs-row">یک درایو یا پوشه را از دکمه‌های بالا انتخاب کنید.</div>';
    return;
  }
  if (data.entries.length === 0) {
    listEl.innerHTML = '<div class="fs-row">فایل رسانه یا زیرنویسی در این پوشه پیدا نشد.</div>';
    return;
  }

  listEl.innerHTML = data.entries
    .map(
      (entry) => `
    <div class="fs-row" data-path="${escapeHtml(entry.path)}" data-dir="${entry.isDir ? '1' : '0'}">
      <span>${entry.isDir ? '📁' : '🎬'} ${escapeHtml(entry.name)}</span>
      <span class="muted">${entry.isDir ? 'DIR' : formatBytes(entry.sizeBytes)}</span>
    </div>`,
    )
    .join('');

  listEl.querySelectorAll('.fs-row').forEach((row) => {
    row.addEventListener('click', () => {
      const selectedPath = row.dataset.path;
      if (!selectedPath) return;
      if (row.dataset.dir === '1') {
        browseDir(selectedPath);
        return;
      }
      const targetInput = document.getElementById(state.fsTargetInputId);
      if (targetInput) {
        targetInput.value = selectedPath;
        if (state.fsTargetInputId === 'sourceUri') {
          const lower = selectedPath.toLowerCase();
          if (/\.(ass|ssa|srt|vtt)$/i.test(lower)) document.getElementById('sourceType').value = 'local_subtitle';
          else if (/\.torrent$/i.test(lower)) document.getElementById('sourceType').value = 'torrent_file';
          else document.getElementById('sourceType').value = 'local_video';
          if (!document.getElementById('jobTitle').value.trim()) {
            const parts = selectedPath.split(/[\\/]/);
            document.getElementById('jobTitle').value = parts[parts.length - 1].replace(/\.[^.]+$/, '');
          }
        }
      }
      fsModal.classList.add('hidden');
    });
  });
}

document.querySelectorAll('.browse-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.fsTargetInputId = btn.dataset.target;
    fsModal.classList.remove('hidden');
    browseDir('');
  });
});
document.getElementById('fsCloseBtn').addEventListener('click', () => fsModal.classList.add('hidden'));
document.getElementById('fsUpBtn').addEventListener('click', () => browseDir(state.fsParentDir));

// Doctor
async function refreshDoctor() {
  try {
    const doc = await api('/api/doctor');
    const pills = doc.tools.map(
      (t) => `<span class="pill ${t.found ? 'ok' : 'miss'}">${escapeHtml(t.name)}: ${t.found ? 'OK' : 'نصب‌نشده'}</span>`,
    );
    pills.push(
      `<span class="pill ${doc.llmConfigured ? 'ok' : 'miss'}">LLM (${escapeHtml(doc.llmProvider)}): ${doc.llmConfigured ? 'آماده' : 'بدون کلید'}</span>`,
    );
    document.getElementById('doctorPills').innerHTML = pills.join('');

    const details = doc.tools
      .map(
        (t) => `
      <div class="job-item" style="cursor:default; margin-bottom:8px;">
        <div class="job-item-top">
          <strong>${escapeHtml(t.name)}</strong>
          <span class="status-badge ${t.found ? 'completed' : 'failed'}">${t.found ? 'نصب‌شده' : 'یافت نشد'}</span>
        </div>
        <div class="muted mt-12">${escapeHtml(t.requiredFor)}</div>
        <div class="code-box mt-12">${escapeHtml(t.found ? t.path : t.installHint)}</div>
      </div>`,
      )
      .join('');
    document.getElementById('doctorDetails').innerHTML = details;
  } catch (err) {
    console.error(err);
  }
}

// Jobs List & Selection
async function loadJobs() {
  const { jobs } = await api('/api/jobs');
  state.jobs = jobs;
  const listEl = document.getElementById('jobsList');
  if (jobs.length === 0) {
    listEl.innerHTML = '<p class="muted">هنوز تسکی ثبت نشده است.</p>';
    return;
  }

  listEl.innerHTML = jobs
    .map(
      (j) => `
    <div class="job-item ${j.id === state.selectedJobId ? 'selected' : ''}" data-job-id="${escapeHtml(j.id)}">
      <div class="job-item-top">
        <strong>${escapeHtml(j.title)}</strong>
        <span class="status-badge ${escapeHtml(j.status)}">${escapeHtml(j.status)} (${Math.round(j.progress)}%)</span>
      </div>
      <div class="muted">${escapeHtml(j.sourceType)} | cues: ${j.stats.translatedCues}/${j.stats.translatableCues} | QA err: ${j.stats.qaErrors}</div>
    </div>`,
    )
    .join('');

  listEl.querySelectorAll('.job-item').forEach((el) => {
    el.addEventListener('click', () => selectJob(el.dataset.jobId));
  });

  if (!state.selectedJobId && jobs[0]) {
    selectJob(jobs[0].id);
  }
}

const STAGE_ORDER = ['downloading', 'extracting', 'glossary', 'translating', 'qa_repair', 'muxing', 'completed'];

function renderActiveJob(detail) {
  state.activeDetail = detail;
  const { job, cues, events } = detail;
  document.getElementById('activeJobTitle').textContent = job.title;
  document.getElementById('activeJobMeta').textContent = `ID: ${job.id} | Series: ${job.seriesKey} | وضعیت: ${job.status} | پیشرفت: ${Math.round(job.progress)}%`;
  document.getElementById('activeProgressBar').style.width = `${Math.min(100, Math.max(0, job.progress))}%`;

  const curIdx = STAGE_ORDER.indexOf(job.status);
  document.querySelectorAll('#stageBar .stage').forEach((el) => {
    const idx = STAGE_ORDER.indexOf(el.dataset.stage);
    el.classList.remove('active', 'done');
    if (job.status === 'completed' || (curIdx > idx && idx >= 0)) el.classList.add('done');
    else if (idx === curIdx) el.classList.add('active');
  });

  const actions = [];
  if (job.persianAssPath) {
    actions.push(`<a class="btn small secondary" href="/api/jobs/${encodeURIComponent(job.id)}/download/ass">دانلود .ASS</a>`);
  }
  if (job.persianSrtPath) {
    actions.push(`<a class="btn small secondary" href="/api/jobs/${encodeURIComponent(job.id)}/download/srt">دانلود .SRT</a>`);
  }
  if (job.outputMkvPath) {
    actions.push(`<a class="btn small primary" href="/api/jobs/${encodeURIComponent(job.id)}/download/mkv">دانلود SoftSub MKV</a>`);
  }
  if (!['completed', 'failed', 'cancelled'].includes(job.status)) {
    actions.push(`<button class="btn small danger" id="cancelJobBtn">توقف</button>`);
  }
  document.getElementById('activeJobActions').innerHTML = actions.join('');
  document.getElementById('cancelJobBtn')?.addEventListener('click', async () => {
    await api(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST' });
    selectJob(job.id);
  });

  if (job.muxCommandPreview) {
    document.getElementById('muxPreviewBox').classList.remove('hidden');
    document.getElementById('muxPreviewCode').textContent = job.muxCommandPreview;
  } else {
    document.getElementById('muxPreviewBox').classList.add('hidden');
  }

  const logsEl = document.getElementById('agentLogs');
  logsEl.innerHTML = events
    .map(
      (e) =>
        `<div class="log-line ${escapeHtml(e.level)}">[${escapeHtml(e.timestamp.slice(11, 19))}] [${escapeHtml(e.agent)}] ${escapeHtml(e.message)}</div>`,
    )
    .join('');
  logsEl.scrollTop = logsEl.scrollHeight;

  document.getElementById('glossarySeriesKey').value = job.seriesKey;
  setupVideoPreview(job);
  renderCuesTable(cues, job);
}

// Video Player & Live Persian Subtitle Overlay
const previewVideo = document.getElementById('previewVideo');
const liveSubOverlay = document.getElementById('liveSubOverlay');

function setupVideoPreview(job) {
  const card = document.getElementById('videoPreviewCard');
  if (job.videoPath || job.outputMkvPath) {
    card.classList.remove('hidden');
    const targetSrc = `/api/jobs/${encodeURIComponent(job.id)}/video`;
    if (previewVideo.dataset.jobId !== job.id) {
      previewVideo.dataset.jobId = job.id;
      previewVideo.src = targetSrc;
      document.getElementById('videoPreviewNote').textContent =
        'روی زمان هر خط کلیک کنید تا ویدیو به همان لحظه بپرد (در صورت عدم پخش کدک HEVC در مرورگر، خروجی SoftSub را در VLC یا K-Lite تست کنید).';
    }
  } else {
    card.classList.add('hidden');
    previewVideo.removeAttribute('src');
    delete previewVideo.dataset.jobId;
  }
}

previewVideo.addEventListener('timeupdate', () => {
  const cues = state.activeDetail?.cues || [];
  const tMs = previewVideo.currentTime * 1000;
  const active = cues.find((c) => !c.nonTranslatable && tMs >= c.startMs && tMs <= c.endMs);
  if (!active) {
    liveSubOverlay.classList.add('hidden');
    return;
  }
  const text = (active.translatedText || active.rawText || '')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\{[^}]*\}/g, '')
    .replace(/\\N/g, '\n')
    .trim();

  if (!text) {
    liveSubOverlay.classList.add('hidden');
    return;
  }
  liveSubOverlay.classList.toggle('top', /\\an8/i.test(active.rawText));
  liveSubOverlay.textContent = text;
  liveSubOverlay.classList.remove('hidden');

  document.querySelectorAll('#cuesTbody tr').forEach((tr) => {
    tr.classList.toggle('active-cue', Number(tr.dataset.cueId) === active.id);
  });
});

function renderCuesTable(cues, job) {
  document.getElementById('editorJobHint').textContent = `تسک فعال: ${job.title} (${cues.length} خط)`;
  const filter = document.getElementById('cueFilter').value;
  const filtered = cues.filter((c) => {
    if (filter === 'issues') return (c.qaIssues || []).length > 0;
    if (filter === 'signs') return Boolean(c.isSign);
    return true;
  });

  const tbody = document.getElementById('cuesTbody');
  tbody.innerHTML = filtered
    .slice(0, 400)
    .map((c) => {
      const qaHtml =
        (c.qaIssues || []).length === 0
          ? '<span class="qa-pill ok">OK</span>'
          : (c.qaIssues || [])
              .map((i) => `<span class="qa-pill ${escapeHtml(i.severity)}" title="${escapeHtml(i.message)}">${escapeHtml(i.code)}</span>`)
              .join('');
      return `
      <tr data-cue-id="${c.id}">
        <td>${c.id}</td>
        <td class="ltr-input" style="white-space:nowrap;">
          <button type="button" class="seek-btn" data-start-ms="${c.startMs}">${fmtMs(c.startMs)} → ${fmtMs(c.endMs)}</button>
        </td>
        <td>${escapeHtml(c.actor || c.style)} ${c.isSign ? '<span class="qa-pill warning">SIGN</span>' : ''}</td>
        <td class="cue-src">${escapeHtml(c.rawText)}</td>
        <td><textarea class="cue-edit" data-cue-id="${c.id}" ${c.nonTranslatable ? 'disabled' : ''}>${escapeHtml(c.translatedText ?? '')}</textarea></td>
        <td>${qaHtml}</td>
        <td><button class="btn small secondary save-cue-btn" data-cue-id="${c.id}" ${c.nonTranslatable ? 'disabled' : ''}>ذخیره</button></td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('.seek-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!previewVideo.getAttribute('src')) return;
      previewVideo.currentTime = Number(btn.dataset.startMs) / 1000;
      previewVideo.play().catch(() => {});
    });
  });

  tbody.querySelectorAll('.save-cue-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const cueId = btn.dataset.cueId;
      const textarea = tbody.querySelector(`textarea[data-cue-id="${cueId}"]`);
      const res = await api(`/api/jobs/${encodeURIComponent(job.id)}/cues/${cueId}`, {
        method: 'PATCH',
        body: JSON.stringify({ translatedText: textarea.value }),
      });
      if (state.activeDetail) {
        const target = state.activeDetail.cues.find((x) => x.id === Number(cueId));
        if (target && res.cue) Object.assign(target, res.cue);
      }
      selectJob(job.id);
    });
  });
}

async function selectJob(jobId) {
  state.selectedJobId = jobId;
  document.querySelectorAll('.job-item').forEach((el) => {
    el.classList.toggle('selected', el.dataset.jobId === jobId);
  });
  const detail = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
  renderActiveJob(detail);

  if (state.sse) state.sse.close();
  state.sse = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/stream`);
  state.sse.addEventListener('agent_event', (ev) => {
    const e = JSON.parse(ev.data);
    const logsEl = document.getElementById('agentLogs');
    const div = document.createElement('div');
    div.className = `log-line ${e.level}`;
    div.textContent = `[${e.timestamp.slice(11, 19)}] [${e.agent}] ${e.message}`;
    logsEl.appendChild(div);
    logsEl.scrollTop = logsEl.scrollHeight;
  });
  state.sse.addEventListener('job_state', async (ev) => {
    const st = JSON.parse(ev.data);
    document.getElementById('activeProgressBar').style.width = `${Math.min(100, Math.max(0, st.progress))}%`;
    if (['completed', 'failed', 'cancelled'].includes(st.status)) {
      await loadJobs();
      const updated = await api(`/api/jobs/${encodeURIComponent(jobId)}`);
      renderActiveJob(updated);
    }
  });
}

document.getElementById('cueFilter').addEventListener('change', () => {
  if (state.activeDetail) renderCuesTable(state.activeDetail.cues, state.activeDetail.job);
});

document.getElementById('remuxBtn').addEventListener('click', async () => {
  if (!state.selectedJobId) return;
  await api(`/api/jobs/${encodeURIComponent(state.selectedJobId)}/remux`, { method: 'POST' });
  await selectJob(state.selectedJobId);
  alert('فایل‌های زیرنویس و SoftSub MKV بازتولید شدند.');
});

// New Job Form
document.getElementById('newJobForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const part = document.getElementById('filterPart').value;
  const episode = document.getElementById('filterEpisode').value;
  const payload = {
    title: document.getElementById('jobTitle').value.trim(),
    sourceType: document.getElementById('sourceType').value,
    sourceUri: document.getElementById('sourceUri').value.trim(),
    seriesKey: document.getElementById('seriesKey').value.trim() || undefined,
    subtitleFilePath: document.getElementById('subtitleFilePath').value.trim() || undefined,
    fontPath: document.getElementById('fontPath').value.trim() || undefined,
    preferredLanguage: document.getElementById('preferredLang').value.trim() || 'eng',
    toneGuide: document.getElementById('toneGuide').value.trim() || undefined,
    skipMux: document.getElementById('skipMux').checked,
    episodeFilter:
      part || episode
        ? {
            part: part ? Number(part) : undefined,
            episode: episode ? Number(episode) : undefined,
          }
        : undefined,
  };
  const { job } = await api('/api/jobs', { method: 'POST', body: JSON.stringify(payload) });
  await loadJobs();
  await selectJob(job.id);
});

document.getElementById('inspectBtn').addEventListener('click', async () => {
  const sourceType = document.getElementById('sourceType').value;
  const uri = document.getElementById('sourceUri').value.trim();
  const outEl = document.getElementById('inspectOutput');
  if (!uri) return;
  outEl.classList.remove('hidden');
  try {
    let data;
    if (sourceType === 'local_video') {
      data = await api('/api/inspect-media', { method: 'POST', body: JSON.stringify({ filePath: uri }) });
    } else if (sourceType === 'magnet' || sourceType === 'torrent_file' || sourceType === 'rss_feed') {
      data = await api('/api/inspect-torrent', { method: 'POST', body: JSON.stringify({ kind: sourceType, uri }) });
    } else {
      data = { note: 'فایل زیرنویس مستقیم در مرحله Intake پارس می‌شود.' };
    }
    outEl.textContent = JSON.stringify(data, null, 2);
  } catch (err) {
    outEl.textContent = `Error: ${err.message}`;
  }
});

// Glossary
async function loadGlossary() {
  const seriesKey = document.getElementById('glossarySeriesKey').value.trim();
  if (!seriesKey) return;
  const { entries } = await api(`/api/glossary?seriesKey=${encodeURIComponent(seriesKey)}`);
  document.getElementById('glossaryTbody').innerHTML = entries
    .map(
      (e) => `
    <tr>
      <td class="ltr-input">${escapeHtml(e.sourceTerm)}</td>
      <td>${escapeHtml(e.targetTerm)}</td>
      <td>${escapeHtml(e.category)}</td>
      <td>${e.locked ? '<span class="qa-pill ok">قفل‌شده</span>' : '<span class="qa-pill warning">خودکار</span>'}</td>
      <td><button class="btn small danger del-glossary" data-term="${escapeHtml(e.sourceTerm)}">حذف</button></td>
    </tr>`,
    )
    .join('');

  document.querySelectorAll('.del-glossary').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(
        `/api/glossary?seriesKey=${encodeURIComponent(seriesKey)}&sourceTerm=${encodeURIComponent(btn.dataset.term)}`,
        { method: 'DELETE' },
      );
      loadGlossary();
    });
  });
}

document.getElementById('loadGlossaryBtn').addEventListener('click', loadGlossary);
document.getElementById('addGlossaryForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const seriesKey = document.getElementById('glossarySeriesKey').value.trim() || 'default-series';
  await api('/api/glossary', {
    method: 'POST',
    body: JSON.stringify({
      seriesKey,
      sourceTerm: document.getElementById('gSource').value.trim(),
      targetTerm: document.getElementById('gTarget').value.trim(),
      category: document.getElementById('gCategory').value,
      locked: true,
    }),
  });
  document.getElementById('gSource').value = '';
  document.getElementById('gTarget').value = '';
  loadGlossary();
});

// Settings
async function loadSettings() {
  const cfg = await api('/api/settings');
  document.getElementById('cfgProvider').value = cfg.llmProvider;
  document.getElementById('cfgModel').value = cfg.llmModel;
  document.getElementById('cfgTorrentClient').value = cfg.torrentClient;
  document.getElementById('cfgBidiMode').value = cfg.bidiMode;
  document.getElementById('cfgFontName').value = cfg.persianFontName;
  document.getElementById('cfgFontSize').value = cfg.persianFontSize;
  document.getElementById('cfgBatchSize').value = cfg.batchSize;
}

document.getElementById('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const body = {
    llmProvider: document.getElementById('cfgProvider').value,
    llmModel: document.getElementById('cfgModel').value.trim(),
    torrentClient: document.getElementById('cfgTorrentClient').value,
    bidiMode: document.getElementById('cfgBidiMode').value,
    persianFontName: document.getElementById('cfgFontName').value.trim(),
    persianFontSize: Number(document.getElementById('cfgFontSize').value),
    batchSize: Number(document.getElementById('cfgBatchSize').value),
  };
  const gKey = document.getElementById('cfgGeminiKey').value.trim();
  const oKey = document.getElementById('cfgOpenaiKey').value.trim();
  if (gKey) body.geminiApiKey = gKey;
  if (oKey) body.openaiApiKey = oKey;

  await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
  await refreshDoctor();
  alert('تنظیمات با موفقیت ذخیره شد.');
});

document.getElementById('refreshJobsBtn').addEventListener('click', loadJobs);
document.getElementById('runDoctorBtn').addEventListener('click', refreshDoctor);

refreshDoctor();
loadSettings();
loadJobs();
