@echo off
setlocal
title Avvio Giacenze Uvicorn
set "PYTHON_EXE=%LOCALAPPDATA%\Python\bin\python.exe"
if not exist "%PYTHON_EXE%" (
  echo Python non trovato in "%PYTHON_EXE%".
  pause
  exit /b 1
)
cd /d "%~dp0"
echo Server Uvicorn in ascolto su tutte le interfacce (0.0.0.0:8765).
echo Indirizzo PC: http://192.168.25.229:8765/
echo Indirizzo Tailscale: http://100.112.240.67:8765/
echo Premi Ctrl+C per fermare il server.
"%PYTHON_EXE%" -m uvicorn server_giacenze:app --host 0.0.0.0 --port 8765
if errorlevel 1 (
  echo.
  echo Impossibile avviare Giacenze. Leggi il messaggio sopra.
  pause
)
endlocal
