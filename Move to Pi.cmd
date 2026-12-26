@echo off
rem Moves the hub with all its data from this PC to the Raspberry Pi. Asks before it does anything.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0pi\move-to-pi.ps1"
