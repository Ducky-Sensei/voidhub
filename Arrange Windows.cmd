@echo off
rem Puts dashboard, browser, OBS and Discord back into the 2x2 grid on the right monitor (starts missing ones).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0arrange-windows.ps1" -WaitSeconds 20
schtasks /run /tn "Void - arrange windows" >nul 2>&1
