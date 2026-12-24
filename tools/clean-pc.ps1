# Installs, looks at and removes the app the way anyone would, on a PC without Node.js and .NET.
# It changes the PC it runs on, so it is meant for GitHub's test machines and refuses to run elsewhere.
param([Parameter(Mandatory)] [string] $Setup)
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This is for a test machine that is thrown away afterwards.' }
function Assert($what, $ok) { if (-not $ok) { throw "FAIL $what" }; Write-Host "PASS $what" }
# Not Start-Process -Wait: that would also wait for the app, which setup leaves running.
function Invoke-Setup($file, $options) {
    $run = Start-Process $file $options -PassThru
    $null = $run.Handle # without it Windows PowerShell forgets the exit code
    if (-not $run.WaitForExit(300000)) { throw "FAIL $file did not end within five minutes" }
    $run.ExitCode
}

# These machines come with both. Anything that still looks for them has to fail here.
Get-Process dotnet, node -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$env:ProgramFiles\*" } | Stop-Process -Force -ErrorAction SilentlyContinue
foreach ($name in 'nodejs', 'dotnet') { if (Test-Path "$env:ProgramFiles\$name") { Rename-Item "$env:ProgramFiles\$name" "$name-hidden" } }
$env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
Get-ChildItem env: | Where-Object Name -match '^(DOTNET|NODE|GATEWAY|THRIFTYPIGGY)' | ForEach-Object { Remove-Item "env:$($_.Name)" }
Assert 'there is no Node.js and no .NET here' (-not (Get-Command node, dotnet -ErrorAction SilentlyContinue) -and -not (Test-Path "$env:ProgramFiles\dotnet"))

$target = "$env:LOCALAPPDATA\Programs\ThriftyPiggy"
$started = Get-Date
$code = Invoke-Setup $Setup '--quiet'
Assert "installs ($([int]((Get-Date) - $started).TotalSeconds) s)" ($code -eq 0)
$port = [regex]::Match((Get-Content "$target\.env" -Raw), 'GATEWAY_PORT=(\d+)').Groups[1].Value
Assert "picks a port of its own ($port)" ($port -like '478*')
$health = Invoke-RestMethod "http://127.0.0.1:$port/healthz"
Assert "the gateway runs version $($health.version)" ($health.status -eq 'ok')
Assert 'with the Node.js that came along' ((Get-Process -Id $health.pid).Path -eq "$target\node\node.exe")
$overview = Invoke-RestMethod "http://127.0.0.1:$port/api/overview"
Assert 'the first-run guide is up next' ($overview.gateway.welcomed -eq $false)
$apps = Invoke-RestMethod "http://127.0.0.1:$port/api/apps"
Assert 'the document reader is there' ($apps.documents -eq $true)
Assert 'the app is in the tray' ($null -ne (Get-Process ThriftyPiggy -ErrorAction SilentlyContinue))
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ThriftyPiggy'
Assert 'Windows lists it' ((Get-ItemProperty $key).DisplayVersion -eq $health.version)
$link = "$([Environment]::GetFolderPath('Programs'))\ThriftyPiggy.lnk"
Assert 'it is in the Start menu' (Test-Path $link)

# A document, read by the reader that came along.
$page = "$env:TEMP\note.html"
Set-Content $page '<html><body><p>The meeting is on Thursday at nine.</p></body></html>' -Encoding utf8
$read = Invoke-RestMethod "http://127.0.0.1:$port/api/documents/ask" -Method Post -Headers @{ 'x-scaledown-app' = '1' } -Body (@{ path = $page } | ConvertTo-Json)
Assert 'it reads a document' ($read.text -match 'Thursday at nine')

$code = Invoke-Setup "$target\Uninstall.exe" '--uninstall --quiet'
Assert 'uninstalls' ($code -eq 0)
Assert 'and leaves only the key, settings and history' (-not (Test-Path "$target\app") -and -not (Test-Path "$target\node") -and -not (Test-Path $key) -and -not (Test-Path $link))
