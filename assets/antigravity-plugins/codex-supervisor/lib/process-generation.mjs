import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const windowsProbe = `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class ProcessGeneration {
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr OpenProcess(uint rights, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetProcessTimes(IntPtr h, out long creation, out long exit, out long kernel, out long user);
  [DllImport("kernel32.dll")]
  static extern bool CloseHandle(IntPtr h);
  public static string Read(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) {
      int error = Marshal.GetLastWin32Error();
      if (error == 87) return "absent";
      throw new Win32Exception(error);
    }
    try {
      long creation, exit, kernel, user;
      if (!GetProcessTimes(h, out creation, out exit, out kernel, out user))
        throw new Win32Exception(Marshal.GetLastWin32Error());
      if (exit != 0) return "absent";
      return "windows:" + creation.ToString(System.Globalization.CultureInfo.InvariantCulture);
    } finally { CloseHandle(h); }
  }
}
'@
[ProcessGeneration]::Read([int]$env:CODEX_BRIDGE_PROBE_PID)
`;

// Restart Manager enumerates the exact process generations holding a registered file.
const windowsStoreProbe = `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class SqliteStoreHolders {
 [StructLayout(LayoutKind.Sequential)]
 struct UniqueProcess { public int Pid; public System.Runtime.InteropServices.ComTypes.FILETIME Created; }
 [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
 struct Info {
  public UniqueProcess Process;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string App;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string Service;
  public uint Type, Status, SessionId;
  public int Restartable;
 }
 [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
 static extern int RmStartSession(out uint session, uint flags, StringBuilder key);
 [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)]
 static extern int RmRegisterResources(uint session, uint fileCount, string[] files, uint procCount, IntPtr apps, uint serviceCount, IntPtr services);
 [DllImport("rstrtmgr.dll")]
 static extern int RmGetList(uint session, out uint needed, ref uint count, [Out] Info[] info, ref uint reasons);
 [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session);
 public static void Read(string file) {
  uint session, needed, count=0, reasons=0;
  int result=RmStartSession(out session,0,new StringBuilder(33));
  if (result!=0) throw new Exception("start "+result);
  try {
   result=RmRegisterResources(session,1,new string[]{file},0,IntPtr.Zero,0,IntPtr.Zero);
   if(result!=0)throw new Exception("register "+result);
   result=RmGetList(session,out needed,ref count,null,ref reasons);
   if(result==0) return;
   if(result!=234)throw new Exception("get count "+result);
   count=needed;
   var info=new Info[count];
   result=RmGetList(session,out needed,ref count,info,ref reasons);
   if(result!=0)throw new Exception("get refs "+result);
   for (int i=0;i<count;i++) {
    var p=info[i].Process;
    var generation=((long)p.Created.dwHighDateTime<<32)|(uint)p.Created.dwLowDateTime;
    Console.WriteLine(p.Pid+" "+generation);
   }
  } finally{ RmEndSession(session); }
 }
}
'@
[SqliteStoreHolders]::Read($env:CODEX_BRIDGE_PROBE_FILE)
`;

// Darwin's PROC_PIDTBSDINFO ends with the two uint64 start-time fields (seconds and microseconds).
const darwinProbe = `
ObjC.import('Foundation');
ObjC.bindFunction('proc_pidinfo', ['int', ['int', 'int', 'unsigned long', 'void *', 'int']]);
function run() {
  const pid = Number(ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey('CODEX_BRIDGE_PROBE_PID')));
  const data = $.NSMutableData.dataWithLength(136);
  if ($.proc_pidinfo(pid, 3, 0, data.mutableBytes, 136) !== 136) return '';
  return ObjC.unwrap(data.base64EncodedStringWithOptions(0));
}
`;

function runProbe(command, args, env = process.env, timeout = 2000) {
  const result = spawnSync(command, args, { env, windowsHide: true, encoding: "utf8", timeout });
  if (result.error || result.status !== 0) throw new Error("OS process generation query failed", { cause: result.error });
  return result.stdout.trim();
}

function runWindowsProbe(script, data, timeout = 3000) {
  const executable = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const env = { ...process.env, ...data };
  delete env.PSModulePath;
  return runProbe(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], env, timeout);
}

function absent(pid) {
  try { process.kill(pid, 0); }
  catch (error) { if (error.code === "ESRCH") return true; throw error; }
  return false;
}

export function probeProcessGeneration(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) throw new Error("Invalid process ID");
  if (process.platform === "win32") {
    const value = runWindowsProbe(windowsProbe, { CODEX_BRIDGE_PROBE_PID: String(pid) });
    if (value === "absent") return { status: "absent" };
    if (/^windows:[1-9]\d*$/.test(value)) return { status: "present", generation: value };
  }
  if (process.platform === "linux") {
    let stat;
    try { stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); }
    catch (error) { if (error.code === "ENOENT" && absent(pid)) return { status: "absent" }; throw error; }
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[19];
    const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (stat.startsWith(`${pid} (`) && /^\d+$/.test(startTicks) && /^[\da-f-]{36}$/i.test(boot)) {
      return { status: "present", generation: `linux:${boot}:${startTicks}` };
    }
  }
  if (process.platform === "darwin") {
    const value = runProbe("/usr/bin/osascript", ["-l", "JavaScript", "-e", darwinProbe], { ...process.env, CODEX_BRIDGE_PROBE_PID: String(pid) });
    const bytes = Buffer.from(value, "base64");
    if (bytes.length === 136 && bytes.readUInt32LE(12) === pid) {
      const seconds = bytes.readBigUInt64LE(120);
      const micros = bytes.readBigUInt64LE(128);
      if (seconds > 0n && micros < 1_000_000n) return { status: "present", generation: `darwin:${seconds}:${micros}` };
    }
    if (!value && absent(pid)) return { status: "absent" };
  }
  throw new Error("OS process generation unavailable");
}

export function processHoldsStore({ appServerPid: pid, appServerProcessGen: generation }, { stateDb, dev, ino }) {
  if (process.platform === "win32") {
    if (!/^windows:[1-9]\d*$/.test(generation)) return false;
    const holders = runWindowsProbe(windowsStoreProbe, { CODEX_BRIDGE_PROBE_FILE: stateDb }, 5000);
    return holders.split(/\r?\n/).includes(`${pid} ${generation.slice("windows:".length)}`);
  }
  if (probeProcessGeneration(pid).generation !== generation) return false;
  let matched = false;
  if (process.platform === "linux") {
    const fdDirectory = `/proc/${pid}/fd`;
    for (const fd of fs.readdirSync(fdDirectory)) {
      const stat = fs.statSync(path.join(fdDirectory, fd), { bigint: true, throwIfNoEntry: false });
      if (stat?.isFile() && stat.dev === dev && stat.ino === ino) { matched = true; break; }
    }
  } else if (process.platform === "darwin") {
    const holders = runProbe("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-FpfiD", "--", stateDb]);
    const fields = holders.split("\n");
    if (fields[0] !== `p${pid}`) return false;
    const files = holders.split(/\nf\d+[a-z]*\n/).slice(1);
    matched = files.some(file => {
      const device = file.match(/^D(0x[\da-f]+)$/im)?.[1];
      const inode = file.match(/^i(\d+)$/m)?.[1];
      return device && inode && BigInt(device) === dev && BigInt(inode) === ino;
    });
  }
  return matched && probeProcessGeneration(pid).generation === generation;
}
