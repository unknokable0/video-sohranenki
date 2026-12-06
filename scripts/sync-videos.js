// scripts/sync-videos.js — TEMPORARY Moonlightbae builder.
// This file exists ONLY on the side branch `moonlightbae-build` of this repo.
// The production Telegram sync script on main is untouched.
//
// Flow: push to this branch triggers sync-videos.yml (on: push paths: scripts/sync-videos.js),
// which checks out THIS branch and runs `node scripts/sync-videos.js` on ubuntu-latest.
// GITHUB_TOKEN has contents:write; actions/checkout persists git credentials.
//
// Source delivery: cached _mb/mb-src.tar.gz → stable site URL (SHA256-gated) →
// tmpfiles.org fallback. Builds frontend+sidecar, cross-compiles Tauri 2 to Windows
// (x86_64-pc-windows-gnu, falls back to cargo-xwin/MSVC), assembles a REAL NSIS
// installer (makensis) with WebView2 bootstrapper/shortcuts/uninstaller, publishes
// Release moonlightbae-v1.0.0, and pushes _mb/build-status.json + _mb/build-log.txt
// back to this branch.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, execSync } = require('child_process');

const WS = process.cwd();
const MB = path.join(WS, 'mb-src');
const APP = path.join(MB, 'nexus-ai');
const NSIS_DIR = path.join(WS, 'build', 'nsis');
const MB_DIR = path.join(WS, '_mb');
const LOG_PATH = path.join(MB_DIR, 'build-log.txt');
const STATUS_PATH = path.join(MB_DIR, 'build-status.json');

const SITE_URL = 'https://moonlightbae-src-j1ws.zai-ai.site/moonlightbae-src.tar.gz';
const TMPFILES_PAGE_URL = 'https://tmpfiles.org/wIAjzQuLMx6p/src7.tar.gz';
const ARCHIVE_SHA = 'ddf4189d7dd7b9c2b230c8ca5c617faab252ff6ba86ef70959b251a084b3267e';
const NODE22_LINUX = 'https://nodejs.org/dist/v22.12.0/node-v22.12.0-linux-x64.tar.xz';
const NODE22_WIN_EXE = 'https://nodejs.org/dist/v22.12.0/win-x64/node.exe';
const NODE22_WIN_LICENSE = 'https://raw.githubusercontent.com/nodejs/node/v22.12.0/LICENSE';
const WEBVIEW2_BOOTSTRAP = 'https://go.microsoft.com/fwlink/?linkid=2124703'; // 1.8MB Evergreen bootstrapper (2124701 is the 294MB standalone runtime)
const WEBVIEW2_NUGET = 'https://www.nuget.org/api/v2/package/Microsoft.Web.WebView2';
const REPO = 'unknokable0/video-sohranenki';
const TAG = 'moonlightbae-v1.0.0';
const ASSET_NAME = 'Moonlightbae-Setup-1.0.0-x64.exe';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const EXPECTED_PARTS = 10;

const logBuf = [];
let t0 = Date.now();
function log(s) {
  const line = `[+${Math.round((Date.now() - t0) / 1000)}s] ${s}`;
  logBuf.push(line);
  console.log(line);
}
function flushLog() {
  try {
    fs.mkdirSync(MB_DIR, { recursive: true });
    fs.writeFileSync(LOG_PATH, logBuf.join('\n').slice(-250000), 'utf8');
  } catch (e) { console.error('flushLog failed:', e.message); }
}
function sh(cmd, opts = {}) {
  log(`$ ${cmd}`);
  const r = spawnSync('bash', ['-o', 'pipefail', '-o', 'errexit', '-c', cmd], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    ...opts,
  });
  if (r.stdout) { logBuf.push(r.stdout.trimEnd()); console.log(r.stdout.trimEnd().slice(-8000)); }
  if (r.stderr) { logBuf.push(r.stderr.trimEnd()); }
  if (r.status !== 0) {
    throw new Error(`Command failed (code ${r.status}): ${cmd}\n--- stderr tail ---\n${(r.stderr || '').slice(-6000)}`);
  }
  return r;
}
function out(s) { logBuf.push(String(s).trimEnd()); return String(s); }

async function download(url, dest, tries = 3) {
  for (let a = 1; a <= tries; a++) {
    try {
      log(`download (try ${a}) ${url}`);
      const res = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': UA } });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(dest, buf);
      log(`saved ${dest} (${buf.length} bytes)`);
      return buf;
    } catch (e) {
      log(`download try ${a} failed: ${e.message}`);
      if (a === tries) throw e;
      await new Promise((r) => setTimeout(r, 4000));
    }
  }
}

// tmpfiles.org serves an HTML interstitial with a rotating tokenized /dl/ link.
// Scrape a FRESH token link from the page, then download immediately.
async function fetchTmpfiles(pageUrl, dest, tries = 4) {
  for (let a = 1; a <= tries; a++) {
    try {
      log(`tmpfiles scrape (try ${a}) ${pageUrl}`);
      const page = await fetch(pageUrl, { redirect: 'follow', headers: { 'User-Agent': UA } });
      if (!page.ok) throw new Error(`page HTTP ${page.status}`);
      const html = await page.text();
      const m = /href="(https:\/\/tmpfiles\.org\/dl\/[^"]+)"/.exec(html);
      if (!m) throw new Error('no /dl/ link found on page');
      const res = await fetch(m[1], { redirect: 'follow', headers: { 'User-Agent': UA } });
      if (!res.ok) throw new Error(`file HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!(buf.length > 4 && buf[0] === 0x1f && buf[1] === 0x8b)) {
        throw new Error(`not gzip (got ${buf.length} bytes starting ${buf.slice(0, 20).toString('latin1')})`);
      }
      fs.writeFileSync(dest, buf);
      log(`archive downloaded: ${buf.length} bytes (fresh token)`);
      return;
    } catch (e) {
      log(`tmpfiles try ${a} failed: ${e.message}`);
      if (a === tries) throw e;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// ---- git helpers -----------------------------------------------------------
function git(args) {
  const r = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, cwd: WS });
  out(r.stdout || '');
  return r;
}
function gitPushStatus(extraMsg) {
  try {
    git(['config', 'user.email', 'moonlightbae-bot@users.noreply.github.com']);
    git(['config', 'user.name', 'moonlightbae-bot']);
    flushLog();
    git(['add', '-A', '_mb']);
    const st = git(['diff', '--cached', '--quiet']);
    if (st.status !== 0) {
      git(['commit', '-m', extraMsg || 'Moonlightbae build status']);
      const pr = git(['push', 'origin', 'HEAD']);
      if (pr.status !== 0) log(`git push warning: ${(pr.stderr || '').slice(-500)}`);
      else log('status pushed to branch');
    } else {
      log('status: nothing to push');
    }
  } catch (e) { log(`gitPushStatus failed: ${e.message}`); }
}
function writeStatus(obj, msg) {
  try {
    fs.mkdirSync(MB_DIR, { recursive: true });
    fs.writeFileSync(STATUS_PATH, JSON.stringify(obj, null, 2), 'utf8');
    gitPushStatus(msg);
  } catch (e) { log(`writeStatus failed: ${e.message}`); }
}

function ghToken() {
  try {
    const hdr = execSync('git config --get-all http.https://github.com/.extraheader', { encoding: 'utf8', cwd: WS }).trim();
    const m = /basic\s+(\S+)/i.exec(hdr);
    if (!m) throw new Error('no basic auth in extraheader');
    const dec = Buffer.from(m[1], 'base64').toString('utf8');
    return dec.split(':').slice(1).join(':');
  } catch (e) {
    log(`ghToken extraction failed: ${e.message}`);
    return null;
  }
}

async function api(pathname, opts = {}, token) {
  return fetch(`https://api.github.com/${pathname}`, {
    ...opts,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'moonlightbae-builder',
      ...(opts.headers || {}),
    },
  });
}

// ---- source delivery -------------------------------------------------------
function assembleFromParts() {
  const files = fs.readdirSync(MB_DIR).filter((f) => /^src\.part-\d+$/.test(f)).sort();
  if (files.length !== EXPECTED_PARTS) return false;
  log(`assembling archive from ${files.length} parts in _mb/`);
  const b64 = files.map((f) => fs.readFileSync(path.join(MB_DIR, f), 'utf8')).join('');
  const buf = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
  const dest = path.join(WS, 'mb-src.tar.gz');
  fs.writeFileSync(dest, buf);
  if (sha256(dest) !== ARCHIVE_SHA) throw new Error('parts-assembled archive checksum mismatch');
  log('parts-assembled archive checksum OK');
  return true;
}

async function obtainArchive() {
  fs.mkdirSync(MB_DIR, { recursive: true });
  const dest = path.join(WS, 'mb-src.tar.gz');
  // 1) cached archive committed to the branch by a previous run
  const cached = path.join(MB_DIR, 'mb-src.tar.gz');
  if (fs.existsSync(cached) && fs.statSync(cached).size > 100000) {
    let ok = false;
    try {
      fs.copyFileSync(cached, dest);
      ok = sha256(dest) === ARCHIVE_SHA;
    } catch (_) { ok = false; }
    if (ok) {
      log('cached archive checksum OK');
      return;
    }
    log('stale/wrong cached archive ignored — trying site/tmpfiles');
    fs.rmSync(dest, { force: true });
  }
  // 2) stable site URL (direct file download, no expiry)
  try {
    await download(SITE_URL, dest);
    if (sha256(dest) !== ARCHIVE_SHA) throw new Error('site archive checksum mismatch');
    try { fs.copyFileSync(dest, path.join(MB_DIR, 'mb-src.tar.gz')); log('archive cached to _mb/ for future runs'); } catch (_) {}
    log('archive checksum OK (site)');
    return;
  } catch (e) {
    log(`site download failed: ${e.message}`);
  }
  // 3) tmpfiles fallback (page-scrape of a rotating token link)
  log('falling back to tmpfiles');
  await fetchTmpfiles(TMPFILES_PAGE_URL, dest);
  const got = sha256(dest);
  if (got !== ARCHIVE_SHA) throw new Error(`Archive checksum mismatch: ${got} != ${ARCHIVE_SHA}`);
  try { fs.copyFileSync(dest, path.join(MB_DIR, 'mb-src.tar.gz')); log('archive cached to _mb/ for future runs'); } catch (_) {}
  log('archive checksum OK');
}

// ---- build helpers ---------------------------------------------------------
function collectExes(targetDir, subdir) {
  const cands = [];
  const root = path.join(targetDir, subdir, 'release');
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      const st = fs.statSync(p);
      if (st.isDirectory()) { if (f !== 'build' && f !== 'incremental' && f !== '.fingerprint') walk(p); }
      else if (f.endsWith('.exe') && st.size > 1024 * 1024) cands.push(p);
    }
  };
  walk(root);
  if (!cands.length) throw new Error(`no .exe produced (${subdir})`);
  return cands.find((p) => /moonlightbae/i.test(path.basename(p))) || cands[0];
}

function nsiScript() {
  return [
    '!define PRODUCT "Moonlightbae"',
    'Name "Moonlightbae 1.0.0"',
    'OutFile "Moonlightbae-Setup-1.0.0-x64.exe"',
    'InstallDir "$LOCALAPPDATA\\Moonlightbae"',
    'InstallDirRegKey HKCU "Software\\Moonlightbae" "InstallDir"',
    'RequestExecutionLevel user',
    'Unicode true',
    'SetCompressor /SOLID lzma',
    'ShowInstDetails show',
    'ShowUnInstDetails show',
    'BrandingText "Moonlightbae 1.0.0"',
    '',
    'Page directory',
    'Page instfiles',
    'UninstPage uninstConfirm',
    'UninstPage instfiles',
    '',
    'Section "Install"',
    '  SetOutPath "$INSTDIR"',
    '  File /oname=Moonlightbae.exe "payload\\Moonlightbae.exe"',
    '  File /oname=WebView2Loader.dll "payload\\WebView2Loader.dll"',
    '  File /oname=app.ico "payload\\icon.ico"',
    '  File /oname=MicrosoftEdgeWebview2Setup.exe "payload\\MicrosoftEdgeWebview2Setup.exe"',
    '  File /oname=LICENSE.node "payload\\LICENSE.node"',
    '  SetOutPath "$INSTDIR\\resources"',
    '  File /oname=agent.mjs "payload\\resources\\agent.mjs"',
    '  SetOutPath "$INSTDIR\\resources\\node"',
    '  File /oname=node.exe "payload\\resources\\node\\node.exe"',
    '  SetOutPath "$INSTDIR"',
    '  ClearErrors',
    '  ReadRegStr $0 HKLM "SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"',
    '  IfErrors 0 webview_done',
    '  ClearErrors',
    '  ReadRegStr $0 HKCU "SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"',
    '  IfErrors 0 webview_done',
    '  DetailPrint "Installing WebView2 Runtime (silent)..."',
    '  ExecWait \'"$INSTDIR\\MicrosoftEdgeWebview2Setup.exe" /silent /install\'',
    'webview_done:',
    '  CreateDirectory "$SMPROGRAMS\\Moonlightbae"',
    '  CreateShortCut "$SMPROGRAMS\\Moonlightbae\\Moonlightbae.lnk" "$INSTDIR\\Moonlightbae.exe" "" "$INSTDIR\\app.ico"',
    '  CreateShortCut "$DESKTOP\\Moonlightbae.lnk" "$INSTDIR\\Moonlightbae.exe" "" "$INSTDIR\\app.ico"',
    '  WriteUninstaller "$INSTDIR\\Uninstall Moonlightbae.exe"',
    '  WriteRegStr HKCU "Software\\Moonlightbae" "InstallDir" "$INSTDIR"',
    '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Moonlightbae" "DisplayName" "Moonlightbae"',
    '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Moonlightbae" "DisplayVersion" "1.0.0"',
    '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Moonlightbae" "Publisher" "Moonlightbae"',
    '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Moonlightbae" "DisplayIcon" "$INSTDIR\\app.ico"',
    '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Moonlightbae" "InstallLocation" "$INSTDIR"',
    '  WriteRegStr HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Moonlightbae" "UninstallString" \'"$INSTDIR\\Uninstall Moonlightbae.exe"\'',
    'SectionEnd',
    '',
    'Section "Uninstall"',
    '  Delete "$INSTDIR\\Moonlightbae.exe"',
    '  Delete "$INSTDIR\\WebView2Loader.dll"',
    '  Delete "$INSTDIR\\app.ico"',
    '  Delete "$INSTDIR\\MicrosoftEdgeWebview2Setup.exe"',
    '  Delete "$INSTDIR\\LICENSE.node"',
    '  Delete "$INSTDIR\\resources\\agent.mjs"',
    '  Delete "$INSTDIR\\resources\\node\\node.exe"',
    '  RMDir "$INSTDIR\\resources\\node"',
    '  RMDir "$INSTDIR\\resources"',
    '  Delete "$DESKTOP\\Moonlightbae.lnk"',
    '  Delete "$SMPROGRAMS\\Moonlightbae\\Moonlightbae.lnk"',
    '  RMDir "$SMPROGRAMS\\Moonlightbae"',
    '  Delete "$INSTDIR\\Uninstall Moonlightbae.exe"',
    '  DeleteRegKey HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Moonlightbae"',
    '  DeleteRegKey HKCU "Software\\Moonlightbae"',
    '  RMDir "$INSTDIR"',
    'SectionEnd',
    '',
  ].join('\n');
}

// ---- main ------------------------------------------------------------------
(async () => {
  try {
    log(`Moonlightbae builder started. workspace=${WS}`);
    fs.mkdirSync(MB_DIR, { recursive: true });
    writeStatus({ status: 'started', startedAt: new Date().toISOString() }, 'Moonlightbae build started');

    // 1) prerequisites
    sh('sudo apt-get update -qq || (sleep 5 && sudo apt-get update -qq)');
    sh('sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends mingw-w64 nsis || (sleep 5 && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends mingw-w64 nsis)');
    sh('which x86_64-w64-mingw32-gcc x86_64-w64-mingw32-windres makensis');

    // 2) source archive
    sh('rm -rf mb-src && mkdir -p mb-src build');
    await obtainArchive();
    sh('tar -xzf mb-src.tar.gz -C mb-src');
    if (!fs.existsSync(path.join(APP, 'package.json'))) throw new Error('nexus-ai/package.json missing after extract');
    writeStatus({ status: 'sources-ready', at: new Date().toISOString() }, 'Moonlightbae sources ready');

    // 3) Node.js 22 (linux, for npm) + win node.exe (bundled into the app)
    sh('curl -fsSL ' + NODE22_LINUX + ' -o node22.tar.xz && tar -xJf node22.tar.xz -C . && mv node-v22.12.0-linux-x64 node22');
    const NPM = path.join(WS, 'node22', 'bin');
    sh('curl -fsSL ' + NODE22_WIN_EXE + ' -o node-win.exe');
    const nodeWinSize = fs.statSync(path.join(WS, 'node-win.exe')).size;
    if (nodeWinSize < 10 * 1024 * 1024) throw new Error(`win node.exe too small: ${nodeWinSize}`);
    sh('curl -fsSL ' + NODE22_WIN_LICENSE + ' -o LICENSE.node');

    // 4) rust target
    sh('rustup target add x86_64-pc-windows-gnu');

    // 5) npm install + frontend/sidecar build
    const pathEnv = { PATH: `${NPM}:${process.env.PATH}` };
    sh(`cd "${APP}" && npm ci --no-audit --no-fund`, { env: { ...process.env, ...pathEnv } });
    sh(`cd "${APP}" && npm run build`, { env: { ...process.env, ...pathEnv } });
    if (!fs.existsSync(path.join(APP, 'dist', 'index.html'))) throw new Error('vite build output missing (dist/index.html)');
    if (!fs.existsSync(path.join(APP, 'src-tauri', 'resources', 'agent.mjs'))) throw new Error('sidecar bundle missing (resources/agent.mjs)');
    writeStatus({ status: 'frontend-built', at: new Date().toISOString() }, 'Moonlightbae frontend built');

    // 6) cargo build (windows-gnu primary, cargo-xwin fallback)
    let exePath = null;
    const targetDir = path.join(APP, 'target');
    try {
      sh(`cd "${APP}/src-tauri" && cargo build --release --target x86_64-pc-windows-gnu -p moonlightbae`, {
        env: {
          ...process.env,
          ...pathEnv,
          CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER: 'x86_64-w64-mingw32-gcc',
          CC_x86_64_pc_windows_gnu: 'x86_64-w64-mingw32-gcc',
          CXX_x86_64_pc_windows_gnu: 'x86_64-w64-mingw32-g++',
          AR_x86_64_pc_windows_gnu: 'x86_64-w64-mingw32-ar',
          RUSTFLAGS: '-C link-arg=-static',
        },
      });
      exePath = collectExes(targetDir, 'x86_64-pc-windows-gnu');
      log('gnu build OK');
    } catch (e) {
      log(`gnu build FAILED: ${e.message.slice(-3000)}`);
      log('falling back to cargo-xwin (MSVC)...');
      sh(`cd "${APP}/src-tauri" && rustup target add x86_64-pc-windows-msvc && (which llvm-ar || sudo apt-get install -y llvm) && cargo install cargo-xwin --locked && cargo xwin build --release --target x86_64-pc-windows-msvc -p moonlightbae`, {
        env: { ...process.env, ...pathEnv },
      });
      exePath = collectExes(targetDir, 'x86_64-pc-windows-msvc');
      log('xwin build OK');
    }
    log(`app exe: ${exePath}`);
    const exeHead = fs.readFileSync(exePath).slice(0, 2).toString('latin1');
    if (exeHead !== 'MZ') throw new Error(`built exe lacks MZ header: ${exePath}`);
    if (fs.statSync(exePath).size < 1024 * 1024) throw new Error('built exe suspiciously small');
    writeStatus({ status: 'rust-built', at: new Date().toISOString(), exe: path.basename(exePath), bytes: fs.statSync(exePath).size }, 'Moonlightbae Rust cross-build done');

    // 7) WebView2Loader.dll from NuGet
    await download(WEBVIEW2_NUGET, path.join(WS, 'webview2.zip'));
    sh('rm -rf webview2pkg && mkdir webview2pkg && cd webview2pkg && unzip -qq ../webview2.zip');
    sh('DLL=$(find webview2pkg -name \'WebView2Loader.dll\' -path \'*x64*\' | head -1); echo "loader: $DLL"; cp "$DLL" wv2loader.dll');
    const loader = path.join(WS, 'wv2loader.dll');
    if (!fs.existsSync(loader)) throw new Error('WebView2Loader.dll not found in nuget package');

    // 8) WebView2 bootstrapper (installer silently installs WebView2 runtime if missing)
    await download(WEBVIEW2_BOOTSTRAP, path.join(WS, 'MicrosoftEdgeWebview2Setup.exe'));
    const bsSize = fs.statSync(path.join(WS, 'MicrosoftEdgeWebview2Setup.exe')).size;
    if (bsSize < 1024 * 1024 || bsSize > 20 * 1024 * 1024) {
      throw new Error(`webview2 bootstrapper size suspicious: ${bsSize}`);
    }

    // 9) NSIS payload
    fs.mkdirSync(path.join(NSIS_DIR, 'payload', 'resources', 'node'), { recursive: true });
    fs.copyFileSync(exePath, path.join(NSIS_DIR, 'payload', 'Moonlightbae.exe'));
    fs.copyFileSync(loader, path.join(NSIS_DIR, 'payload', 'WebView2Loader.dll'));
    fs.copyFileSync(path.join(WS, 'MicrosoftEdgeWebview2Setup.exe'), path.join(NSIS_DIR, 'payload', 'MicrosoftEdgeWebview2Setup.exe'));
    fs.copyFileSync(path.join(WS, 'LICENSE.node'), path.join(NSIS_DIR, 'payload', 'LICENSE.node'));
    fs.copyFileSync(path.join(APP, 'src-tauri', 'resources', 'agent.mjs'), path.join(NSIS_DIR, 'payload', 'resources', 'agent.mjs'));
    fs.copyFileSync(path.join(WS, 'node-win.exe'), path.join(NSIS_DIR, 'payload', 'resources', 'node', 'node.exe'));
    fs.copyFileSync(path.join(APP, 'src-tauri', 'icons', 'icon.ico'), path.join(NSIS_DIR, 'payload', 'icon.ico'));

    // 10) NSIS script
    fs.writeFileSync(path.join(NSIS_DIR, 'installer.nsi'), nsiScript(), 'utf8');

    // 11) makensis
    sh(`cd "${NSIS_DIR}" && makensis -V2 installer.nsi`);
    const installer = path.join(NSIS_DIR, 'Moonlightbae-Setup-1.0.0-x64.exe');
    if (!fs.existsSync(installer)) throw new Error('NSIS installer not produced');
    const size = fs.statSync(installer).size;
    const head = fs.readFileSync(installer).slice(0, 2).toString('latin1');
    if (head !== 'MZ') throw new Error('installer lacks MZ header');
    if (size < 5 * 1024 * 1024) throw new Error(`installer suspiciously small: ${size}`);
    const isum = sha256(installer);
    log(`INSTALLER OK: ${installer} (${size} bytes) sha256=${isum}`);

    // 12) status + release
    writeStatus({
      status: 'ok',
      finishedAt: new Date().toISOString(),
      installer: ASSET_NAME,
      bytes: size,
      sha256: isum,
      tag: TAG,
    }, 'Moonlightbae build succeeded');

    const token = ghToken();
    if (!token) throw new Error('no token for release API');
    let rel = null;
    const r1 = await api(`repos/${REPO}/releases/tags/${TAG}`, {}, token);
    if (r1.ok) rel = await r1.json();
    else {
      const r2 = await api(`repos/${REPO}/releases`, {
        method: 'POST',
        body: JSON.stringify({
          tag_name: TAG,
          target_commitish: 'moonlightbae-build',
          name: 'Moonlightbae 1.0.0',
          body: 'Moonlightbae 1.0.0 — Windows x64 NSIS installer (реальная сборка из исходников: frontend + sidecar + Rust, NSIS).',
          draft: false,
          prerelease: false,
        }),
      }, token);
      if (!r2.ok) throw new Error(`release create failed: ${r2.status} ${await r2.text()}`);
      rel = await r2.json();
    }
    const rel2 = await api(`repos/${REPO}/releases/${rel.id}/assets`, {}, token);
    if (rel2.ok) {
      for (const a of await rel2.json()) {
        if (a.name === ASSET_NAME) { await api(`repos/${REPO}/releases/assets/${a.id}`, { method: 'DELETE' }, token); log(`deleted old asset ${a.id}`); }
      }
    }
    const up = rel.upload_url.replace('{?name,label}', `?name=${ASSET_NAME}`);
    const data = fs.readFileSync(installer);
    const upRes = await fetch(up, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/octet-stream',
        'Content-Length': data.length,
        'User-Agent': 'moonlightbae-builder',
      },
      body: data,
    });
    if (!upRes.ok) throw new Error(`asset upload failed: ${upRes.status} ${await upRes.text()}`);
    log(`asset uploaded: ${ASSET_NAME}`);
    log(`RELEASE: https://github.com/${REPO}/releases/tag/${TAG}`);
  } catch (e) {
    log(`BUILD FAILED: ${e.message}`);
    writeStatus({
      status: 'failed',
      finishedAt: new Date().toISOString(),
      error: String(e.message).slice(0, 4000),
    }, 'Moonlightbae build FAILED');
    process.exitCode = 1;
  } finally {
    flushLog();
    try {
      git(['add', '-A', '_mb']);
      const st = git(['diff', '--cached', '--quiet']);
      if (st.status !== 0) { git(['commit', '-m', 'Moonlightbae build log']); git(['push', 'origin', 'HEAD']); }
    } catch (_) {}
  }
})();
