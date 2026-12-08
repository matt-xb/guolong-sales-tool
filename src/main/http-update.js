const { verify } = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createWriteStream } = require('node:fs');
const { validateManifest } = require('./sync-manifest');

function openHttpUpdate(address, publicKey) {
  const base = new URL(address.endsWith('/') ? address : address + '/');
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || !publicKey) {
    throw new Error('更新服务地址或签名公钥无效。');
  }
  async function get(relative) {
    const response = await fetch(new URL(relative, base), { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error(`更新服务返回 HTTP ${response.status}。`);
    return response;
  }
  return {
    async readRelease() {
      const response = await get('manifest');
      const signature = response.headers.get('x-update-signature');
      const bytes = Buffer.from(await response.arrayBuffer());
      if (!signature || !verify(null, bytes, publicKey, Buffer.from(signature, 'base64'))) throw new Error('更新清单签名验证失败。');
      const release = JSON.parse(bytes.toString('utf8'));
      if (!/^\d+\.\d+\.\d+$/.test(release.version)) throw new Error('更新版本格式无效。');
      validateManifest(release.manifest);
      return release;
    },
    async copyFile(entry, destination) {
      const relative = entry.path.split('/').map(encodeURIComponent).join('/');
      const response = await get(`files/${entry.sha256}/${relative}`);
      if (Number(response.headers.get('content-length')) !== entry.size) throw new Error('下载文件大小与签名清单不符。');
      await pipeline(Readable.fromWeb(response.body), createWriteStream(destination, { flags: 'wx' }));
    }
  };
}

module.exports = { openHttpUpdate };
