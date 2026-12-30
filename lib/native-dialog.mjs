/**
 * Stage 5 Upload Fallback: Windows native File Open Dialog (#32770) handler.
 *
 * Used ONLY when a modern website calls `window.showOpenFilePicker()` (File System
 * Access API) or opens a real OS file chooser that bypasses CDP `Page.fileChooserOpened`.
 *
 * Pure built-in Windows PowerShell + UIAutomationClient (zero Python / native addons).
 * Scoped strictly to Chrome/Edge `#32770` Open File dialogs.
 */

import { execFile } from 'node:child_process';
import path from 'node:path';

export function attachViaNativeWindowsDialog(paths, { timeoutMs = 8000 } = {}) {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: false, reason: 'native-dialog-only-supported-on-win32' });
  }
  const absPaths = paths.map((p) => path.resolve(p));
  // Windows multi-file format in #32770 File Name box: `"file1" "file2"` when in same dir, or full path for single file
  const formatted = absPaths.length === 1
    ? absPaths[0]
    : absPaths.map((p) => `"${p}"`).join(' ');

  const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$targetText = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(formatted, 'utf8').toString('base64')}'))
$deadline = [DateTime]::UtcNow.AddMilliseconds(${Math.max(1500, Math.min(timeoutMs, 15000))})
$root = [System.Windows.Automation.AutomationElement]::RootElement
$foundDialog = $null

while ([DateTime]::UtcNow -lt $deadline) {
  $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ClassNameProperty, '#32770')
  $dialogs = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
  foreach ($d in $dialogs) {
    try {
      $pidVal = $d.Current.ProcessId
      $proc = Get-Process -Id $pidVal -ErrorAction SilentlyContinue
      if ($proc -and ($proc.ProcessName -match '^(chrome|msedge|brave)$')) {
        $editCond = New-Object System.Windows.Automation.AndCondition(
          (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)),
          (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, '1148'))
        )
        $edit = $d.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $editCond)
        if ($edit) {
          $foundDialog = $d
          $vp = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
          $vp.SetValue($targetText)
          Start-Sleep -Milliseconds 120
          $btnCond = New-Object System.Windows.Automation.AndCondition(
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)),
            (New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, '1'))
          )
          $openBtn = $d.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $btnCond)
          if ($openBtn) {
            $ip = $openBtn.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
            $ip.Invoke()
            Write-Output '{"ok":true,"via":"win32-uia-32770"}'
            exit 0
          }
        }
      }
    } catch {}
  }
  Start-Sleep -Milliseconds 150
}
Write-Output '{"ok":false,"reason":"no-chrome-file-dialog-detected"}'
exit 0
`;

  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  const ps = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  return new Promise((resolve) => {
    execFile(
      ps,
      ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
      { timeout: timeoutMs + 3000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, reason: err.message || 'powershell-failed' });
          return;
        }
        try {
          const line = String(stdout || '').trim().split(/\r?\n/).pop() || '{}';
          resolve(JSON.parse(line));
        } catch {
          resolve({ ok: false, reason: 'invalid-uia-output' });
        }
      },
    );
  });
}
