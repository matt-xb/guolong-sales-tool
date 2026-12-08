const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { generateKeyPairSync, sign } = require('node:crypto');
const { openHttpUpdate } = require('../src/main/http-update');
const { buildManifest } = require('../src/main/sync-manifest');
const { prepareProgramUpdate } = require('../src/main/program-update');

async function run() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sales-http-test-'));
  const build = path.join(root, 'build');
  const client = path.join(root, 'client');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  let badSignature = false;
  let badFile = false;
  const server = createServer(async (req, res) => {
    if (req.url === '/manifest') {
      res.setHeader('x-update-signature', sign(null, badSignature ? Buffer.from('wrong') : body, privateKey).toString('base64'));
      return res.end(body);
    }
    const relative = req.url.split('/').slice(3).map(decodeURIComponent).join('/');
    const bytes = await fs.readFile(path.join(build, relative));
    res.setHeader('content-length', bytes.length);
    if (badFile) bytes[0] ^= 1;
    res.end(bytes);
  });
  let body;
  try {
    await fs.mkdir(path.join(build, 'resources/app'), { recursive: true });
    await fs.mkdir(path.join(client, 'outputs'), { recursive: true });
    const version = '2.24.11';
    await fs.writeFile(path.join(build, 'release-version.json'), JSON.stringify({ version }));
    await fs.writeFile(path.join(build, 'resources/app/package.json'), JSON.stringify({ version }));
    await fs.writeFile(path.join(build, '工具.exe'), 'new program');
    await fs.writeFile(path.join(client, 'outputs/order.xlsx'), 'order');
    await fs.writeFile(path.join(client, 'sales.sqlite'), 'my database');
    body = Buffer.from(JSON.stringify({ version, manifest: await buildManifest(build) }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const remote = openHttpUpdate(`http://127.0.0.1:${server.address().port}`, publicKey);
    const prepare = expected => prepareProgramUpdate(remote, client, path.join(client, '工具.exe'), 0, () => {}, expected);
    assert.equal((await remote.readRelease()).version, version);
    await assert.rejects(prepare('2.24.12'), /版本已变化/);
    badSignature = true;
    await assert.rejects(prepare(version), /签名验证失败/);
    badSignature = false;
    badFile = true;
    await assert.rejects(prepare(version), /文件内容与清单不一致/);
    badFile = false;
    const result = await prepare(version);
    const job = JSON.parse(await fs.readFile(path.join(result.jobDir, 'job.json'), 'utf8'));
    assert.deepEqual(job.deletes, []);
    assert.equal(await fs.readFile(path.join(job.stage, '工具.exe'), 'utf8'), 'new program');
    assert.equal(await fs.readFile(path.join(client, 'sales.sqlite'), 'utf8'), 'my database');
    assert.equal(await fs.readFile(path.join(client, 'outputs/order.xlsx'), 'utf8'), 'order');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true });
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
