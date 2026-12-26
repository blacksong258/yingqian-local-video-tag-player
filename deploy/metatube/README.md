# Metatube Server 部署与接入说明

这份说明按你给的教程（`021_metatube server`）整理，并补了两处教程没写、但在国内几乎一定会卡住的地方：
**容器怎么出网** 和 **影签怎么接上去**。

---

## 一、这台电脑的现实情况

| 项目 | 状态 | 影响 |
| --- | --- | --- |
| Docker | **未安装** | 教程的 `docker run` / `docker compose` 都跑不了，必须先装 Docker Desktop |
| WSL2 | 被系统策略禁用 | Docker Desktop 需要它，安装时会提示开启（可能要重启一次） |
| javbus / javdb | 直连不通，走代理可以 | 必须给容器配代理，否则 metatube 一个源都刮不出来 |

所以顺序是：**装 Docker → 给容器配代理 → 影签填地址**。三步都在下面。

---

## 二、装 Docker Desktop

1. 打开 <https://www.docker.com/products/docker-desktop/> 下载 Windows 版并安装（约 600MB）。
2. 安装过程会要求开启 WSL2 / Hyper-V，同意，装完**重启一次**。
3. 启动 Docker Desktop，等左下角小鲸鱼图标变成绿色（Engine running）。

装好后在命令行里验证：

```bat
docker --version
docker info
```

---

## 三、启动 metatube

进到本目录（`deploy/metatube/`），双击 **`启动metatube.bat`**，它等价于：

```bat
docker compose up -d
```

或者手动跑教程里的方案 A：

```bat
mkdir config
docker run -d -p 8888:8080 -v "%cd%/config:/config" --name metatube ^
  ghcr.io/metatube-community/metatube-server:latest -dsn /config/metatube.db
```

带 Token（推荐，防止局域网里被别人白用）：

```bat
docker run -d -p 8888:8080 -v "%cd%/config:/config" --name metatube ^
  ghcr.io/metatube-community/metatube-server:latest -dsn /config/metatube.db -token your_secure_token
```

启动后浏览器打开 <http://127.0.0.1:8888>，能看到页面就成功了。

> ghcr.io 拉取失败基本是网络问题：先挂上代理再拉，或在 Docker Desktop 的
> Settings → Docker Engine 里加国内镜像源。

---

## 四、让容器能出网（**这一步不做，刮削一定没结果**）

容器里的 metatube 要去访问 javbus、javdb 这些站，而它们是墙外站。

`docker-compose.yml` 里已经预置了这两行：

```yaml
environment:
  - HTTP_PROXY=http://host.docker.internal:7897
  - HTTPS_PROXY=http://host.docker.internal:7897
```

含义：容器把请求转发给**宿主机**的代理。要生效需要同时满足两点：

1. **端口对得上**：`7897` 是 Clash Verge 的默认混合端口。你用别的客户端要改：
   - Clash for Windows：`7890`
   - v2rayN：`10809`（HTTP）或 `10808`（SOCKS）
   - 查法：代理软件设置页里的「HTTP 端口 / 混合端口」
2. **代理软件允许局域网连接**：Clash Verge → 设置 → 打开「允许局域网连接 / Allow LAN」。
   不开的话容器连不进来，表现为 metatube 日志里一堆 `connection refused`。

验证容器真的能出网：

```bat
docker exec -it metatube wget -qO- --timeout=8 https://www.javbus.com/ | more
```

有 HTML 出来就通了；报错就回去检查端口和 Allow LAN。

> 代理软件不方便开 LAN 的话，另一个办法是在代理里开 **TUN 模式（虚拟网卡）**，
> 这样容器流量会被透明接管，然后把 compose 里那两行 `HTTP_PROXY` 删掉。

---

## 五、在影签里接入

1. 打开影签 → 左侧「刮削」。
2. 找到 **「Metatube Server（需先部署服务）」** 这一项，点右边的 👁 图标启用。
3. 点「编辑」，填两个字段：
   - **服务地址**：`http://127.0.0.1:8888`（装在别的机器上就填那台机器的 IP，如 `http://192.168.1.10:8888`）
   - **Token**：启动时 `-token` 设的值；没设就留空
4. 点「测试」，输入一个番号（如 `SSIS-001`）看能不能拿到结果。
5. 到视频上右键 →「刮削信息」，或者在播放页右侧点「开始刮削」。检索框会自动填好文件名里的番号。

> 影签同时内置了 **JavBus 直连刮削**（不依赖 Docker），
> 只要「设置 → 网络」里的代理通，它就能直接用。两条路可以同时启用，先出结果的排前面。

---

## 六、常见问题

**Q：插件/接口状态不对，或 404**
服务端和接口版本不匹配。`docker pull ghcr.io/metatube-community/metatube-server:latest` 拉最新版再重启：
`docker compose down && docker compose up -d`。

**Q：刮削一直转圈没结果**
按顺序查：
1. `docker logs -f metatube` 看有没有收到请求 —— 没收到说明影签地址填错（端口/IP）；
2. 收到了但报错 —— 基本都是容器出网问题，回到第四节；
3. 有结果但标题不对 —— 文件名里番号不清晰，刮削对话框里手动改关键词。

**Q：能刮到标题但没封面**
封面图走的域名可能和主站不同（如 `pics.dmm.co.jp`），容器代理要能访问它；
影签这边下载海报也是走同一个代理（设置 → 网络）。

**Q：不想装 Docker 了**
那就用内置的 JavBus 源，只需保证「设置 → 网络」的代理可用，效果对本库里的番号视频已经够用。

---

## 七、目录说明

```
deploy/metatube/
├─ docker-compose.yml      容器编排（SQLite 版；文末注释里是教程的 Postgres 版）
├─ 启动metatube.bat        一键启动，会检查 Docker 是否就绪并打印日志
├─ README.md               本文件
└─ config/                 首次启动后自动生成，存放 metatube.db（别删）
```
