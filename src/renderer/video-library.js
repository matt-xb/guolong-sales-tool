const $ = selector => document.querySelector(selector);
const search = $('#search');
const categories = $('#categories');
const types = $('#types');
const heating = $('#heating');
const list = $('#list');
const status = $('#status');
const reload = $('#reload');
const manage = $('#manage');
const reset = $('#reset');
const player = $('#player');
const video = player.querySelector('video');
const playError = $('#play-error');
const playerActions = $('#player-actions');
const playerStatus = $('#player-status');
const query = new URLSearchParams(location.search);
const typeLabels = ['全部视频', '安装与使用', '产品展示', '维护与排障'];
let device = query.get('device');
let category = '', group = '', type = 0;
let entries = [], aliases = {}, offline = false, playing = '';
const jobs = new Map(), covers = new Map(), queue = [];
let activeCovers = 0;
const normalize = value => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const megabytes = size => (size / 1048576).toFixed(1);
const kind = file => /易损|故障|维护|排查/.test(file.type) ? 3 : /卖点|展示/.test(file.type) ? 2 : 1;
function unique(files) {
  const first = new Map();
  for (const file of files) if (!first.has(file.id)) first.set(file.id, file);
  return [...first.values()];
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, click, className, active) {
  const node = element('button', text, className);
  node.type = 'button';
  if (active !== undefined) node.setAttribute('aria-pressed', active);
  node.addEventListener('click', click);
  return node;
}

function updateActions(actions, id) {
  const job = jobs.get(id);
  const copy = actions.querySelector('.copy');
  const reveal = actions.querySelector('.reveal');
  copy.disabled = reveal.disabled = job?.busy === true;
  copy.textContent = job?.failed === 'copy' ? '重试复制' : '复制视频';
  reveal.textContent = job?.failed === 'reveal' ? '重试打开文件夹' : '打开文件夹';
}

function updateProgress(bar, message, job) {
  bar.hidden = !job?.total;
  if (job?.total) { bar.max = job.total; bar.value = job.received; }
  message.textContent = job?.text || '';
}

function updateRows(id) {
  for (const row of list.children) {
    if (row.dataset.id !== id) continue;
    updateActions(row.querySelector('.actions'), id);
    updateProgress(row.querySelector('progress'), row.querySelector('.message'), jobs.get(id));
  }
  if (playing === id && player.open) {
    updateActions(playerActions, id);
    updateProgress($('#player-progress'), playerStatus, jobs.get(id));
  }
}

window.videos.onProgress(({ id, received, total }) => {
  const job = jobs.get(id);
  if (!job?.busy) return;
  Object.assign(job, { received, total, text: `正在下载 ${Math.floor(received / total * 100)}% · ${megabytes(received)} / ${megabytes(total)} MB` });
  updateRows(id);
});

async function runAction(id, action) {
  if (jobs.get(id)?.busy) return;
  jobs.set(id, { busy: true, text: '正在检查本机文件…' });
  updateRows(id);
  try {
    if (action === 'copy') {
      await window.videos.copy(id);
      jobs.set(id, { text: '已复制，可以粘贴' });
    } else {
      let opened = await window.videos.reveal(id);
      if (!opened && window.confirm('这条视频还没保存在本机。要下载后打开所在文件夹吗？')) opened = await window.videos.reveal(id, true);
      jobs.set(id, { text: opened ? '已打开所在文件夹' : '' });
    }
  } catch (error) {
    jobs.set(id, { failed: action, text: error.message.replace(/^.*?Error: /, '') });
  }
  updateRows(id);
}

function addActions(actions, file) {
  actions.replaceChildren(element('small', `${megabytes(file.size)} MB`),
    button('复制视频', () => runAction(file.id, 'copy'), 'copy'),
    button('打开文件夹', () => runAction(file.id, 'reveal'), 'reveal'));
  updateActions(actions, file.id);
}

function play(file) {
  playing = file.id;
  $('#video-title').textContent = file.title;
  playError.textContent = '';
  addActions(playerActions, file);
  video.src = file.url;
  player.showModal();
  updateRows(file.id);
  video.play().catch(() => {});
}

function readCover(url) {
  return new Promise(resolve => {
    const source = document.createElement('video');
    source.muted = true;
    source.crossOrigin = 'anonymous';
    let seeking = false;
    const timer = setTimeout(() => done(), 7500);
    function done(result) {
      clearTimeout(timer);
      source.onloadeddata = source.onseeked = source.onerror = null;
      source.removeAttribute('src');
      source.load();
      resolve(result);
    }
    function capture() {
      if (!source.videoWidth || source.readyState < 2) return done();
      const canvas = document.createElement('canvas');
      canvas.width = 480;
      canvas.height = Math.max(1, Math.round(480 * source.videoHeight / source.videoWidth));
      let image;
      try {
        canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
        image = canvas.toDataURL('image/jpeg', .77);
      } catch { return done(); }
      const seconds = Math.floor(source.duration);
      done({ image, duration: Number.isFinite(seconds)
        ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') : '' });
    }
    source.onerror = () => done();
    source.onloadeddata = () => {
      if (seeking) return;
      if (source.duration > 1) { seeking = true; source.currentTime = Math.min(8, source.duration * .20); }
      else capture();
    };
    source.onseeked = capture;
    source.src = url;
  });
}

function paintCover(node, result) {
  if (!result || !node.isConnected) return;
  const image = element('img');
  image.alt = '';
  image.src = result.image;
  node.prepend(image);
  if (result.duration) node.append(element('span', result.duration, 'duration'));
}

function pump() {
  while (activeCovers < 2 && queue.length) {
    const { node, file } = queue.shift();
    if (!node.isConnected) continue;
    const key = file.id + ':' + file.modified;
    if (covers.has(key)) { paintCover(node, covers.get(key)); continue; }
    activeCovers++;
    readCover(file.url).then(result => {
      if (result) covers.set(key, result);
      paintCover(node, result);
    }).finally(() => { activeCovers--; pump(); });
  }
}
const observer = new IntersectionObserver(records => {
  for (const record of records) {
    if (!record.isIntersecting) continue;
    observer.unobserve(record.target);
    queue.push({ node: record.target, file: record.target.file });
  }
  pump();
}, { rootMargin: '180px' });

function selectCategory(next, nextGroup = '') {
  device = null;
  category = next;
  group = nextGroup;
  render();
}

function renderCategories() {
  const categoryNames = [...new Set(entries.map(file => file.category).filter(Boolean))];
  const build = (label, files, active, click) => {
    const node = button(label, click);
    node.setAttribute('aria-current', active);
    node.append(element('small', String(unique(files).length)));
    return node;
  };
  categories.replaceChildren(build('全部视频', entries, !category && !device, () => selectCategory('')));
  for (const name of categoryNames) {
    const files = entries.filter(file => file.category === name);
    categories.append(build(name, files, name === category && !group, () => selectCategory(name)));
    if (name !== category) continue;
    const groups = [...new Set(files.map(file => file.group).filter(Boolean))];
    if (groups.length < 2) continue;
    const container = element('div', '', 'subgroups');
    for (const nameGroup of groups) {
      container.append(build(nameGroup, files.filter(file => file.group === nameGroup), nameGroup === group, () => selectCategory(name, nameGroup)));
    }
    categories.append(container);
  }
}

function render() {
  if (reload.disabled && !entries.length) return;
  renderCategories();
  types.replaceChildren(...typeLabels.map((label, index) => button(label, () => { type = index; render(); }, '', index === type)));
  const wanted = device && normalize(device);
  const alias = wanted && Object.entries(aliases).find(([name]) => normalize(name) === wanted)?.[1];
  const tuple = file => [file.category, file.group, file.device].map(normalize);
  let scope = wanted ? entries.filter(file => alias ? tuple(file).every((part, i) => part === normalize(alias[i])) : normalize(file.device) === wanted) : entries;
  if (wanted && new Set(scope.map(file => JSON.stringify(tuple(file)))).size > 1) scope = [];
  const terms = normalize(search.value).split(' ').filter(Boolean);
  const filtered = unique(scope.filter(file => {
    const keywords = normalize([file.title, file.device, file.category, file.type, file.heating, ...file.tags].join(' '));
    return (!category || file.category === category) && (!group || file.group === group) &&
      (!type || kind(file) === type) && (!heating.value || file.heating === heating.value) &&
      terms.every(term => keywords.includes(term));
  }));
  reset.hidden = !(device || group || category || type || heating.value || terms.length);
  $('#heading').textContent = device || group || category || '全部视频';
  status.textContent = [offline ? '离线目录' : '', filtered.length ? `${filtered.length} 个视频` : '没有匹配的视频'].filter(Boolean).join(' · ');
  observer.disconnect();
  queue.length = 0;
  const rows = filtered.map(file => {
    const row = element('article');
    row.dataset.id = file.id;
    const cover = button('', () => play(file), 'cover');
    cover.setAttribute('aria-label', '播放 ' + file.title);
    cover.append(element('span', '▶', 'play'), element('span', typeLabels[kind(file)], 'cover-label'));
    cover.file = file;
    const actions = element('div', '', 'actions');
    addActions(actions, file);
    const progress = element('progress');
    progress.setAttribute('aria-label', '视频下载进度');
    const message = element('p', '', 'message');
    message.setAttribute('role', 'status');
    row.append(cover, element('h3', file.title), element('p', file.device || file.category, 'meta'), actions, progress, message);
    updateProgress(progress, message, jobs.get(file.id));
    return row;
  });
  list.replaceChildren(...rows);
  for (const row of rows) {
    const cover = row.firstElementChild;
    const existing = covers.get(cover.file.id + ':' + cover.file.modified);
    if (existing) paintCover(cover, existing);
    else if (!offline) observer.observe(cover);
  }
}

let refreshPending = false;
async function load() {
  if (reload.disabled) { refreshPending = true; return; }
  reload.disabled = true;
  status.textContent = '正在读取视频目录…';
  try {
    const catalog = await window.videos.list();
    ({ entries, offline, aliases } = catalog);
    manage.hidden = !catalog.canManage;
    const selected = heating.value;
    const methods = [...new Set(entries.map(file => file.heating).filter(Boolean))];
    heating.replaceChildren(new Option('全部加热方式', ''), ...methods.map(value => new Option(value, value)));
    if (methods.includes(selected)) heating.value = selected;
    reload.disabled = false;
    render();
  } catch (error) {
    status.textContent = error.message.replace(/^.*?Error: /, '');
  } finally {
    reload.disabled = false;
    if (refreshPending) { refreshPending = false; load(); }
  }
}

player.addEventListener('close', () => { playing = ''; video.removeAttribute('src'); video.load(); });
video.addEventListener('error', () => { playError.textContent = '无法播放，请检查视频服务或打开文件夹后使用本机播放器。'; });
search.addEventListener('input', render);
heating.addEventListener('change', render);
reset.addEventListener('click', () => {
  device = null;
  category = group = heating.value = search.value = '';
  type = 0;
  render();
});
window.videos.onDevice(value => {
  device = value;
  category = group = heating.value = search.value = '';
  type = 0;
  if (!reload.disabled) render();
});
reload.addEventListener('click', load);
manage.addEventListener('click', async () => {
  manage.disabled = true;
  try { await window.videos.manage(); }
  catch (error) { status.textContent = error.message.replace(/^.*?Error: /, ''); }
  finally { manage.disabled = false; }
});
window.videos.onRefresh(load);
load();
