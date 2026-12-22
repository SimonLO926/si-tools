# si's tools

輕量、本機運行的瀏覽器小工具合集。

## 工具列表

### 離線單據整理器（`tools/receipt-organizer/`）
完全於瀏覽器本機執行的單據整理工具：
- **匯入相片**：支援 HEIC／HEIF、JPG、PNG、WebP。
- **核數與換算**：設定月份範圍與 MOP／CNY／HKD 匯率，亦可新增自訂貨幣（如 USD、JPY、EUR）及換算匯率，即時統計各幣種及總 MOP。
- **離線辨字（OCR）**：使用內置繁／簡體語言模型與本機 WebAssembly 批量讀取單據金額，並於需要時提供同幣種相加算式建議（不自動填入）。
- **沿紙邊去背**：以 4–16 點凸多邊形框選紙邊去背，不改動原相。
- **預覽及匯出 PDF**：支援 A3（每頁 12 張）或 A4（每頁 6 張）排版預覽與本機生成 PDF。

### 輕傳 QingChuan（`tools/qingchuan/`）
全平台免安裝跨網檔案與文字快傳工具（單一 Go 靜態執行檔、零外部 CDN、支援內地可用 STUN 與微信瀏覽器提示）：
- **跨網快傳**：2 MB 分片上傳（自動重試），支援 ≤100 MB 檔案、多檔自動打包 ZIP 與斷點續傳下載。
- **區網直連（WebRTC P2P）**：同 Wi-Fi 點對點直傳，連線較慢可一鍵切換為跨網快傳。
- **安全性**：選填 4–12 位密碼（錯誤 5 次自動銷毀）、閱後即焚、到期自動清除與嚴格 CSP。
- **雲端部署**：根目錄已附 [`render.yaml`](render.yaml)（`rootDir: tools/qingchuan`），可直接連接 Render Blueprint 一鍵部署；亦可部署於 Northflank Sandbox（Dockerfile：`tools/qingchuan/Dockerfile`，Context：`tools/qingchuan`，Port：`8080`）或 Koyeb。
- **本機 / Docker 運行**：詳見 [tools/qingchuan/README.md](tools/qingchuan/README.md)。
- **GitHub Pages 入口頁**：`tools/qingchuan/index.html`（可填入已部署的輕傳服務網址或下載桌面免安裝版）。

## 本地打開方式

於本專案根目錄啟動靜態 HTTP 伺服器，例如：

```bash
python3 -m http.server 8080
```

然後於瀏覽器打開：

```text
http://127.0.0.1:8080/
```

再從首頁進入《離線單據整理器》或《輕傳》（或直接打開 `http://127.0.0.1:8080/tools/receipt-organizer/`、`http://127.0.0.1:8080/tools/qingchuan/`）。

> **點解建議用本機 HTTP 而唔係直接雙擊 `file://`？**  
> 本工具以獨立檔案載入 Web Worker、WebAssembly（`.wasm`）及本機語言模型（`.traineddata.gz`）。瀏覽器對 `file://` 協議有較嚴格的同源限制，直接以 `file://` 開啟時 Worker 與本機 `fetch` 可能會被封鎖；透過本機靜態伺服器（`127.0.0.1`）開啟即可正常離線運作。

## 隱私與使用注意

- **離線單據整理器（純本機）**：所有單據相片、OCR 辨字及 PDF 生成均只於瀏覽器本機進行，不會上傳到任何伺服器；頁面 CSP 亦刻意封鎖外部網絡資源。單據與相片工作副本會以 IndexedDB 暫存於目前裝置的目前瀏覽器（預設 7 日未操作提醒，唔會靜默刪除；可切換 30 日提醒、不自動過期或停用暫存），自訂貨幣與偏好設定存放於 `localStorage`。
- **輕傳（按通道決定）**：區網直連（P2P）檔案唔經伺服器；跨網快傳只喺你自架嘅伺服器暫存並按有效期或「閱後即焚」自動清除。GitHub Pages 入口頁本身唔會收集或上傳任何檔案。

## 授權說明

- 本合集本身的開源授權尚未指定（未附帶專案級 LICENSE 檔）。
- `tools/receipt-organizer/vendor/` 內包含的第三方離線元件（Tesseract.js、Tesseract.js-core、tessdata_fast 語言模型、heic-to 及 libheif）各自受其原有開源許可約束，完整第三方聲明請參閱 [tools/receipt-organizer/vendor/NOTICE.txt](tools/receipt-organizer/vendor/NOTICE.txt)。
- `tools/qingchuan/` 使用 `github.com/skip2/go-qrcode`（MIT 授權）生成 SVG 二維碼。
