# 輕傳（LightSend）

極輕量、全平台免安裝的檔案與文字快傳工具。**零外部 CDN、零 Google 字型、零 Google STUN**，手機與電腦開瀏覽器就能互傳 100MB 以內檔案與文字，並針對中國內地免翻牆與微信瀏覽器環境最佳化。

## 靜態網頁直連版（GitHub Pages 免架伺服器）

本目錄根層（`index.html`、`app.js`、`p2p-codec.mjs`、`signal-hub.mjs`）可直接透過 GitHub Pages 部署使用：

- **快速模式（預設）**：自動產生 **6 位英數配對碼**（排除 `0/O/1/I/L`）與 **一掃即連 QR Code**（`#r=<code>.<secret>`）。握手期間僅透過免費公共 WSS 節點（EMQX / HiveMQ）傳遞 **AES-256-GCM 端對端加密** 信令，WebRTC DTLS 直連建立後**立即斷開信令節點**，檔案與文字全程不經任何伺服器，連上後顯示雙方對稱 4 位 **DTLS 安全碼**。
- **純離線備用模式**：完全不連外網，使用精簡二進位 `c2.` 編碼（確認碼約 110–150 字元，相容舊版 `z1.`/`p1.`）。

## 核心特色（Go 單一執行檔／自架伺服器版）

- **接收端完全免安裝**：掃描 QR Code 或輸入 6 位取件碼即可在瀏覽器直接下載。
- **傳送端也支援手機**：
  - **跨網快傳（預設）**：2 MB 分片上傳（自動重試、低記憶體佔用），傳完即可切去微信傳連結或鎖屏；支援斷點續傳下載與多檔自動打包 ZIP（Store 模式）。
  - **區網直連（WebRTC P2P）**：使用國內可用 STUN（騰訊 / 小米 / B 站），同 Wi-Fi 點對點直傳、不佔伺服器空間；若連線較慢，可一鍵自動切換至跨網快傳，接收端無須重輸取件碼。
- **微信瀏覽器相容**：自動偵測微信內建瀏覽器，圖片可直接預覽長按儲存，壓縮檔與其他檔案會提示在系統瀏覽器開啟下載。
- **安全與隱私防護**：
  - 強制 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` 與嚴格 CSP（禁止外部資源與內嵌腳本）。
  - 可設定 4–12 位取件密碼（加鹽 SHA-256、連續錯誤 5 次自動銷毀）。
  - 可開啟「閱後即焚」（下載完成或讀取文字 1 次後立即刪除）。
  - 到期自動清除 + 手動「立即銷毀」+ 總暫存空間上限防護 + IP 防暴力試碼限流。

---

## 三步驟免費部署指南（免 Google Cloud）

先將本資料夾上傳到你自己的 GitHub 倉庫（公開或私人皆可），然後任選一個免費平台即可：

### 方案 1：Northflank Sandbox（推薦：免綁卡、24 小時不休眠）

1. 登入 [Northflank](https://northflank.com/) 並建立一個免費 **Sandbox** 專案。
2. 點擊 **Create Service → Combined**，連接你的 GitHub 倉庫，Build 方式選擇 **Dockerfile**。
3. 確認對外 Port 為 `8080`（預設已設定）、啟用公開 HTTPS，等待約 1–2 分鐘建置完成即可取得網址，所有人開網址就能用。

### 方案 2：Render Free（最簡單一鍵部署）

1. 登入 [Render](https://render.com/)，選擇 **New → Blueprint**（或 **Web Service**）。
2. 連接你的 GitHub 倉庫，Render 會自動偵測專案內的 `render.yaml` 與 `Dockerfile`。
3. 點擊 **Apply / Deploy**，等待建置完成即可拿到 `https://*.onrender.com` 網址。
   > 小提醒：Render 免費方案閒置 15 分鐘會休眠，首次喚醒約需 30–50 秒。

### 方案 3：Koyeb Free

1. 登入 [Koyeb](https://www.koyeb.com/)，選擇 **Create Web Service → GitHub**。
2. 選取你的倉庫，Builder 選 **Dockerfile**，Port 填 `8080`。
3. 部署完成後直接分享平台分配的 HTTPS 網址即可。

### 內地訪問小提醒

免費平台預設域名偶爾會因地區或營運商線路變慢。未來若想讓中國內地訪問更快更穩，可以在上述平台直接綁定自己的便宜域名，或把同一個 `Dockerfile` / 單一執行檔搬到香港輕量雲主機或家裡 NAS 上，**程式碼完全不用修改**。

---

## 本機 / 區網滿速運行

### 直接用 Docker 啟動

```bash
docker build -t qingchuan .
docker run -d --name qingchuan -p 8080:8080 -v qingchuan-data:/data qingchuan
```

### 用 Go 編譯單一執行檔

```bash
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o qingchuan .
./qingchuan
```

啟動後，終端機會顯示本機與區網位址（例如 `http://192.168.1.x:8080`），在首頁產生 QR Code 時也能直接切換為區網 IP，同 Wi-Fi 手機掃碼即傳。

---

## 可選環境變數

| 變數名稱 | 預設值 | 說明 |
| :--- | :--- | :--- |
| `PORT` | `8080` | 監聽埠口 |
| `DATA_DIR` | 系統暫存目錄 `/qingchuan-data`（Docker 為 `/data`） | 暫存檔案目錄 |
| `MAX_FILE_BYTES` | `104857600` (100 MB) | 單次傳輸檔案總大小上限 |
| `MAX_TEXT_BYTES` | `1048576` (1 MB) | 單次文字傳輸上限 |
| `MAX_TOTAL_BYTES` | `419430400` (400 MB) | 伺服器總暫存容量上限（超額時自動淘汰最舊已完成項目） |
| `DEFAULT_TTL_MINUTES` | `10` | 預設保留分鐘數（1–60） |
| `TRUST_PROXY` | `true` | 是否信任反向代理的 `X-Forwarded-For` / `X-Forwarded-Proto` |
| `STUN_SERVERS` | `stun:stun.qq.com:3478,stun:stun.miwifi.com:3478,stun:stun.chat.bilibili.com:3478` | 逗號分隔的 STUN 伺服器清單 |
| `MAX_FILES_PER_TRANSFER` | `50` | 單次最多檔案數 |
