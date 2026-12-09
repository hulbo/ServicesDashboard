# 이 PID의 최상위 창 제목을 한 줄에 하나씩 출력한다 (제목이 있는 창만, 최소화한 창 포함, 숨은 창 제외).
# 네이티브 대화상자(예: 업데이트할지 묻는 창)가 떴는지 확인할 때 쓴다. 창을 건드리지는 않는다.
param([int]$ProcId)
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class SdE2eTitles {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
  public static List<string> Of(uint target) {
    var list = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      if (pid == target && IsWindowVisible(h)) {
        var sb = new StringBuilder(512); GetWindowText(h, sb, 512);
        if (sb.Length > 0) list.Add(sb.ToString());
      }
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
[Console]::OutputEncoding = [Text.Encoding]::UTF8
[SdE2eTitles]::Of([uint32]$ProcId) | ForEach-Object { $_ }
