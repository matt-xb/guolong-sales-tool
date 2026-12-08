const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { buildAfterSalesVideoUrl } = require('../src/main/after-sales-video');
const { createVideoLibrary } = require('../src/main/video-library');

async function testFileCopy() {
  const dir = await fs.promises.mkdtemp(path.join(tmpdir(), 'sales-video-'));
  const content = Buffer.from('synthetic video payload');
  const copied = [];
  let downloads = 0;
  let truncate = false;
  const original = path.join(dir, 'example.mp4');
  await fs.promises.writeFile(original, content);
  const file = { relativePath: 'example.mp4', size: content.length, modified: (await fs.promises.stat(original)).mtimeMs };
  const server = createServer((request, response) => {
    if (request.url === '/api/catalog') return response.end(JSON.stringify({ files: [file, { ...file, relativePath: '../bad.mp4' }] }));
    assert.equal(request.url, '/api/video-download?relativePath=example.mp4');
    downloads++;
    response.end(truncate ? content.subarray(0, 2) : content);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const cache = path.join(dir, 'cache');
  const copy = async target => { assert.deepEqual(await fs.promises.readFile(target), content); copied.push(target); };
  try {
    const publisher = createVideoLibrary({ base, cache, localRoot: dir, copy });
    assert.equal((await publisher.list()).entries.length, 1);
    await publisher.copyVideo(file.relativePath, () => assert.fail('local original downloaded'));
    assert.equal(copied.at(-1), original);
    assert.equal(await publisher.prepareVideo(file.relativePath), original);
    assert.equal(downloads, 0);
    const client = createVideoLibrary({ base, cache, copy });
    await client.list();
    assert.equal(await client.prepareVideo(file.relativePath), null);
    await assert.rejects(client.copyVideo('../bad.mp4', () => {}), /不在目录/);
    truncate = true;
    await assert.rejects(client.copyVideo(file.relativePath, () => {}), /没有下载完整/);
    truncate = false;
    const progress = [];
    await client.copyVideo(file.relativePath, (received, total) => progress.push([received, total]));
    assert.equal(progress[0][0], 0);
    assert.equal(progress.at(-1)[1], content.length);
    assert.notEqual(copied.at(-1), original);
    assert.equal(await client.prepareVideo(file.relativePath), copied.at(-1));
    await new Promise(resolve => server.close(resolve));
    assert.equal((await client.list()).offline, true);
    await client.copyVideo(file.relativePath, () => assert.fail('cached file downloaded'));
    assert.equal(downloads, 2);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

(async () => {
  const base = 'https://videos.example.test/library/?ref=sales&category=old&subcategory=old&device=old#old';
  assert.equal(buildAfterSalesVideoUrl(base), 'https://videos.example.test/library/?ref=sales');
  const name = '设备甲（燃气） & A/B #1';
  const linked = new URL(buildAfterSalesVideoUrl(base, name));
  assert.equal(linked.searchParams.get('device'), name);
  assert.equal(linked.origin, 'https://videos.example.test');
  assert.equal(linked.searchParams.get('category'), null);
  const lan = new URL(buildAfterSalesVideoUrl('http://192.168.1.10:8001/', name));
  assert.equal(lan.origin, 'http://192.168.1.10:8001');
  assert.equal(lan.searchParams.get('device'), name);
  for (const value of ['', null, {}, 'not a url', 'ftp://videos.example.test', 'javascript:alert(1)', 'file:///C:/tool.vbs', 'data:text/html,test', 'https://user:pass@videos.example.test', 'https://user@videos.example.test', 'http://user:pass@192.168.1.10:8001/']) {
    assert.throws(() => buildAfterSalesVideoUrl(value), /未配置|HTTPS/);
  }
  for (const value of ['', '  ', null, {}]) assert.throws(() => buildAfterSalesVideoUrl(base, value), /设备名称/);

  const root = path.resolve(__dirname, '..');
  const realRequire = createRequire(path.join(root, 'main.js'));
  const handlers = new Map(), opened = [], logged = [], lookedUp = [];
  const windows = [];
  let openError;
  const items = new Map([[7, { type: 'equipment', name }], [8, { type: 'part', name: '配件甲' }], [9, { type: 'equipment', name: '' }], [10, { type: 'equipment' }]]);
  const database = { getItem: id => { lookedUp.push(id); return items.get(id); } };
  const environment = { SALES_VIDEO_URL: 'http://192.168.1.10:8001/videos' };
  const electron = {
    app: { isPackaged: false, requestSingleInstanceLock: () => false, quit() {}, on() {}, getPath: () => root },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
    Menu: { setApplicationMenu() {} },
    BrowserWindow: class {
      constructor(options) {
        windows.push(options);
        this.webContents = { on() {}, setWindowOpenHandler() {}, mainFrame: {}, send: (event, device) => {
          if (event === 'video-library:refresh') this.refreshes = (this.refreshes || 0) + 1;
          else this.device = device;
        } };
        opened.push(this);
      }
      isDestroyed() { return false; }
      removeMenu() {}
      on(event, callback) { if (event === 'closed') this.closed = callback; }
      close() { this.closed(); }
      focus() {}
      isMinimized() { return false; }
      async loadURL(url) { this.url = url; }
      async loadFile(file, options) {
        if (openError) throw openError;
        Object.assign(this, { file, ...options });
      }
    }
  };
  const context = vm.createContext({
    require: key => key === 'electron' ? electron : key === './package.json' ? { salesEdition: { videoUrl: base } }
      : key === './src/main/operation-log' ? { createOperationLog: () => ({ run: (channel, run) => { logged.push(channel); return run(); } }) }
      : key === './src/main/video-library' ? { createVideoLibrary: () => ({ list: async () => ({ entries: [] }) }) }
      : key === 'child_process' ? { execFile() { assert.fail('after-sales must not execute scripts'); }, spawn() { assert.fail('after-sales must not spawn scripts'); } } : realRequire(key),
    __dirname: root, process: { env: environment }, console, Buffer, URL, database
  });
  const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
  vm.runInContext(main + '\n dbPromise = Promise.resolve(database); ensureAppDirs = () => ({ localDataDir: "test-cache" }); getWindowIconPath = () => undefined;', context);
  const open = handlers.get('after-sales-video:open');
  assert.equal(await open({}), true);
  assert(opened[0].file.endsWith('video-library.html'));
  assert.equal(windows[0].webPreferences.sandbox, true);
  assert.equal(windows[0].webPreferences.nodeIntegration, false);
  await assert.rejects(async () => handlers.get('video-library:list')({ sender: {} }), /请从销售工具打开/);
  await open({}, 7);
  assert.equal(opened[0].device, name);
  assert.deepEqual(lookedUp, [7]);
  delete environment.SALES_VIDEO_URL;
  await open({});
  assert.equal(opened[0].device, '');
  assert.equal(windows.length, 1);
  const manage = handlers.get('video-library:manage');
  const sender = opened[0].webContents;
  const videoEvent = { sender, senderFrame: sender.mainFrame };
  assert.equal((await handlers.get('video-library:list')(videoEvent)).canManage, false);
  await assert.rejects(manage(videoEvent), /发布机/);
  vm.runInContext('videoWindowState.isVideoHost = true;', context);
  assert.equal((await handlers.get('video-library:list')(videoEvent)).canManage, true);
  await assert.rejects(manage({ ...videoEvent, senderFrame: {} }), /销售工具/);
  await manage(videoEvent);
  await manage(videoEvent);
  assert.equal(windows.length, 2);
  const admin = opened.pop();
  assert.equal(admin.url, 'http://127.0.0.1:8002/');
  assert.equal(windows[1].webPreferences.preload, undefined);
  admin.close();
  assert.equal(opened[0].refreshes, 1);
  for (const id of ['https://attacker.example.test', '7', {}, null, 0, -1, NaN, Infinity, 1.5]) await assert.rejects(open({}, id), /设备编号/);
  for (const id of [8, 999]) await assert.rejects(open({}, id), /设备不存在/);
  for (const id of [9, 10]) await assert.rejects(open({}, id), /设备名称/);
  environment.SALES_VIDEO_URL = 'javascript:alert(1)';
  await assert.rejects(open({}, 7), /HTTPS/);
  environment.SALES_VIDEO_URL = 'https://videos.example.test';
  opened.pop().close();
  openError = new Error('browser unavailable');
  await assert.rejects(open({}), /售后视频库启动失败/);
  assert.equal(opened[0].file, undefined);
  assert(logged.every(channel => ['after-sales-video:open', 'video-library:manage'].includes(channel)));
  assert(!main.includes('getAfterSalesVideoScriptPath') && !main.includes('runAfterSalesVideoScript'));

  const apis = {};
  vm.runInNewContext(fs.readFileSync(path.join(root, 'preload.js'), 'utf8'), {
    require: key => key === 'electron' ? { contextBridge: { exposeInMainWorld: (key, api) => { apis[key] = api; } }, ipcRenderer: { invoke: (...args) => args } } : realRequire(key)
  });
  assert.deepEqual(Array.from(apis.salesApi.openAfterSalesVideo(7)), ['after-sales-video:open', 7]);
  assert.deepEqual(Array.from(apis.salesApi.openAfterSalesVideo()), ['after-sales-video:open', undefined]);

  const source = fs.readFileSync(path.join(root, 'src/renderer/app.js'), 'utf8');
  const calls = [], toasts = [];
  let rendererError;
  const renderer = vm.createContext({
    gallerySuppressClick: false, uiText: zh => zh, showToast: (message, type) => toasts.push({ message, type }),
    window: { salesApi: { openAfterSalesVideo: async id => { if (rendererError) throw rendererError; calls.push(id); } } }
  });
  vm.runInContext(source.slice(source.indexOf('async function copyMaterialFromDetail('), source.indexOf('function openMaterialContextMenu('))
    + source.slice(source.indexOf('async function openAfterSalesVideo('), source.indexOf('async function checkForUpdates(')), renderer);
  await renderer.copyMaterialFromDetail({ target: { closest: selector => selector === '[data-after-sales-item-id]' ? { dataset: { afterSalesItemId: '7' } } : null } });
  await renderer.openAfterSalesVideo();
  assert.deepEqual(calls, [7, undefined]);
  rendererError = new Error('precise error');
  await renderer.openAfterSalesVideo(7);
  assert.deepEqual(toasts.at(-1), { message: 'precise error', type: 'error' });
  assert(source.includes("el.heroAfterSalesVideoBtn.addEventListener('click', () => openAfterSalesVideo());"));
  Object.assign(renderer, {
    item: { id: 7, type: 'equipment', name: '设备甲' }, translateCategory: String, translateMissingInfo: value => value,
    getMissingEquipmentInfo: () => [], extractCapacity: () => '', translateProductName: String, detailSection: () => '',
    translateStructuredText: String, translateApplicationText: () => '', translateSellingPointsText: () => '',
    buildProductGalleryHtml: () => '', escapeHtml: String, detailMeta: () => '', translateModel: String,
    translateChineseText: String, formatPrice: () => '', buildDocumentActionsHtml: () => ''
  });
  vm.runInContext(source.slice(source.indexOf('function buildProductDetailHtml('), source.indexOf('function detailMeta(')), renderer);
  assert(renderer.buildProductDetailHtml(renderer.item).includes('data-after-sales-item-id="7"'));
  assert(!renderer.buildProductDetailHtml({ ...renderer.item, type: 'part' }).includes('data-after-sales-item-id'));
  await testFileCopy();
  console.log('After-sales video: isolated window, device filter, local copy, interrupted download, progress and offline cache passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
