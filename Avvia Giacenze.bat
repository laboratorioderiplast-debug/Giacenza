@echo off
setlocal
title Avvio Giacenze Magazzino
set "PYTHON_EXE=%LOCALAPPDATA%\Python\bin\python.exe"
if not exist "%PYTHON_EXE%" (
  echo Python non trovato in "%PYTHON_EXE%".
  pause
  exit /b 1
)
cd /d "%~dp0"
echo Server Uvicorn locale: http://127.0.0.1:8765/
"%PYTHON_EXE%" -m uvicorn server_giacenze:app --host 127.0.0.1 --port 8765
if errorlevel 1 (
  echo.
  echo Impossibile avviare Giacenze. Leggi il messaggio sopra.
  pause
)
endlocal
