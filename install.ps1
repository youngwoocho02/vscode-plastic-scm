$ErrorActionPreference = "Stop"

$repo = "youngwoocho02/vscode-plastic-scm"
$release = Invoke-RestMethod "https://api.github.com/repos/$repo/releases/latest"
$asset = $release.assets | Where-Object { $_.name -match '^plastic-scm-diff-viewer(-[0-9.]+)?\.vsix$' } | Select-Object -First 1
if (!$asset) { throw "No Plastic SCM package found in the latest release." }
$vsix = Join-Path $env:TEMP "$([guid]::NewGuid()).vsix"

try {
    Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $vsix -UseBasicParsing
    code --install-extension $vsix
    if ($LASTEXITCODE -ne 0) { throw "VS Code installation failed." }
} finally {
    if (Test-Path -LiteralPath $vsix) { Remove-Item -LiteralPath $vsix }
}
