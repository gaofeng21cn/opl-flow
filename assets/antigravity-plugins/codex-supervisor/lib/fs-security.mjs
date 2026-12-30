// Shared filesystem security helpers: ancestor symlink/reparse-point checks and owner-only ACL hardening.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ALLOWED_POSIX_SYSTEM_SYMLINKS = new Map([
  ["/var", "/private/var"],
  ["/tmp", "/private/tmp"],
  ["/etc", "/private/etc"],
]);

function makeUnsafePathError(message) {
  return Object.assign(new Error(message), { code: "UNSAFE_PATH" });
}

function validatePosixAncestors(dirPath) {
  // Walk existing segments from `/` down to dirPath:
  // - Allow ONLY explicit OS-level system symlink mappings (e.g. macOS /var -> /private/var, /tmp -> /private/tmp).
  // - Reject EVERY other symlink (inside home, outside home, or on STATE_DIR itself).
  // - Treat ONLY ENOENT as non-existent; rethrow EACCES/EPERM/ENOTDIR.
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let physicalCur = root;

  for (let i = 0; i < parts.length; i++) {
    const nextPath = path.join(physicalCur, parts[i]);
    let lst;
    try {
      lst = fs.lstatSync(nextPath);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        // Remaining segments do not exist yet; append verbatim onto canonical physicalCur
        physicalCur = path.join(physicalCur, ...parts.slice(i));
        break;
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      const isLast = i === parts.length - 1;
      const expectedSystemTarget = ALLOWED_POSIX_SYSTEM_SYMLINKS.get(nextPath);
      if (isLast || !expectedSystemTarget) {
        throw makeUnsafePathError(`Refusing to operate across symlink path: ${nextPath}`);
      }
      let targetReal;
      try {
        targetReal = fs.realpathSync(nextPath);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          throw makeUnsafePathError(`Refusing to operate across dangling symlink path: ${nextPath}`);
        }
        throw err;
      }
      if (targetReal !== expectedSystemTarget) {
        throw makeUnsafePathError(`Refusing to operate across symlink path: ${nextPath}`);
      }
      physicalCur = targetReal;
    } else {
      physicalCur = nextPath;
    }
  }
  return physicalCur;
}

function validateRelSegments(relSegments) {
  for (const seg of relSegments) {
    if (
      typeof seg !== "string" ||
      seg.length === 0 ||
      seg === "." ||
      seg === ".." ||
      /[\\/\0:\x00-\x1f\x7f]/.test(seg) ||
      /[. ]$/.test(seg)
    ) {
      throw makeUnsafePathError(`Invalid relative path segment: ${String(seg)}`);
    }
  }
}

export function validateAndCanonicalizePosixStatePath(dirPath) {
  const physicalCur = validatePosixAncestors(dirPath);

  // Walk full descendant tree under canonical physicalCur if it already exists
  let rootSt;
  try {
    rootSt = fs.lstatSync(physicalCur);
  } catch (err) {
    if (err && err.code === "ENOENT") return physicalCur;
    throw err;
  }
  if (rootSt.isSymbolicLink()) {
    throw new Error(`Refusing to operate on symlink state path: ${physicalCur}`);
  }
  if (!rootSt.isDirectory()) {
    throw new Error(`State path exists and is not a directory: ${physicalCur}`);
  }
  const visited = new Set();
  const walk = (p) => {
    const lst = fs.lstatSync(p);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refusing to operate across symlink child: ${p}`);
    }
    if (!lst.isDirectory()) return;
    const key = `${lst.dev}:${lst.ino}`;
    if (visited.has(key)) return;
    visited.add(key);
    for (const entry of fs.readdirSync(p)) {
      walk(path.join(p, entry));
    }
  };
  walk(physicalCur);
  return physicalCur;
}

// Fixed static PowerShell script: NEVER interpolates dynamic paths into source code.
// Receives target path and mode strictly as data via CODEX_BRIDGE_ACL_TARGET / CODEX_BRIDGE_ACL_MODE.
const WINDOWS_ACL_STATIC_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$mode = $env:CODEX_BRIDGE_ACL_MODE",
  "$rawTarget = $env:CODEX_BRIDGE_ACL_TARGET",
  "if ([string]::IsNullOrWhiteSpace($rawTarget)) { throw 'Missing CODEX_BRIDGE_ACL_TARGET' }",
  "$root = [System.IO.Path]::GetFullPath($rawTarget)",
  "$reparse = [System.IO.FileAttributes]::ReparsePoint",
  "$dirAttr = [System.IO.FileAttributes]::Directory",
  "function Try-GetAttr([string]$p) {",
  "  try { return [System.IO.File]::GetAttributes($p) }",
  "  catch [System.IO.FileNotFoundException] { return $null }",
  "  catch [System.IO.DirectoryNotFoundException] { return $null }",
  "  catch [System.UnauthorizedAccessException] { throw \"[CODEX_ACL_ERR:EACCES] Access denied: $p\" }",
  "  catch [System.IO.IOException] { throw \"[CODEX_ACL_ERR:EIO] IO error: $p ($($_.Exception.Message))\" }",
  "}",
  "function Assert-AncestorsClean([string]$fullPath) {",
  "  $driveRoot = [System.IO.Path]::GetPathRoot($fullPath)",
  "  $rel = $fullPath.Substring($driveRoot.Length).TrimEnd('\\', '/')",
  "  if ([string]::IsNullOrEmpty($rel)) { return }",
  "  $cur = $driveRoot",
  "  foreach ($seg in ($rel -split '[\\\\/]')) {",
  "    if ([string]::IsNullOrEmpty($seg)) { continue }",
  "    $cur = [System.IO.Path]::Combine($cur, $seg)",
  "    $a = Try-GetAttr $cur",
  "    if ($null -eq $a) { break }",
  "    if (($a -band $reparse) -ne 0) { throw \"[CODEX_ACL_ERR:UNSAFE_PATH] ReparsePoint ancestor rejected: $cur\" }",
  "    if (($a -band $dirAttr) -eq 0) { throw \"[CODEX_ACL_ERR:UNSAFE_PATH] Ancestor path exists and is not a directory: $cur\" }",
  "  }",
  "}",
  "function Assert-DescendantsClean([string]$p) {",
  "  $attr = Try-GetAttr $p",
  "  if ($null -eq $attr) { return }",
  "  if (($attr -band $reparse) -ne 0) { throw \"[CODEX_ACL_ERR:UNSAFE_PATH] ReparsePoint rejected: $p\" }",
  "  if (($attr -band $dirAttr) -eq 0) { throw \"[CODEX_ACL_ERR:UNSAFE_PATH] State path exists and is not a directory: $p\" }",
  "  foreach ($ch in [System.IO.Directory]::GetFileSystemEntries($p)) {",
  "    $ca = [System.IO.File]::GetAttributes($ch)",
  "    if (($ca -band $reparse) -ne 0) { throw \"[CODEX_ACL_ERR:UNSAFE_PATH] ReparsePoint rejected: $ch\" }",
  "    if (($ca -band $dirAttr) -ne 0) { Assert-DescendantsClean $ch }",
  "  }",
  "}",
  "Assert-AncestorsClean $root",
  "if ($mode -eq 'check_path') {",
  "  $rootAttr = Try-GetAttr $root",
  "  if ($null -eq $rootAttr) { exit 0 }",
  "  if (($rootAttr -band $reparse) -ne 0) { throw \"[CODEX_ACL_ERR:UNSAFE_PATH] ReparsePoint rejected: $root\" }",
  "  if (($rootAttr -band $dirAttr) -eq 0) { throw \"[CODEX_ACL_ERR:UNSAFE_PATH] State path exists and is not a directory: $root\" }",
  "  $rawSegs = $env:CODEX_BRIDGE_ACL_REL_SEGMENTS",
  "  if (-not [string]::IsNullOrEmpty($rawSegs)) {",
  "    $rootPrefix = if ($root.EndsWith('\\')) { $root } else { $root + '\\' }",
  "    $segs = $rawSegs.Split([char]10)",
  "    $cur = $root",
  "    for ($idx = 0; $idx -lt $segs.Length; $idx++) {",
  "      $seg = $segs[$idx]",
  "      if ([string]::IsNullOrEmpty($seg)) { throw '[CODEX_ACL_ERR:UNSAFE_PATH] Empty relative path segment rejected' }",
  "      $cur = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($cur, $seg))",
  "      if (-not $cur.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) { throw \"[CODEX_ACL_ERR:UNSAFE_PATH] Relative path escaped root: $cur\" }",
  "      $sa = Try-GetAttr $cur",
  "      if ($null -eq $sa) { break }",
  "      if (($sa -band $reparse) -ne 0) { throw \"[CODEX_ACL_ERR:UNSAFE_PATH] ReparsePoint rejected: $cur\" }",
  "      if ($idx -lt ($segs.Length - 1) -and ($sa -band $dirAttr) -eq 0) { throw \"[CODEX_ACL_ERR:UNSAFE_PATH] Path segment exists and is not a directory: $cur\" }",
  "    }",
  "  }",
  "  exit 0",
  "}",
  "Assert-DescendantsClean $root",
  "if ($mode -eq 'check_only') { exit 0 }",
  "$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
  "$sysSid = 'S-1-5-18'",
  "$userObj = New-Object System.Security.Principal.SecurityIdentifier($userSid)",
  "$sysObj = New-Object System.Security.Principal.SecurityIdentifier($sysSid)",
  "$inh = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'",
  "$prop = [System.Security.AccessControl.PropagationFlags]::None",
  "$rights = [System.Security.AccessControl.FileSystemRights]::FullControl",
  "$allow = [System.Security.AccessControl.AccessControlType]::Allow",
  "$acl = New-Object System.Security.AccessControl.DirectorySecurity",
  "$acl.SetAccessRuleProtection($true, $false)",
  "$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($userObj, $rights, $inh, $prop, $allow)))",
  "$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sysObj, $rights, $inh, $prop, $allow)))",
  "[System.IO.Directory]::SetAccessControl($root, $acl)",
  "$verify = [System.IO.Directory]::GetAccessControl($root)",
  "if (-not $verify.AreAccessRulesProtected) { throw 'Root DACL inheritance protection not enabled' }",
  "$seen = @{}",
  "foreach ($rule in $verify.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {",
  "  $sid = $rule.IdentityReference.Value",
  "  if ($sid -ne $userSid -and $sid -ne $sysSid) { throw \"Unauthorized ACL SID on state dir: $sid\" }",
  "  if ($rule.AccessControlType -ne $allow) { throw \"Unexpected Deny ACE for SID: $sid\" }",
  "  if (($rule.FileSystemRights -band $rights) -ne $rights) { throw \"Insufficient rights for SID: $sid\" }",
  "  $seen[$sid] = $true",
  "}",
  "if (-not $seen.ContainsKey($userSid) -or -not $seen.ContainsKey($sysSid)) { throw 'Missing required owner/SYSTEM SID in root DACL' }",
  "function Reset-ChildAcl([string]$dir) {",
  "  foreach ($ch in [System.IO.Directory]::GetFileSystemEntries($dir)) {",
  "    $ca = [System.IO.File]::GetAttributes($ch)",
  "    if (($ca -band $reparse) -ne 0) { throw \"ReparsePoint rejected: $ch\" }",
  "    if (($ca -band $dirAttr) -ne 0) {",
  "      $cAcl = New-Object System.Security.AccessControl.DirectorySecurity",
  "      $cAcl.SetAccessRuleProtection($false, $false)",
  "      [System.IO.Directory]::SetAccessControl($ch, $cAcl)",
  "      Reset-ChildAcl $ch",
  "    } else {",
  "      $fAcl = New-Object System.Security.AccessControl.FileSecurity",
  "      $fAcl.SetAccessRuleProtection($false, $false)",
  "      [System.IO.File]::SetAccessControl($ch, $fAcl)",
  "    }",
  "  }",
  "}",
  "Reset-ChildAcl $root",
].join("\n");
const WINDOWS_ACL_ENCODED = Buffer.from(WINDOWS_ACL_STATIC_SCRIPT, "utf16le").toString("base64");

export function runWindowsAclScript(mode, targetDir, { relSegments = null } = {}) {
  const psBin = fs.existsSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
    ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
    : "powershell.exe";
  const childEnv = {
    ...process.env,
    CODEX_BRIDGE_ACL_MODE: mode,
    CODEX_BRIDGE_ACL_TARGET: path.resolve(targetDir),
  };
  if (Array.isArray(relSegments) && relSegments.length > 0) {
    validateRelSegments(relSegments);
    childEnv.CODEX_BRIDGE_ACL_REL_SEGMENTS = relSegments.join("\n");
  } else {
    delete childEnv.CODEX_BRIDGE_ACL_REL_SEGMENTS;
  }
  delete childEnv.PSModulePath;
  const res = spawnSync(psBin, ["-NoProfile", "-NonInteractive", "-EncodedCommand", WINDOWS_ACL_ENCODED], {
    encoding: "utf8",
    env: childEnv,
    windowsHide: true,
    timeout: 15_000,
  });
  if (res.error || res.status !== 0) {
    const detail = (res.stderr || res.stdout || res.error?.message || "").trim();
    const clmHint = /ConstrainedLanguage|Cannot invoke method/i.test(detail)
      ? " (Windows ACL helper requires FullLanguage PowerShell mode)"
      : "";
    const err = new Error(`Windows ACL/${mode} failed on ${targetDir}${clmHint}: ${detail}`);
    if (res.error?.code) {
      err.code = res.error.code;
    } else {
      const tagMatch = detail.match(/\[CODEX_ACL_ERR:(UNSAFE_PATH|EACCES|EIO)\]/);
      if (tagMatch) err.code = tagMatch[1];
    }
    throw err;
  }
}

export function verifyPathAncestorsClean(dir, ...relSegments) {
  validateRelSegments(relSegments);
  if (process.platform !== "win32") {
    const physicalRoot = validatePosixAncestors(dir);
    let rootSt;
    try {
      rootSt = fs.lstatSync(physicalRoot);
    } catch (err) {
      if (err && err.code === "ENOENT") return physicalRoot;
      throw err;
    }
    if (rootSt.isSymbolicLink()) {
      throw makeUnsafePathError(`Refusing to operate on symlink state path: ${physicalRoot}`);
    }
    if (!rootSt.isDirectory()) {
      throw makeUnsafePathError(`State path exists and is not a directory: ${physicalRoot}`);
    }
    let cur = physicalRoot;
    for (let i = 0; i < relSegments.length; i++) {
      cur = path.join(cur, relSegments[i]);
      let lst;
      try {
        lst = fs.lstatSync(cur);
      } catch (err) {
        if (err && err.code === "ENOENT") break;
        throw err;
      }
      if (lst.isSymbolicLink()) {
        throw makeUnsafePathError(`Refusing to operate across symlink path: ${cur}`);
      }
      if (i < relSegments.length - 1 && !lst.isDirectory()) {
        throw makeUnsafePathError(`Path segment exists and is not a directory: ${cur}`);
      }
    }
    return physicalRoot;
  }
  runWindowsAclScript("check_path", dir, { relSegments });
  return path.resolve(dir);
}

export function verifyAncestorsClean(dir) {
  if (process.platform !== "win32") {
    return validateAndCanonicalizePosixStatePath(dir);
  }
  runWindowsAclScript("check_only", dir);
  return path.resolve(dir);
}

export function secureDirectory(dir) {
  if (process.platform !== "win32") {
    const physical = validateAndCanonicalizePosixStatePath(dir);
    fs.mkdirSync(physical, { recursive: true, mode: 0o700 });
    fs.chmodSync(physical, 0o700);
    return physical;
  }
  runWindowsAclScript("check_only", dir);
  fs.mkdirSync(dir, { recursive: true });
  runWindowsAclScript("harden", dir);
  return path.resolve(dir);
}
