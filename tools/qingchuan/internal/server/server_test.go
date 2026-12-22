package server

import (
	"archive/zip"
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"qingchuan/internal/config"
	"qingchuan/internal/p2p"
	"qingchuan/internal/store"
	"qingchuan/web"
)

func newTestServer(t *testing.T) (*httptest.Server, *Server) {
	t.Helper()
	cfg := config.Config{
		Port:                "8080",
		DataDir:             t.TempDir(),
		MaxFileBytes:        10 << 20,
		MaxTextBytes:        64 << 10,
		MaxTotalBytes:       20 << 20,
		ChunkSize:           2 << 20,
		MaxAcceptedChunk:    4 << 20,
		DefaultTTL:          10 * time.Minute,
		DefaultTTLMinutes:   10,
		MinTTLMinutes:       1,
		MaxTTLMinutes:       60,
		TrustProxy:          true,
		STUNServers:         []string{"stun:stun.qq.com:3478"},
		MaxFilesPerTransfer: 10,
	}
	st, err := store.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	hub := p2p.NewHub(cfg.DefaultTTL, cfg.MinTTLMinutes, cfg.MaxTTLMinutes)
	srv, err := New(cfg, st, hub, web.StaticFS())
	if err != nil {
		t.Fatal(err)
	}
	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return ts, srv
}

func TestSecurityHeadersHealthAndInfo(t *testing.T) {
	ts, _ := newTestServer(t)

	resp, err := http.Get(ts.URL + "/healthz")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("healthz status %d", resp.StatusCode)
	}
	if csp := resp.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "script-src 'self'") {
		t.Fatalf("missing strict CSP: %q", csp)
	}
	if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("missing nosniff")
	}

	infoResp, err := http.Get(ts.URL + "/api/info")
	if err != nil {
		t.Fatal(err)
	}
	defer infoResp.Body.Close()
	var info map[string]any
	if err := json.NewDecoder(infoResp.Body).Decode(&info); err != nil {
		t.Fatal(err)
	}
	if info["maxFileBytes"].(float64) != float64(10<<20) {
		t.Fatalf("unexpected info: %+v", info)
	}
}

func TestTextUploadClaimBurnAndQR(t *testing.T) {
	ts, _ := newTestServer(t)

	body := `{"kind":"text","text":"你好，輕傳","ttlMinutes":5,"burnAfterRead":true}`
	resp, err := http.Post(ts.URL+"/api/uploads", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create text status %d", resp.StatusCode)
	}
	var ticket struct {
		Code string `json:"code"`
		QR   string `json:"qrUrl"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&ticket); err != nil {
		t.Fatal(err)
	}
	if len(ticket.Code) != 6 {
		t.Fatalf("bad code: %q", ticket.Code)
	}

	// QR endpoint returns SVG for valid active code, 404 for unknown code.
	qrResp, err := http.Get(ts.URL + ticket.QR)
	if err != nil {
		t.Fatal(err)
	}
	qrBytes, _ := io.ReadAll(qrResp.Body)
	qrResp.Body.Close()
	if qrResp.StatusCode != http.StatusOK || !strings.Contains(string(qrBytes), "<svg") {
		t.Fatalf("unexpected qr response %d: %s", qrResp.StatusCode, string(qrBytes))
	}
	badQR, err := http.Get(ts.URL + "/api/qr/999999")
	if err != nil {
		t.Fatal(err)
	}
	badQR.Body.Close()
	if badQR.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown QR, got %d", badQR.StatusCode)
	}

	// Claim burns text transfer.
	claimResp, err := http.Post(ts.URL+"/api/transfers/"+ticket.Code+"/claim", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	var claimed struct {
		Text string `json:"text"`
	}
	_ = json.NewDecoder(claimResp.Body).Decode(&claimed)
	claimResp.Body.Close()
	if claimed.Text != "你好，輕傳" {
		t.Fatalf("unexpected text: %q", claimed.Text)
	}

	lookupAfter, err := http.Get(ts.URL + "/api/transfers/" + ticket.Code)
	if err != nil {
		t.Fatal(err)
	}
	lookupAfter.Body.Close()
	if lookupAfter.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 after burn, got %d", lookupAfter.StatusCode)
	}
}

func TestMultiFileChunkUploadZipAndRangeDownload(t *testing.T) {
	ts, _ := newTestServer(t)

	initBody := `{"kind":"file","files":[{"name":"a.txt","size":5},{"name":"b.txt","size":7}],"ttlMinutes":10,"burnAfterRead":false}`
	initResp, err := http.Post(ts.URL+"/api/uploads", "application/json", strings.NewReader(initBody))
	if err != nil {
		t.Fatal(err)
	}
	var initData struct {
		UploadID string `json:"uploadId"`
	}
	_ = json.NewDecoder(initResp.Body).Decode(&initData)
	initResp.Body.Close()

	putChunk := func(fi, ci int, data string) {
		req, _ := http.NewRequest(http.MethodPut, ts.URL+"/api/uploads/"+initData.UploadID+"/chunks?fileIndex="+string(rune('0'+fi))+"&chunkIndex="+string(rune('0'+ci)), strings.NewReader(data))
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("chunk upload failed: %d", res.StatusCode)
		}
	}
	putChunk(0, 0, "hello")
	putChunk(1, 0, "world!!")

	compResp, err := http.Post(ts.URL+"/api/uploads/"+initData.UploadID+"/complete", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	var ticket struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(compResp.Body).Decode(&ticket)
	compResp.Body.Close()

	claimResp, err := http.Post(ts.URL+"/api/transfers/"+ticket.Code+"/claim", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	var claim struct {
		DownloadURL string `json:"downloadUrl"`
	}
	_ = json.NewDecoder(claimResp.Body).Decode(&claim)
	claimResp.Body.Close()

	// Full download must be a valid ZIP with attachment header.
	dlResp, err := http.Get(ts.URL + claim.DownloadURL)
	if err != nil {
		t.Fatal(err)
	}
	zipBytes, _ := io.ReadAll(dlResp.Body)
	dlResp.Body.Close()
	if dlResp.StatusCode != http.StatusOK {
		t.Fatalf("download status %d", dlResp.StatusCode)
	}
	if disp := dlResp.Header.Get("Content-Disposition"); !strings.HasPrefix(disp, "attachment;") {
		t.Fatalf("missing attachment disposition: %q", disp)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil || len(zr.File) != 2 {
		t.Fatalf("invalid zip download: %v, len=%d", err, len(zr.File))
	}

	// Range partial content download must return 206.
	rangeReq, _ := http.NewRequest(http.MethodGet, ts.URL+claim.DownloadURL, nil)
	rangeReq.Header.Set("Range", "bytes=0-3")
	rangeResp, err := http.DefaultClient.Do(rangeReq)
	if err != nil {
		t.Fatal(err)
	}
	part, _ := io.ReadAll(rangeResp.Body)
	rangeResp.Body.Close()
	if rangeResp.StatusCode != http.StatusPartialContent || len(part) != 4 {
		t.Fatalf("expected 206 with 4 bytes, got %d (%d bytes)", rangeResp.StatusCode, len(part))
	}
}

func TestPINHiddenMetadataAndLockout(t *testing.T) {
	ts, _ := newTestServer(t)

	body := `{"kind":"text","text":"top secret","pin":"4321","ttlMinutes":5}`
	resp, err := http.Post(ts.URL+"/api/uploads", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	var ticket struct {
		Code string `json:"code"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&ticket)
	resp.Body.Close()

	// Lookup must hide fileName/size/text when PIN is required.
	lookupResp, err := http.Get(ts.URL + "/api/transfers/" + ticket.Code)
	if err != nil {
		t.Fatal(err)
	}
	var meta map[string]any
	_ = json.NewDecoder(lookupResp.Body).Decode(&meta)
	lookupResp.Body.Close()
	if meta["requiresPin"] != true {
		t.Fatalf("expected requiresPin=true, got %+v", meta)
	}
	if _, leaked := meta["fileName"]; leaked {
		t.Fatalf("metadata leaked fileName: %+v", meta)
	}

	// Wrong PIN returns 403 four times, then 423 locked on 5th.
	for i := 0; i < 4; i++ {
		cr, _ := http.Post(ts.URL+"/api/transfers/"+ticket.Code+"/claim", "application/json", strings.NewReader(`{"pin":"0000"}`))
		cr.Body.Close()
		if cr.StatusCode != http.StatusForbidden {
			t.Fatalf("attempt %d: expected 403, got %d", i+1, cr.StatusCode)
		}
	}
	cr5, _ := http.Post(ts.URL+"/api/transfers/"+ticket.Code+"/claim", "application/json", strings.NewReader(`{"pin":"0000"}`))
	cr5.Body.Close()
	if cr5.StatusCode != http.StatusLocked {
		t.Fatalf("attempt 5: expected 423, got %d", cr5.StatusCode)
	}
}

func TestP2PRoomCreateJoinSSEAndSignal(t *testing.T) {
	ts, _ := newTestServer(t)

	createResp, err := http.Post(ts.URL+"/api/p2p/rooms", "application/json", strings.NewReader(`{"ttlMinutes":5}`))
	if err != nil {
		t.Fatal(err)
	}
	var room struct {
		Code        string `json:"code"`
		SenderToken string `json:"senderToken"`
	}
	_ = json.NewDecoder(createResp.Body).Decode(&room)
	createResp.Body.Close()

	// Unified lookup finds the P2P room.
	lookupResp, err := http.Get(ts.URL + "/api/transfers/" + room.Code)
	if err != nil {
		t.Fatal(err)
	}
	var meta map[string]any
	_ = json.NewDecoder(lookupResp.Body).Decode(&meta)
	lookupResp.Body.Close()
	if meta["channel"] != "p2p" {
		t.Fatalf("expected p2p channel, got %+v", meta)
	}

	// Sender opens SSE stream.
	sseResp, err := http.Get(ts.URL + "/api/p2p/rooms/" + room.Code + "/events?role=sender&token=" + room.SenderToken)
	if err != nil {
		t.Fatal(err)
	}
	defer sseResp.Body.Close()
	reader := bufio.NewReader(sseResp.Body)
	if line, _ := reader.ReadString('\n'); !strings.Contains(line, "connected") {
		t.Fatalf("expected connected comment, got %q", line)
	}
	_, _ = reader.ReadString('\n')

	// Receiver joins and subscribes.
	joinResp, err := http.Post(ts.URL+"/api/p2p/rooms/"+room.Code+"/join", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatal(err)
	}
	var joined struct {
		ReceiverToken string `json:"receiverToken"`
	}
	_ = json.NewDecoder(joinResp.Body).Decode(&joined)
	joinResp.Body.Close()

	recvSSE, err := http.Get(ts.URL + "/api/p2p/rooms/" + room.Code + "/events?role=receiver&token=" + joined.ReceiverToken)
	if err != nil {
		t.Fatal(err)
	}
	defer recvSSE.Body.Close()

	// Sender should receive peer-joined event.
	evLine, _ := reader.ReadString('\n')
	if !strings.Contains(evLine, "peer-joined") {
		t.Fatalf("expected peer-joined event, got %q", evLine)
	}

	// Relay signal from receiver to sender.
	sigBody, _ := json.Marshal(map[string]any{
		"role":    "receiver",
		"token":   joined.ReceiverToken,
		"type":    "answer",
		"payload": map[string]string{"sdp": "ok"},
	})
	sigResp, err := http.Post(ts.URL+"/api/p2p/rooms/"+room.Code+"/signal", "application/json", bytes.NewReader(sigBody))
	if err != nil {
		t.Fatal(err)
	}
	sigResp.Body.Close()
	if sigResp.StatusCode != http.StatusNoContent {
		t.Fatalf("signal status %d", sigResp.StatusCode)
	}
}

func TestRateLimitEnforcement(t *testing.T) {
	ts, srv := newTestServer(t)
	_ = srv

	got429 := false
	for i := 0; i < 30; i++ {
		resp, err := http.Get(ts.URL + "/api/transfers/000000")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode == http.StatusTooManyRequests {
			got429 = true
			break
		}
	}
	if !got429 {
		t.Fatal("expected HTTP 429 rate limit on repeated failed lookups")
	}
}
