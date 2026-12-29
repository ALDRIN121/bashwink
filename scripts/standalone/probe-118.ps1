param([string]$Js, [string]$Version, [string]$Variant)
$ErrorActionPreference = "Stop"
$ConPtySource = @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public sealed class ConPtySession : IDisposable {
  private const int STARTF_USESTDHANDLES = 0x00000100;
  private const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  private const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;
  private const uint INFINITE = 0xFFFFFFFF;

  [StructLayout(LayoutKind.Sequential)]
  private struct COORD {
    public short X;
    public short Y;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public bool bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern int ResizePseudoConsole(IntPtr hPC, COORD size);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern void ClosePseudoConsole(IntPtr hPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool CreateProcessW(
    string lpApplicationName,
    string lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFOEX lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation
  );

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  private IntPtr hPC = IntPtr.Zero;
  private PROCESS_INFORMATION procInfo;
  private SafeFileHandle inputWriteHandle;
  private SafeFileHandle outputReadHandle;
  private StreamWriter writer;
  private readonly StringBuilder transcript = new StringBuilder();
  private readonly object lockObj = new object();
  private Thread readerThread;
  private volatile bool reading = true;
  private int cursor = 0;

  public ConPtySession(string commandLine, string workingDirectory, short cols, short rows) {
    SECURITY_ATTRIBUTES sa = new SECURITY_ATTRIBUTES();
    sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));
    sa.bInheritHandle = true;

    SafeFileHandle inputRead;
    SafeFileHandle outputWrite;
    if (!CreatePipe(out inputRead, out inputWriteHandle, ref sa, 0) ||
        !CreatePipe(out outputReadHandle, out outputWrite, ref sa, 0)) {
      throw new InvalidOperationException("CreatePipe failed: " + Marshal.GetLastWin32Error());
    }

    COORD size = new COORD { X = cols, Y = rows };
    int hr = CreatePseudoConsole(size, inputRead, outputWrite, 0, out hPC);
    inputRead.Dispose();
    outputWrite.Dispose();
    if (hr != 0) throw new InvalidOperationException("CreatePseudoConsole failed: 0x" + hr.ToString("X"));

    IntPtr attrSize = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attrSize);
    IntPtr attrList = Marshal.AllocHGlobal(attrSize);
    try {
      if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref attrSize)) {
        throw new InvalidOperationException("InitializeProcThreadAttributeList failed: " + Marshal.GetLastWin32Error());
      }
      if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero)) {
        throw new InvalidOperationException("UpdateProcThreadAttribute failed: " + Marshal.GetLastWin32Error());
      }

      STARTUPINFOEX si = new STARTUPINFOEX();
      si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
      // Keep redirected handles from the runner out of the ConPTY child.
      si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
      si.lpAttributeList = attrList;

      if (!CreateProcessW(null, commandLine, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, workingDirectory, ref si, out procInfo)) {
        throw new InvalidOperationException("CreateProcessW failed: " + Marshal.GetLastWin32Error());
      }
    } finally {
      DeleteProcThreadAttributeList(attrList);
      Marshal.FreeHGlobal(attrList);
    }

    writer = new StreamWriter(new FileStream(inputWriteHandle, FileAccess.Write, 4096, false), new UTF8Encoding(false)) { AutoFlush = true };
    readerThread = new Thread(ReadLoop) { IsBackground = true };
    readerThread.Start();
  }

  private void ReadLoop() {
    byte[] buffer = new byte[4096];
    using (FileStream fs = new FileStream(outputReadHandle, FileAccess.Read, 4096, false)) {
      while (reading) {
        try {
          int read = fs.Read(buffer, 0, buffer.Length);
          if (read <= 0) break;
          string chunk = Encoding.UTF8.GetString(buffer, 0, read);
          lock (lockObj) {
            transcript.Append(chunk);
          }
        } catch {
          break;
        }
      }
    }
  }

  public void WaitFor(string text, int timeoutMs) {
    DateTime deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
    while (DateTime.UtcNow < deadline) {
      lock (lockObj) {
        string current = transcript.ToString();
        int idx = current.IndexOf(text, cursor, StringComparison.Ordinal);
        if (idx >= 0) {
          cursor = idx + text.Length;
          return;
        }
      }
      Thread.Sleep(25);
    }
    throw new TimeoutException(string.Format("Timed out waiting for '{0}'. Transcript:\n{1}", text, Transcript));
  }

  public void Send(string text) {
    writer.Write(text);
  }

  public void Resize(short cols, short rows) {
    if (hPC != IntPtr.Zero) ResizePseudoConsole(hPC, new COORD { X = cols, Y = rows });
  }

  public int WaitForExit(int timeoutMs) {
    uint wait = WaitForSingleObject(procInfo.hProcess, (uint)timeoutMs);
    if (wait != 0) {
      TerminateProcess(procInfo.hProcess, 1);
      throw new TimeoutException("Process did not exit within timeout.\n" + Transcript);
    }
    uint code;
    GetExitCodeProcess(procInfo.hProcess, out code);
    Thread.Sleep(100);
    return (int)code;
  }

  public string Transcript {
    get {
      lock (lockObj) { return transcript.ToString(); }
    }
  }

  public void Dispose() {
    reading = false;
    try { if (writer != null) writer.Dispose(); } catch { }
    try { if (hPC != IntPtr.Zero) ClosePseudoConsole(hPC); hPC = IntPtr.Zero; } catch { }
    try { if (procInfo.hThread != IntPtr.Zero) CloseHandle(procInfo.hThread); } catch { }
    try { if (procInfo.hProcess != IntPtr.Zero) CloseHandle(procInfo.hProcess); } catch { }
  }
}
"@


Add-Type -TypeDefinition $ConPtySource -Language CSharp
$Root = Join-Path ([IO.Path]::GetTempPath()) ("p118-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
$Ws = Join-Path $Root "ws"; New-Item -ItemType Directory -Force -Path $Ws | Out-Null
$env:BASHWINK_HOME = Join-Path $Root "home"
$Port = Get-Random -Minimum 49200 -Maximum 60000
$Server = Start-Process node -PassThru -NoNewWindow -ArgumentList "-e", "`"require('http').createServer((q,r)=>{q.resume();q.on('end',()=>{r.statusCode=401;r.end('{}')})}).listen($Port,'127.0.0.1')`""
Start-Sleep -Milliseconds 800
if ($Version -eq "alpha2") { $First = "no model selected"; $Ready = "mode:accept-edits" } else { $First = "Press Enter to set up a model"; $Ready = "Ask Bashwink anything" }
$Cr = "`r"; $Esc = [string][char]27
$Node = (Get-Command node).Source
$s = New-Object ConPtySession ("`"$Node`" `"$Js`""), $Ws, 153, 31
$Result = "unknown"
try {
  $s.WaitFor($First, 20000); Start-Sleep -Milliseconds 300
  $s.Send("/connect"); Start-Sleep -Milliseconds 200; $s.Send($Cr)
  $s.WaitFor("(or 'cancel'):", 15000); $s.Send("10" + $Cr)
  $s.WaitFor("Endpoint URL", 15000); $s.Send("http://127.0.0.1:$Port/v1" + $Cr)
  $s.WaitFor("Choose [1/2/3/4]", 15000); $s.Send("3" + $Cr)
  $s.WaitFor("Model ID", 15000); $s.Send("probe-model" + $Cr)
  $s.WaitFor("Save and use this model? [y/N]", 15000); $s.Send("y" + $Cr)
  $s.WaitFor($Ready, 15000); Start-Sleep -Milliseconds 300
  $s.Send("hi" + $Cr)
  $s.WaitFor("Trust this workspace", 15000); $s.Send("n" + $Cr)
  $s.WaitFor("Run /setup to repair? [y/N]", 20000); Start-Sleep -Milliseconds 500
  if ($Variant -like "arrow*") { $s.Send($Esc + "[D"); Start-Sleep -Milliseconds 300; $s.Send($Cr) } else { $s.Send("y" + $Cr) }
  $s.WaitFor("Select provider [1-48 or id] (or 'cancel'):", 15000); Start-Sleep -Milliseconds 700
  $Result = "FROZEN in the provider list"
  $s.Send($Esc + "[B"); $s.WaitFor("2) OpenRouter", 6000)
  $Result = "FROZEN after leaving the list"
  if ($Variant -like "*esc") { $s.Send($Esc) } else { $s.Send([string][char]4) }
  $s.WaitFor($Ready, 6000); $s.Send("zq7probe"); $s.WaitFor("zq7probe", 6000)
  $Result = "WORKS"
} catch { Write-Host $_.Exception.Message.Substring(0, [Math]::Min(300, $_.Exception.Message.Length)) } finally {
  Write-Host "RESULT version=$Version variant=$Variant node=$(node -v) : $Result"
  $t = $s.Transcript; Write-Host "LAST OUTPUT:"; Write-Host ($t.Substring([Math]::Max(0, $t.Length - 1200)) -replace "\x1b\[[0-9;?]*[A-Za-z]", "")
  try { Stop-Process -Id $Server.Id -Force } catch { }
  $s.Dispose()
}
