# AnimeSub Studio - Windows External Tool Checker
$tools = @(
  @{ Name = "mkvmerge"; Hint = "winget install MoritzBunkus.MKVToolNix" },
  @{ Name = "mkvextract"; Hint = "Included with MKVToolNix" },
  @{ Name = "ffmpeg"; Hint = "winget install Gyan.FFmpeg" },
  @{ Name = "ffprobe"; Hint = "Included with Gyan.FFmpeg" },
  @{ Name = "aria2c"; Hint = "winget install aria2.aria2" }
)

Write-Host "=== AnimeSub Studio Dependency Check ===" -ForegroundColor Cyan
foreach ($t in $tools) {
  $cmd = Get-Command $t.Name -ErrorAction SilentlyContinue
  if ($cmd) {
    Write-Host "[OK] $($t.Name): $($cmd.Source)" -ForegroundColor Green
  } else {
    Write-Host "[MISSING] $($t.Name) -> Install: $($t.Hint)" -ForegroundColor Yellow
  }
}
