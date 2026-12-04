@echo off
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
    echo [ERROR] No se encontro .venv en esta carpeta.
    echo Ejecuta primero:
    echo   python -m venv .venv
    echo   .venv\Scripts\pip install -r requirements.txt
    pause
    exit /b 1
)
echo Iniciando servicio web de Ocultamiento Vision en http://127.0.0.1:8080 ...
".venv\Scripts\python.exe" -u app\server.py --source 0 --port 8080
pause
