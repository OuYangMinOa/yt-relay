# yt-relay

YouTube 下載中繼。YouTube 擋資料中心（AWS）的 IP，所以伺服器上的服務不自己下載，
而是把下載工作交給家裡電腦上的 worker：worker 用那台電腦的網路跑 yt-dlp，下載好再傳回伺服器。

```
網站（ouyang_web）─┐  HTTP                     WebSocket（worker 主動連出去）
                   ├──────▶  hub（伺服器） ◀────────────────────────────  worker（家裡的電腦，可以很多台）
歐陽小俠（Discord）─┘  建工作、等結果、拿檔案      派工作 ▶ / ◀ 進度、結果、分段上傳檔案      └─ yt-dlp + ffmpeg
```

- **hub**（`src/hub/`）：跑在伺服器的 Docker 裡。呼叫端用 HTTP 建立工作，hub 派給有空的 worker，worker 把檔案傳回來後呼叫端再來拿。
- **worker**（`src/worker/`）：Node.js 22 以上就能跑，Windows 一行安裝。第一次啟動時從 GitHub 下載官方的 yt-dlp 執行檔（比對 SHA-256），
  之後每 12 小時（或下載出現不明錯誤時）自動 `yt-dlp -U`。ffmpeg 用 npm 的 `ffmpeg-static`。
  yt-dlp 解 YouTube 的簽章要 JavaScript 執行環境，直接用跑 worker 的 Node.js（`--js-runtimes node`）。

## 在 Windows 電腦上裝 worker

先跟伺服器拿 worker 金鑰（`/home/ubuntu/yt-relay/secrets.env` 的 `WORKER_TOKENS`，見[金鑰](#金鑰)），然後在 PowerShell：

```powershell
$env:YT_RELAY_TOKEN = '<worker 金鑰>'; irm https://raw.githubusercontent.com/OuYangMinOa/yt-relay/main/install.ps1 | iex
```

腳本會：沒有 Node.js 22 就用 winget 裝 LTS → `npm install -g` 這個 repo → 存設定 → 登記「登入 Windows 時在背景執行」的工作排程並馬上啟動。
再跑一次就是更新（金鑰會留著）。

```powershell
yt-relay worker status      # 設定、排程狀態、最近的 log
yt-relay worker uninstall   # 停止並移除排程（npm uninstall -g yt-relay 再把程式刪掉）
yt-relay worker             # 不用排程，直接在前景跑（Ctrl+C 結束）
yt-relay worker setup --name 書房電腦 --slots 2 --cookies C:\path\cookies.txt   # 改設定，之後要 install 一次重啟
```

- 設定、yt-dlp、暫存檔和 log 都在 `%LOCALAPPDATA%\yt-relay`（log 是 `worker.log`，超過 5 MB 換檔）。
- `--name` 是在伺服器上看到的名稱（預設是電腦名稱），`--slots` 是同時接幾個工作（預設 1）。
- `--cookies` 給 YouTube 的 cookies.txt（Netscape 格式），遇到「Sign in to confirm you're not a bot」時用得到。
- 工作排程用 `conhost --headless` 啟動，不會開任何視窗；掛掉的話一分鐘後自動重啟，斷線時自己重連（1 秒起跳，最多 1 分鐘一次；金鑰不對時 5 分鐘一次）。
- 不是 Windows 的話：`npm install -g https://github.com/OuYangMinOa/yt-relay/archive/refs/heads/main.tar.gz`，
  `yt-relay worker setup --token …` 之後用 systemd、launchd 或 pm2 跑 `yt-relay worker --log-file`。

## 部署 hub

push 到 main 時 GitHub Actions 會測試、建 image（`ghcr.io/ouyangminoa/yt-relay`），再把 `deploy/` 放到伺服器的
`/home/ubuntu/yt-relay` 跑 `deploy.sh`。repo 要設跟 ouyang_web、Xiao-Xia 一樣的 secrets：`SERVER_HOST`、`SERVER_USER`、`SSH_PRIVATE_KEY`（沒設就只建 image 不部署）。

hub 跟 ouyang_web 在同一台主機，共用 `ouyang-web` Docker 網路和 Traefik：

| 誰 | 怎麼連 |
| --- | --- |
| 網站（ouyang_web 的容器） | `http://yt-relay:8080` |
| 歐陽小俠（主機上的 systemd） | `http://127.0.0.1:9040` |
| worker（外面） | `https://ouyang.app/yt-relay/worker/…`，Traefik 只轉 `/yt-relay/worker/` 底下，呼叫端的 `/api/` 不對外 |

### 金鑰

第一次部署時 `deploy.sh` 產生 `secrets.env`（只在伺服器上，不進 git）：

```
CLIENT_TOKENS=web:<64 字>,xiaoxia:<64 字>     呼叫端，名稱:金鑰，逗號分隔
WORKER_TOKENS=home:<64 字>                    worker，名稱:金鑰，逗號分隔
```

- 網站的 `YT_RELAY_TOKEN` 放 `web` 那把（ouyang_web 的 `secrets.env`），歐陽小俠的放 `xiaoxia` 那把（Xiao-Xia 的 `.env`）。
- 每台 worker 可以各給一把，要停掉某一台就把它的刪掉。改完 `cd ~/yt-relay && docker compose up -d` 生效。

### 環境變數

| 變數 | 預設 | |
| --- | --- | --- |
| `CLIENT_TOKENS`、`WORKER_TOKENS` | （必填） | 見上面；金鑰至少 16 個字 |
| `PORT` | 8080 | |
| `DATA_DIR` | 系統暫存資料夾 | 下載好的檔案，hub 啟動時清空 |
| `KEEP_MINUTES` | 60 | 下載好的檔案留多久 |
| `MAX_STORAGE_MB` | 4096 | 所有檔案加起來的上限，超過就先刪最舊的 |
| `MAX_FILE_MB` | 1024 | 單一檔案的上限 |
| `MAX_DURATION_MINUTES` | 240 | 影片長度的上限 |
| `JOB_TIMEOUT_MINUTES` | 20 | 一個工作在 worker 上最多跑多久 |
| `QUEUE_TIMEOUT_MINUTES` | 10 | 排隊多久還沒輪到就放棄 |

## API（給呼叫端）

每個請求都要 `Authorization: Bearer <CLIENT_TOKENS 其中一把>`。錯誤一律是 `{"error": {"code", "message", "detail"?}}`。

```
POST   /api/jobs           {"kind", "url", "maxDuration"?, "maxHeight"?, "maxBytes"?, "playlistEnd"?}
                           → 202 工作（新的）／200 工作（同樣的請求已經有了，直接共用）
                           → 400 bad_request（不是 YouTube 網址）／503 no_worker（沒有 worker 連著）
GET    /api/jobs/{id}?wait=秒   工作；wait（最多 120）會等到結束或時間到才回（長輪詢）
GET    /api/jobs/{id}/file      下載好的檔案，支援 Range（HEAD 也可以）
DELETE /api/jobs/{id}           取消（跑到一半會叫 worker 停下來）並刪掉檔案
GET    /api/workers             {"version", "queued", "running", "workers": [{name, version, ytdlp, kinds, slots, busy, connectedAt, done, failed}]}
GET    /healthz                 不用金鑰
```

- `kind`：`video`（H.264 + AAC 的 mp4，最高 `maxHeight`，預設 1080p，iPhone 相簿收得下）、`audio`（m4a，沒有才用其他格式）、
  `info`（只拿資訊；網址有 `list=` 就是播放清單，最多 `playlistEnd` 首，預設 100）。
- 網址只認 youtube.com／youtu.be 的影片和清單，hub 用 id 自己組網址再交給 worker，不直接傳呼叫端給的字串。
- 工作：

  ```json
  {"id", "kind", "url", "status": "queued|running|done|failed", "createdAt", "worker", "attempts",
   "progress": {"stage": "download|upload", "percent", "downloaded", "total", "speed", "eta"},
   "result": {"id", "title", "uploader", "duration", "thumbnail", "width", "height", "ext", "size"},
   "error": {"code", "message", "detail"}}
  ```

  `info` 的 `result` 沒有 width／height／ext／size，多了 `type`（`playlist` 或 `video`）和 `entries: [{id, title, uploader, duration}]`。
- 失敗的 `code`：`no_worker`、`age_restricted`、`blocked`（YouTube 擋下那台電腦）、`unavailable`（私人、會員限定、已刪除）、
  `not_started`（直播或首播還沒開始）、`live`、`too_long`、`too_large`、`timeout`、`worker_lost`、`cancelled`、`failed`。
- 排程：先來先做；挑還沒試過這個工作的 worker 裡最閒的。`blocked`、`failed` 會換一台沒試過的再試，
  worker 斷線的會排回去等（一直沒有 worker 的話 1 分鐘後放棄，回 `no_worker`），同一個工作最多派 3 次。影片本身的問題（年齡限制、太長…）不重試。
- 下載好的檔案留 1 小時，失敗的工作留 10 分鐘讓呼叫端查原因。**工作只放在記憶體，hub 重開（換版）時全部不見。**

## worker 協定

`GET /worker/ws` 升級成 WebSocket，`Authorization: Bearer <WORKER_TOKENS 其中一把>`。訊息都是 JSON：

```
worker → hub  {type:"hello", name, version, ytdlp, kinds:["video","audio","info"], slots}
              {type:"progress", job, stage, percent, downloaded, total, speed, eta}
              {type:"result", job, result}            檔案要先傳完
              {type:"failed", job, code, message}
hub → worker  {type:"welcome", version}
              {type:"job", job:{id, kind, url, options:{maxDuration, maxBytes, maxHeight?, playlistEnd?}, upload:{path, key}}}
              {type:"cancel", job}
```

檔案分段 `PUT {upload.path}`（`x-upload-key`、`x-file-ext`、`x-offset`、`x-total`，一段最多 64 MB，worker 用 8 MB），
一段一個請求，才不會被 Traefik 的請求時間上限（v3 預設 60 秒）切斷。回 204 和 `x-received`；位置不對回 409 和 `{received}`，從那裡接著傳。
hub 每 25 秒 ping 一次，60 秒沒回應就斷線；worker 70 秒沒收到任何東西也會自己斷線重連。

## 開發

```shell
npm install
npm test        # node:test；worker 的測試用 test/fixtures/fake-yt-dlp.js 當 yt-dlp

# 本機跑一套
CLIENT_TOKENS=web:local-client-token-123456 WORKER_TOKENS=home:local-worker-token-123456 PORT=9040 node bin/yt-relay.js hub
node bin/yt-relay.js worker --hub http://127.0.0.1:9040 --token local-worker-token-123456
curl -H 'authorization: Bearer local-client-token-123456' -H 'content-type: application/json' \
  -d '{"kind":"video","url":"https://youtu.be/jNQXAC9IVRw"}' http://127.0.0.1:9040/api/jobs
```
