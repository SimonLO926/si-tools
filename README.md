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

### 輕傳 LightSend（`tools/lightsend/`）
免架伺服器、全平台免安裝的端對端加密快傳工具（直接喺 GitHub Pages 打開即用，零外部 CDN、支援內地可用 STUN 與微信瀏覽器提示）：
- **6 位英數短碼 / 一掃即連（預設，電腦免鏡頭）**：自動產生排除易混淆字元 `0/O/1/I/L` 的 6 位英數配對碼及一掃即連 QR Code（`#r=<code>.<secret>`）；握手期間僅透過免費公共 WSS 節點傳遞 AES-256-GCM 加密信令，WebRTC DTLS 直連建立後立即斷開，檔案與文字全程不經任何伺服器，並顯示對稱 4 位 DTLS 安全碼。
- **純離線備用模式**：完全不連外網，採用精簡二進位 `c2.` SDP 壓縮格式（確認碼約 115 字元），支援互掃 QR 或剪貼簿貼上。
- **進階可選：自架 Go 伺服器 / 本機單檔版**：同目錄亦保留 Go 1.24 單檔後端與 `Dockerfile`（及根目錄 [`render.yaml`](render.yaml)），適合需要「6 位取件碼單向快傳 / 嚴格防火牆跨網 / 閱後即焚」場景。詳見 [tools/lightsend/README.md](tools/lightsend/README.md)。

## 本地打開方式

於本專案根目錄啟動靜態 HTTP 伺服器，例如：

```bash
python3 -m http.server 8080
```

然後於瀏覽器打開：

```text
http://127.0.0.1:8080/
```

再從首頁進入《離線單據整理器》或《輕傳 LightSend》（或直接打開 `http://127.0.0.1:8080/tools/receipt-organizer/`、`http://127.0.0.1:8080/tools/lightsend/`）。

> **點解建議用本機 HTTP 而唔係直接雙擊 `file://`？**  
> 本工具以獨立檔案載入 ES Module、Web Worker、WebAssembly（`.wasm`）及本機語言模型（`.traineddata.gz`）。瀏覽器對 `file://` 協議有較嚴格的同源限制，直接以 `file://` 開啟時 Worker 與本機 `fetch` 可能會被封鎖；透過本機靜態伺服器（`127.0.0.1`）開啟即可正常離線運作。

## 隱私與使用注意

- **離線單據整理器（純本機）**：所有單據相片、OCR 辨字及 PDF 生成均只於瀏覽器本機進行，不會上傳到任何伺服器；頁面 CSP 亦刻意封鎖外部網絡資源。單據與相片工作副本會以 IndexedDB 暫存於目前裝置的目前瀏覽器（預設 7 日未操作提醒，唔會靜默刪除；可切換 30 日提醒、不自動過期或停用暫存），自訂貨幣與偏好設定存放於 `localStorage`。
- **輕傳 LightSend（端對端加密直連）**：快速配對僅喺約 1 秒握手期間傳遞 AES-256-GCM 密文信令並於直連建立後斷開；檔案與文字只透過 WebRTC DTLS 端對端加密喺雙方裝置之間直接傳送，關閉或斷開頁面即自動釋放記憶體。

## 授權說明

- 本合集本身的開源授權尚未指定（未附帶專案級 LICENSE 檔）。
- `tools/receipt-organizer/vendor/` 內包含的第三方離線元件（Tesseract.js、Tesseract.js-core、tessdata_fast 語言模型、heic-to 及 libheif）各自受其原有開源許可約束，完整第三方聲明請參閱 [tools/receipt-organizer/vendor/NOTICE.txt](tools/receipt-organizer/vendor/NOTICE.txt)。
- `tools/lightsend/libs/` 內包含 `qrcode-generator`（MIT 授權）及 `jsQR`（Apache-2.0 授權），完整聲明請參閱 [tools/lightsend/libs/NOTICE.txt](tools/lightsend/libs/NOTICE.txt)。
- `tools/lightsend/` 可選的 Go 單檔後端使用 `github.com/skip2/go-qrcode`（MIT 授權）生成 SVG 二維碼。
