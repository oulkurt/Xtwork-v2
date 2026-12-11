@echo off
setlocal
set "RUNTIME_DIR=%~dp0"
"%RUNTIME_DIR%..\..\node\bin\node.exe" "%RUNTIME_DIR%launch.mjs" %*
exit /b %ERRORLEVEL%
