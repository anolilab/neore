# Makes sure Visual Studio has clang-cl, which builds the speech helpers for Windows on ARM: ggml cannot be built for ARM with MSVC without
# tuning it for the build machine. The component is part of the "Desktop development with C++" workload; where a runner's image lacks it, it is
# added with the installer.
$installer = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer"
$path = & "$installer\vswhere.exe" -latest -products * -property installationPath

function Find-Clang {
    Get-ChildItem -Path $path -Recurse -Filter clang-cl.exe -ErrorAction SilentlyContinue | Select-Object -First 1
}

$clang = Find-Clang

if (-not $clang) {
    Start-Process -FilePath "$installer\setup.exe" -Wait -ArgumentList @(
        "modify", "--installPath", "`"$path`"", "--quiet", "--norestart", "--noUpdateInstaller",
        "--add", "Microsoft.VisualStudio.Component.VC.Llvm.Clang",
        "--add", "Microsoft.VisualStudio.Component.VC.Llvm.ClangToolset"
    )
    $clang = Find-Clang
}

if (-not $clang) { throw "clang-cl.exe is not installed" }

Write-Host "Visual Studio: $path"
Write-Host "clang-cl: $($clang.FullName)"
