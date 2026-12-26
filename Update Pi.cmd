@echo off
rem Sends changed code and sounds from this folder to the hub on the Raspberry Pi. Data stays as it is.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pi\move-to-pi.ps1" -Update
