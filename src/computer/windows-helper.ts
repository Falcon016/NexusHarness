/**
 * The Windows side of computer use: a PowerShell script with a small C# class for input (SendInput) and the
 * screen (GetSystemMetrics, CopyFromScreen). It runs once per action with the request in `$req`. The C# part is
 * compiled once into %TEMP% (named by a hash of its source, so an update recompiles) and loaded from there after,
 * which keeps each action well under a second. The process is made DPI aware, so coordinates and screenshots are
 * both in physical pixels of the primary screen.
 */
import { createHash } from 'node:crypto';

const CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
public static class NexusDesk {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] public static extern short VkKeyScan(char c);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  static void Send(INPUT[] inputs) { SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT))); }
  static INPUT Mouse(uint flags, uint data) { INPUT i = new INPUT(); i.type = 0; i.u.mi.dwFlags = flags; i.u.mi.mouseData = data; return i; }
  static INPUT Key(ushort vk, ushort scan, uint flags) { INPUT i = new INPUT(); i.type = 1; i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags; return i; }
  static bool Extended(ushort v) { return (v >= 0x21 && v <= 0x28) || v == 0x2D || v == 0x2E || v == 0x5B || v == 0x5D; }
  public static void Button(string button, bool down) {
    uint f = button == "right" ? (down ? 0x0008u : 0x0010u) : button == "middle" ? (down ? 0x0020u : 0x0040u) : (down ? 0x0002u : 0x0004u);
    Send(new INPUT[] { Mouse(f, 0) });
  }
  public static void Click(string button, int count) {
    for (int n = 0; n < count; n++) { Button(button, true); Button(button, false); Thread.Sleep(60); }
  }
  public static void Scroll(string dir, int amount) {
    bool h = dir == "left" || dir == "right";
    int sign = (dir == "up" || dir == "right") ? 1 : -1;
    for (int n = 0; n < amount; n++) { Send(new INPUT[] { Mouse(h ? 0x01000u : 0x0800u, unchecked((uint)(sign * 120))) }); Thread.Sleep(20); }
  }
  public static void Chord(ushort[] vks) {
    List<INPUT> list = new List<INPUT>();
    foreach (ushort v in vks) list.Add(Key(v, 0, Extended(v) ? 1u : 0u));
    for (int n = vks.Length - 1; n >= 0; n--) list.Add(Key(vks[n], 0, 0x0002u | (Extended(vks[n]) ? 1u : 0u)));
    Send(list.ToArray());
  }
  public static void Type(string text) {
    foreach (char c in text) {
      if (c == '\r') continue;
      if (c == '\n') { Chord(new ushort[] { 0x0D }); continue; }
      Send(new INPUT[] { Key(0, c, 0x0004u), Key(0, c, 0x0004u | 0x0002u) });
      Thread.Sleep(8);
    }
  }
  public static ushort VkFor(string s) {
    short r = VkKeyScan(s[0]);
    if (r == -1) throw new Exception("No key for '" + s + "' on this keyboard layout");
    return (ushort)(r & 0xff);
  }
}
`;

const DLL = `nexus-desktop-${createHash('sha256').update(CSHARP).digest('hex').slice(0, 10)}.dll`;

export const WINDOWS_HELPER =
  "$src = @'\n" +
  CSHARP.trim() +
  "\n'@\n" +
  String.raw`$dll = Join-Path $env:TEMP '` +
  DLL +
  String.raw`'
if (-not (Test-Path $dll)) { try { Add-Type -TypeDefinition $src -OutputAssembly $dll } catch { Add-Type -TypeDefinition $src } }
if (-not ('NexusDesk' -as [type])) { Add-Type -Path $dll }
[void][NexusDesk]::SetProcessDPIAware()
switch ($req.op) {
  'size' { '{0} {1}' -f [NexusDesk]::GetSystemMetrics(0), [NexusDesk]::GetSystemMetrics(1) }
  'cursor' { $p = New-Object 'NexusDesk+POINT'; [void][NexusDesk]::GetCursorPos([ref]$p); '{0} {1}' -f $p.X, $p.Y }
  'move' { [void][NexusDesk]::SetCursorPos([int]$req.x, [int]$req.y) }
  'click' { [NexusDesk]::Click([string]$req.button, [int]$req.count) }
  'down' { [NexusDesk]::Button([string]$req.button, $true) }
  'up' { [NexusDesk]::Button([string]$req.button, $false) }
  'scroll' { [NexusDesk]::Scroll([string]$req.direction, [int]$req.amount) }
  'type' { [NexusDesk]::Type([string]$req.text) }
  'key' {
    $vks = foreach ($k in $req.keys) { if ($k.StartsWith('char:')) { [NexusDesk]::VkFor($k.Substring(5)) } else { [uint16]$k } }
    [NexusDesk]::Chord([uint16[]]$vks)
  }
  'shot' {
    Add-Type -AssemblyName System.Drawing
    $w = [NexusDesk]::GetSystemMetrics(0); $h = [NexusDesk]::GetSystemMetrics(1)
    $bmp = New-Object System.Drawing.Bitmap $w, $h
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen(0, 0, 0, 0, $bmp.Size)
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
    [Convert]::ToBase64String($ms.ToArray())
  }
}
`;
