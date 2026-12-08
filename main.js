const { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('node:os');
const { clipboard } = require('electron');
const { execFile, spawn } = require('child_process');
const { initDatabase } = require('./src/main/database');
const { buildInventoryPreview } = require('./src/main/inventory-import');
const { productImagePaths, productImageFolder } = require('./src/shared/product-images');
const { refreshData } = require('./src/main/data-refresh');
const { startManifestPublisher } = require('./src/main/sync-manifest');
const { prepareProgramUpdate } = require('./src/main/program-update');
const { openHttpUpdate } = require('./src/main/http-update');
const { createOperationLog } = require('./src/main/operation-log');
const { randomUUID } = require('node:crypto');
const {
  MATERIAL_DEFINITIONS,
  getMaterialDefinition,
  validateMaterialExtension,
  buildImportedMaterialRelativePath,
  isManagedImportedMaterialPath
} = require('./src/main/material-files');
const { resolveUniqueCustomerCode } = require('./src/shared/customer-code');
const { buildAfterSalesVideoUrl } = require('./src/main/after-sales-video');
const { createVideoLibrary } = require('./src/main/video-library');

const edition = require('./package.json').salesEdition || {};

const LAN_UPDATE = {
  sourceConfigName: 'update-source.txt',
  defaultSourcePath: process.env.SALES_UPDATE_SOURCE || edition.updateSource || '',
  versionFileName: 'release-version.json',
  releaseNotesName: 'release-notes.json',
  releaseNotesStateName: 'release-notes-state.json',
  shareUser: process.env.SALES_SHARE_USER || edition.shareUser || '',
  sharePass: process.env.SALES_SHARE_PASSWORD || (edition.company ? process.env.GUOLONG_SHARE_PASS : '') || ''
};
const CONTRACT_TEMPLATE_OPTIONS = {
  special_food_machinery: {
    fileName: 'contract-template.xlsx',
    label: '国龙食品机械（专票）'
  },
  normal_kitchen_factory: {
    fileName: 'contract-template-normal.xlsx',
    label: '厨房设备厂（普票）'
  }
};

const operationLog = createOperationLog(path.join(getDataDir(), 'local-data', 'logs'));
function handleOperation(channel, handler) {
  ipcMain.handle(channel, (...args) => operationLog.run(channel, () => handler(...args)));
}

let mainWindow;
let videoWindow;
let videoAdminWindow;
const videoLibraries = new Map();
let videoWindowState;
const videoPage = path.join(__dirname, 'src', 'renderer', 'video-library.html');
let refreshWindow;
let refreshBusy = false;
let lanConnection = Promise.resolve();
let db;
let dbPromise;
let recentFilesMigrationDone = false;
let stopManifestPublisher;
const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
}

function ensureAppDirs() {
  const baseDir = getDataDir();
  const imageDir = path.join(baseDir, 'images');
  const outputDir = path.join(baseDir, 'outputs');
  const contractOutputDir = path.join(outputDir, '合同');
  const quoteOutputDir = path.join(outputDir, '报价单');
  const localDataDir = path.join(baseDir, 'local-data');
  fs.mkdirSync(imageDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(contractOutputDir, { recursive: true });
  fs.mkdirSync(quoteOutputDir, { recursive: true });
  fs.mkdirSync(localDataDir, { recursive: true });
  if (!recentFilesMigrationDone) {
    migrateRecentFiles(baseDir, localDataDir);
    recentFilesMigrationDone = true;
  }
  return { baseDir, imageDir, outputDir, contractOutputDir, quoteOutputDir, localDataDir };
}

function getDataDir() {
  if (!app.isPackaged) return app.getPath('userData');
  return process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe'));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1100,
    minHeight: 720,
    title: '国龙食品机械销售工具',
    icon: getWindowIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));
}

function focusMainWindow() {
  if (refreshWindow && !refreshWindow.isDestroyed()) { refreshWindow.show(); refreshWindow.focus(); return; }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function installApplicationMenu() {
  const action = name => {
    focusMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('menu:action', name);
  };
  const openVideos = () => openVideoLibrary().catch(error => dialog.showErrorBox('售后视频库', error.message));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '文件', submenu: [
      { label: '最近文件', click: () => action('recent') },
      { label: '打开导出目录', click: async () => {
        const error = await shell.openPath(ensureAppDirs().outputDir);
        if (error) dialog.showErrorBox('打开导出目录', error);
      } }
    ] },
    { label: '编辑', submenu: [
      { label: '撤销', role: 'undo' }, { label: '重做', role: 'redo' }, { type: 'separator' },
      { label: '剪切', role: 'cut' }, { label: '复制', role: 'copy' },
      { label: '粘贴', role: 'paste' }, { label: '全选', role: 'selectAll' }
    ] },
    { label: '工具', submenu: [
      { label: '售后视频库', click: openVideos, enabled: !!(process.env.SALES_VIDEO_URL || edition.videoUrl) },
      { label: '检查更新', click: () => action('update') }
    ] },
    { label: '帮助', submenu: [
      { label: '当前版本', click: () => dialog.showMessageBox({ title: '当前版本', message: getDisplayVersion(getDataDir()) }) },
      { label: '更新记录', click: () => action('releases') }
    ] }
  ]));
}

if (gotSingleInstanceLock) {
  app.on('second-instance', focusMainWindow);

  app.whenReady().then(() => {
    app.setAppUserModelId(edition.company ? 'com.guolong.sales-tool' : 'com.guolong.sales-tool.open-source');
    const dirs = ensureAppDirs();
    const updateResult = readProgramUpdateResult(false);
    if (updateResult?.recoveryRequired) {
      dialog.showErrorBox('程序更新需要恢复', `上次更新自动恢复失败，请保留备份并联系维护人员：\n${updateResult.backup}`);
      app.quit();
      return;
    }
    operationLog.write('startup', { version: app.getVersion() });
    dbPromise = initDatabase(path.join(dirs.baseDir, 'sales.sqlite'), getSeedDatabasePath())
      .then((database) => {
        db = database;
        operationLog.write('database.init', { result: 'ready' });
        if (app.isPackaged) {
          try { stopManifestPublisher = startManifestPublisher(dirs.baseDir, error => operationLog.write('sync-manifest', { result: 'failed', reason: error.name })); }
          catch (error) { operationLog.write('sync-manifest', { result: 'failed', reason: error.name }); }
        }
        return database;
      }).catch((error) => {
        operationLog.write('database.init', { result: 'failed', reason: error.name });
        throw error;
      });
    createWindow();
    installApplicationMenu();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}
app.on('before-quit', () => stopManifestPublisher?.());

function getDatabase() {
  return db || dbPromise;
}

function getSeedDatabasePath() {
  if (app.isPackaged) return null;
  const packagedPath = path.join(process.resourcesPath || '', 'data', 'seed-sales.sqlite');
  if (fs.existsSync(packagedPath)) return packagedPath;
  return path.join(__dirname, 'data', 'seed-sales.sqlite');
}


function getRecentFilesPath() {
  return path.join(ensureAppDirs().localDataDir, 'recent-files.json');
}

function getCustomerCodeRegistryPath() {
  return path.join(ensureAppDirs().localDataDir, 'customer-codes.json');
}

function readCustomerCodeRegistry() {
  const filePath = getCustomerCodeRegistryPath();
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeCustomerCodeRegistry(entries) {
  fs.writeFileSync(getCustomerCodeRegistryPath(), JSON.stringify(entries, null, 2), 'utf8');
}

function assertCustomerCodeAvailable(customerName, customerCode) {
  const name = String(customerName || '').trim();
  const code = String(customerCode || '').trim().toUpperCase();
  if (!name || !code) return [];

  const entries = readCustomerCodeRegistry();
  const normalizedName = name.replace(/\s+/g, '');
  const conflicting = entries.find((entry) => String(entry.customerCode || '').toUpperCase() === code
    && String(entry.customerName || '').replace(/\s+/g, '') !== normalizedName);
  if (conflicting) {
    throw new Error(`客户简称 ${code} 已用于“${conflicting.customerName}”，请使用系统自动生成的未重复简称。`);
  }
  return entries;
}

function rememberCustomerCode(customerName, customerCode) {
  const name = String(customerName || '').trim();
  const code = String(customerCode || '').trim().toUpperCase();
  if (!name || !code) return;

  const entries = assertCustomerCodeAvailable(name, code);
  const normalizedName = name.replace(/\s+/g, '');
  const existingIndex = entries.findIndex((entry) => String(entry.customerName || '').replace(/\s+/g, '') === normalizedName);
  const entry = { customerName: name, customerCode: code, updatedAt: new Date().toISOString() };
  if (existingIndex >= 0) entries[existingIndex] = entry;
  else entries.push(entry);
  writeCustomerCodeRegistry(entries);
}

function getLegacyRecentFilesPath() {
  return path.join(ensureAppDirs().baseDir, 'recent-files.json');
}

function migrateRecentFiles(baseDir, localDataDir) {
  const legacyPath = path.join(baseDir, 'recent-files.json');
  const currentPath = path.join(localDataDir, 'recent-files.json');
  if (fs.existsSync(currentPath) || !fs.existsSync(legacyPath)) return;
  try {
    fs.copyFileSync(legacyPath, currentPath);
  } catch {
    // Recent files are non-critical; failing migration should not block startup.
  }
}

function readRecentFiles() {
  const filePath = getRecentFilesPath();
  const candidates = [filePath, getLegacyRecentFilesPath()];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const data = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (Array.isArray(data)) return data;
    } catch {
      // Try the next candidate.
    }
  }
  return [];
}

function writeRecentFiles(items) {
  const filePath = getRecentFilesPath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(items.slice(0, 50), null, 2), 'utf8');
}

function addRecentFile(entry) {
  if (!entry?.filePath) return;
  const filePath = entry.filePath;
  const items = readRecentFiles().filter((item) => item.filePath !== filePath);
  const now = new Date();
  items.unshift({
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    createdAt: now.toISOString(),
    date: formatFileDate(now),
    type: entry.type || '文件',
    customerName: entry.customerName || '',
    itemSummary: entry.itemSummary || '',
    fileName: path.basename(filePath),
    filePath
  });
  writeRecentFiles(items);
}

function buildRecentItemSummary(items) {
  const labels = (Array.isArray(items) ? items : []).map((item) => {
    const name = String(item?.name || '').trim();
    if (!name) return '';
    const detailText = [item.lineRemark, item.remark, item.parameters].filter(Boolean).join('\n');
    const capacity = detailText.match(/(?:容量|Capacity)\s*[:：]?\s*(\d+(?:\.\d+)?\s*L)/i)?.[1]?.replace(/\s+/g, '') || '';
    const quantity = Math.max(1, Number(item.quantity) || 1);
    return `${name}${capacity && !name.includes(capacity) ? ` ${capacity}` : ''}${quantity > 1 ? ` ×${quantity}` : ''}`;
  }).filter(Boolean);
  if (!labels.length) return '';
  const visible = labels.slice(0, 3).join('、');
  return labels.length > 3 ? `${visible} 等 ${labels.length} 项` : visible;
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('meta:get', () => {
  const dirs = ensureAppDirs();
  return {
    baseDir: dirs.baseDir,
    imageDir: dirs.imageDir,
    outputDir: dirs.outputDir,
    templatePath: path.join(__dirname, 'templates', 'contract-template.xlsx'),
    version: getDisplayVersion(dirs.baseDir)
  };
});

ipcMain.handle('release-notes:get-pending', (_event, showHistory) => getPendingReleaseNotes(showHistory === true));

ipcMain.handle('release-notes:ack', (_event, version) => {
  const targetVersion = String(version || getDisplayVersion(ensureAppDirs().baseDir) || app.getVersion());
  writeReleaseNotesState({ lastSeenVersion: targetVersion, acknowledgedAt: new Date().toISOString() });
  return { ok: true, lastSeenVersion: targetVersion };
});

ipcMain.handle('items:list', async (_event, filters = {}) => {
  const dirs = ensureAppDirs();
  const items = (await getDatabase()).listItems(filters);
  return items.map((item) => decorateItemFileStatus(item, dirs.baseDir));
});
ipcMain.handle('items:get', async (_event, id) => {
  const dirs = ensureAppDirs();
  return decorateItemFileStatus((await getDatabase()).getItem(id), dirs.baseDir);
});
handleOperation('items:save', async (_event, item) => {
  const dirs = ensureAppDirs();
  if (!String(item.name || '').trim()) throw new Error('请先填写商品名称。');
  if (item.image_path) {
    const source = resolveAppFilePath(item.image_path, dirs.baseDir);
    if (fs.existsSync(source)) {
      if (!getRelativePathIfInside(source, dirs.imageDir)) throw new Error('请选择图片库中的图片。');
      item = { ...item, image_path: storeProductImage(source, dirs.imageDir, item) };
    }
  }
  return decorateItemFileStatus((await getDatabase()).saveItem(item), dirs.baseDir);
});
handleOperation('items:delete', async (_event, id) => (await getDatabase()).deleteItem(id));

ipcMain.handle('recent:list', async () => readRecentFiles());
ipcMain.handle('customer-code:resolve', async (_event, customerName) => (
  resolveUniqueCustomerCode(customerName, readCustomerCodeRegistry())
));
ipcMain.handle('recent:open', async (_event, filePath) => {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('文件不存在，可能已被移动或删除。');
  const error = await shell.openPath(filePath);
  if (error) throw new Error(error);
  return true;
});
ipcMain.handle('recent:reveal', async (_event, filePath) => {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('文件不存在，可能已被移动或删除。');
  shell.showItemInFolder(filePath);
  return true;
});
handleOperation('recent:copy', async (_event, filePath) => {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)
    || !readRecentFiles().some(item => typeof item.filePath === 'string' && path.resolve(item.filePath) === path.resolve(filePath))) {
    throw new Error('只能复制最近文件中记录的合同或报价单。');
  }
  if (!fs.existsSync(filePath)) throw new Error('文件不存在，可能已被移动或删除。');
  if (!fs.statSync(filePath).isFile()) throw new Error('无法复制：这不是一个文件。');
  await copyFilePathToClipboard(filePath);
  return { ok: true };
});

async function openVideoLibrary(itemId) {
  let deviceName;
  if (itemId !== undefined) {
    if (!Number.isSafeInteger(itemId) || itemId <= 0) throw new Error('设备编号无效，无法定位售后视频。');
    const item = (await getDatabase()).getItem(itemId);
    if (!item || item.type !== 'equipment') throw new Error('设备不存在，无法定位售后视频。');
    if (typeof item.name !== 'string' || !item.name.trim()) throw new Error('设备名称为空，无法定位售后视频。');
    deviceName = item.name;
  }
  const url = new URL(buildAfterSalesVideoUrl(process.env.SALES_VIDEO_URL || edition.videoUrl || '', deviceName));
  const isVideoHost = edition.videoLocalHost?.toLowerCase() === os.hostname().toLowerCase();
  if (isVideoHost && !process.env.SALES_VIDEO_URL && url.protocol === 'http:') url.hostname = '127.0.0.1';
  if (!videoWindow || videoWindow.isDestroyed()) {
    if (!videoLibraries.has(url.origin)) videoLibraries.set(url.origin, createVideoLibrary({
      base: url.href,
      cache: path.join(ensureAppDirs().localDataDir, 'video-cache'),
      localRoot: process.env.SALES_VIDEO_LOCAL_DIR || (isVideoHost ? edition.videoLocalDir : undefined),
      aliases: edition.videoDeviceAliases ? JSON.parse(edition.videoDeviceAliases) : {},
      copy: copyFilePathToClipboard
    }));
    videoWindow = new BrowserWindow({
      width: 1100, height: 760, minWidth: 650, minHeight: 480,
      title: '售后视频库', icon: getWindowIconPath(),
      webPreferences: { partition: 'after-sales-video', preload: path.join(__dirname, 'src', 'renderer', 'video-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false }
    });
    videoWindow.removeMenu();
    videoWindow.webContents.session?.webRequest.onHeadersReceived({ urls: [url.origin + '/api/video-file?*'] }, (details, callback) => {
      const headers = Object.fromEntries(Object.entries(details.responseHeaders || {})
        .filter(([name]) => name.toLowerCase() !== 'access-control-allow-origin'));
      headers['Access-Control-Allow-Origin'] = ['null'];
      callback({ responseHeaders: headers });
    });
    videoWindow.webContents.on('will-navigate', event => event.preventDefault());
    videoWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    videoWindowState = {
      isVideoHost,
      library: videoLibraries.get(url.origin),
      ready: videoWindow.loadFile(videoPage, { search: url.search })
    };
    videoWindow.on('closed', () => { videoWindow = null; videoWindowState = null; });
    if (mainWindow && !mainWindow.isDestroyed()) {
      const window = videoWindow;
      const closeVideo = () => { if (!window.isDestroyed()) window.close(); };
      mainWindow.once('closed', closeVideo);
      videoWindow.on('closed', () => mainWindow?.removeListener('closed', closeVideo));
    }
  }
  const window = videoWindow;
  try {
    await videoWindowState.ready;
    window.webContents.send('video-library:device', deviceName || '');
    window.focus();
  } catch {
    if (!window.isDestroyed()) window.close();
    throw new Error('售后视频库启动失败，请重新打开。');
  }
  return true;
}

handleOperation('after-sales-video:open', (_event, itemId) => openVideoLibrary(itemId));

function requireVideoWindow(event) {
  if (!videoWindow || event.sender !== videoWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
    throw new Error('请从销售工具打开售后视频库');
  }
}

ipcMain.handle('video-library:list', event => {
  requireVideoWindow(event);
  const { library, isVideoHost } = videoWindowState;
  return library.list().then(result => ({ ...result, canManage: isVideoHost }));
});

handleOperation('video-library:manage', async event => {
  requireVideoWindow(event);
  if (!videoWindowState.isVideoHost) throw new Error('请在视频发布机上管理视频');
  if (videoAdminWindow && !videoAdminWindow.isDestroyed()) {
    if (videoAdminWindow.isMinimized()) videoAdminWindow.restore();
    videoAdminWindow.focus();
    return;
  }
  const libraryWindow = videoWindow;
  const adminUrl = 'http://127.0.0.1:8002/';
  const window = new BrowserWindow({
    parent: libraryWindow, width: 1200, height: 800, title: '售后视频管理', icon: getWindowIconPath(),
    webPreferences: { partition: 'after-sales-video-admin', sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  videoAdminWindow = window;
  window.removeMenu();
  const restrictNavigation = (navigationEvent, url) => {
    if (!url.startsWith(adminUrl)) navigationEvent.preventDefault();
  };
  window.webContents.on('will-navigate', restrictNavigation);
  window.webContents.on('will-redirect', restrictNavigation);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.on('closed', () => {
    videoAdminWindow = null;
    if (!libraryWindow.isDestroyed()) libraryWindow.webContents.send('video-library:refresh');
  });
  try { await window.loadURL(adminUrl); }
  catch {
    if (!window.isDestroyed()) window.close();
    throw new Error('无法打开售后视频管理，请确认本机管理服务已启动。');
  }
});

handleOperation('video-library:copy', (event, id) => {
  requireVideoWindow(event);
  return videoWindowState.library.copyVideo(id, (received, total) => {
    if (!event.sender.isDestroyed()) event.sender.send('video-library:progress', { id, received, total });
  });
});

handleOperation('video-library:reveal', async (event, id, allowDownload) => {
  requireVideoWindow(event);
  const target = await videoWindowState.library.prepareVideo(id, allowDownload === true ? (received, total) => {
    if (!event.sender.isDestroyed()) event.sender.send('video-library:progress', { id, received, total });
  } : undefined);
  if (!target) return false;
  shell.showItemInFolder(target);
  return true;
});


ipcMain.handle('update:check', async () => checkLanUpdate());

handleOperation('update:start', async () => {
  const update = await checkLanUpdate();
  if (!update.available) {
    throw new Error(update.message || '当前已经是最新版本。');
  }
  await startDataRefresh('program', update.sourcePath, update.latestVersion);
  return true;
});

handleOperation('data-refresh:start', async () => {
  await startDataRefresh();
  return true;
});
ipcMain.on('data-refresh:return', (event) => {
  if (refreshWindow && event.sender === refreshWindow.webContents && !refreshBusy) refreshWindow.close();
});

ipcMain.handle('data-refresh:get-result', async () => readDataRefreshResult());
ipcMain.handle('update:get-result', async () => readProgramUpdateResult());

function readProgramUpdateResult(consume = true) {
  const file = path.join(getDataDir(), 'local-data/program-update-result.json');
  if (!fs.existsSync(file)) return null;
  const result = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (consume && !result.recoveryRequired) fs.unlinkSync(file);
  return result;
}

ipcMain.handle('images:pick', async (_event, options = {}) => {
  if (!String(options.name || '').trim()) throw new Error('请先填写商品名称，再选择图片。');
  const dirs = ensureAppDirs();
  const defaultImageDir = resolveImagePickerDir(dirs.imageDir, options);
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择产品图片',
    defaultPath: defaultImageDir,
    properties: ['openFile'],
    filters: [
      { name: 'Images', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp'] }
    ]
  });
  if (result.canceled || result.filePaths.length === 0) return null;

  const source = result.filePaths[0];
  return storeProductImage(source, dirs.imageDir, options);
});

function storeProductImage(source, imageDir, item) {
  const folder = resolveImagePickerDir(imageDir, item);
  if (path.dirname(path.resolve(source)) === path.resolve(folder)) {
    return path.join('images', path.relative(imageDir, source)).replace(/\\/g, '/');
  }
  const existing = getRelativePathIfInside(source, imageDir);
  const extension = path.extname(source).toLowerCase();
  if (!['.jpg', '.jpeg', '.png', '.webp', '.bmp'].includes(extension)) throw new Error('不支持的图片格式。');
  if (nativeImage.createFromPath(source).isEmpty()) throw new Error('图片读取失败，请检查文件是否损坏。');
  const target = path.join(folder, `${Date.now()}-${randomUUID()}${existing ? extension : '.jpg'}`);
  if (existing) fs.copyFileSync(source, target);
  else saveImageThumbnail(source, target);
  return path.join('images', path.relative(imageDir, target)).replace(/\\/g, '/');
}

ipcMain.handle('inventory:pick-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择库存表格',
    properties: ['openFile'],
    filters: [
      { name: '库存表格', extensions: ['xlsx', 'xls', 'csv'] },
      { name: '所有文件', extensions: ['*'] }
    ]
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const filePath = result.filePaths[0];
  return {
    filePath,
    fileName: path.basename(filePath)
  };
});

ipcMain.handle('inventory:preview', async (_event, filePath) => {
  const database = await getDatabase();
  const items = database.listItems({ type: 'equipment' });
  return buildInventoryPreview(filePath, items);
});

handleOperation('inventory:apply', async (_event, filePath) => {
  const database = await getDatabase();
  const items = database.listItems({ type: 'equipment' });
  const preview = buildInventoryPreview(filePath, items);
  const result = database.updateStockQuantities(preview.matched);
  return {
    ...preview,
    updated: result.updated
  };
});

handleOperation('materials:copy', async (_event, relativePath) => copyMaterialFile(relativePath));
handleOperation('materials:attach', async (_event, payload) => attachMaterialFile(payload));
handleOperation('materials:remove', async (_event, payload) => removeMaterialFile(payload));
handleOperation('images:copy-product', async (_event, itemId, imageIndex = 0) => copyProductImage(itemId, imageIndex));
handleOperation('images:add-product', async (_event, itemId) => importProductImages(itemId, 'add'));
handleOperation('images:replace-product', async (_event, itemId, imagePath) => importProductImages(itemId, 'replace', imagePath));
async function importProductImages(itemId, action, imagePath) {
  const id = normalizeItemId(itemId);
  const database = await getDatabase();
  const item = database.getItem(id);
  if (!item) throw new Error('未找到商品。');
  if (action === 'replace' && !productImagePaths(item).includes(imagePath)) throw new Error('图片已变更，请重新打开详情页。');
  const dirs = ensureAppDirs();
  const folder = resolveImagePickerDir(dirs.imageDir, item);
  const result = await dialog.showOpenDialog(mainWindow, {
    title: action === 'add' ? '添加产品实物图' : '替换当前图片', defaultPath: folder,
    properties: action === 'add' ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp'] }]
  });
  if (result.canceled) return null;
  const imported = [];
  try {
    for (const source of result.filePaths) {
      if (!['.jpg', '.jpeg', '.png', '.webp', '.bmp'].includes(path.extname(source).toLowerCase())) throw new Error('不支持的图片格式。');
      if (nativeImage.createFromPath(source).isEmpty()) throw new Error(`图片读取失败：${path.basename(source)}`);
      const target = path.join(folder, `photo-${Date.now()}-${Math.random().toString(16).slice(2)}${path.extname(source).toLowerCase()}`);
      fs.copyFileSync(source, target);
      imported.push(target);
    }
    const added = imported.map((file) => path.join('images', path.relative(dirs.imageDir, file)).replace(/\\/g, '/'));
    return decorateItemFileStatus(database.updateProductImages(id, action, imagePath, added), dirs.baseDir);
  } catch (error) {
    imported.forEach((file) => fs.rmSync(file, { force: true }));
    throw error;
  }
}
handleOperation('images:remove-product', async (_event, itemId, imagePath) => {
  const database = await getDatabase();
  const id = normalizeItemId(itemId);
  return decorateItemFileStatus(database.updateProductImages(id, 'remove', imagePath), getDataDir());
});

function getWindowIconPath() {
  return path.join(__dirname, 'build', 'icon.ico');
}

function saveImageThumbnail(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const image = nativeImage.createFromPath(source);
  if (image.isEmpty()) {
    fs.copyFileSync(source, target);
    return;
  }

  const { width, height } = image.getSize();
  const maxSide = 1200;
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const resized = scale < 1
    ? image.resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
      quality: 'good'
    })
    : image;

  fs.writeFileSync(target, resized.toJPEG(82));
}

function resolveImagePickerDir(imageDir, options = {}) {
  const target = path.join(imageDir, productImageFolder(options));
  if (isPathInside(target, imageDir)) {
    fs.mkdirSync(target, { recursive: true });
    return target;
  }
  return imageDir;
}

function decorateItemFileStatus(item, baseDir) {
  if (!item) return item;
  const imagePath = String(item.image_path || '').trim();
  const resolvedImagePath = imagePath ? resolveAppFilePath(imagePath, baseDir) : '';
  return {
    ...item,
    product_images: productImagePaths(item).filter((file) => fs.existsSync(resolveAppFilePath(file, baseDir))),
    image_missing: Boolean(imagePath && !fs.existsSync(resolvedImagePath))
  };
}

function resolveAppFilePath(filePath, baseDir) {
  const value = String(filePath || '').trim();
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/')) return value;
  return path.join(baseDir, value);
}

function getRelativePathIfInside(filePath, parentDir) {
  const relative = path.relative(path.resolve(parentDir), path.resolve(filePath));
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return '';
  return relative;
}

async function copyMaterialFile(relativePath) {
  const filePath = resolveMaterialFilePath(relativePath);
  const extension = path.extname(filePath).toLowerCase();

  if (['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(extension)) {
    const image = nativeImage.createFromPath(filePath);
    if (image.isEmpty()) throw new Error('图片读取失败，请检查文件是否损坏。');
    clipboard.writeImage(image);
    return { ok: true, message: '已复制图片。' };
  }

  if (['.pdf', '.doc', '.docx'].includes(extension)) {
    await copyFilePathToClipboard(filePath);
    return { ok: true, message: '已复制文件。' };
  }

  throw new Error(`不支持复制这种资料格式：${extension || '未知格式'}`);
}

async function attachMaterialFile(payload = {}) {
  const itemId = normalizeItemId(payload.itemId);
  const key = String(payload.key || '');
  const definition = getMaterialDefinition(key);
  const database = await getDatabase();
  const item = database.getItem(itemId);
  if (!item) throw new Error('未找到商品，可能已被删除。');

  const currentPath = String(item.documents?.[key] || '').trim();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: `${currentPath ? '替换' : '添加'}${definition.label}`,
    defaultPath: getMaterialPickerDir(currentPath),
    properties: ['openFile'],
    filters: [
      { name: definition.label, extensions: definition.extensions }
    ]
  });
  if (result.canceled || result.filePaths.length === 0) return null;

  const sourcePath = result.filePaths[0];
  validateMaterialExtension(key, sourcePath);
  const relativePath = buildImportedMaterialRelativePath(key, sourcePath);
  const baseDir = getMaterialWriteBase();
  const targetPath = path.join(baseDir, ...relativePath.split('/'));
  if (!isPathInside(targetPath, baseDir)) throw new Error('资料保存路径无效。');

  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.copyFileSync(sourcePath, targetPath);
  } catch (error) {
    throw new Error(`资料保存失败：${error.message}`);
  }

  try {
    const updated = database.updateItemDocument(itemId, key, relativePath);
    removeManagedMaterialIfUnused(database, currentPath);
    return decorateItemFileStatus(updated, ensureAppDirs().baseDir);
  } catch (error) {
    if (fs.existsSync(targetPath)) fs.rmSync(targetPath, { force: true });
    throw error;
  }
}

async function removeMaterialFile(payload = {}) {
  const itemId = normalizeItemId(payload.itemId);
  const key = String(payload.key || '');
  getMaterialDefinition(key);
  const database = await getDatabase();
  const item = database.getItem(itemId);
  if (!item) throw new Error('未找到商品，可能已被删除。');

  const currentPath = String(item.documents?.[key] || '').trim();
  if (!currentPath) return decorateItemFileStatus(item, ensureAppDirs().baseDir);
  const updated = database.updateItemDocument(itemId, key, '');
  removeManagedMaterialIfUnused(database, currentPath);
  return decorateItemFileStatus(updated, ensureAppDirs().baseDir);
}

function normalizeItemId(value) {
  const itemId = Number(value);
  if (!Number.isInteger(itemId) || itemId < 1) throw new Error('商品信息无效。');
  return itemId;
}

function getMaterialWriteBase() {
  return app.isPackaged ? process.resourcesPath : __dirname;
}

function getMaterialPickerDir(currentPath) {
  if (currentPath) {
    try {
      return path.dirname(resolveMaterialFilePath(currentPath));
    } catch {
      // Fall through to the general material folder when the old file is missing.
    }
  }
  const baseDir = getMaterialWriteBase();
  const originalDir = path.join(baseDir, 'materials', 'original');
  const materialDir = path.join(baseDir, 'materials');
  return fs.existsSync(originalDir) ? originalDir : materialDir;
}

function removeManagedMaterialIfUnused(database, relativePath) {
  if (!isManagedImportedMaterialPath(relativePath)) return;
  const referenced = database.listItems({}).some((item) => (
    Object.values(item.documents || {}).some((value) => String(value || '') === relativePath)
  ));
  if (referenced) return;

  const baseDir = getMaterialWriteBase();
  const filePath = path.join(baseDir, ...String(relativePath).replace(/\\/g, '/').split('/'));
  if (isPathInside(filePath, baseDir) && fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
}

async function copyProductImage(itemId, imageIndex = 0) {
  const id = Number(itemId);
  if (!Number.isInteger(id) || id < 1) throw new Error('商品信息无效，无法复制图片。');

  const database = await getDatabase();
  const item = database.getItem(id);
  if (!item) throw new Error('未找到商品，可能已被删除。');

  const images = decorateItemFileStatus(item, getDataDir()).product_images;
  if (!Number.isInteger(imageIndex) || imageIndex < 0 || imageIndex >= images.length) throw new Error('图片不存在，请重新打开详情页。');
  const imagePath = images[imageIndex];
  if (!imagePath) throw new Error('该商品还没有设置图片。');
  const filePath = resolveAppFilePath(imagePath, getDataDir());
  if (!fs.existsSync(filePath)) throw new Error('图片文件不存在，请检查产品图片。');

  const extension = path.extname(filePath).toLowerCase();
  if (!['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(extension)) {
    throw new Error(`不支持复制这种图片格式：${extension || '未知格式'}`);
  }

  const image = nativeImage.createFromPath(filePath);
  if (image.isEmpty()) throw new Error('图片读取失败，请检查文件是否损坏。');
  clipboard.writeImage(image);
  return { ok: true, message: '产品图片已复制。' };
}

function resolveMaterialFilePath(relativePath) {
  const safeRelative = normalizeMaterialRelativePath(relativePath);
  const bases = app.isPackaged
    ? [process.resourcesPath, getDataDir(), path.dirname(app.getPath('exe'))]
    : [path.join(__dirname, 'public'), __dirname];

  for (const base of bases.filter(Boolean)) {
    const candidate = path.join(base, safeRelative);
    if (!isPathInside(candidate, base)) continue;
    if (fs.existsSync(candidate)) return candidate;
  }

  throw new Error(`文件不存在：${safeRelative}`);
}

function normalizeMaterialRelativePath(relativePath) {
  const value = String(relativePath || '').trim().replace(/^[/\\]+/, '');
  if (!value) throw new Error('资料路径为空。');
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')) {
    throw new Error('资料路径必须是相对路径。');
  }
  const normalized = path.normalize(value);
  if (normalized.split(/[\\/]+/).includes('..')) {
    throw new Error('资料路径不能包含上级目录。');
  }
  if (!normalized.toLowerCase().startsWith(`materials${path.sep}`) && normalized.toLowerCase() !== 'materials') {
    throw new Error('资料必须放在 materials 目录下。');
  }
  return normalized;
}

function isPathInside(child, parent) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function copyFilePathToClipboard(filePath) {
  return new Promise((resolve, reject) => {
    execFile(getPowerShellExePath(), [
      '-NoProfile',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      'Set-Clipboard -LiteralPath $env:SALES_CLIPBOARD_FILE -ErrorAction Stop'
    ], { windowsHide: true, env: { ...process.env, SALES_CLIPBOARD_FILE: filePath } }, (error) => {
      if (error) {
        reject(new Error(`复制失败：${error.message}`));
        return;
      }
      resolve(true);
    });
  });
}

function getPowerShellExePath() {
  const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function readDataRefreshResult() {
  const filePath = path.join(ensureAppDirs().localDataDir, 'data-refresh-result.txt');
  if (!fs.existsSync(filePath)) return null;
  try {
    const [status, detail = '', code = ''] = fs.readFileSync(filePath, 'utf8').trim().split('|');
    fs.rmSync(filePath, { force: true });
    return { ok: status === 'OK', detail, code };
  } catch {
    return { ok: false, detail: 'result-unreadable', code: '' };
  }
}

function getLanUpdateSources() {
  const configPath = getLanUpdateSourceConfigPath();
  const sources = configPath ? readUpdateSourceLines(configPath) : [];
  return sources.length ? sources : [LAN_UPDATE.defaultSourcePath].filter(Boolean);
}

function getLanUpdateSourceConfigPath() {
  const candidates = [
    path.join(getDataDir(), LAN_UPDATE.sourceConfigName),
    path.join(process.resourcesPath || '', LAN_UPDATE.sourceConfigName),
    path.join(__dirname, LAN_UPDATE.sourceConfigName)
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || '';
}

function readUpdateSourceLines(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return [];
    return [...new Set(fs.readFileSync(filePath, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#')))];
  } catch (error) {
    throw new Error(`无法读取资料源配置：${filePath}（${error.code || '读取失败'}）`);
  }
}

async function checkLanUpdate() {
  if (refreshBusy) return { available: false, message: '正在刷新资料，请稍后检查更新。' };
  const targetDir = getDataDir();
  const sources = getLanUpdateSources();
  let sourcePath = sources[0] || '';
  const localVersionFile = path.join(targetDir, LAN_UPDATE.versionFileName);
  const currentVersion = readVersionFile(localVersionFile);
  if (!currentVersion) {
    return { available: false, currentVersion: '', latestVersion: '', sourcePath, message: '本地版本文件缺失，无法检查当前版本。' };
  }
  if (edition.httpUpdateUrl && edition.httpUpdatePublicKey) {
    const remote = openHttpUpdate(edition.httpUpdateUrl, edition.httpUpdatePublicKey);
    const { version: latestVersion } = await remote.readRelease();
    const available = compareVersions(latestVersion, currentVersion) > 0;
    return { available, currentVersion, latestVersion, sourcePath: edition.httpUpdateUrl,
      message: available ? `发现新版本 ${latestVersion}` : '当前已经是最新版本。' };
  }
  if (!sourcePath) {
    return { available: false, currentVersion, latestVersion: '', sourcePath: '', message: '未找到 update-source.txt，请先配置更新源路径。' };
  }
  sourcePath = await resolveLanUpdateSource(sources);

  const remoteVersionFile = path.join(sourcePath, LAN_UPDATE.versionFileName);
  if (!fs.existsSync(remoteVersionFile)) {
    return { available: false, currentVersion, latestVersion: '', sourcePath, message: '更新源缺少 release-version.json，无法检查版本。' };
  }

  const latestVersion = readVersionFile(remoteVersionFile);
  if (!latestVersion) {
    return { available: false, currentVersion, latestVersion: '', sourcePath, message: '更新源缺少 release-version.json，无法检查版本。' };
  }

  const available = compareVersions(latestVersion, currentVersion) > 0;
  return {
    available,
    currentVersion,
    latestVersion,
    sourcePath,
    message: available ? `发现新版本 ${latestVersion}` : '当前已经是最新版本。'
  };
}

function readVersionFile(versionFile) {
  try {
    if (fs.existsSync(versionFile)) {
      const data = JSON.parse(fs.readFileSync(versionFile, 'utf8'));
      if (data && data.version) return String(data.version);
    }
  } catch {
    // Invalid or unreadable version file.
  }
  return '';
}

function getDisplayVersion(baseDir) {
  return readVersionFile(path.join(baseDir, LAN_UPDATE.versionFileName)) || app.getVersion();
}

function getReleaseNotesStatePath() {
  return path.join(ensureAppDirs().localDataDir, LAN_UPDATE.releaseNotesStateName);
}

function readReleaseNotesState() {
  const filePath = getReleaseNotesStatePath();
  try {
    if (!fs.existsSync(filePath)) return {};
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeReleaseNotesState(state) {
  const filePath = getReleaseNotesStatePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
}

function getReleaseNotesPath(baseDir) {
  const candidates = [
    path.join(baseDir, LAN_UPDATE.releaseNotesName),
    path.join(process.resourcesPath || '', LAN_UPDATE.releaseNotesName),
    path.join(__dirname, LAN_UPDATE.releaseNotesName)
  ];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate)) || '';
}

function readReleaseNotes(baseDir) {
  const notesPath = getReleaseNotesPath(baseDir);
  try {
    if (!notesPath) return [];
    const data = JSON.parse(fs.readFileSync(notesPath, 'utf8'));
    const releases = Array.isArray(data) ? data : data.releases;
    return Array.isArray(releases)
      ? releases
        .filter((item) => item && item.version && Array.isArray(item.items))
        .map((item) => ({
          version: String(item.version),
          date: item.date ? String(item.date) : '',
          title: item.title ? String(item.title) : '',
          items: item.items.map((entry) => String(entry)).filter(Boolean)
        }))
      : [];
  } catch {
    return [];
  }
}

function getPendingReleaseNotes(showHistory = false) {
  const dirs = ensureAppDirs();
  const currentVersion = getDisplayVersion(dirs.baseDir);
  const state = readReleaseNotesState();
  const lastSeenVersion = String(state.lastSeenVersion || '');
  const notes = readReleaseNotes(dirs.baseDir)
    .filter((item) => compareVersions(item.version, currentVersion) <= 0)
    .filter((item) => showHistory || !lastSeenVersion || compareVersions(item.version, lastSeenVersion) > 0)
    .sort((a, b) => compareVersions(b.version, a.version));

  return {
    currentVersion,
    lastSeenVersion,
    shouldShow: notes.length > 0,
    notes: showHistory || lastSeenVersion ? notes : notes.slice(0, 5)
  };
}

function compareVersions(left, right) {
  const a = String(left || '').split('.').map((item) => Number(item) || 0);
  const b = String(right || '').split('.').map((item) => Number(item) || 0);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff) return diff;
  }
  return 0;
}

async function startDataRefresh(mode = 'data', updateSource, expectedVersion) {
  if (refreshWindow) { operationLog.write('data-refresh', { result: 'skipped', reason: 'already_running' }); refreshWindow.focus(); return; }
  const program = mode === 'program';
  const sources = updateSource ? [updateSource] : getLanUpdateSources();
  if (!sources.length) throw new Error('资料源路径为空，请配置 update-source.txt。');
  let source;
  const target = getDataDir();
  let succeeded = false;
  let applied = false;
  let recoveryRequired = false;
  refreshBusy = true;
  const progress = new BrowserWindow({
    width: 660, height: 440, resizable: false, maximizable: false,
    title: program ? '升级销售工具' : '刷新产品资料', icon: getWindowIconPath(), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'src/renderer/data-refresh-preload.js'), contextIsolation: true, nodeIntegration: false }
  });
  refreshWindow = progress;
  progress.on('close', (event) => { if (refreshBusy) event.preventDefault(); });
  progress.on('closed', () => {
    refreshWindow = null;
    if (!succeeded) {
      if (recoveryRequired) app.quit();
      else if (!mainWindow || mainWindow.isDestroyed()) createWindow();
    }
  });
  try { await progress.loadFile(path.join(__dirname, 'src/renderer/data-refresh.html'), { query: { mode } }); }
  catch (error) { refreshBusy = false; progress.destroy(); throw error; }
  mainWindow.close();
  const id = randomUUID();
  const started = Date.now();
  let stage = -1;
  operationLog.write('data-refresh', { id, result: 'started' });
  const report = (state) => {
    if (state.step !== undefined && state.step !== stage) {
      stage = state.step;
      operationLog.write('data-refresh', { id, stage, result: 'progress' });
    }
    if (!progress.isDestroyed()) progress.webContents.send('data-refresh:progress', state);
  };
  (async () => {
    try {
      report({ step: 0, detail: '正在建立局域网连接…' });
      const useHttp = program && updateSource && updateSource === edition.httpUpdateUrl;
      if (useHttp) source = openHttpUpdate(updateSource, edition.httpUpdatePublicKey);
      else source = await resolveLanUpdateSource(sources, report);
      report({ step: 0, detail: `资料源：${useHttp ? updateSource : source}` });
      if (program) {
        const result = await prepareProgramUpdate(source, target, process.execPath, process.pid, report, expectedVersion);
        report({ step: 5, detail: '下载与校验完成，正在安装并重新打开软件…', ...result });
        const host = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/wscript.exe');
        await new Promise((resolve, reject) => {
          // A detached GUI host keeps hidden PowerShell alive after Electron exits.
          const child = spawn(host, ['//B', '//NoLogo', path.join(result.jobDir, 'start.vbs'), path.join(result.jobDir, 'apply.ps1'), path.join(result.jobDir, 'job.json')], { detached: true, stdio: 'ignore', windowsHide: true });
          let timer, finished = false;
          const finish = error => {
            if (finished) return;
            finished = true;
            clearInterval(timer); child.removeListener('exit', exited);
            if (!error) {
              try { fs.writeFileSync(path.join(result.jobDir, 'approved'), 'approved'); }
              catch (cause) { error = cause; }
            }
            if (error) {
              if (child.pid) child.kill();
              reject(error);
            }
            else { child.unref(); resolve(); }
          };
          const exited = (code, signal) => finish(new Error(`安装步骤未能启动（${code ?? signal}），原程序尚未修改。请确认 Windows 脚本宿主未被禁用。`));
          child.once('error', finish);
          child.once('exit', exited);
          const until = Date.now() + 15000;
          timer = setInterval(() => {
            if (fs.existsSync(path.join(result.jobDir, 'ready'))) finish();
            else if (Date.now() > until) finish(new Error('等待安装步骤启动超时，原程序尚未修改。'));
          }, 100);
        });
        stopManifestPublisher?.();
        succeeded = true;
        refreshBusy = false;
        operationLog.write('program-update', { result: 'installer_started', count: result.downloaded, elapsedMs: Date.now() - started });
        app.quit();
        return;
      }
      const stats = await refreshData(source, target, report);
      applied = true;
      await fs.promises.writeFile(path.join(target, 'local-data/data-refresh-result.txt'), 'OK|', 'utf8').catch(() => {});
      report({ step: 6, current: 1, total: 1, detail: '最新数据库、库存、图片和资料已就绪', ...stats });
      await new Promise((resolve) => setTimeout(resolve, 800));
      succeeded = true;
      operationLog.write('data-refresh', { id, result: 'applied', elapsedMs: Date.now() - started });
      refreshBusy = false;
      app.relaunch();
      operationLog.write('data-refresh', { id, result: 'relaunch_requested', elapsedMs: Date.now() - started });
      app.quit();
    } catch (error) {
      refreshBusy = false;
      recoveryRequired = Boolean(error.recoveryRequired || applied);
      operationLog.write('data-refresh', { id, stage, result: 'failed', reason: recoveryRequired ? 'recovery_required' : error.name, elapsedMs: Date.now() - started });
      progress.setSize(660, 560);
      report({ error: applied ? '资料已更新，但自动重启失败，请关闭后重新打开软件。' : error.message || '资料刷新失败，请检查共享连接。', recoveryRequired });
    }
  })();
}

async function connectLanUpdateShare(sourcePath) {
  const shareRoot = getUncShareRoot(sourcePath);
  // Reuse working Windows credentials; never disconnect a share used by another operation.
  const connection = lanConnection.then(async () => {
    try { await fs.promises.access(shareRoot || sourcePath, fs.constants.R_OK); return; } catch {}
    if (!shareRoot || !LAN_UPDATE.shareUser || !LAN_UPDATE.sharePass) return;
    await new Promise((resolve, reject) => {
      execFile('net.exe', ['use', shareRoot, LAN_UPDATE.sharePass, `/user:${LAN_UPDATE.shareUser}`, '/persistent:no'],
        { windowsHide: true, timeout: 15000 }, (error, stdout, stderr) => {
          if (!error) { resolve(); return; }
          // Do not expose error.message: Node includes the command and password in it.
          const code = String(stderr || stdout || '').match(/\b(1219|1326|1330|1331|1385|1909|2242|86|53|67|5)\b/)?.[1];
          const reason = code === '1219' ? '同一服务器已有其他账号的连接，请在 Windows 中确认连接账号（不自动断开）'
            : code === '1326' || code === '86' ? '账号或密码不正确'
            : code === '5' || code === '1385' ? '账号没有共享访问权限或受登录策略限制'
            : error.killed ? '共享登录超时' : '共享登录失败，请在资源管理器中核对账号、网络和权限';
          reject(new Error(`${reason}${code ? `（Windows ${code}）` : ''}`));
        });
    });
  });
  lanConnection = connection.catch(() => {});
  await connection;
}

async function resolveLanUpdateSource(sources, report = () => {}) {
  const failures = [];
  for (const source of sources) {
    report({ step: 0, detail: `正在连接资料源：${source}` });
    try {
      await connectLanUpdateShare(source);
      await fs.promises.access(source, fs.constants.R_OK);
      return source;
    } catch (error) {
      failures.push(`${source}\n${error.syscall ? `目录无法读取（${error.code || '读取失败'}）` : error.message}`);
    }
  }
  throw new Error(`无法访问已配置的资料源。本机原有数据未更改。\n${failures.join('\n\n')}\n请在这台电脑的资源管理器打开上述同一地址；电脑名与 IP 的登录可能不同。可在 update-source.txt 中逐行配置已确认的备用地址。`);
}

function getUncShareRoot(sourcePath) {
  const match = String(sourcePath || '').match(/^(\\\\[^\\]+\\[^\\]+)/);
  return match ? match[1] : '';
}

function execFileSyncHidden(file, args) {
  const { execFileSync } = require('child_process');
  execFileSync(file, args, { windowsHide: true, stdio: 'ignore' });
}

handleOperation('contract:create', async (_event, payload) => {
  const dirs = ensureAppDirs();
  assertCustomerCodeAvailable(payload.customerName, payload.customerCode);
  const templatePath = getContractTemplatePath(payload.invoiceType);
  if (!fs.existsSync(templatePath)) {
    throw Object.assign(new Error('未找到合同模板，请确认 templates 目录下的合同模板存在。'), { code: 'TEMPLATE_MISSING' });
  }

  const outputPath = buildUniqueOutputPath(dirs.contractOutputDir, buildContractFileName(payload), '.xlsx');

  await createContractFromTemplate({
    templatePath,
    outputPath,
    payload
  });


  addRecentFile({
    type: '合同',
    customerName: payload.customerName,
    filePath: outputPath
  });
  rememberCustomerCode(payload.customerName, payload.customerCode);
  return outputPath;
});

handleOperation('quote:create', async (_event, payload) => {
  const dirs = ensureAppDirs();
  const isEnglishQuote = payload.language === 'en';
  const templatePath = getQuoteTemplatePath(isEnglishQuote);
  if (!fs.existsSync(templatePath)) {
    throw Object.assign(new Error(`未找到报价单模板，请确认 templates/${path.basename(templatePath)} 存在。`), { code: 'TEMPLATE_MISSING' });
  }

  const outputPath = buildUniqueOutputPath(
    dirs.quoteOutputDir,
    `${formatFileDate(new Date())}-${isEnglishQuote ? 'Quotation' : '报价单'}`,
    '.xlsx'
  );

  await createQuoteFromTemplate({
    templatePath,
    outputPath,
    payload: {
      ...payload,
      baseDir: dirs.baseDir
    }
  });


  addRecentFile({
    type: isEnglishQuote ? '英文报价单' : '报价单',
    customerName: payload.customerName,
    itemSummary: buildRecentItemSummary(payload.items),
    filePath: outputPath
  });
  return outputPath;
});

function getQuoteTemplatePath(isEnglishQuote) {
  const fileName = isEnglishQuote ? 'quote-template （English）.xlsx' : 'quote-template.xlsx';
  return path.join(__dirname, 'templates', fileName);
}

async function createContractFromTemplate(options) {
  const { createContract } = require('./src/main/contractExporter');
  return createContract(options);
}

async function createQuoteFromTemplate(options) {
  const { createQuote } = require('./src/main/quoteExporter');
  return createQuote(options);
}

ipcMain.on('context-menu:input', () => {
  const template = [
    { role: 'undo', label: '撤销' },
    { role: 'redo', label: '重做' },
    { type: 'separator' },
    { role: 'cut', label: '剪切' },
    { role: 'copy', label: '复制' },
    { role: 'paste', label: '粘贴' },
    { role: 'selectAll', label: '全选' }
  ];
  Menu.buildFromTemplate(template).popup({ window: mainWindow });
});

function buildContractFileName(payload) {
  const date = parseDate(payload.contractDate) || new Date();
  const company = sanitizeFileName(payload.customerName || '合同');
  return `${formatFileDate(date)}-${company}（${invoiceTypeText(payload.invoiceType)}）`;
}

function getContractTemplatePath(invoiceType) {
  const fileName = contractTemplateOption(invoiceType).fileName;
  return path.join(__dirname, 'templates', fileName);
}

function invoiceTypeText(invoiceType) {
  return contractTemplateOption(invoiceType).label;
}

function contractTemplateOption(invoiceType) {
  return CONTRACT_TEMPLATE_OPTIONS[invoiceType] || CONTRACT_TEMPLATE_OPTIONS.special_food_machinery;
}

function parseDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatFileDate(date) {
  const year = String(date.getFullYear()).slice(-2);
  return `${year}.${date.getMonth() + 1}.${date.getDate()}`;
}

function buildUniqueOutputPath(dir, baseName, ext) {
  const cleanBaseName = sanitizeFileName(baseName);
  let candidate = path.join(dir, `${cleanBaseName}${ext}`);
  let index = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${cleanBaseName}（${index}）${ext}`);
    index += 1;
  }
  return candidate;
}

function sanitizeFileName(value) {
  return String(value)
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || '未命名';
}
