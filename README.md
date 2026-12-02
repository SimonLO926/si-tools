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

## 本地打開方式

於本專案根目錄啟動靜態 HTTP 伺服器，例如：

```bash
python3 -m http.server 8080
```

然後於瀏覽器打開：

```text
http://127.0.0.1:8080/
```

再從首頁進入《離線單據整理器》（或直接打開 `http://127.0.0.1:8080/tools/receipt-organizer/`）。

> **點解建議用本機 HTTP 而唔係直接雙擊 `file://`？**  
> 本工具以獨立檔案載入 Web Worker、WebAssembly（`.wasm`）及本機語言模型（`.traineddata.gz`）。瀏覽器對 `file://` 協議有較嚴格的同源限制，直接以 `file://` 開啟時 Worker 與本機 `fetch` 可能會被封鎖；透過本機靜態伺服器（`127.0.0.1`）開啟即可正常離線運作。

## 隱私與使用注意

- **本機處理、無需上傳**：所有單據相片、OCR 辨字及 PDF 生成均只於瀏覽器本機進行，不會上傳到任何伺服器；頁面 CSP 亦刻意封鎖外部網絡資源。
- **本機草稿暫存與設定**：單據與相片工作副本會以 IndexedDB 暫存於目前裝置的目前瀏覽器（預設 7 日未操作提醒，唔會靜默刪除；可切換 30 日提醒、不自動過期或停用暫存），完全不會上傳或跨機同步；無痕模式、清除網站資料、或 Safari 約 7 日未開頁均可能被系統清空。自訂貨幣與偏好設定存放於 `localStorage`，「清除全部」時會保留自訂貨幣。完成後請及時下載 PDF。

## 授權說明

- 本合集本身的開源授權尚未指定（未附帶專案級 LICENSE 檔）。
- `tools/receipt-organizer/vendor/` 內包含的第三方離線元件（Tesseract.js、Tesseract.js-core、tessdata_fast 語言模型、heic-to 及 libheif）各自受其原有開源許可約束，完整第三方聲明請參閱 [tools/receipt-organizer/vendor/NOTICE.txt](tools/receipt-organizer/vendor/NOTICE.txt)。
