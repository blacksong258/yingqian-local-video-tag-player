@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

echo ============================================
echo   Metatube Server 启动器
echo ============================================
echo.

where docker >nul 2>nul
if errorlevel 1 (
  echo [X] 没有找到 docker 命令。
  echo     请先安装 Docker Desktop： https://www.docker.com/products/docker-desktop/
  echo     安装后启动 Docker Desktop，等右下角小鲸鱼变绿再运行本脚本。
  echo.
  pause
  exit /b 1
)

docker info >nul 2>nul
if errorlevel 1 (
  echo [X] Docker 已安装，但引擎没在运行。
  echo     请打开 Docker Desktop，等它完全启动后重试。
  echo.
  pause
  exit /b 1
)

if not exist "config" mkdir "config"

echo [1/2] 拉取并启动容器（首次会下载约 100MB，请耐心等待）...
docker compose up -d
if errorlevel 1 (
  echo.
  echo [!] 如果报错里出现 ghcr.io 拉取失败，是网络问题。可以试试：
  echo     在 Docker Desktop - Settings - Docker Engine 里配置镜像加速，
  echo     或者先挂上代理再重试。
  echo.
  pause
  exit /b 1
)

echo.
echo [2/2] 等待服务就绪...
timeout /t 6 /nobreak >nul
docker logs --tail 15 metatube 2>nul

echo.
echo ============================================
echo   完成。浏览器打开：  http://127.0.0.1:8888
echo   然后回到影签 -^> 刮削 -^> 启用「Metatube Server」源
echo ============================================
echo.
echo 停止服务：docker compose down
echo 查看日志：docker logs -f metatube
echo.
start "" http://127.0.0.1:8888
pause
