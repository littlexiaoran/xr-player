(() => {
  'use strict';

  const $ = (selector) => document.querySelector(selector);
  const audio = $('#audio');
  const historyList = $('#historyList');
  const fileInput = $('#fileInput');
  const seekSlider = $('#seekSlider');
  const volumeSlider = $('#volumeSlider');
  const speedSelect = $('#speedSelect');
  const repeatIcon = $('#repeatIcon');
  const playerPanel = $('#playerPanel');
  const renameDialog = $('#renameDialog');
  const confirmDialog = $('#confirmDialog');
  const timerDialog = $('#timerDialog');
  const locateDialog = $('#locateDialog');
  const markerDialog = $('#markerDialog');

  const DB_NAME = 'xr-player';
  const STORE_ENTRIES = 'entries';
  const STORE_FILES = 'files';
  const MARKER_COLORS = ['#e77777', '#dfa060', '#d6bf62', '#70b98a', '#72a0dc', '#ae88d2'];
  const settings = {
    lastId: readSetting('lastId', ''),
    sort: readSetting('sort', 'recent'),
    repeat: readSetting('repeat', 'sequence'),
    shuffle: readSetting('shuffle', 'false') === 'true',
    speed: Number(readSetting('speed', '1')),
    volume: Number(readSetting('volume', '1')),
    muted: readSetting('muted', 'false') === 'true',
    timeDisplay: readSetting('timeDisplay', 'remaining')
  };

  let db;
  let entries = [];
  const artworkUrls = new Map();
  let currentEntryId = null;
  let currentObjectUrl = '';
  let loadVersion = 0;
  let playAfterLoad = false;
  let isScrubbing = false;
  let scrubValue = 0;
  let scrubOrigin = 0;
  let activeSeekPointer = null;
  let activeSeekMarker = null;
  let suppressMarkerClick = false;
  let suppressSeekChange = false;
  let seekUndoStack = [];
  let lastPositionSave = 0;
  let toastTimer = 0;
  let isImporting = false;
  let renameEntryId = null;
  let confirmCallback = null;
  let editingMarkerId = null;
  let markersCollapsed = false;
  let sleepTimerEnd = 0;
  let sleepTimerInterval = 0;

  if (!Number.isFinite(settings.speed) || ![0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].includes(settings.speed)) settings.speed = 1;
  if (!Number.isFinite(settings.volume) || settings.volume < 0 || settings.volume > 1) settings.volume = 1;
  if (!['recent', 'added', 'name'].includes(settings.sort)) settings.sort = 'recent';
  if (!['sequence', 'all', 'one'].includes(settings.repeat)) settings.repeat = 'sequence';
  if (!['remaining', 'total'].includes(settings.timeDisplay)) settings.timeDisplay = 'remaining';

  audio.volume = settings.volume;
  audio.muted = settings.muted;
  audio.playbackRate = settings.speed;
  volumeSlider.value = String(settings.volume);
  speedSelect.value = String(settings.speed);
  $('#sortSelect').value = settings.sort;

  function readSetting(key, fallback) {
    try {
      const value = localStorage.getItem(`xr-player:${key}`);
      return value === null ? fallback : value;
    } catch {
      return fallback;
    }
  }

  function writeSetting(key, value) {
    try {
      localStorage.setItem(`xr-player:${key}`, String(value));
    } catch {
      return;
    }
  }

  function removeSetting(key) {
    try {
      localStorage.removeItem(`xr-player:${key}`);
    } catch {
      return;
    }
  }

  function openDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE_ENTRIES)) database.createObjectStore(STORE_ENTRIES, { keyPath: 'id' });
        if (!database.objectStoreNames.contains(STORE_FILES)) database.createObjectStore(STORE_FILES, { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('数据库被其他页面占用'));
    });
  }

  function transactionDone(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('存储操作已取消'));
    });
  }

  async function saveEntry(entry) {
    const transaction = db.transaction(STORE_ENTRIES, 'readwrite');
    transaction.objectStore(STORE_ENTRIES).put(entry);
    await transactionDone(transaction);
  }

  async function saveNewEntry(entry, file) {
    const transaction = db.transaction([STORE_ENTRIES, STORE_FILES], 'readwrite');
    transaction.objectStore(STORE_ENTRIES).put(entry);
    transaction.objectStore(STORE_FILES).put({ id: entry.id, blob: file });
    await transactionDone(transaction);
  }

  function getAllEntries() {
    return new Promise((resolve, reject) => {
      const request = db.transaction(STORE_ENTRIES, 'readonly').objectStore(STORE_ENTRIES).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function getFileRecord(id) {
    return new Promise((resolve, reject) => {
      const request = db.transaction(STORE_FILES, 'readonly').objectStore(STORE_FILES).get(id);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function deleteEntryFromStorage(id) {
    const transaction = db.transaction([STORE_ENTRIES, STORE_FILES], 'readwrite');
    transaction.objectStore(STORE_ENTRIES).delete(id);
    transaction.objectStore(STORE_FILES).delete(id);
    await transactionDone(transaction);
  }

  async function clearStorage() {
    const transaction = db.transaction([STORE_ENTRIES, STORE_FILES], 'readwrite');
    transaction.objectStore(STORE_ENTRIES).clear();
    transaction.objectStore(STORE_FILES).clear();
    await transactionDone(transaction);
  }

  function makeId() {
    return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>'"]/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
    })[character]);
  }

  function formatTime(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
    const rounded = Math.floor(seconds);
    const hours = Math.floor(rounded / 3600);
    const minutes = Math.floor((rounded % 3600) / 60);
    const remaining = rounded % 60;
    if (hours) return `${hours}:${String(minutes).padStart(2, '0')}:${String(remaining).padStart(2, '0')}`;
    return `${minutes}:${String(remaining).padStart(2, '0')}`;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function entryDuration(entry) {
    return Number.isFinite(entry?.duration) && entry.duration > 0 ? entry.duration : 0;
  }

  function currentEntry() {
    return entries.find((entry) => entry.id === currentEntryId) || null;
  }

  function getArtworkUrl(entry) {
    if (!entry?.artwork) return '';
    if (!artworkUrls.has(entry.id)) artworkUrls.set(entry.id, URL.createObjectURL(entry.artwork));
    return artworkUrls.get(entry.id);
  }

  function releaseArtworkUrl(id) {
    const url = artworkUrls.get(id);
    if (url) URL.revokeObjectURL(url);
    artworkUrls.delete(id);
  }

  function sortedEntries() {
    return [...entries].sort((a, b) => {
      if (settings.sort === 'name') return a.name.localeCompare(b.name, 'zh-CN', { numeric: true });
      if (settings.sort === 'added') return b.addedAt - a.addedAt;
      return (b.lastPlayedAt || b.addedAt) - (a.lastPlayedAt || a.addedAt);
    });
  }

  function visibleEntries() {
    const query = $('#searchInput').value.trim().toLocaleLowerCase();
    return sortedEntries().filter((entry) => !query || entry.name.toLocaleLowerCase().includes(query) || entry.originalName.toLocaleLowerCase().includes(query));
  }

  function entryMeta(entry, position = entry.position) {
    const duration = entryDuration(entry);
    const total = duration ? `共 ${formatTime(duration)}` : '时长未知';
    if (entry.completed) return `已听完 · ${total}`;
    if (position > 0) return `听到 ${formatTime(position)} · ${total}`;
    return `未开始 · ${total}`;
  }

  function renderHistory() {
    const visible = visibleEntries();
    $('#entryCount').textContent = `${entries.length} 个`;
    $('#clearHistoryButton').disabled = entries.length === 0;
    historyList.innerHTML = visible.map((entry) => {
      const duration = entryDuration(entry);
      const progress = entry.completed ? 100 : duration ? Math.min(100, (entry.position / duration) * 100) : 0;
      const isCurrent = entry.id === currentEntryId;
      const isPlaying = isCurrent && !audio.paused && !audio.ended;
      const artworkUrl = getArtworkUrl(entry);
      const artwork = artworkUrl ? `<img class="artwork-image" src="${artworkUrl}" alt="">` : '';
      return `<article class="audio-card${isCurrent ? ' is-current' : ''}${isPlaying ? ' is-playing' : ''}" data-entry-id="${entry.id}">
        <div class="entry-artwork${artworkUrl ? ' has-artwork' : ''}" aria-hidden="true">${artwork}<svg><use href="#icon-music"/></svg><span class="playing-bars"><i></i><i></i><i></i></span></div>
        <button class="entry-info" type="button" data-action="play" aria-label="${isPlaying ? '暂停' : '播放'} ${escapeHtml(entry.name)}">
          <span class="entry-title" title="${escapeHtml(entry.name)}">${escapeHtml(entry.name)}</span>
          <span class="entry-meta">${entryMeta(entry)}</span>
          <span class="entry-progress"><span class="entry-progress-fill" style="width:${progress}%"></span></span>
        </button>
        <button class="entry-play-button" type="button" data-action="play" aria-label="${isPlaying ? '暂停' : '从上次位置播放'}"><svg><use data-entry-play-icon href="#icon-${isPlaying ? 'pause' : 'play'}"/></svg></button>
        <details class="entry-menu">
          <summary aria-label="${escapeHtml(entry.name)} 的更多操作"><svg><use href="#icon-more"/></svg></summary>
          <div class="menu-popover">
            <button type="button" data-action="restart"><svg><use href="#icon-restart"/></svg>从头重新播放</button>
            <button type="button" data-action="rename"><svg><use href="#icon-edit"/></svg>重命名</button>
            <button type="button" data-action="delete"><svg><use href="#icon-trash"/></svg>删除此条目</button>
          </div>
        </details>
      </article>`;
    }).join('');

    const empty = visible.length === 0;
    $('#emptyState').hidden = !empty;
    $('#emptyTitle').textContent = entries.length ? '没有匹配的音频' : '还没有音频';
    $('#emptyDescription').textContent = entries.length ? '试试其他名称，或清除搜索内容。' : '导入后，音频和每条播放进度都会保存在当前浏览器中。';
    $('#emptyState .import-trigger').hidden = entries.length > 0;
    updatePlaybackUI();
  }

  function updateHistoryProgress(id, position) {
    const entry = entries.find((item) => item.id === id);
    const card = [...historyList.querySelectorAll('.audio-card')].find((element) => element.dataset.entryId === id);
    if (!entry || !card) return;
    const duration = entryDuration(entry);
    const value = Number.isFinite(position) ? position : entry.position;
    const progress = entry.completed ? 100 : duration ? Math.min(100, (value / duration) * 100) : 0;
    card.querySelector('.entry-progress-fill').style.width = `${progress}%`;
    card.querySelector('.entry-meta').textContent = entryMeta(entry, value);
  }

  function updatePlayerIdentity() {
    const entry = currentEntry();
    $('#playerEmpty').hidden = Boolean(entry);
    $('#playerContent').hidden = !entry;
    $('#miniPlayer').hidden = !entry;
    $('#renameCurrentButton').disabled = !entry;
    renderMarkers();
    if (!entry) return;
    $('#currentTitle').textContent = entry.name;
    $('#currentTitle').title = entry.name;
    $('#originalFileName').textContent = entry.originalName;
    $('#originalFileName').title = entry.originalName;
    $('#miniTitle').textContent = entry.name;
    const artworkUrl = getArtworkUrl(entry);
    $('#largeArtwork').classList.toggle('has-artwork', Boolean(artworkUrl));
    $('#largeArtworkImage').hidden = !artworkUrl;
    $('#largeArtworkImage').src = artworkUrl;
    $('.mini-artwork').classList.toggle('has-artwork', Boolean(artworkUrl));
    $('#miniArtworkImage').hidden = !artworkUrl;
    $('#miniArtworkImage').src = artworkUrl;
    updateMediaMetadata(entry);
  }

  function updatePlaybackUI() {
    const isPlaying = !audio.paused && !audio.ended;
    document.querySelectorAll('[data-play-icon]').forEach((icon) => icon.setAttribute('href', `#icon-${isPlaying ? 'pause' : 'play'}`));
    $('#mainPlayButton').setAttribute('aria-label', isPlaying ? '暂停' : '播放');
    $('#miniPlayButton').setAttribute('aria-label', isPlaying ? '暂停' : '播放');
    $('#largeArtwork').classList.toggle('is-playing', isPlaying);
    document.querySelectorAll('.audio-card').forEach((card) => {
      const isCurrent = card.dataset.entryId === currentEntryId;
      card.classList.toggle('is-current', isCurrent);
      card.classList.toggle('is-playing', isCurrent && isPlaying);
      const icon = card.querySelector('[data-entry-play-icon]');
      if (icon) icon.setAttribute('href', `#icon-${isCurrent && isPlaying ? 'pause' : 'play'}`);
      const button = card.querySelector('.entry-play-button');
      if (button) button.setAttribute('aria-label', isCurrent && isPlaying ? '暂停' : '从上次位置播放');
    });
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
  }

  function updateDurationLabel(duration, position) {
    const showTotal = settings.timeDisplay === 'total';
    $('#remainingTime').textContent = showTotal ? formatTime(duration) : `-${formatTime(Math.max(0, duration - position))}`;
    $('#remainingTime').setAttribute('aria-label', showTotal ? '切换为剩余时间' : '切换为总时长');
  }

  function updateSeekUI() {
    const entry = currentEntry();
    const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : entryDuration(entry);
    const position = isScrubbing ? scrubValue : Number.isFinite(audio.currentTime) ? audio.currentTime : entry?.position || 0;
    const fraction = duration > 0 ? Math.min(1, Math.max(0, position / duration)) : 0;
    if (!isScrubbing) seekSlider.value = String(Math.round(fraction * 1000));
    $('#playedFill').style.width = `${fraction * 100}%`;
    $('#seekThumb').style.left = `${fraction * 100}%`;
    $('#miniProgressFill').style.width = `${fraction * 100}%`;
    $('#currentTime').textContent = formatTime(position);
    updateDurationLabel(duration, position);
    $('#miniTime').textContent = `${formatTime(position)} / ${formatTime(duration)}`;
    seekSlider.disabled = !entry || !duration;
    $('#addMarkerButton').disabled = !entry || !duration;
    updateMarkerPlaybackState(position);
    if (!isScrubbing && !audio.paused) updateMediaPosition(duration, position);
  }

  function markersFor(entry) {
    return Array.isArray(entry?.markers) ? entry.markers : [];
  }

  function markerColor(color) {
    return MARKER_COLORS.includes(color) ? color : MARKER_COLORS[0];
  }

  function hideMarkerTooltip() {
    $('#markerTooltip').hidden = true;
  }

  function showMarkerTooltip(dot) {
    const marker = markersFor(currentEntry()).find((item) => item.id === dot.dataset.markerId);
    if (!marker || isScrubbing) return;
    const tooltip = $('#markerTooltip');
    const dots = $('#markerDots');
    tooltip.textContent = marker.name;
    tooltip.style.left = `${dots.offsetLeft + dot.offsetLeft}px`;
    tooltip.hidden = false;
  }

  function markerPlaybackPosition() {
    if (isScrubbing) return scrubValue;
    if (Number.isFinite(audio.currentTime)) return audio.currentTime;
    return currentEntry()?.position || 0;
  }

  function updateMarkerPlaybackState(position = markerPlaybackPosition()) {
    const markers = markersFor(currentEntry());
    document.querySelectorAll('#markerList .marker-entry').forEach((row) => {
      const marker = markers.find((item) => item.id === row.dataset.markerId);
      row.classList.toggle('is-past', Boolean(marker && marker.time <= position));
    });
  }

  function renderMarkers() {
    hideMarkerTooltip();
    const entry = currentEntry();
    const markers = [...markersFor(entry)].sort((a, b) => a.time - b.time);
    const duration = entryDuration(entry);
    const position = markerPlaybackPosition();
    $('#markerCount').textContent = String(markers.length);
    $('#clearMarkersButton').hidden = markers.length === 0;
    $('#markerEmpty').hidden = markers.length > 0;
    $('#markerListContent').hidden = markersCollapsed;
    $('#markerListToggle').classList.toggle('is-collapsed', markersCollapsed);
    $('#markerListToggle').setAttribute('aria-expanded', String(!markersCollapsed));
    $('#markerList').innerHTML = markers.map((marker) => {
      const color = markerColor(marker.color);
      const name = escapeHtml(marker.name);
      return `<article class="marker-entry${marker.time <= position ? ' is-past' : ''}" data-marker-id="${marker.id}" style="--marker-color:${color}">
        <button class="marker-jump" type="button" data-marker-action="jump" aria-label="跳转到标记 ${name}">
          <span class="marker-list-dot"></span><span class="marker-name" title="${name}">${name}</span><span class="marker-time">${formatTime(marker.time)}</span>
        </button>
        <button class="icon-button marker-edit-button" type="button" data-marker-action="edit" aria-label="编辑标记 ${name}" title="编辑标记"><svg><use href="#icon-edit"/></svg></button>
      </article>`;
    }).join('');
    $('#markerDots').innerHTML = entry && duration ? markers.map((marker) => {
      const color = markerColor(marker.color);
      const name = escapeHtml(marker.name);
      const left = Math.min(100, Math.max(0, marker.time / duration * 100));
      return `<button class="marker-dot" type="button" data-marker-action="jump" data-marker-id="${marker.id}" style="left:${left}%;--marker-color:${color}" aria-label="跳转到标记 ${name}，${formatTime(marker.time)}"></button>`;
    }).join('') : '';
  }

  async function addCurrentMarker() {
    const entry = currentEntry();
    const duration = entryDuration(entry);
    if (!entry || !duration || !Number.isFinite(audio.currentTime)) return;
    const time = Math.max(0, Math.floor(audio.currentTime));
    const markers = markersFor(entry);
    if (markers.some((marker) => marker.time === time)) {
      showToast('该时间已有标记');
      return;
    }
    const color = MARKER_COLORS[markers.length % MARKER_COLORS.length];
    const marker = { id: makeId(), time, name: formatTime(time), color };
    entry.markers = [...markers, marker];
    $('#addMarkerButton').disabled = true;
    try {
      await saveEntry(entry);
      renderMarkers();
      showToast(`已添加标记 ${formatTime(time)}`);
    } catch (error) {
      entry.markers = markers;
      console.error('保存标记失败', error);
      showToast('保存标记失败，请重试');
    } finally {
      updateSeekUI();
    }
  }

  function openMarkerEditor(markerId) {
    const marker = markersFor(currentEntry()).find((item) => item.id === markerId);
    if (!marker) return;
    editingMarkerId = markerId;
    $('#markerNameInput').value = marker.name;
    $('#markerHours').value = String(Math.floor(marker.time / 3600));
    $('#markerMinutes').value = String(Math.floor((marker.time % 3600) / 60));
    $('#markerSeconds').value = String(marker.time % 60);
    const color = markerColor(marker.color);
    document.querySelectorAll('input[name="markerColor"]').forEach((input) => {
      input.checked = input.value === color;
    });
    $('#markerNameInput').setCustomValidity('');
    $('#markerError').hidden = true;
    markerDialog.showModal();
    $('#markerNameInput').focus();
  }

  function handleMarkerAction(event) {
    const button = event.target.closest('[data-marker-action]');
    if (!button) return;
    const markerId = button.dataset.markerId || button.closest('[data-marker-id]')?.dataset.markerId;
    const marker = markersFor(currentEntry()).find((item) => item.id === markerId);
    if (!marker) return;
    if (button.dataset.markerAction === 'edit') openMarkerEditor(marker.id);
    if (button.dataset.markerAction === 'jump') seekTo(marker.time);
  }

  function updateBufferedUI() {
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    let end = 0;
    if (audio.buffered.length) {
      for (let index = 0; index < audio.buffered.length; index += 1) {
        if (audio.buffered.start(index) <= audio.currentTime && audio.buffered.end(index) >= audio.currentTime) {
          end = audio.buffered.end(index);
          break;
        }
        end = Math.max(end, audio.buffered.end(index));
      }
    }
    $('#bufferedFill').style.width = duration ? `${Math.min(100, end / duration * 100)}%` : '0%';
  }

  function updateMediaPosition(duration, position) {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState || !Number.isFinite(duration) || duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({ duration, playbackRate: audio.playbackRate || 1, position: Math.min(duration, Math.max(0, position || 0)) });
    } catch {
      return;
    }
  }

  function updateMediaMetadata(entry) {
    if (!('mediaSession' in navigator) || !globalThis.MediaMetadata) return;
    const artworkUrl = getArtworkUrl(entry);
    navigator.mediaSession.metadata = new MediaMetadata({
      title: entry.name,
      artist: '本地音频',
      album: 'XR Player',
      artwork: artworkUrl ? [{ src: artworkUrl, type: entry.artwork.type }] : []
    });
  }

  function showToast(message) {
    clearTimeout(toastTimer);
    $('#toast').textContent = message;
    $('#toast').classList.add('is-visible');
    toastTimer = setTimeout(() => $('#toast').classList.remove('is-visible'), 3200);
  }

  function probeDuration(file) {
    return new Promise((resolve) => {
      const probe = new Audio();
      const url = URL.createObjectURL(file);
      let settled = false;
      const finish = (duration) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        probe.removeAttribute('src');
        probe.load();
        URL.revokeObjectURL(url);
        resolve(Number.isFinite(duration) && duration > 0 ? duration : 0);
      };
      const timeout = setTimeout(() => finish(0), 8000);
      probe.preload = 'metadata';
      probe.onloadedmetadata = () => finish(probe.duration);
      probe.onerror = () => finish(0);
      probe.src = url;
    });
  }

  function readEmbeddedArtwork(file) {
    return new Promise((resolve) => {
      if (!globalThis.jsmediatags) {
        resolve(null);
        return;
      }
      let settled = false;
      const finish = (artwork) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(artwork);
      };
      const timeout = setTimeout(() => finish(null), 8000);
      try {
        globalThis.jsmediatags.read(file, {
          onSuccess: (tag) => {
            const picture = tag.tags?.picture;
            if (!picture?.data?.length) {
              finish(null);
              return;
            }
            const type = typeof picture.format === 'string' && picture.format.startsWith('image/') ? picture.format : 'image/jpeg';
            const bytes = picture.data instanceof Uint8Array ? picture.data : new Uint8Array(picture.data);
            finish(new Blob([bytes], { type }));
          },
          onError: () => finish(null)
        });
      } catch {
        finish(null);
      }
    });
  }

  function setImporting(importing, current = 0, total = 0) {
    isImporting = importing;
    document.querySelectorAll('.import-trigger').forEach((button) => { button.disabled = importing; });
    document.querySelectorAll('.import-label').forEach((label) => {
      label.textContent = importing ? `导入中 ${current}/${total}` : label.closest('.app-header') ? '导入音频' : label.closest('#emptyState') ? '选择本地音频' : '导入音频';
    });
  }

  async function importFiles(fileList) {
    const files = [...fileList];
    if (!files.length || isImporting) return;
    setImporting(true, 0, files.length);
    const imported = [];
    let failed = 0;
    try {
      for (let index = 0; index < files.length; index += 1) {
        const file = files[index];
        setImporting(true, index + 1, files.length);
        try {
          const [duration, artwork] = await Promise.all([probeDuration(file), readEmbeddedArtwork(file)]);
          const now = Date.now() + index;
          const entry = {
            id: makeId(),
            name: file.name.replace(/\.[^./\\]+$/, '') || file.name,
            originalName: file.name,
            type: file.type,
            size: file.size,
            duration,
            artwork,
            markers: [],
            addedAt: now,
            lastPlayedAt: 0,
            position: 0,
            completed: false
          };
          await saveNewEntry(entry, file);
          entries.push(entry);
          imported.push(entry);
        } catch (error) {
          failed += 1;
          console.error('导入失败', error);
        }
      }
      renderHistory();
      updateStorageEstimate();
      if (imported.length) {
        showToast(failed ? `已导入 ${imported.length} 个，${failed} 个失败` : `已创建 ${imported.length} 个独立音频条目`);
        await loadEntry(imported[0].id, { autoplay: true });
      } else {
        showToast('导入失败，请检查浏览器存储空间或音频文件');
      }
      if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
    } finally {
      setImporting(false);
      fileInput.value = '';
    }
  }

  async function savePosition() {
    const entry = currentEntry();
    if (!entry || audio.dataset.entryId !== entry.id || !audio.src || audio.ended || !Number.isFinite(audio.currentTime)) return;
    const position = Math.max(0, audio.currentTime);
    entry.position = position;
    entry.completed = false;
    if (Number.isFinite(audio.duration) && audio.duration > 0) entry.duration = audio.duration;
    lastPositionSave = Date.now();
    try {
      await saveEntry(entry);
      updateHistoryProgress(entry.id, position);
    } catch (error) {
      console.error('保存播放位置失败', error);
    }
  }

  async function loadEntry(id, { autoplay = false, restart = false, open = false } = {}) {
    const entry = entries.find((item) => item.id === id);
    if (!entry) return;
    if (currentEntryId === id && audio.src) {
      if (restart || entry.completed || audio.ended) {
        audio.currentTime = 0;
        entry.position = 0;
        entry.completed = false;
        await saveEntry(entry);
      }
      if (autoplay && audio.paused) await startPlayback();
      if (open) openPlayer();
      updateSeekUI();
      renderHistory();
      return;
    }

    await savePosition();
    const version = ++loadVersion;
    let fileRecord;
    try {
      fileRecord = await getFileRecord(id);
    } catch (error) {
      console.error('读取音频失败', error);
      showToast('无法读取这个音频');
      return;
    }
    if (version !== loadVersion) return;
    if (!fileRecord?.blob) {
      showToast('音频文件已被浏览器清理，请重新导入');
      return;
    }

    cancelScrubbing();
    clearSeekUndo();
    audio.pause();
    if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = URL.createObjectURL(fileRecord.blob);
    currentEntryId = id;
    settings.lastId = id;
    writeSetting('lastId', id);
    entry.lastPlayedAt = Date.now();
    if (restart || entry.completed) {
      entry.position = 0;
      entry.completed = false;
    }
    try {
      await saveEntry(entry);
    } catch (error) {
      console.error('保存音频状态失败', error);
    }
    if (version !== loadVersion) return;

    playAfterLoad = autoplay;
    audio.playbackRate = settings.speed;
    audio.src = currentObjectUrl;
    audio.dataset.entryId = id;
    audio.load();
    updatePlayerIdentity();
    updatePlaybackUI();
    updateSeekUI();
    renderHistory();
    if (open) openPlayer();
  }

  async function playEntry(id) {
    if (currentEntryId !== id || !audio.src) {
      await loadEntry(id, { autoplay: true });
      return;
    }
    const entry = currentEntry();
    if (audio.ended || entry?.completed) {
      await loadEntry(id, { autoplay: true, restart: true });
    } else if (audio.paused) {
      await startPlayback();
    } else {
      audio.pause();
    }
  }

  async function startPlayback() {
    if (!currentEntryId) {
      const first = sortedEntries()[0];
      if (first) await loadEntry(first.id, { autoplay: true });
      return;
    }
    if (audio.ended) audio.currentTime = 0;
    try {
      await audio.play();
    } catch (error) {
      console.error('播放失败', error);
      showToast(error.name === 'NotAllowedError' ? '请再点一次播放按钮开始收听' : '无法播放此格式或音频已损坏');
    }
  }

  function togglePlayback() {
    if (audio.paused) startPlayback();
    else audio.pause();
  }

  function updateSeekActions() {
    $('#trackHeading').classList.toggle('is-scrubbing', isScrubbing);
    $('.seek-control').classList.toggle('is-scrubbing', isScrubbing);
    $('#seekActions').hidden = !isScrubbing;
    $('#undoSeekButton').disabled = seekUndoStack.length === 0;
  }

  function startScrubbing(event) {
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (!duration) return false;
    hideMarkerTooltip();
    isScrubbing = true;
    activeSeekPointer = event.pointerId;
    activeSeekMarker = null;
    scrubOrigin = Number.isFinite(audio.currentTime) ? audio.currentTime : 0;
    scrubValue = Number(seekSlider.value) / 1000 * duration;
    updateSeekActions();
    return true;
  }

  function updateMarkerSeek(event) {
    if (!activeSeekMarker || !isScrubbing || event.pointerId !== activeSeekPointer) return;
    if (Math.abs(event.clientX - activeSeekMarker.x) > 3 || Math.abs(event.clientY - activeSeekMarker.y) > 3) {
      activeSeekMarker.moved = true;
    }
    const rect = seekSlider.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left - 2) / Math.max(1, rect.width - 4)));
    seekSlider.value = String(Math.round(fraction * 1000));
    seekSlider.dispatchEvent(new Event('input'));
  }

  function clearSeekUndo() {
    seekUndoStack = [];
    $('#undoSeekButton').disabled = true;
  }

  function clearSeekActionTarget() {
    document.querySelectorAll('[data-seek-action]').forEach((button) => button.classList.remove('is-targeted'));
  }

  function seekActionAtPoint(clientX, clientY) {
    const buttons = [...document.querySelectorAll('[data-seek-action]')];
    const panelTop = playerPanel.getBoundingClientRect().top;
    if (clientY < panelTop) return '';
    const rects = buttons.map((button) => button.getBoundingClientRect());
    for (let index = 0; index < buttons.length; index += 1) {
      const rect = rects[index];
      const left = index === 0 ? rect.left : (rects[index - 1].right + rect.left) / 2;
      const right = index === rects.length - 1 ? rect.right : (rect.right + rects[index + 1].left) / 2;
      if (clientX >= left && clientX <= right && clientY <= rect.bottom) return buttons[index].dataset.seekAction;
    }
    return '';
  }

  function updateSeekActionTarget(event) {
    if (!isScrubbing || event.pointerId !== activeSeekPointer) return;
    const action = seekActionAtPoint(event.clientX, event.clientY);
    document.querySelectorAll('[data-seek-action]').forEach((button) => {
      button.classList.toggle('is-targeted', button.dataset.seekAction === action);
    });
  }

  function finishScrubbing() {
    isScrubbing = false;
    activeSeekPointer = null;
    activeSeekMarker = null;
    clearSeekActionTarget();
    updateSeekActions();
  }

  function cancelScrubbing() {
    finishScrubbing();
    updateSeekUI();
  }

  function openLocateDialog(position) {
    const totalSeconds = Math.max(0, Math.floor(position));
    $('#locateHours').value = String(Math.floor(totalSeconds / 3600));
    $('#locateMinutes').value = String(Math.floor((totalSeconds % 3600) / 60));
    $('#locateSeconds').value = String(totalSeconds % 60);
    $('#locateError').hidden = true;
    locateDialog.showModal();
    $('#locateHours').focus();
  }

  function openPlayer() {
    if (!currentEntryId) return;
    playerPanel.classList.add('is-open');
    document.body.classList.add('overlay-open');
  }

  function closePlayer() {
    cancelScrubbing();
    clearSeekUndo();
    playerPanel.classList.remove('is-open');
    document.body.classList.remove('overlay-open');
  }

  function seekTo(position, { recordUndo = true, undoPosition } = {}) {
    if (!currentEntryId || !audio.src) return;
    const duration = Number.isFinite(audio.duration) ? audio.duration : entryDuration(currentEntry());
    const next = Math.max(0, Math.min(position, duration || position));
    const previous = Number.isFinite(undoPosition) ? undoPosition : audio.currentTime;
    if (recordUndo && Number.isFinite(previous) && Math.abs(previous - next) > 0.05) seekUndoStack.push(previous);
    audio.currentTime = next;
    const entry = currentEntry();
    if (entry) {
      entry.position = next;
      entry.completed = false;
    }
    finishScrubbing();
    updateSeekUI();
    savePosition();
  }

  function undoSeek() {
    if (!seekUndoStack.length) return;
    seekTo(seekUndoStack.pop(), { recordUndo: false });
  }

  function seekBy(offset) {
    if (!currentEntryId || !audio.src) return;
    seekTo(audio.currentTime + offset);
  }

  async function playAdjacent(next, automatic = false) {
    let list = visibleEntries();
    if (!list.some((entry) => entry.id === currentEntryId)) list = sortedEntries();
    if (!list.length) return false;
    const currentIndex = list.findIndex((entry) => entry.id === currentEntryId);
    let target;
    if (settings.shuffle && list.length > 1) {
      const candidates = list.filter((entry) => entry.id !== currentEntryId);
      target = candidates[Math.floor(Math.random() * candidates.length)];
    } else if (next) {
      const nextIndex = currentIndex + 1;
      if (nextIndex >= list.length) {
        if (automatic && settings.repeat !== 'all') return false;
        target = list[0];
      } else {
        target = list[nextIndex];
      }
    } else {
      const previousIndex = currentIndex < 0 ? 0 : currentIndex - 1;
      target = previousIndex < 0 ? list[list.length - 1] : list[previousIndex];
    }
    if (!target) return false;
    await loadEntry(target.id, { autoplay: true, restart: target.completed });
    return true;
  }

  async function handleEnded() {
    const id = currentEntryId;
    const entry = currentEntry();
    if (!entry) return;
    entry.completed = true;
    entry.position = 0;
    try {
      await saveEntry(entry);
    } catch (error) {
      console.error('保存听完状态失败', error);
    }
    renderHistory();
    if (currentEntryId !== id || !audio.ended) return;
    if (settings.repeat === 'one') {
      await loadEntry(id, { autoplay: true, restart: true });
      return;
    }
    const moved = await playAdjacent(true, true);
    if (!moved && currentEntryId === id) {
      audio.currentTime = 0;
      updateSeekUI();
      updatePlaybackUI();
      showToast('本音频已听完，播放位置已归零');
    }
  }

  function openRename(id) {
    const entry = entries.find((item) => item.id === id);
    if (!entry) return;
    renameEntryId = id;
    $('#renameInput').value = entry.name;
    renameDialog.showModal();
    requestAnimationFrame(() => {
      $('#renameInput').focus();
      $('#renameInput').select();
    });
  }

  function openConfirm(title, message, buttonLabel, callback) {
    $('#confirmTitle').textContent = title;
    $('#confirmMessage').textContent = message;
    $('#confirmActionButton').textContent = buttonLabel;
    confirmCallback = callback;
    confirmDialog.showModal();
  }

  function detachAudio() {
    currentEntryId = null;
    loadVersion += 1;
    playAfterLoad = false;
    cancelScrubbing();
    clearSeekUndo();
    audio.pause();
    audio.removeAttribute('src');
    audio.removeAttribute('data-entry-id');
    audio.load();
    if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
    currentObjectUrl = '';
    updatePlayerIdentity();
    updateSeekUI();
  }

  function requestDelete(id) {
    const entry = entries.find((item) => item.id === id);
    if (!entry) return;
    openConfirm('删除这个音频条目？', `“${entry.name}”的历史和独立播放进度将被删除，不影响其他条目。`, '确认删除', async () => {
      const wasCurrent = currentEntryId === id;
      if (wasCurrent) {
        detachAudio();
        removeSetting('lastId');
      }
      try {
        await deleteEntryFromStorage(id);
        entries = entries.filter((item) => item.id !== id);
        releaseArtworkUrl(id);
        if (wasCurrent) {
          const next = sortedEntries()[0];
          if (next) await loadEntry(next.id);
        }
        renderHistory();
        updateStorageEstimate();
        showToast('已删除当前条目');
      } catch (error) {
        console.error('删除失败', error);
        showToast('删除失败，请重试');
      }
    });
  }

  async function updateStorageEstimate() {
    if (!navigator.storage?.estimate) {
      $('#storageText').textContent = '仅保存在此浏览器';
      return;
    }
    try {
      const estimate = await navigator.storage.estimate();
      $('#storageText').textContent = estimate.usage ? `本地占用 ${formatBytes(estimate.usage)}` : '仅保存在此浏览器';
    } catch {
      $('#storageText').textContent = '仅保存在此浏览器';
    }
  }

  function updateRepeatUI() {
    const labels = { sequence: '顺序播放', all: '列表循环', one: '单曲循环' };
    repeatIcon.setAttribute('href', settings.repeat === 'one' ? '#icon-repeat-one' : '#icon-repeat');
    $('#repeatButton').setAttribute('aria-label', labels[settings.repeat]);
    $('#repeatButton').title = labels[settings.repeat];
    $('#repeatButton').classList.toggle('is-active', settings.repeat !== 'sequence');
    $('#shuffleButton').classList.toggle('is-active', settings.shuffle);
    $('#shuffleButton').setAttribute('aria-pressed', String(settings.shuffle));
    $('#shuffleButton').title = settings.shuffle ? '随机播放已开启' : '随机播放已关闭';
  }

  function updateVolumeUI() {
    const muted = audio.muted || audio.volume === 0;
    $('#volumeIcon').setAttribute('href', muted ? '#icon-muted' : '#icon-volume');
    $('#muteButton').setAttribute('aria-label', muted ? '取消静音' : '静音');
    volumeSlider.value = String(audio.volume);
  }

  function formatCountdown(milliseconds) {
    const totalSeconds = Math.max(0, Math.ceil(milliseconds / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return hours
      ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
      : `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  function updateTimerUI() {
    const remaining = Math.max(0, sleepTimerEnd - Date.now());
    const active = sleepTimerEnd > 0 && remaining > 0;
    const countdown = active ? formatCountdown(remaining) : '';
    $('#timerButton').classList.toggle('is-active', active);
    $('#timerButtonLabel').textContent = active ? `${countdown} 后关闭` : '定时关闭';
    $('#timerButton').setAttribute('aria-label', active ? `定时关闭，剩余 ${countdown}` : '设置定时关闭');
    $('#timerButton').title = active ? `剩余 ${countdown}，点击修改或取消` : '定时关闭';
    $('#timerStatus').textContent = active ? `将在 ${countdown} 后暂停播放。` : '选择倒计时，到点后自动暂停播放。';
    $('#cancelTimerButton').hidden = !active;
  }

  function clearSleepTimer(notify = false) {
    clearInterval(sleepTimerInterval);
    sleepTimerInterval = 0;
    sleepTimerEnd = 0;
    updateTimerUI();
    if (notify) showToast('已取消定时关闭');
  }

  function startSleepTimer(minutes) {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      showToast('请输入 1 到 1440 之间的整数分钟');
      return;
    }
    clearInterval(sleepTimerInterval);
    sleepTimerEnd = Date.now() + minutes * 60 * 1000;
    updateTimerUI();
    sleepTimerInterval = setInterval(updateSleepTimer, 1000);
    timerDialog.close();
    showToast(`已设置 ${minutes} 分钟后关闭`);
  }

  function updateSleepTimer() {
    if (!sleepTimerEnd) return;
    if (Date.now() >= sleepTimerEnd) {
      clearSleepTimer();
      audio.pause();
      showToast('定时关闭已暂停播放');
      return;
    }
    updateTimerUI();
  }

  document.querySelectorAll('.import-trigger').forEach((button) => {
    button.addEventListener('click', () => {
      if (isImporting) return;
      fileInput.value = '';
      fileInput.click();
    });
  });
  fileInput.addEventListener('change', () => importFiles(fileInput.files));

  historyList.addEventListener('click', (event) => {
    const actionButton = event.target.closest('[data-action]');
    if (!actionButton) return;
    const card = actionButton.closest('[data-entry-id]');
    if (!card) return;
    const id = card.dataset.entryId;
    const action = actionButton.dataset.action;
    card.querySelector('details')?.removeAttribute('open');
    if (action === 'play') playEntry(id);
    if (action === 'restart') loadEntry(id, { autoplay: true, restart: true });
    if (action === 'rename') openRename(id);
    if (action === 'delete') requestDelete(id);
  });

  function positionEntryMenu(details) {
    const summaryRect = details.querySelector('summary').getBoundingClientRect();
    const menu = details.querySelector('.menu-popover');
    const menuWidth = menu.offsetWidth || 168;
    const menuHeight = menu.offsetHeight || 128;
    const left = Math.max(8, Math.min(summaryRect.right - menuWidth, window.innerWidth - menuWidth - 8));
    const below = summaryRect.bottom + 6;
    const above = summaryRect.top - menuHeight - 6;
    const top = below + menuHeight <= window.innerHeight - 8 ? below : Math.max(8, above);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  historyList.addEventListener('toggle', (event) => {
    if (event.target.tagName !== 'DETAILS' || !event.target.open) return;
    historyList.querySelectorAll('details[open]').forEach((details) => {
      if (details !== event.target) details.removeAttribute('open');
    });
    const openDetails = event.target;
    requestAnimationFrame(() => {
      if (openDetails.open) positionEntryMenu(openDetails);
    });
  }, true);

  document.addEventListener('scroll', () => {
    historyList.querySelectorAll('details[open]').forEach((details) => details.removeAttribute('open'));
  }, true);
  window.addEventListener('resize', () => {
    historyList.querySelectorAll('details[open]').forEach((details) => details.removeAttribute('open'));
  });

  document.addEventListener('click', (event) => {
    document.querySelectorAll('.entry-menu[open]').forEach((details) => {
      if (!details.contains(event.target)) details.removeAttribute('open');
    });
  });

  $('#searchInput').addEventListener('input', renderHistory);
  $('#sortSelect').addEventListener('change', (event) => {
    settings.sort = event.target.value;
    writeSetting('sort', settings.sort);
    renderHistory();
  });

  $('#clearHistoryButton').addEventListener('click', () => {
    if (!entries.length) return;
    openConfirm('清空全部历史？', `将删除全部 ${entries.length} 个音频条目、文件副本和播放进度，此操作无法撤销。`, '全部清空', async () => {
      detachAudio();
      try {
        await clearStorage();
        entries = [];
        artworkUrls.forEach((url) => URL.revokeObjectURL(url));
        artworkUrls.clear();
        removeSetting('lastId');
        renderHistory();
        updateStorageEstimate();
        showToast('历史记录已清空');
      } catch (error) {
        console.error('清空失败', error);
        showToast('清空失败，请重试');
      }
    });
  });

  $('#mainPlayButton').addEventListener('click', togglePlayback);
  $('#miniPlayButton').addEventListener('click', togglePlayback);
  $('#previousButton').addEventListener('click', () => {
    if (audio.currentTime > 3) seekTo(0);
    else playAdjacent(false);
  });
  $('#nextButton').addEventListener('click', () => playAdjacent(true));
  $('#rewindButton').addEventListener('click', () => seekBy(-10));
  $('#forwardButton').addEventListener('click', () => seekBy(10));
  $('#miniRewindButton').addEventListener('click', () => seekBy(-10));
  $('#miniForwardButton').addEventListener('click', () => seekBy(10));
  $('#remainingTime').addEventListener('click', () => {
    settings.timeDisplay = settings.timeDisplay === 'remaining' ? 'total' : 'remaining';
    writeSetting('timeDisplay', settings.timeDisplay);
    updateSeekUI();
  });
  $('#addMarkerButton').addEventListener('click', addCurrentMarker);
  $('#markerList').addEventListener('click', handleMarkerAction);
  $('#markerCurrentTimeButton').addEventListener('click', () => {
    if (!Number.isFinite(audio.currentTime)) return;
    const time = Math.max(0, Math.floor(audio.currentTime));
    $('#markerHours').value = String(Math.floor(time / 3600));
    $('#markerMinutes').value = String(Math.floor((time % 3600) / 60));
    $('#markerSeconds').value = String(time % 60);
    $('#markerError').hidden = true;
    $('#markerForm').requestSubmit();
  });
  $('#markerDots').addEventListener('click', (event) => {
    if (suppressMarkerClick) {
      event.preventDefault();
      suppressMarkerClick = false;
      return;
    }
    handleMarkerAction(event);
  });
  $('#markerDots').addEventListener('mouseover', (event) => {
    const dot = event.target.closest('.marker-dot');
    if (dot) showMarkerTooltip(dot);
  });
  $('#markerDots').addEventListener('mouseout', (event) => {
    const dot = event.target.closest('.marker-dot');
    if (dot && !dot.contains(event.relatedTarget)) hideMarkerTooltip();
  });
  $('#markerDots').addEventListener('pointerdown', (event) => {
    const dot = event.target.closest('.marker-dot');
    const marker = dot && markersFor(currentEntry()).find((item) => item.id === dot.dataset.markerId);
    if (!marker || event.button !== 0 || !event.isPrimary || !startScrubbing(event)) return;
    event.preventDefault();
    suppressMarkerClick = true;
    activeSeekMarker = { time: marker.time, x: event.clientX, y: event.clientY, moved: false };
    dot.setPointerCapture(event.pointerId);
  });
  $('#markerListToggle').addEventListener('click', () => {
    markersCollapsed = !markersCollapsed;
    $('#markerListContent').hidden = markersCollapsed;
    $('#markerListToggle').classList.toggle('is-collapsed', markersCollapsed);
    $('#markerListToggle').setAttribute('aria-expanded', String(!markersCollapsed));
  });
  $('#clearMarkersButton').addEventListener('click', () => {
    const entry = currentEntry();
    if (!entry || !markersFor(entry).length) return;
    openConfirm('清空全部标记？', '只会删除当前音频条目的全部标记，不影响音频和其他条目。', '全部清空', async () => {
      const previous = markersFor(entry);
      entry.markers = [];
      try {
        await saveEntry(entry);
        renderMarkers();
        showToast('已清空当前音频的标记');
      } catch (error) {
        entry.markers = previous;
        console.error('清空标记失败', error);
        showToast('清空标记失败，请重试');
      }
    });
  });
  $('#expandPlayerButton').addEventListener('click', openPlayer);
  $('#closePlayerButton').addEventListener('click', closePlayer);
  $('#renameCurrentButton').addEventListener('click', () => currentEntryId && openRename(currentEntryId));
  $('#timerButton').addEventListener('click', () => {
    updateTimerUI();
    timerDialog.showModal();
  });
  document.querySelectorAll('[data-timer-minutes]').forEach((button) => {
    button.addEventListener('click', () => startSleepTimer(Number(button.dataset.timerMinutes)));
  });
  $('#customTimerForm').addEventListener('submit', (event) => {
    event.preventDefault();
    startSleepTimer(Number($('#customTimerInput').value));
  });
  $('#cancelTimerButton').addEventListener('click', () => {
    clearSleepTimer(true);
    timerDialog.close();
  });

  seekSlider.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse') {
      startScrubbing(event);
      return;
    }
    event.preventDefault();
    if (!startScrubbing(event)) return;
    activeSeekMarker = { time: null, x: event.clientX, y: event.clientY, moved: false };
    seekSlider.setPointerCapture(event.pointerId);
    updateMarkerSeek(event);
  });
  seekSlider.addEventListener('input', () => {
    if (suppressSeekChange) return;
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (!duration) return;
    scrubValue = Number(seekSlider.value) / 1000 * duration;
    $('#playedFill').style.width = `${Number(seekSlider.value) / 10}%`;
    $('#seekThumb').style.left = `${Number(seekSlider.value) / 10}%`;
    $('#miniProgressFill').style.width = `${Number(seekSlider.value) / 10}%`;
    $('#currentTime').textContent = formatTime(scrubValue);
    updateDurationLabel(duration, scrubValue);
    $('#miniTime').textContent = `${formatTime(scrubValue)} / ${formatTime(duration)}`;
    updateMarkerPlaybackState(scrubValue);
  });
  seekSlider.addEventListener('change', () => {
    if (suppressSeekChange) return;
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (!duration) return;
    seekTo(Number(seekSlider.value) / 1000 * duration);
  });
  document.addEventListener('pointermove', updateMarkerSeek, true);
  document.addEventListener('pointermove', updateSeekActionTarget, true);
  document.addEventListener('pointerup', (event) => {
    if (!isScrubbing || event.pointerId !== activeSeekPointer) return;
    const action = seekActionAtPoint(event.clientX, event.clientY);
    const markerTime = activeSeekMarker && !activeSeekMarker.moved ? activeSeekMarker.time : null;
    suppressSeekChange = true;
    event.preventDefault();
    if (action === 'cancel') {
      cancelScrubbing();
    } else if (action === 'locate') {
      const position = scrubOrigin;
      cancelScrubbing();
      openLocateDialog(position);
    } else if (action === 'undo') {
      cancelScrubbing();
      undoSeek();
    } else {
      seekTo(markerTime === null ? scrubValue : markerTime, { undoPosition: scrubOrigin });
    }
    setTimeout(() => {
      suppressSeekChange = false;
      suppressMarkerClick = false;
    }, 0);
  }, true);
  document.addEventListener('pointercancel', (event) => {
    if (!isScrubbing || event.pointerId !== activeSeekPointer) return;
    suppressSeekChange = true;
    suppressMarkerClick = false;
    cancelScrubbing();
    setTimeout(() => {
      suppressSeekChange = false;
    }, 0);
  }, true);

  $('#shuffleButton').addEventListener('click', () => {
    settings.shuffle = !settings.shuffle;
    writeSetting('shuffle', settings.shuffle);
    updateRepeatUI();
  });
  $('#repeatButton').addEventListener('click', () => {
    settings.repeat = { sequence: 'all', all: 'one', one: 'sequence' }[settings.repeat];
    writeSetting('repeat', settings.repeat);
    updateRepeatUI();
    showToast({ sequence: '顺序播放', all: '列表循环', one: '单曲循环' }[settings.repeat]);
  });
  speedSelect.addEventListener('change', () => {
    settings.speed = Number(speedSelect.value);
    audio.playbackRate = settings.speed;
    writeSetting('speed', settings.speed);
  });
  volumeSlider.addEventListener('input', () => {
    audio.volume = Number(volumeSlider.value);
    if (audio.volume > 0) audio.muted = false;
    settings.volume = audio.volume;
    settings.muted = audio.muted;
    writeSetting('volume', settings.volume);
    writeSetting('muted', settings.muted);
    updateVolumeUI();
  });
  $('#muteButton').addEventListener('click', () => {
    audio.muted = !audio.muted;
    settings.muted = audio.muted;
    writeSetting('muted', audio.muted);
    updateVolumeUI();
  });

  audio.addEventListener('loadedmetadata', () => {
    const entry = currentEntry();
    if (!entry || audio.dataset.entryId !== entry.id) return;
    if (Number.isFinite(audio.duration) && audio.duration > 0) entry.duration = audio.duration;
    const target = entry.completed ? 0 : Math.max(0, Math.min(entry.position || 0, Math.max(0, audio.duration - 0.05)));
    if (target > 0 && Number.isFinite(target)) audio.currentTime = target;
    saveEntry(entry).catch((error) => console.error('保存音频时长失败', error));
    updateSeekUI();
    updateBufferedUI();
    if (playAfterLoad) {
      playAfterLoad = false;
      startPlayback();
    }
  });
  audio.addEventListener('durationchange', () => {
    updateSeekUI();
    renderMarkers();
  });
  audio.addEventListener('progress', updateBufferedUI);
  audio.addEventListener('timeupdate', () => {
    if (!isScrubbing) {
      updateSeekUI();
      updateHistoryProgress(currentEntryId, audio.currentTime);
    }
    if (Date.now() - lastPositionSave >= 5000) savePosition();
  });
  audio.addEventListener('play', updatePlaybackUI);
  audio.addEventListener('pause', () => {
    updatePlaybackUI();
    if (!audio.ended) savePosition();
  });
  audio.addEventListener('ended', handleEnded);
  audio.addEventListener('ratechange', () => {
    speedSelect.value = String(audio.playbackRate);
    updateSeekUI();
  });
  audio.addEventListener('volumechange', updateVolumeUI);
  audio.addEventListener('error', () => {
    if (!currentEntryId || !audio.src) return;
    updatePlaybackUI();
    showToast('无法播放此音频，可能是格式不受支持或文件已损坏');
  });

  $('#renameForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const entry = entries.find((item) => item.id === renameEntryId);
    const name = $('#renameInput').value.trim();
    if (!entry || !name) {
      $('#renameInput').setCustomValidity('请输入音频名称');
      $('#renameInput').reportValidity();
      return;
    }
    $('#renameInput').setCustomValidity('');
    const oldName = entry.name;
    entry.name = name;
    try {
      await saveEntry(entry);
      renameDialog.close();
      renderHistory();
      if (entry.id === currentEntryId) updatePlayerIdentity();
      showToast(oldName === name ? '名称未改变' : '当前条目已重命名');
    } catch (error) {
      entry.name = oldName;
      console.error('重命名失败', error);
      showToast('保存名称失败，请重试');
    }
  });
  $('#renameInput').addEventListener('input', () => $('#renameInput').setCustomValidity(''));
  $('#locateForm').addEventListener('submit', (event) => {
    event.preventDefault();
    const hours = Number($('#locateHours').value);
    const minutes = Number($('#locateMinutes').value);
    const seconds = Number($('#locateSeconds').value);
    const position = hours * 3600 + minutes * 60 + seconds;
    const duration = Number.isFinite(audio.duration) ? audio.duration : entryDuration(currentEntry());
    if (!duration) {
      $('#locateError').textContent = '当前音频暂时无法定位';
      $('#locateError').hidden = false;
      return;
    }
    if (position > duration) {
      $('#locateError').textContent = `不能超过音频总时长 ${formatTime(duration)}`;
      $('#locateError').hidden = false;
      return;
    }
    locateDialog.close();
    seekTo(position);
  });
  document.querySelectorAll('#locateForm input').forEach((input) => {
    input.addEventListener('input', () => {
      $('#locateError').hidden = true;
    });
  });
  $('#markerForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const entry = currentEntry();
    const marker = markersFor(entry).find((item) => item.id === editingMarkerId);
    if (!entry || !marker) {
      markerDialog.close();
      return;
    }
    const name = $('#markerNameInput').value.trim();
    if (!name) {
      $('#markerNameInput').setCustomValidity('请输入标记名称');
      $('#markerNameInput').reportValidity();
      return;
    }
    const time = Number($('#markerHours').value) * 3600 + Number($('#markerMinutes').value) * 60 + Number($('#markerSeconds').value);
    const duration = entryDuration(entry);
    if (!duration || time > duration) {
      $('#markerError').textContent = `标记时间不能超过音频总时长 ${formatTime(duration)}`;
      $('#markerError').hidden = false;
      return;
    }
    if (markersFor(entry).some((item) => item.id !== marker.id && item.time === time)) {
      $('#markerError').textContent = '该时间已有其他标记';
      $('#markerError').hidden = false;
      return;
    }
    const previous = { name: marker.name, time: marker.time, color: marker.color };
    marker.name = name;
    marker.time = time;
    marker.color = document.querySelector('input[name="markerColor"]:checked')?.value || MARKER_COLORS[0];
    try {
      await saveEntry(entry);
      markerDialog.close();
      renderMarkers();
      showToast('标记已更新');
    } catch (error) {
      Object.assign(marker, previous);
      console.error('更新标记失败', error);
      showToast('更新标记失败，请重试');
    }
  });
  document.querySelectorAll('#markerForm input').forEach((input) => {
    input.addEventListener('input', () => {
      $('#markerError').hidden = true;
      $('#markerNameInput').setCustomValidity('');
    });
  });
  $('#deleteMarkerButton').addEventListener('click', async () => {
    const entry = currentEntry();
    const markers = markersFor(entry);
    if (!entry || !markers.some((marker) => marker.id === editingMarkerId)) {
      markerDialog.close();
      return;
    }
    entry.markers = markers.filter((marker) => marker.id !== editingMarkerId);
    try {
      await saveEntry(entry);
      markerDialog.close();
      renderMarkers();
      showToast('标记已删除');
    } catch (error) {
      entry.markers = markers;
      console.error('删除标记失败', error);
      showToast('删除标记失败，请重试');
    }
  });
  document.querySelectorAll('.dialog-close').forEach((button) => {
    button.addEventListener('click', () => button.closest('dialog').close());
  });
  $('#confirmActionButton').addEventListener('click', async () => {
    const callback = confirmCallback;
    confirmCallback = null;
    confirmDialog.close();
    if (callback) await callback();
  });
  [renameDialog, confirmDialog, timerDialog, locateDialog, markerDialog].forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
    });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) savePosition();
    updateSleepTimer();
  });
  window.addEventListener('pagehide', savePosition);
  window.addEventListener('beforeunload', () => {
    if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
    artworkUrls.forEach((url) => URL.revokeObjectURL(url));
  });
  document.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.code === 'Space') {
      event.preventDefault();
      togglePlayback();
      return;
    }
    if (event.key === 'Escape' && playerPanel.classList.contains('is-open') && !document.querySelector('dialog[open]')) closePlayer();
    const typing = event.target.closest('input, select, textarea, [contenteditable="true"]');
    if (typing || document.querySelector('dialog[open]')) return;
    if (event.code === 'ArrowLeft' && currentEntryId) {
      event.preventDefault();
      seekBy(-10);
    }
    if (event.code === 'ArrowRight' && currentEntryId) {
      event.preventDefault();
      seekBy(10);
    }
  }, true);

  if ('mediaSession' in navigator) {
    const handlers = {
      play: startPlayback,
      pause: () => audio.pause(),
      previoustrack: () => playAdjacent(false),
      nexttrack: () => playAdjacent(true),
      seekbackward: (details) => seekBy(-(details.seekOffset || 10)),
      seekforward: (details) => seekBy(details.seekOffset || 10),
      seekto: (details) => {
        if (Number.isFinite(details.seekTime)) seekTo(details.seekTime);
      }
    };
    Object.entries(handlers).forEach(([action, handler]) => {
      try {
        navigator.mediaSession.setActionHandler(action, handler);
      } catch {
        return;
      }
    });
  }

  async function init() {
    try {
      db = await openDatabase();
      entries = await getAllEntries();
      renderHistory();
      updateRepeatUI();
      updateVolumeUI();
      updateStorageEstimate();
      const lastEntry = entries.find((entry) => entry.id === settings.lastId);
      const firstEntry = lastEntry || sortedEntries()[0];
      if (firstEntry) await loadEntry(firstEntry.id, { autoplay: false });
    } catch (error) {
      console.error('初始化失败', error);
      $('#emptyTitle').textContent = '无法打开本地存储';
      $('#emptyDescription').textContent = '请使用现代浏览器，并确认没有禁用此页面的存储权限。';
      showToast('浏览器存储不可用，暂时无法保存音频');
    }
  }

  init();
})();
