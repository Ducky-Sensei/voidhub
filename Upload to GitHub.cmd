@echo off
rem Uploads the code of this folder to GitHub. Never sends logins, backups or licensed fonts.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0upload-to-github.ps1"
