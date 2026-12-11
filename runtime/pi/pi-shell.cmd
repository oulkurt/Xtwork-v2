@echo off
setlocal
set "XTWORK_MODEL_GATEWAY_TOKEN="
set "XTWORK_MODEL_UPSTREAM_KEY_FILE="
set "T3_MCP_BEARER_TOKEN="
set "T3_MCP_URL="
if exist "%ProgramFiles%\Git\bin\bash.exe" (
  "%ProgramFiles%\Git\bin\bash.exe" %*
  exit /b %ERRORLEVEL%
)
if exist "%ProgramFiles(x86)%\Git\bin\bash.exe" (
  "%ProgramFiles(x86)%\Git\bin\bash.exe" %*
  exit /b %ERRORLEVEL%
)
if exist "%LocalAppData%\Programs\Git\bin\bash.exe" (
  "%LocalAppData%\Programs\Git\bin\bash.exe" %*
  exit /b %ERRORLEVEL%
)
for /f "delims=" %%I in ('where bash.exe 2^>nul') do (
  "%%I" %*
  exit /b %ERRORLEVEL%
)
if /i "%~1"=="-c" (
  "%ComSpec%" /d /s /c %2 %3 %4 %5 %6 %7 %8 %9
  exit /b %ERRORLEVEL%
)
"%ComSpec%" /d /c %*
exit /b %ERRORLEVEL%
