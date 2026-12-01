import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

// Prevent Electron's Node runtime from treating `.asar` files as virtual directories.
process.noAsar = true;

export const ENV_VAR = 'AGY_CLOUD_CODE_ENDPOINT';
export const ASAR_TARGET = 'dist/lsDefaults.js';
export const UIPATCH_TARGET = 'dist/languageServer.js';
export const UIPATCH_ENV_VAR = 'AGY_UI_BUNDLE';
export const DEFAULT_INSTALL_DIR = '/opt/Antigravity';
export const DEFAULT_HOOK_SCRIPT_PATH = '/usr/local/lib/antigravity-bridge/bin/antigravity-bridge.mjs';

const align4 = (n) => (n + 3) & ~3;

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export class PatchError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.name = 'PatchError';
    this.exitCode = exitCode;
  }
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) return count;
    count += 1;
    pos = idx + needle.length;
  }
}

export function verifyJsSyntax(code, filename = ASAR_TARGET) {
  try {
    new vm.Script(code, { filename });
  } catch (exc) {
    throw new PatchError(`V8 syntax check failed for ${filename}: ${exc.message}`, 3);
  }
}

// ---------------------------------------------------------------------------
// 1. Dependency-free ASAR Reader & Append-Only Repacker
// ---------------------------------------------------------------------------

export function readAsar(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16 || buf.readUInt32LE(0) !== 4) {
    throw new PatchError('invalid ASAR archive header', 3);
  }
  const jsonLen = buf.readUInt32LE(12);
  const dataOffset = 8 + buf.readUInt32LE(4);
  if (16 + jsonLen > dataOffset || dataOffset > buf.length) {
    throw new PatchError('corrupt ASAR header bounds', 3);
  }
  const innerSizes = [buf.readUInt32LE(4) + 8, buf.readUInt32LE(8) + 12];
  if (innerSizes.some((n) => n !== dataOffset)) {
    throw new PatchError('corrupt ASAR Pickle header: inconsistent size fields', 3);
  }
  let header;
  try {
    header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'));
  } catch (exc) {
    throw new PatchError(`corrupt ASAR JSON header: ${exc.message}`, 3);
  }
  return { buf, header, dataOffset, jsonLen };
}

export function isLinkNode(node) {
  return typeof node?.link === 'string';
}

export function nodeAt(header, relPath) {
  let node = header;
  for (const part of relPath.split('/')) {
    node = node?.files?.[part];
    if (!node) return null;
  }
  return node;
}

function assertSafeEntryRange(node, label) {
  const offset = Number(node.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new PatchError(`invalid ASAR entry offset for ${label}: ${JSON.stringify(node.offset)}`, 3);
  }
  if (!Number.isSafeInteger(node.size) || node.size < 0) {
    throw new PatchError(`invalid ASAR entry size for ${label}: ${JSON.stringify(node.size)}`, 3);
  }
  return { offset, size: node.size };
}

export function readEntry(asar, relPath) {
  const node = nodeAt(asar.header, relPath);
  if (!node) throw new PatchError(`ASAR entry not found: ${relPath}`, 3);
  if (node.files) throw new PatchError(`ASAR entry is a directory: ${relPath}`, 3);
  if (isLinkNode(node)) throw new PatchError(`ASAR entry is a link: ${relPath}`, 3);
  if (node.unpacked) throw new PatchError(`ASAR entry is unpacked: ${relPath}`, 3);
  const { offset, size } = assertSafeEntryRange(node, relPath);
  const start = asar.dataOffset + offset;
  const end = start + size;
  if (end > asar.buf.length) throw new PatchError(`ASAR entry out of bounds: ${relPath}`, 3);
  return asar.buf.subarray(start, end);
}

export function asarEntryText(asar, relPath) {
  return readEntry(asar, relPath).toString('utf8');
}

export function computeIntegrity(data, blockSize = 4194304) {
  const blocks = [];
  if (data.length === 0) {
    blocks.push(sha256(data));
  } else {
    for (let i = 0; i < data.length; i += blockSize) {
      blocks.push(sha256(data.subarray(i, i + blockSize)));
    }
  }
  return {
    algorithm: 'SHA256',
    hash: sha256(data),
    blockSize,
    blocks,
  };
}

export function verifyEntryIntegrity(asar, relPath) {
  const node = nodeAt(asar.header, relPath);
  if (!node) throw new PatchError(`ASAR entry not found: ${relPath}`, 3);
  const data = readEntry(asar, relPath);
  if (!node.integrity) return { checked: false, ok: true };
  const expected = computeIntegrity(data, node.integrity.blockSize || 4194304);
  if (node.integrity.hash !== expected.hash) {
    throw new PatchError(`ASAR integrity hash mismatch for ${relPath}`, 3);
  }
  if (
    Array.isArray(node.integrity.blocks) &&
    JSON.stringify(node.integrity.blocks) !== JSON.stringify(expected.blocks)
  ) {
    throw new PatchError(`ASAR integrity block hash mismatch for ${relPath}`, 3);
  }
  return { checked: true, ok: true, hash: expected.hash };
}

function walkAsarFiles(node, parts, out) {
  if (node.files) {
    for (const [name, child] of Object.entries(node.files)) {
      walkAsarFiles(child, [...parts, name], out);
    }
    return;
  }
  out.push({ node, key: parts.join('/') });
}

/**
 * Append-only lossless ASAR repacker:
 * - Empty replacements returns the original buffer untouched (byte-identical).
 * - Untouched entries retain their exact original offsets and deduplicated layout.
 * - Unpacked and link entries are never modified.
 * - Replaced entries are appended after `dataEnd` with recomputed 4 MiB SHA-256
 *   block integrity metadata.
 */
export function repack(asar, replacements = new Map()) {
  if (replacements.size === 0) return asar.buf;

  const headerClone = structuredClone(asar.header);
  const entries = [];
  walkAsarFiles(headerClone, [], entries);

  let dataEnd = 0;
  for (const { node, key } of entries) {
    if (node.unpacked || isLinkNode(node)) continue;
    const { offset, size } = assertSafeEntryRange(node, key);
    dataEnd = Math.max(dataEnd, offset + size);
  }

  const appended = [];
  let appendAt = dataEnd;

  for (const { node, key } of entries) {
    if (node.unpacked || isLinkNode(node)) continue;
    if (!replacements.has(key)) continue;

    const data = Buffer.from(replacements.get(key));
    node.offset = String(appendAt);
    node.size = data.length;
    appendAt += data.length;
    appended.push(data);

    if (node.integrity) {
      node.integrity = computeIntegrity(data, node.integrity.blockSize || 4194304);
    }
  }

  const json = Buffer.from(JSON.stringify(headerClone), 'utf8');
  const jsonLen = json.length;
  const dataOffset = align4(16 + jsonLen);

  const head = Buffer.alloc(dataOffset);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(dataOffset - 8, 4);
  head.writeUInt32LE(dataOffset - 12, 8);
  head.writeUInt32LE(jsonLen, 12);
  json.copy(head, 16);

  const origData = asar.buf.subarray(asar.dataOffset, asar.dataOffset + dataEnd);
  return Buffer.concat([head, origData, ...appended], dataOffset + appendAt);
}

export function buildAnchor(eol = '\n') {
  return `        '--cloud_code_endpoint',${eol}        exports.LS_CLOUD_CODE_ENDPOINT,`;
}

export function buildHookSnippet(envVar = ENV_VAR, eol = '\n') {
  return (
    `        '--cloud_code_endpoint',${eol}` +
    `        (process.env.${envVar} && process.env.${envVar}.trim()) || exports.LS_CLOUD_CODE_ENDPOINT,`
  );
}

export function patchLsDefaultsSource(src, envVar = ENV_VAR) {
  if (src.includes(envVar)) {
    verifyJsSyntax(src, ASAR_TARGET);
    return { src, changed: false };
  }
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const anchor = buildAnchor(eol);
  const occurrences = countOccurrences(src, anchor);
  if (occurrences !== 1) {
    throw new PatchError(
      `ASAR hook anchor mismatch in ${ASAR_TARGET}: expected 1 occurrence, found ${occurrences}`,
      3
    );
  }
  const next = src.replace(anchor, buildHookSnippet(envVar, eol));
  verifyJsSyntax(next, ASAR_TARGET);
  return { src: next, changed: true };
}

export function patchAsarBuffer(buf, envVar = ENV_VAR) {
  const asar = readAsar(buf);
  const src = asarEntryText(asar, ASAR_TARGET);
  const { src: next, changed } = patchLsDefaultsSource(src, envVar);
  if (!changed) {
    return { buf, changed: false };
  }
  const out = repack(asar, new Map([[ASAR_TARGET, Buffer.from(next, 'utf8')]]));
  return { buf: out, changed: true };
}

/**
 * Byte-exact pairing: backup is valid & unhooked, and either equals `currentBuf`
 * or reproducing our patch on `backupBuf` yields `currentBuf` byte-for-byte.
 */
export function pairsWithExact(backupBuf, currentBuf, envVar = ENV_VAR) {
  try {
    const bakAsar = readAsar(backupBuf);
    if (asarEntryText(bakAsar, ASAR_TARGET).includes(envVar)) return false;
    const curDigest = sha256(currentBuf);
    if (sha256(backupBuf) === curDigest) return true;
    const { buf: repatched } = patchAsarBuffer(backupBuf, envVar);
    return sha256(repatched) === curDigest;
  } catch {
    return false;
  }
}

/**
 * Entry-level pairing: allows downstream hooks (e.g. `99-antigravity-uipatch.hook`)
 * to have append-only modified unrelated ASAR entries such as `dist/languageServer.js`
 * while confirming our `dist/lsDefaults.js` hook matches the backup's patched form.
 */
export function pairsWithEntryLevel(backupBuf, currentBuf, envVar = ENV_VAR) {
  try {
    const bakAsar = readAsar(backupBuf);
    const bakSrc = asarEntryText(bakAsar, ASAR_TARGET);
    if (bakSrc.includes(envVar)) return false;
    const curAsar = readAsar(currentBuf);
    const curSrc = asarEntryText(curAsar, ASAR_TARGET);
    if (curSrc === bakSrc) return true;
    const { src: expectedPatched } = patchLsDefaultsSource(bakSrc, envVar);
    return curSrc === expectedPatched;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 2. Symlink-Safe Atomic File Operations & Root Chain Audit
// ---------------------------------------------------------------------------

export function resolveWriteRoot(dirPath) {
  const abs = path.resolve(dirPath);
  let existing = abs;
  const missing = [];
  for (;;) {
    let st = null;
    try {
      st = fs.lstatSync(existing);
    } catch (exc) {
      if (exc.code === 'ENOTDIR') {
        throw new PatchError(
          `cannot use ${existing} as a write root: a parent path component is not a directory`,
          3
        );
      }
      if (exc.code !== 'ENOENT') throw exc;
      const parent = path.dirname(existing);
      if (parent === existing) break;
      missing.unshift(path.basename(existing));
      existing = parent;
      continue;
    }
    if (st.isSymbolicLink() || st.isDirectory()) break;
    throw new PatchError(`refusing to use non-directory as a write root: ${existing}`, 3);
  }
  let real;
  try {
    real = fs.realpathSync(existing);
  } catch {
    real = existing;
  }
  let root = real;
  for (const part of missing) root = path.join(root, part);
  return { root, existed: missing.length === 0 };
}

export function assertNoSymlinkBelowRoot(root, targetPath) {
  const rootAbs = path.resolve(root);
  const abs = path.resolve(targetPath);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw new PatchError(`refusing to write outside authorized root: ${abs}`, 3);
  }
  const rel = path.relative(rootAbs, abs);
  if (!rel) return;
  let cur = rootAbs;
  for (const part of rel.split(path.sep)) {
    if (!part) continue;
    cur = path.join(cur, part);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (exc) {
      if (exc.code === 'ENOENT') return;
      throw exc;
    }
    if (st.isSymbolicLink()) {
      throw new PatchError(`refusing to write through symbolic link: ${cur}`, 3);
    }
  }
}

const UNSUPPORTED_DIR_FSYNC_CODES = new Set(['EINVAL', 'EBADF', 'ENOTSUP', 'EOPNOTSUPP', 'EISDIR']);

function fsyncDir(dirPath) {
  let fd;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch (exc) {
    if (!UNSUPPORTED_DIR_FSYNC_CODES.has(exc?.code)) throw exc;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function atomicWriteFile(targetPath, content, { mode, dirMode } = {}) {
  let st = null;
  try {
    st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new PatchError(`refusing to overwrite symbolic link: ${targetPath}`, 3);
    }
    if (!st.isFile()) {
      throw new PatchError(`refusing to overwrite non-regular file: ${targetPath}`, 3);
    }
  } catch (exc) {
    if (exc instanceof PatchError) throw exc;
    if (exc.code !== 'ENOENT') throw exc;
  }

  const dir = path.dirname(targetPath);
  const { root: writeRoot } = resolveWriteRoot(dir);
  const finalPath = path.join(writeRoot, path.basename(targetPath));
  assertNoSymlinkBelowRoot(writeRoot, finalPath);
  fs.mkdirSync(writeRoot, { recursive: true, ...(dirMode !== undefined ? { mode: dirMode } : {}) });
  if (dirMode !== undefined) {
    try { fs.chmodSync(writeRoot, dirMode); } catch {}
  }

  const tmp = path.join(
    writeRoot,
    `.tmp-${path.basename(targetPath)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const fileMode = mode ?? (st ? st.mode & 0o7777 : 0o644);

  let fd;
  let renamed = false;
  try {
    fd = fs.openSync(tmp, 'wx', fileMode);
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmp, fileMode);
    if (st && currentUid() === 0) {
      try { fs.chownSync(tmp, st.uid, st.gid); } catch {}
    }
    fs.renameSync(tmp, finalPath);
    renamed = true;
    fsyncDir(writeRoot);
  } catch (exc) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    if (!renamed) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
    throw exc;
  }
}

/**
 * Audits that `targetPath` has NO symlinks anywhere in its lexical path and that
 * `targetPath` and every physical ancestor up to `/` are owned by `root:root`
 * (`uid === 0 && gid === 0`) and not writable by group or other (`(mode & 0o022) === 0`).
 */
export function auditRootOwnedChain(targetPath) {
  const abs = path.resolve(targetPath);
  let resolved;
  try {
    resolved = fs.realpathSync(abs);
  } catch (exc) {
    return { ok: false, offender: abs, uid: -1, gid: -1, mode: '???', reason: exc.message };
  }

  const parts = abs.split(path.sep).filter(Boolean);
  let walk = path.sep;
  for (const part of parts) {
    walk = path.join(walk, part);
    let st;
    try {
      st = fs.lstatSync(walk);
    } catch (exc) {
      return { ok: false, offender: walk, uid: -1, gid: -1, mode: '???', reason: exc.message };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        offender: walk,
        uid: st.uid,
        gid: st.gid,
        mode: (st.mode & 0o777).toString(8),
        reason: 'symbolic link',
      };
    }
  }

  let cur = resolved;
  for (;;) {
    const st = fs.statSync(cur);
    if (st.uid !== 0 || st.gid !== 0 || (st.mode & 0o022) !== 0) {
      return {
        ok: false,
        offender: cur,
        uid: st.uid,
        gid: st.gid,
        mode: (st.mode & 0o777).toString(8),
        reason: st.uid !== 0 || st.gid !== 0 ? 'not owned by root:root' : 'writable by group or other',
      };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { ok: true, resolved };
}

function auditTreeEntries(rootDir) {
  const stack = [rootDir];
  while (stack.length) {
    const cur = stack.pop();
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (exc) {
      return { ok: false, offender: cur, uid: -1, gid: -1, mode: '???', reason: exc.message };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        offender: cur,
        uid: st.uid,
        gid: st.gid,
        mode: (st.mode & 0o777).toString(8),
        reason: 'symbolic link',
      };
    }
    if (st.uid !== 0 || st.gid !== 0 || (st.mode & 0o022) !== 0) {
      return {
        ok: false,
        offender: cur,
        uid: st.uid,
        gid: st.gid,
        mode: (st.mode & 0o777).toString(8),
        reason: st.uid !== 0 || st.gid !== 0 ? 'not owned by root:root' : 'writable by group or other',
      };
    }
    if (st.isDirectory()) {
      for (const entry of fs.readdirSync(cur)) {
        stack.push(path.join(cur, entry));
      }
    }
  }
  return { ok: true };
}

/**
 * Audits the CLI entrypoint, its containing `bin/` directory, and its sibling
 * `src/` + `package.json` runtime tree so no imported module executed by a root
 * Pacman Hook can be missing, symlinked, or altered by a non-root user.
 */
export function auditHookInstallation(scriptPath) {
  const chainAudit = auditRootOwnedChain(scriptPath);
  if (!chainAudit.ok) return chainAudit;

  const scriptDir = path.dirname(chainAudit.resolved);
  const pkgRoot = path.basename(scriptDir) === 'bin' ? path.dirname(scriptDir) : scriptDir;

  const srcDir = path.join(pkgRoot, 'src');
  let srcStat;
  try {
    srcStat = fs.lstatSync(srcDir);
  } catch {
    return {
      ok: false,
      offender: srcDir,
      uid: -1,
      gid: -1,
      mode: '???',
      reason: 'required runtime directory src/ is missing',
    };
  }
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    return {
      ok: false,
      offender: srcDir,
      uid: srcStat.uid,
      gid: srcStat.gid,
      mode: (srcStat.mode & 0o777).toString(8),
      reason: srcStat.isSymbolicLink() ? 'symbolic link' : 'src/ is not a directory',
    };
  }

  const asarMod = path.join(srcDir, 'asar.mjs');
  try {
    const asarStat = fs.lstatSync(asarMod);
    if (!asarStat.isFile()) {
      return {
        ok: false,
        offender: asarMod,
        uid: asarStat.uid,
        gid: asarStat.gid,
        mode: (asarStat.mode & 0o777).toString(8),
        reason: 'src/asar.mjs is not a regular file',
      };
    }
  } catch {
    return {
      ok: false,
      offender: asarMod,
      uid: -1,
      gid: -1,
      mode: '???',
      reason: 'required runtime module src/asar.mjs is missing',
    };
  }

  const pkgJson = path.join(pkgRoot, 'package.json');
  let pkgStat;
  try {
    pkgStat = fs.lstatSync(pkgJson);
  } catch {
    return {
      ok: false,
      offender: pkgJson,
      uid: -1,
      gid: -1,
      mode: '???',
      reason: 'required package.json is missing',
    };
  }
  if (pkgStat.isSymbolicLink() || !pkgStat.isFile()) {
    return {
      ok: false,
      offender: pkgJson,
      uid: pkgStat.uid,
      gid: pkgStat.gid,
      mode: (pkgStat.mode & 0o777).toString(8),
      reason: pkgStat.isSymbolicLink() ? 'symbolic link' : 'package.json is not a regular file',
    };
  }

  const srcAudit = auditTreeEntries(srcDir);
  if (!srcAudit.ok) return srcAudit;
  const pkgAudit = auditTreeEntries(pkgJson);
  if (!pkgAudit.ok) return pkgAudit;

  return chainAudit;
}

// ---------------------------------------------------------------------------
// 3. User Resolution, Backup Management & High-Level Commands
// ---------------------------------------------------------------------------

function currentUid() {
  return process.geteuid?.() ?? process.getuid?.();
}

function defaultLookupPasswd(user) {
  return execFileSync('getent', ['passwd', '--', user], { encoding: 'utf8' }).trim();
}

export function resolveUserAccount(
  explicitUser,
  {
    uid = currentUid(),
    env = process.env,
    homedir,
    lookupPasswd = defaultLookupPasswd,
  } = {}
) {
  let targetUser = null;
  let sourceLabel = '--user';

  if (explicitUser !== undefined && explicitUser !== null) {
    const trimmed = String(explicitUser).trim();
    if (!trimmed) {
      throw new PatchError('--user must be a non-empty non-root username', 2);
    }
    targetUser = trimmed;
    sourceLabel = '--user';
  } else {
    const envTarget = typeof env?.AGY_TARGET_USER === 'string' ? env.AGY_TARGET_USER.trim() : '';
    if (envTarget) {
      targetUser = envTarget;
      sourceLabel = 'AGY_TARGET_USER';
    } else if (uid === 0) {
      const sudoUser = typeof env?.SUDO_USER === 'string' ? env.SUDO_USER.trim() : '';
      if (!sudoUser) {
        throw new PatchError(
          'running as root without a resolved non-root target user.\n' +
            'Pass --user <username> (or set AGY_TARGET_USER) so backups are written to your desktop account with proper ownership.',
          2
        );
      }
      targetUser = sudoUser;
      sourceLabel = 'SUDO_USER';
    } else {
      const envHome = typeof env?.HOME === 'string' ? env.HOME.trim() : '';
      return { user: null, uid: null, gid: null, home: homedir ?? (envHome || os.homedir()) };
    }
  }

  let entry;
  try {
    entry = String(lookupPasswd(targetUser) || '').trim();
  } catch {
    throw new PatchError(`unknown user "${targetUser}" from ${sourceLabel} (getent passwd failed)`, 2);
  }
  if (!entry || entry.includes('\n')) {
    throw new PatchError(`unknown user "${targetUser}" from ${sourceLabel} (getent passwd failed)`, 2);
  }
  const fields = entry.split(':');
  if (fields.length < 7) {
    throw new PatchError(`malformed passwd entry for "${targetUser}"`, 2);
  }
  const canonicalUser = fields[0];
  const resolvedUid = Number(fields[2]);
  const resolvedGid = Number(fields[3]);
  const home = fields[5];

  if (!Number.isSafeInteger(resolvedUid) || resolvedUid < 0 || !Number.isSafeInteger(resolvedGid) || resolvedGid < 0) {
    throw new PatchError(`could not parse uid/gid for "${targetUser}"`, 2);
  }
  if (resolvedUid === 0) {
    throw new PatchError(
      `${sourceLabel} "${targetUser}" resolves to root (uid 0); pass --user <username> (or set AGY_TARGET_USER) with a non-root desktop username`,
      2
    );
  }
  if (!home || !path.isAbsolute(home)) {
    throw new PatchError(`could not resolve absolute home directory for "${targetUser}"`, 2);
  }
  if (!fs.existsSync(home)) {
    throw new PatchError(`home directory for "${targetUser}" does not exist: ${home}`, 2);
  }
  return { user: canonicalUser, uid: resolvedUid, gid: resolvedGid, home };
}

export function makeAsarPaths(
  opts = {},
  { uid = currentUid(), env = process.env, homedir, lookupPasswd } = {}
) {
  const account = resolveUserAccount(opts.user, { uid, env, homedir, lookupPasswd });
  const installDir = path.resolve(opts.installDir || env?.AGY_INSTALL_DIR || DEFAULT_INSTALL_DIR);
  const backupDir = opts.backupDir
    ? path.resolve(opts.backupDir)
    : path.join(account.home, '.local', 'share', 'antigravity-bridge', 'backup');

  return {
    account,
    installDir,
    asar: path.join(installDir, 'resources', 'app.asar'),
    backupDir,
    backupAsar: path.join(backupDir, 'app.asar.orig'),
    backupMeta: path.join(backupDir, 'app.asar.orig.json'),
  };
}

function ensureWritableAsar(asarPath, uid = currentUid()) {
  try {
    fs.accessSync(asarPath, fs.constants.W_OK);
    fs.accessSync(path.dirname(asarPath), fs.constants.W_OK);
  } catch {
    throw new PatchError(
      `${asarPath} is not writable by uid ${uid}.\n` +
        'Re-run with sudo (and pass --user <your-username> when running under sudo).',
      1
    );
  }
}

export function findMissingAncestors(targetDir) {
  const missing = [];
  let cur = path.resolve(targetDir);
  for (;;) {
    try {
      fs.lstatSync(cur);
      break;
    } catch (exc) {
      if (exc.code !== 'ENOENT') throw exc;
      missing.unshift(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return missing;
}

export function collectOwnershipTargets(paths, createdDirs = []) {
  const homeAbs = paths.account?.home ? path.resolve(paths.account.home) : null;
  const insideHome = (p) => Boolean(homeAbs && path.resolve(p).startsWith(homeAbs + path.sep));
  const parentTargets = [];
  const seen = new Set();

  for (const dir of createdDirs) {
    const abs = path.resolve(dir);
    if (abs !== path.resolve(paths.backupDir) && insideHome(abs) && !seen.has(abs)) {
      seen.add(abs);
      parentTargets.push(abs);
    }
  }

  // Also reclaim the immediate `~/.local/share/antigravity-bridge` parent if it sits inside
  // the user's home and was left owned by root:root (e.g. from an earlier root-run creation).
  const dataParent = path.resolve(path.dirname(paths.backupDir));
  if (
    path.basename(dataParent) === 'antigravity-bridge' &&
    insideHome(dataParent) &&
    !seen.has(dataParent) &&
    fs.existsSync(dataParent)
  ) {
    try {
      const st = fs.lstatSync(dataParent);
      if (!st.isSymbolicLink() && st.isDirectory() && st.uid === 0) {
        seen.add(dataParent);
        parentTargets.push(dataParent);
      }
    } catch {}
  }

  return {
    parentTargets,
    recursiveTarget: fs.existsSync(paths.backupDir) ? path.resolve(paths.backupDir) : null,
  };
}

function hasProvenBridgeBackup(paths, currentAsarBuf = null, isHooked = false) {
  let bakBuf;
  try {
    const bakStat = fs.lstatSync(paths.backupAsar);
    if (bakStat.isSymbolicLink() || !bakStat.isFile()) return false;
    bakBuf = fs.readFileSync(paths.backupAsar);
  } catch {
    return false;
  }
  try {
    const metaStat = fs.lstatSync(paths.backupMeta);
    if (!metaStat.isSymbolicLink() && metaStat.isFile()) {
      const meta = JSON.parse(fs.readFileSync(paths.backupMeta, 'utf8'));
      if (meta?.targetEntry === ASAR_TARGET && meta.sha256 === sha256(bakBuf) && meta.bytes === bakBuf.length) {
        return true;
      }
    }
  } catch {}
  return Boolean(currentAsarBuf && isHooked && pairsWithEntryLevel(bakBuf, currentAsarBuf));
}

function assertSafeBackupLocation(paths, currentAsarBuf = null, isHooked = false) {
  const backupAbs = path.resolve(paths.backupDir);
  const homeAbs = paths.account?.home ? path.resolve(paths.account.home) : null;
  if (homeAbs && backupAbs.startsWith(homeAbs + path.sep)) {
    const realHome = fs.realpathSync(homeAbs);
    assertNoSymlinkBelowRoot(realHome, path.join(realHome, path.relative(homeAbs, backupAbs)));
  }
  let st = null;
  try {
    st = fs.lstatSync(backupAbs);
  } catch (exc) {
    if (exc.code !== 'ENOENT') throw exc;
  }
  if (!st) return;
  if (st.isSymbolicLink()) throw new PatchError(`refusing to use symbolic link as backup directory: ${backupAbs}`, 3);
  if (!st.isDirectory()) throw new PatchError(`backup path is not a directory: ${backupAbs}`, 3);
  const entries = fs.readdirSync(backupAbs);
  if (entries.length === 0) return;
  const foreign = entries.find(
    (name) => name !== 'app.asar.orig' && name !== 'app.asar.orig.json' && !name.startsWith('app.asar.orig.unusable-')
  );
  if (foreign !== undefined) {
    throw new PatchError(
      `refusing to use non-dedicated directory ${backupAbs} as backup directory (contains unrelated entry "${foreign}"); pass a dedicated subdirectory via --backup-dir`,
      3
    );
  }
  if (!hasProvenBridgeBackup(paths, currentAsarBuf, isHooked)) {
    throw new PatchError(
      `refusing to modify existing directory ${backupAbs}: cannot verify antigravity-bridge backup ownership; pass a dedicated subdirectory via --backup-dir`,
      3
    );
  }
}

function ensurePrivateBackupDir(paths) {
  const backupAbs = path.resolve(paths.backupDir);
  const missing = findMissingAncestors(backupAbs);
  const dataParent = path.resolve(path.dirname(backupAbs));
  for (const dir of missing) {
    const isBridgePrivate =
      dir === backupAbs || (dir === dataParent && path.basename(dir) === 'antigravity-bridge');
    const mode = isBridgePrivate ? 0o700 : 0o755;
    fs.mkdirSync(dir, { mode });
    fs.chmodSync(dir, mode);
  }
  if (!missing.includes(backupAbs)) {
    fs.chmodSync(backupAbs, 0o700);
  }
  return missing;
}

export function reclaimBackupOwnership(
  paths,
  createdDirs = [],
  { uid = currentUid(), chownSync = fs.lchownSync || fs.chownSync } = {}
) {
  if (uid !== 0 || !paths.account?.user) return null;
  const { parentTargets, recursiveTarget } = collectOwnershipTargets(paths, createdDirs);
  if (!parentTargets.length && !recursiveTarget) return null;
  let updated = false;
  try {
    for (const dir of parentTargets) {
      if (!fs.lstatSync(dir).isSymbolicLink()) {
        chownSync(dir, paths.account.uid, paths.account.gid);
        updated = true;
      }
    }
    if (recursiveTarget) {
      const dirStat = fs.lstatSync(recursiveTarget);
      const owned = createdDirs.some((d) => path.resolve(d) === recursiveTarget) || hasProvenBridgeBackup(paths);
      if (!dirStat.isSymbolicLink() && dirStat.isDirectory() && owned) {
        chownSync(recursiveTarget, paths.account.uid, paths.account.gid);
        updated = true;
        for (const entryPath of [paths.backupAsar, paths.backupMeta]) {
          if (!fs.existsSync(entryPath)) continue;
          const st = fs.lstatSync(entryPath);
          if (!st.isSymbolicLink() && st.isFile()) chownSync(entryPath, paths.account.uid, paths.account.gid);
        }
      }
    }
  } catch (exc) {
    throw new PatchError(`failed to update backup ownership for ${paths.account.user}: ${exc.message}`, 1);
  }
  return updated ? paths.account.user : null;
}

function quarantineBackup(paths, reason, stderr = process.stderr) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const parked = path.join(paths.backupDir, `app.asar.orig.unusable-${stamp}`);
  try {
    fs.renameSync(paths.backupAsar, parked);
  } catch (exc) {
    throw new PatchError(
      `existing backup at ${paths.backupAsar} is ${reason} and could not be moved aside (${exc.message}).`,
      3
    );
  }
  try {
    if (fs.existsSync(paths.backupMeta)) {
      fs.renameSync(paths.backupMeta, `${parked}.json`);
    }
  } catch {}
  stderr.write(
    `warning: existing backup was ${reason}; moved aside to ${parked} and a fresh backup will be recorded.\n`
  );
  return parked;
}

export function ensurePairedBackup(paths, currentAsarBuf, isHooked, { stderr = process.stderr } = {}) {
  assertSafeBackupLocation(paths, currentAsarBuf, isHooked);
  const currentDigest = sha256(currentAsarBuf);

  if (fs.existsSync(paths.backupAsar)) {
    const bakBuf = fs.readFileSync(paths.backupAsar);
    const existingDigest = sha256(bakBuf);

    if (!isHooked && existingDigest === currentDigest) {
      return { path: paths.backupAsar, refreshed: false, createdDirs: [] };
    }

    let backupProblem = null;
    try {
      const parsed = readAsar(bakBuf);
      if (asarEntryText(parsed, ASAR_TARGET).includes(ENV_VAR)) {
        backupProblem = 'backup archive itself contains the hook';
      }
    } catch (exc) {
      backupProblem = `unusable archive (${exc.message})`;
    }

    if (backupProblem) {
      if (isHooked) {
        throw new PatchError(
          `existing backup at ${paths.backupAsar} is ${backupProblem}, and app.asar is currently patched.\n` +
            'Reinstall the antigravity package and re-run patch to record a trustworthy pristine backup.',
          3
        );
      }
      quarantineBackup(paths, backupProblem, stderr);
    } else if (isHooked) {
      if (!pairsWithEntryLevel(bakBuf, currentAsarBuf)) {
        throw new PatchError(
          `existing backup at ${paths.backupAsar} no longer pairs with dist/lsDefaults.js in installed app.asar.\n` +
            'Reinstall the antigravity package and re-run patch to record a fresh backup.',
          3
        );
      }
      return { path: paths.backupAsar, refreshed: false, createdDirs: [] };
    }
  } else if (isHooked) {
    throw new PatchError(
      `app.asar already contains ${ENV_VAR}, but no paired backup exists at ${paths.backupAsar}.\n` +
        'Reinstall the antigravity package so a clean pristine backup can be recorded.',
      3
    );
  }

  const createdDirs = ensurePrivateBackupDir(paths);
  atomicWriteFile(paths.backupAsar, currentAsarBuf, { mode: 0o600, dirMode: 0o700 });
  const meta = {
    source: paths.asar,
    targetEntry: ASAR_TARGET,
    sha256: currentDigest,
    bytes: currentAsarBuf.length,
    backedUpAt: new Date().toISOString(),
  };
  atomicWriteFile(paths.backupMeta, JSON.stringify(meta, null, 2) + '\n', { mode: 0o600, dirMode: 0o700 });
  return { path: paths.backupAsar, refreshed: true, createdDirs };
}

export function runSelfTest(
  opts = {},
  { out = console.log, uid, env, homedir, lookupPasswd } = {}
) {
  const paths = makeAsarPaths(opts, { uid, env, homedir, lookupPasswd });
  out(`asar      : ${paths.asar}`);
  const asarBuf = fs.readFileSync(paths.asar);
  const asar = readAsar(asarBuf);

  const rtBuf = repack(asar, new Map());
  if (sha256(asarBuf) !== sha256(rtBuf)) {
    throw new PatchError('ASAR zero-replacement round-trip digest mismatch', 3);
  }
  verifyEntryIntegrity(asar, ASAR_TARGET);

  const src = asarEntryText(asar, ASAR_TARGET);
  const alreadyHooked = src.includes(ENV_VAR);
  if (alreadyHooked) {
    verifyJsSyntax(src, ASAR_TARGET);
  } else {
    const { buf: patchedBuf, changed } = patchAsarBuffer(asarBuf, ENV_VAR);
    if (!changed) throw new PatchError('Expected patchAsarBuffer to modify pristine archive', 3);
    const patchedAsar = readAsar(patchedBuf);
    verifyEntryIntegrity(patchedAsar, ASAR_TARGET);
    const patchedSrc = asarEntryText(patchedAsar, ASAR_TARGET);
    verifyJsSyntax(patchedSrc, ASAR_TARGET);
    if (!patchedSrc.includes(ENV_VAR)) {
      throw new PatchError(`Patched ${ASAR_TARGET} missing ${ENV_VAR}`, 3);
    }
  }

  out(`roundtrip : SHA256 identical (${asarBuf.length.toLocaleString()} bytes)`);
  out(`target    : ${ASAR_TARGET} (${alreadyHooked ? 'HOOKED' : 'PRISTINE'}, V8 vm.Script OK)`);
  out('self-test passed (read-only, 0 files modified)');
  return 0;
}

export function runPatchOrSync(
  opts = {},
  { mode = 'patch', out = console.log, stderr = process.stderr, uid, env, homedir, lookupPasswd, chownSync } = {}
) {
  const paths = makeAsarPaths(opts, { uid, env, homedir, lookupPasswd });
  const asarBuf = fs.readFileSync(paths.asar);
  const asarStat = fs.statSync(paths.asar);
  const asar = readAsar(asarBuf);
  const src = asarEntryText(asar, ASAR_TARGET);
  const isHooked = src.includes(ENV_VAR);

  // Validate syntax, patchability & backup location in memory before touching disk.
  const { buf: nextAsar, changed } = patchAsarBuffer(asarBuf, ENV_VAR);
  const patchedParsed = readAsar(nextAsar);
  verifyEntryIntegrity(patchedParsed, ASAR_TARGET);
  assertSafeBackupLocation(paths, asarBuf, isHooked);

  if (opts.dryRun) {
    if (fs.existsSync(paths.backupAsar)) {
      const bakBuf = fs.readFileSync(paths.backupAsar);
      let backupProblem = null;
      try {
        if (asarEntryText(readAsar(bakBuf), ASAR_TARGET).includes(ENV_VAR)) {
          backupProblem = 'backup archive itself contains the hook';
        }
      } catch (exc) {
        backupProblem = `unusable archive (${exc.message})`;
      }
      if (backupProblem && isHooked) {
        throw new PatchError(
          `dry-run: would fail - existing backup is ${backupProblem} and app.asar is patched`,
          3
        );
      }
      if (!backupProblem && isHooked && !pairsWithEntryLevel(bakBuf, asarBuf)) {
        throw new PatchError(
          'dry-run: would fail - backup does not pair with dist/lsDefaults.js in installed app.asar',
          3
        );
      }
    } else if (isHooked) {
      throw new PatchError(
        `dry-run: would fail - app.asar already hooked but backup missing at ${paths.backupAsar}`,
        3
      );
    }

    if (!opts.quiet) {
      out(`dry-run (${mode}): ${paths.asar}`);
      out(`  target  : ${ASAR_TARGET} (${changed ? `would patch +${nextAsar.length - asarBuf.length} B` : 'already hooked'})`);
      out(`  backup  : ${paths.backupAsar} (0 files written)`);
    }
    return 0;
  }

  ensureWritableAsar(paths.asar, uid);
  const bak = ensurePairedBackup(paths, asarBuf, isHooked, { stderr });
  const owned = reclaimBackupOwnership(paths, bak.createdDirs, { uid, chownSync });

  if (changed) {
    const nowStat = fs.statSync(paths.asar);
    if (nowStat.ino !== asarStat.ino || nowStat.mtimeMs !== asarStat.mtimeMs) {
      throw new PatchError('app.asar changed on disk during operation (concurrent upgrade?); aborted', 3);
    }
    atomicWriteFile(paths.asar, nextAsar);
  }

  if (!opts.quiet) {
    out(`antigravity-bridge · ${mode}`);
    out(`  backup    : ${bak.path}${bak.refreshed ? ' (refreshed)' : ''}`);
    out(
      `  app.asar  : ${
        changed ? `hook added to ${ASAR_TARGET} (+${nextAsar.length - asarBuf.length} B)` : 'hook already present'
      }`
    );
    if (owned) out(`  ownership : assigned backup to ${owned}`);
    out(
      `Done. Launch Antigravity with ${ENV_VAR}="http://127.0.0.1:18425" while antigravity-bridge serve is running.`
    );
  }
  return 0;
}

export function runVerify(
  opts = {},
  { out = console.log, deferSummary = false, uid, env, homedir, lookupPasswd } = {}
) {
  const paths = makeAsarPaths(opts, { uid, env, homedir, lookupPasswd });
  const problems = [];

  let asarBuf = null;
  let hooked = false;
  let hasUipatch = false;

  try {
    asarBuf = fs.readFileSync(paths.asar);
    const asar = readAsar(asarBuf);
    verifyEntryIntegrity(asar, ASAR_TARGET);
    const src = asarEntryText(asar, ASAR_TARGET);
    verifyJsSyntax(src, ASAR_TARGET);
    hooked = src.includes(ENV_VAR);
    try {
      const lsSrc = asarEntryText(asar, UIPATCH_TARGET);
      hasUipatch = lsSrc.includes(UIPATCH_ENV_VAR);
    } catch {
      hasUipatch = false;
    }
    out(`asar      : ${paths.asar}`);
    out(`            sha256=${sha256(asarBuf)}`);
    out(`            entry : ${ASAR_TARGET} -> ${hooked ? 'PATCHED' : 'PRISTINE'} (integrity=OK, syntax=OK)`);
    if (hasUipatch) {
      out(`            layer : coexists with antigravity-uipatch (${UIPATCH_TARGET})`);
    }
    if (!hooked) {
      problems.push(`${ASAR_TARGET} does not contain ${ENV_VAR} (run 'patch' or 'sync')`);
    }
  } catch (exc) {
    out(`asar      : ERROR - ${exc.message}`);
    problems.push(`app.asar verification failed: ${exc.message}`);
  }

  if (fs.existsSync(paths.backupAsar) && asarBuf) {
    const bakBuf = fs.readFileSync(paths.backupAsar);
    let backupError = null;
    let exactPair = false;
    let entryPair = false;
    try {
      const bakAsar = readAsar(bakBuf);
      if (asarEntryText(bakAsar, ASAR_TARGET).includes(ENV_VAR)) {
        backupError = 'backup archive itself contains the hook';
      } else {
        exactPair = pairsWithExact(bakBuf, asarBuf);
        entryPair = exactPair || pairsWithEntryLevel(bakBuf, asarBuf);
      }
    } catch (exc) {
      backupError = `unreadable backup archive (${exc.message})`;
    }
    out(`backup    : ${paths.backupAsar}`);
    out(`            sha256=${sha256(bakBuf)}`);
    out(
      `            pairs : ${
        backupError
          ? `CORRUPT - ${backupError}`
          : exactPair
            ? 'yes (exact)'
            : entryPair
              ? 'yes (entry-level, layered with downstream patch)'
              : 'NO (mismatched build)'
      }`
    );
    if (backupError) problems.push(`backup ${backupError}`);
    else if (!entryPair) problems.push('backup does not pair with dist/lsDefaults.js in installed app.asar');
  } else {
    out(`backup    : ${paths.backupAsar} (MISSING)`);
    problems.push('paired backup missing (restore would be impossible)');
  }

  if (deferSummary) {
    return {
      code: problems.length === 0 && hooked ? 0 : 1,
      hooked,
      problems,
      account: paths.account,
    };
  }
  if (problems.length > 0) {
    out(`unhealthy : ${problems.length} problem(s)`);
    for (const p of problems) out(`  - ${p}`);
    return 1;
  }
  out('healthy   : OK');
  return hooked ? 0 : 1;
}

export function runRestore(
  opts = {},
  { out = console.log, uid, env, homedir, lookupPasswd, chownSync } = {}
) {
  const paths = makeAsarPaths(opts, { uid, env, homedir, lookupPasswd });
  if (!fs.existsSync(paths.backupAsar)) {
    throw new PatchError(`no backup found at ${paths.backupAsar}; cannot restore`, 1);
  }
  const bakBuf = fs.readFileSync(paths.backupAsar);
  if (asarEntryText(readAsar(bakBuf), ASAR_TARGET).includes(ENV_VAR)) {
    throw new PatchError('backup archive itself contains the hook; refusing to restore', 3);
  }

  const curBuf = fs.readFileSync(paths.asar);
  const curStat = fs.statSync(paths.asar);
  const identical = sha256(curBuf) === sha256(bakBuf);

  if (!identical) {
    const exact = pairsWithExact(bakBuf, curBuf);
    if (!exact && !opts.force) {
      let hasUipatch = false;
      try {
        hasUipatch = asarEntryText(readAsar(curBuf), UIPATCH_TARGET).includes(UIPATCH_ENV_VAR);
      } catch {}
      const layerHint = hasUipatch
        ? 'antigravity-uipatch is still layered on top of app.asar. Restore antigravity-uipatch first (reverse uninstall order), then re-run antigravity-bridge restore.'
        : 'backup does not match the currently installed app.asar byte-for-byte (different build or external edit).';
      throw new PatchError(`${layerHint}\nRefusing to overwrite. Pass --force only if you are certain.`, 3);
    }
  }

  if (opts.dryRun) {
    out(
      identical
        ? 'dry-run: app.asar is already identical to backup (nothing written)'
        : `dry-run: would restore ${paths.asar} from ${paths.backupAsar} (nothing written)`
    );
    return 0;
  }

  if (!identical) {
    ensureWritableAsar(paths.asar, uid);
    const nowStat = fs.statSync(paths.asar);
    if (nowStat.ino !== curStat.ino || nowStat.mtimeMs !== curStat.mtimeMs) {
      throw new PatchError('app.asar changed concurrently; aborted', 3);
    }
    atomicWriteFile(paths.asar, bakBuf);
    out(`restored  : ${paths.asar} (sha256=${sha256(bakBuf)})`);
  } else {
    out('asar      : already identical to backup');
  }

  reclaimBackupOwnership(paths, [], { uid, chownSync });
  return 0;
}

function assertSafeHookToken(value, label) {
  if (!value || /[\s\r\n\0]/.test(value)) {
    throw new PatchError(
      `${label} cannot contain whitespace or control characters (libalpm splits Exec= on whitespace): ${JSON.stringify(value)}`,
      2
    );
  }
}

export function buildPacmanHookText({
  scriptPath,
  canonicalUser,
  installDir = DEFAULT_INSTALL_DIR,
}) {
  assertSafeHookToken(scriptPath, '--script-path');
  assertSafeHookToken(canonicalUser, '--user');
  const resolvedInstallDir = path.resolve(installDir);
  assertSafeHookToken(resolvedInstallDir, '--install-dir');
  const targetRel = path.join(resolvedInstallDir, 'resources', 'app.asar').replace(/^\/+/, '');
  const extraInstallArg =
    resolvedInstallDir !== DEFAULT_INSTALL_DIR ? ` --install-dir ${resolvedInstallDir}` : '';

  return [
    '# Pacman PostTransaction hook for antigravity-bridge (Arch Linux / EndeavourOS / CachyOS).',
    '# Numbered 98 so it runs BEFORE 99-antigravity-uipatch.hook.',
    '# Generated by antigravity-bridge pacman-hook.',
    '',
    '[Trigger]',
    'Operation = Install',
    'Operation = Upgrade',
    'Type = Path',
    `Target = ${targetRel}`,
    '',
    '[Action]',
    'Description = Synchronizing antigravity-bridge (ASAR endpoint hook)...',
    'When = PostTransaction',
    `Exec = /usr/bin/node ${scriptPath} sync --user ${canonicalUser}${extraInstallArg} --quiet`,
    '',
  ].join('\n');
}

export function runPacmanHook(
  opts = {},
  {
    out = console.log,
    stdout = process.stdout,
    uid = currentUid(),
    env = process.env,
    currentUser,
    lookupPasswd,
  } = {}
) {
  let account = resolveUserAccount(opts.user, { uid, env, lookupPasswd });
  if (!account.user) {
    const fallbackUser = currentUser ?? os.userInfo().username;
    if (!fallbackUser) {
      throw new PatchError('pacman-hook requires a non-root desktop account via --user <username>', 2);
    }
    account = resolveUserAccount(fallbackUser, { uid, env, lookupPasswd });
  }
  const canonicalUser = account.user;

  const rawScript = opts.scriptPath || DEFAULT_HOOK_SCRIPT_PATH;
  if (rawScript.startsWith('~')) {
    throw new PatchError('--script-path must be an absolute path (~ is not expanded by libalpm)', 2);
  }
  const scriptPath = path.resolve(rawScript);
  const installDir = path.resolve(opts.installDir || env?.AGY_INSTALL_DIR || DEFAULT_INSTALL_DIR);
  const hookText = buildPacmanHookText({ scriptPath, canonicalUser, installDir });

  if (!opts.writePath) {
    stdout.write(hookText);
    return 0;
  }

  if (!fs.existsSync(scriptPath)) {
    throw new PatchError(
      `script does not exist at ${scriptPath}.\n` +
        'Install a root-owned copy of antigravity-bridge under /usr/local/lib/antigravity-bridge/ first.',
      2
    );
  }

  const audit = auditHookInstallation(scriptPath);
  if (!audit.ok) {
    throw new PatchError(
      `refusing to write root Pacman hook pointing to non-root-secured path:\n` +
        `  ${audit.offender} (uid=${audit.uid}, gid=${audit.gid}, mode=0${audit.mode})` +
        (audit.reason ? ` [${audit.reason}]` : '') +
        '\nInstall antigravity-bridge under a root:root 0755 directory such as /usr/local/lib/antigravity-bridge/.',
      2
    );
  }

  const target = path.resolve(opts.writePath);
  if (opts.dryRun) {
    out(`dry-run: would write Pacman hook to ${target} (root audit passed: ${audit.resolved ?? scriptPath})`);
    return 0;
  }

  atomicWriteFile(target, hookText, { mode: 0o644 });
  out(`Wrote Pacman hook to ${target}`);
  return 0;
}
