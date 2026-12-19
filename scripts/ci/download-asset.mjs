// Fetch pinned build tools with the system curl (Schannel on Windows). NSH's
// own downloader can reject a proxy CA that the OS already trusts.
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync,
  readFileSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const curlFailures = new Map([
  [5, 'proxy lookup failed'], [6, 'host lookup failed'], [7, 'connection failed'],
  [16, 'HTTP/2 connection failed'], [18, 'incomplete transfer'], [28, 'transfer timed out'],
  [35, 'TLS handshake failed'], [52, 'empty response'], [55, 'send failed'],
  [56, 'receive failed'], [92, 'HTTP/2 stream failed'],
]);

function httpError(status) {
  return Object.assign(new Error(`HTTP ${status}`), { retry: status === 408 || status === 429 || status >= 500 });
}

// fetch uses the Node process's startup settings, not the environment passed
// to curl. Don't silently go direct if that would bypass a configured proxy.
function canUseNodeProxy(env) {
  const proxy = env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY;
  if (!proxy) return true;
  return proxy === (process.env.https_proxy || process.env.HTTPS_PROXY)
    && process.allowedNodeEnvironmentFlags.has('--use-env-proxy')
    && (process.env.NODE_USE_ENV_PROXY === '1' || process.execArgv.includes('--use-env-proxy')
      || process.env.NODE_OPTIONS?.split(/\s+/).includes('--use-env-proxy'));
}

export async function transferAsset(url, dest, { env, signal, run = exec }) {
  const windows = env.SystemRoot || env.SYSTEMROOT;
  const systemCurl = process.platform === 'win32' && windows && path.join(windows, 'System32', 'curl.exe');
  const curl = systemCurl && existsSync(systemCurl) ? systemCurl : 'curl';
  const caFile = env.CURL_CA_BUNDLE || env.npm_config_cafile;
  const child = { ...env };
  const proxy = env.npm_config_https_proxy || env.npm_config_proxy || env.http_proxy || env.HTTP_PROXY;
  if (proxy && !env.https_proxy && !env.HTTPS_PROXY) child.HTTPS_PROXY = proxy;
  if (env.npm_config_noproxy && !env.no_proxy && !env.NO_PROXY) child.NO_PROXY = env.npm_config_noproxy;
  try {
    await run(curl, [
      '--disable', '--fail', '--silent', '--show-error', '--location', '--proto', '=https',
      '--connect-timeout', '15', '--speed-limit', '1024', '--speed-time', '30', '--max-time', '300',
      ...(caFile ? ['--cacert', caFile] : []),
      '--write-out', '%{http_code}', '--output', dest, url,
    ], { env: child, windowsHide: true, signal });
    return;
  } catch (error) {
    signal?.throwIfAborted();
    // Avoid printing a child command, proxy credentials or signed redirect URLs.
    if (error.code === 22) throw httpError(Number(error.stdout));
    if (error.code !== 'ENOENT' && error.code !== 60) {
      const reason = curlFailures.get(error.code);
      throw Object.assign(new Error(`curl ${error.code}: ${reason || 'download failed'}`), { retry: Boolean(reason) });
    }
    if (!canUseNodeProxy(child)) {
      if (error.code === 60 && env.NODE_EXTRA_CA_CERTS && !caFile) {
        return transferAsset(url, dest, { env: { ...env, CURL_CA_BUNDLE: env.NODE_EXTRA_CA_CERTS }, signal, run });
      }
      const reason = error.code === 60 ? 'curl could not verify the TLS certificate' : 'curl was not found';
      throw Object.assign(new Error(`${reason}. Node fetch cannot use the configured proxy`), { retry: false });
    }
    // Keep Node-only installations and NODE_EXTRA_CA_CERTS working.
    if (error.code === 60) console.warn('[download] curl could not verify the certificate. Trying Node TLS.');
  }

  const timeout = AbortSignal.timeout(300_000);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(url, { signal: abort });
  if (!response.ok) {
    await response.body?.cancel();
    throw httpError(response.status);
  }
  await pipeline(response.body, createWriteStream(dest), { signal: abort });
}

async function downloadWithRetry({ asset, url }, partial, {
  env = process.env, signal, download = transferAsset, attempts = 3, delayMs = 1500,
}) {
  console.log(`[download] ${url}`);
  for (let attempt = 1; ; attempt++) {
    const progress = setInterval(() => {
      try {
        const size = statSync(partial, { throwIfNoEntry: false })?.size || 0;
        console.log(`[download] ${asset} (${attempt}/${attempts}) ${(size / 1024 / 1024).toFixed(1)} MiB`);
      } catch {
        // curl may still hold an exclusive file handle on Windows.
      }
    }, 10_000);
    try {
      await download(url, partial, { env, signal });
      return;
    } catch (error) {
      signal?.throwIfAborted();
      const code = error.cause?.code || error.code;
      const reason = code ? `${error.message} (${code})` : error.message;
      const tls = /CERT|ISSUER|SELF_SIGNED/i.test(String(code));
      if (attempt >= attempts || error.retry === false || tls) {
        throw new Error(
          `Failed to download ${url}: ${reason}. Check HTTPS_PROXY and the trusted CA (CURL_CA_BUNDLE), ` +
          `or place ${asset} in OPENBITFUN_DOWNLOAD_DIR.`,
        );
      }
      rmSync(partial, { force: true });
      console.warn(`[download] ${asset} (${attempt}/${attempts}): ${reason}. Retrying in ${attempt * delayMs / 1000}s...`);
    } finally {
      clearInterval(progress);
    }
    await sleep(attempt * delayMs, undefined, { signal });
  }
}

function cachedAsset(file, sha256) {
  return existsSync(file) && createHash('sha256').update(readFileSync(file)).digest('hex') === sha256;
}

// Only publish a complete verified file. The directory is private to this
// install or a version-specific build cache shared by concurrent builds.
export async function downloadAsset(release, dir, options = {}) {
  const { asset, sha256 } = release;
  const { env = process.env, signal } = options;
  signal?.throwIfAborted();
  const dest = path.join(dir, asset);
  if (cachedAsset(dest, sha256)) return dest;
  mkdirSync(dir, { recursive: true });
  const stage = mkdtempSync(path.join(dir, '.download-'));
  const partial = path.join(stage, asset);
  const local = env.OPENBITFUN_DOWNLOAD_DIR && path.join(env.OPENBITFUN_DOWNLOAD_DIR, asset);
  try {
    if (local && existsSync(local)) {
      console.log(`[download] Using ${local}`);
      await copyFile(local, partial);
    } else {
      await downloadWithRetry(release, partial, options);
    }
    signal?.throwIfAborted();
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(partial, { signal })) hash.update(chunk);
    const actual = hash.digest('hex');
    if (actual !== sha256) {
      throw new Error(`Checksum mismatch for ${asset}: expected ${sha256}, got ${actual}`);
    }
    try {
      renameSync(partial, dest);
    } catch (error) {
      if (!cachedAsset(dest, sha256)) throw error;
    }
    return dest;
  } finally {
    rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

// The CLI bundle and Cargo path overrides have synchronous callers. Only a
// cold cache needs a child process to drive the same async downloader.
export function downloadAssetSync({ asset, sha256, url }, dir, env = process.env) {
  const dest = path.join(dir, asset);
  if (!cachedAsset(dest, sha256)) {
    try {
      execFileSync(process.execPath, [import.meta.filename, url, sha256, dir], {
        env, stdio: ['ignore', 'inherit', 'pipe'], windowsHide: true,
      });
    } catch (error) {
      throw new Error(error.stderr?.toString().trim() || error.message);
    }
  }
  return dest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const [url, sha256, dir] = process.argv.slice(2);
  const asset = path.basename(new URL(url).pathname);
  downloadAsset({ asset, sha256, url }, dir).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
