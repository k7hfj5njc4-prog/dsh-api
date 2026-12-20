@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo ============================================
echo  dsh-model-fetch 2.3.0 一键修复 ^& 安装
echo ============================================
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0fix-source.ps1"
echo.
pause
