const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createWriteStream } = require('node:fs');

function videoPath(value) {
  if (typeof value !== 'string' || !/\.(mp4|mov|avi|mkv|wmv|flv|webm|m4v|mpg|mpeg|3gp|ts|mts|m2ts)$/i.test(value)
    || value.split('/').some(part => !part || part === '.' || part === '..' || /[\\:*?"<>|\x00-\x1f]/.test(part))) {
    throw new Error('视频路径无效');
  }
  return value;
}

function endpoint(base, name, relative) {
  const url = new URL('/api/' + name, base);
  if (relative) url.searchParams.set('relativePath', relative);
  return url.href;
}

function createVideoLibrary({ base, cache, localRoot, aliases = {}, copy }) {
  const origin = new URL(base).origin;
  const catalogPath = path.join(cache, createHash('sha256').update(origin).digest('hex') + '.json');
  const downloads = new Map();
  let catalog = new Map();

  async function list() {
    await fs.mkdir(cache, { recursive: true });
    let files;
    let offline = false;
    try {
      const response = await fetch(endpoint(base, 'catalog'), { redirect: 'error', signal: AbortSignal.timeout(12000) });
      if (!response.ok) throw new Error('视频目录读取失败');
      ({ files } = await response.json());
      if (!Array.isArray(files)) throw new Error('视频目录格式无效');
    } catch {
      offline = true;
      try { files = JSON.parse(await fs.readFile(catalogPath, 'utf8')); }
      catch { throw new Error('连接不上视频服务，请检查公司网络后重试。'); }
    }
    if (!offline) {
      const temp = catalogPath + '.' + randomUUID() + '.tmp';
      try {
        await fs.writeFile(temp, JSON.stringify(files));
        await fs.rename(temp, catalogPath);
      } catch { await fs.rm(temp, { force: true }).catch(() => {}); }
    }
    catalog = new Map();
    const entries = [];
    for (const file of files) {
      try {
        const storage = videoPath(file.storagePath || file.relativePath);
        const relative = videoPath(file.relativePath);
        if (!Number.isSafeInteger(file.size) || file.size <= 0 || !Number.isFinite(file.modified)) continue;
        catalog.set(storage, { ...file, storage });
        entries.push({ id: storage, title: String(file.title || path.basename(storage)), device: String(file.device || ''),
          category: String(file.category || ''), group: String(file.assignmentPath || relative).split('/')[1] || '',
          type: String(file.dataType || ''), heating: String(file.heating || '').replace(/^电热$/, '电加热'),
          tags: Array.isArray(file.tags) ? file.tags.map(String) : [],
          size: file.size, modified: file.modified, url: endpoint(base, 'video-file', relative) });
      } catch { continue; }
    }
    return { entries, offline, aliases };
  }

  async function existing(file, storage) {
    if (!localRoot) return null;
    const root = await fs.realpath(localRoot).catch(() => null);
    if (!root) return null;
    const target = await fs.realpath(path.join(root, storage)).catch(() => null);
    if (!target) return null;
    const relative = path.relative(root, target);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    const stat = await fs.stat(target).catch(() => null);
    return stat?.isFile() && stat.size === file.size && Math.abs(stat.mtimeMs - file.modified) < 2000 ? target : null;
  }

  async function download(file, folder, target, notify) {
    await fs.mkdir(folder, { recursive: true });
    const partial = target + '.' + randomUUID() + '.part';
    try {
      const response = await fetch(endpoint(base, 'video-download', file.storage),
        { redirect: 'error', signal: AbortSignal.timeout(30 * 60 * 1000) });
      if (!response.ok || !response.body) throw new Error('视频服务未能提供文件');
      const modification = Date.parse(response.headers.get('last-modified'));
      if (Number.isFinite(modification) && Math.abs(modification - file.modified) >= 1000) {
        await response.body.cancel();
        throw new Error('视频版本已变化，请刷新目录');
      }
      let received = 0;
      let last = 0;
      await pipeline(Readable.fromWeb(response.body), new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          if (received > file.size) return callback(new Error('视频版本已变化，请刷新目录'));
          if (Date.now() - last >= 150) {
            notify(received, file.size);
            last = Date.now();
          }
          callback(null, chunk);
        }
      }), createWriteStream(partial, { flags: 'wx' }));
      if (received !== file.size) throw new Error('视频没有下载完整，请刷新目录或重试');
      notify(received, file.size);
      await fs.rename(partial, target);
    } finally {
      await fs.rm(partial, { force: true }).catch(() => {});
    }
  }

  async function prepareVideo(storage, notify) {
    const file = catalog.get(storage);
    if (!file) throw new Error('视频已不在目录中，请刷新列表');
    let target = await existing(file, storage);
    if (!target) {
      const key = createHash('sha256').update(JSON.stringify([origin, storage, file.size, file.modified])).digest('hex');
      const folder = path.join(cache, key);
      target = path.join(folder, path.basename(storage));
      const stat = await fs.stat(target).catch(() => null);
      if (!stat?.isFile() || stat.size !== file.size) {
        if (!notify) return null;
        if (downloads.has(key)) throw new Error('这个视频正在下载');
        notify(0, file.size);
        const job = download(file, folder, target, notify).catch(error => {
          if (error.code === 'ENOSPC') throw new Error('本机磁盘空间不足，请清理后重试');
          if (error instanceof TypeError || error.name === 'TimeoutError') throw new Error('视频下载中断，请检查公司网络后重试');
          throw error;
        });
        downloads.set(key, job);
        try { await job; } finally { downloads.delete(key); }
      }
    }
    return target;
  }

  return { list, prepareVideo, copyVideo: async (storage, notify) => copy(await prepareVideo(storage, notify)) };
}

module.exports = { createVideoLibrary };
