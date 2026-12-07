@echo off
cd /d "%~dp0"
set "PY_BIN="
if exist ".venv\Scripts\python.exe" set "PY_BIN=.venv\Scripts\python.exe"
if not defined PY_BIN if exist "..\.venv-vision\Scripts\python.exe" set "PY_BIN=..\.venv-vision\Scripts\python.exe"
if not defined PY_BIN (
    echo [ERROR] No se encontro el entorno virtual de Python ^(.venv o ..\.venv-vision^).
    echo Ejecuta iniciar_todo.bat en la raiz del repositorio o:
    echo   python -m venv ..\.venv-vision
    echo   ..\.venv-vision\Scripts\pip install -r requirements.txt
    pause
    exit /b 1
)
echo Iniciando servicio web de Ocultamiento Vision en http://127.0.0.1:8080 (camara automatica)...
"%PY_BIN%" -u app\server.py --source auto --port 8080
pause
