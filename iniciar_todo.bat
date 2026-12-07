@echo off
setlocal
cd /d "%~dp0"

echo ============================================================
echo   Estacion de Autocobro IoT - Inicio Automatico Completo
echo   (Dashboard Web + Microservicio Camara Vision IA)
echo ============================================================

if not exist ".venv-vision\Scripts\python.exe" if not exist "deploy_web\.venv\Scripts\python.exe" (
    echo [1/2] Creando entorno virtual persistente de Vision IA en .venv-vision ...
    python -m venv ".venv-vision"
    if errorlevel 1 (
        echo [ERROR] No se pudo crear el entorno virtual de Python.
        pause
        exit /b 1
    )
    ".venv-vision\Scripts\python.exe" -m pip install --upgrade pip
    ".venv-vision\Scripts\python.exe" -m pip install -r "deploy_web\requirements.txt"
    if errorlevel 1 (
        echo [ERROR] Fallo la instalacion de dependencias en deploy_web.
        pause
        exit /b 1
    )
)

if not exist "dashboard\node_modules" (
    echo [1/2] Instalando dependencias del dashboard ...
    pushd dashboard
    call npm install
    popd
)

echo [2/2] Iniciando Dashboard + Camara Vision IA automaticamente...
cd /d "%~dp0dashboard"
call npm run dev
endlocal
