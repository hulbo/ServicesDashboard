# 시험용 앱 창(이 PID의 창)만 최소화한다. 다른 창은 건드리지 않는다.
# 첫 표시 때 창이 다시 보일 수 있어, 최소화 상태가 연달아 확인될 때까지 다시 적용한다.
param([int]$ProcId)
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class SdE2eWindow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
}
"@
# 창이 아직 없거나 프로세스가 끝났으면 조용히 알리고 끝낸다 (시험 쪽에서 연결 끊김으로 드러난다)
$h = [IntPtr]::Zero
for ($i = 0; $i -lt 100 -and $h -eq [IntPtr]::Zero; $i++) {
  $p = Get-Process -Id $ProcId -ErrorAction SilentlyContinue
  if (-not $p) { "iconic=no-process"; exit 0 }
  if ($p.MainWindowHandle -ne [IntPtr]::Zero) { $h = $p.MainWindowHandle } else { Start-Sleep -Milliseconds 100 }
}
if ($h -eq [IntPtr]::Zero) { "iconic=no-window"; exit 0 }
$ok = 0
for ($i = 0; $i -lt 60 -and $ok -lt 6; $i++) {
  if ([SdE2eWindow]::IsIconic($h)) { $ok++ } else { $ok = 0; [SdE2eWindow]::ShowWindow($h, 7) | Out-Null }  # SW_SHOWMINNOACTIVE
  Start-Sleep -Milliseconds 150
}
"iconic=$([SdE2eWindow]::IsIconic($h))"
