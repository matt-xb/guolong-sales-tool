const search = document.querySelector('#search');
const category = document.querySelector('#category');
const list = document.querySelector('#list');
const status = document.querySelector('#status');
const reload = document.querySelector('#reload');
const reset = document.querySelector('#reset');
const player = document.querySelector('#player');
const video = player.querySelector('video');
const playError = document.querySelector('#play-error');
const query = new URLSearchParams(location.search);
let device = query.get('device');
let entries = [];
let offline = false;
let aliases = {};
const jobs = new Map();
const normalize = value => value.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const megabytes = size => (size / 1048576).toFixed(1);

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function updateRow(row, job) {
  const button = row.querySelector('.copy');
  const bar = row.querySelector('progress');
  const message = row.querySelector('.message');
  button.disabled = job?.busy === true;
  button.textContent = job?.failed ? '重试复制' : '复制视频';
  bar.hidden = !job?.total;
  if (job?.total) { bar.max = job.total; bar.value = job.received; }
  message.textContent = job?.text || '';
}

function updateRows(id) {
  for (const row of list.children) {
    if (row.dataset.id === id) updateRow(row, jobs.get(id));
  }
}

window.videos.onProgress(({ id, received, total }) => {
  const job = jobs.get(id);
  if (!job?.busy) return;
  Object.assign(job, { received, total, text: `正在下载 ${Math.floor(received / total * 100)}% · ${megabytes(received)} / ${megabytes(total)} MB` });
  updateRows(id);
});

async function copyVideo(id) {
  if (jobs.get(id)?.busy) return;
  jobs.set(id, { busy: true, text: '正在准备视频…' });
  updateRows(id);
  try {
    await window.videos.copy(id);
    jobs.set(id, { text: '已复制，可以粘贴' });
  } catch (error) {
    jobs.set(id, { failed: true, text: error.message.replace(/^.*?Error: /, '') });
  }
  updateRows(id);
}

function render() {
  const wanted = device && normalize(device);
  const alias = wanted && Object.entries(aliases).find(([name]) => normalize(name) === wanted)?.[1];
  const tuple = file => [file.category, file.group, file.device].map(normalize);
  let scope = wanted ? entries.filter(file => alias ? tuple(file).every((part, i) => part === normalize(alias[i])) : normalize(file.device) === wanted) : entries;
  if (wanted && new Set(scope.map(file => JSON.stringify(tuple(file)))).size > 1) scope = [];
  const term = normalize(search.value);
  const unique = new Map();
  for (const file of scope) {
    if ((!category.value || file.category === category.value) &&
      normalize([file.title, file.device, file.category, file.type].join(' ')).includes(term) && !unique.has(file.id)) unique.set(file.id, file);
  }
  reset.hidden = !device;
  status.textContent = [offline ? '离线目录' : '', device ? `设备 · ${device}` : '', unique.size ? `${unique.size} 条视频` : '没有匹配的视频'].filter(Boolean).join('　');
  list.replaceChildren(...Array.from(unique.values(), file => {
    const row = element('article');
    row.dataset.id = file.id;
    const info = element('div');
    info.append(element('h2', file.title), element('p', [file.device, file.type, `${megabytes(file.size)} MB`].filter(Boolean).join(' · ')));
    const actions = element('div', '', 'actions');
    const play = element('button', '播放');
    play.addEventListener('click', () => {
      document.querySelector('#video-title').textContent = file.title;
      playError.textContent = '';
      video.src = file.url;
      player.showModal();
      video.play().catch(() => {});
    });
    const copy = element('button', '复制视频', 'copy');
    copy.addEventListener('click', () => copyVideo(file.id));
    actions.append(play, copy);
    const progress = element('progress');
    progress.setAttribute('aria-label', '视频下载进度');
    const message = element('p', '', 'message');
    message.setAttribute('role', 'status');
    row.append(info, actions, progress, message);
    updateRow(row, jobs.get(file.id));
    return row;
  }));
}

async function load() {
  reload.disabled = true;
  status.textContent = '正在读取视频目录…';
  try {
    ({ entries, offline, aliases } = await window.videos.list());
    const selected = category.value;
    category.replaceChildren(new Option('全部分类', ''), ...[...new Set(entries.map(file => file.category).filter(Boolean))].map(value => new Option(value, value)));
    category.value = [...category.options].some(option => option.value === selected) ? selected : '';
    render();
  } catch (error) {
    status.textContent = error.message.replace(/^.*?Error: /, '');
  } finally { reload.disabled = false; }
}

player.addEventListener('close', () => { video.removeAttribute('src'); video.load(); });
video.addEventListener('error', () => { playError.textContent = '无法播放，请检查视频服务或复制文件后用本机播放器打开。'; });
search.addEventListener('input', render);
category.addEventListener('change', render);
reset.addEventListener('click', () => { device = null; category.value = ''; search.value = ''; render(); });
window.videos.onDevice(value => {
  device = value;
  category.value = '';
  search.value = '';
  if (!reload.disabled) render();
});
reload.addEventListener('click', load);
load();
