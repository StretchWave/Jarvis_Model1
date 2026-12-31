@echo off
setlocal
cd /d "%~dp0.."
pushd "%ProgramFiles(x86)%\Microsoft Visual Studio\Installer" || exit /b 1
for /f "tokens=*" %%i in ('vswhere.exe -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath') do set "VSROOT=%%i"
popd
if not defined VSROOT exit /b 1
call "%VSROOT%\VC\Auxiliary\Build\vcvars64.bat" >nul || exit /b 1
cl /nologo /std:c++17 /O2 /MT /EHsc /DUNICODE /D_UNICODE src\sandbox\windows\launch.cpp /Fo"node_modules\jarvis-launch.obj" /Fe:src\sandbox\windows\launch.exe ole32.lib OneCore.lib
