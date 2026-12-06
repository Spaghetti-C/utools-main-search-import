$ErrorActionPreference = 'Stop'

$files = @('plugin.json', 'index.html', 'main.js', 'preload.js', 'app-icon.png')
$destination = Join-Path $PSScriptRoot 'dist'

foreach ($file in $files) {
    if (!(Test-Path -LiteralPath (Join-Path $PSScriptRoot $file) -PathType Leaf)) {
        throw "Missing plugin file: $file"
    }
}

if (!(Test-Path -LiteralPath $destination)) {
    New-Item -ItemType Directory -Path $destination | Out-Null
}
$directory = Get-Item -LiteralPath $destination -Force
if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "Expected a regular directory: $destination"
}
foreach ($item in Get-ChildItem -LiteralPath $destination -Force) {
    if ($item.PSIsContainer -or $item.Name -notin $files -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Unexpected entry in release directory: $($item.Name)"
    }
}

foreach ($file in $files) {
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $file) -Destination (Join-Path $destination $file) -Force
}
Write-Output $destination
