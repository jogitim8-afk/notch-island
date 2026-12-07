# One-shot: prints JSON of every Start-menu app ({ name, id }) and the apps pinned to Windows' taskbar.
# Icons come separately from icons.ps1 via shell:AppsFolder\<id>.
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$out = Get-StartApps | ForEach-Object { [pscustomobject]@{ name = $_.Name; id = $_.AppID } }

$pinDir = "$env:APPDATA\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"
$pins = @(Get-ChildItem $pinDir -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object { @{ name = $_.BaseName; lnk = $_.FullName } })

@{ apps = @($out); pins = $pins } | ConvertTo-Json -Compress -Depth 4
