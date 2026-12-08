@echo off
title Google Flow Multi-Account Auto-Registration
chcp 65001 > nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0login_all_accounts.ps1"
