package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"qingchuan/internal/config"
	"qingchuan/internal/p2p"
	"qingchuan/internal/security"
	"qingchuan/internal/store"
)

const cspHeader = "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'"

// Server handles all HTTP routes, API endpoints, and embedded static files.
type Server struct {
	cfg       config.Config
	store     *store.Store
	hub       *p2p.Hub
	staticFS  fs.FS
	indexHTML []byte
	mux       *http.ServeMux

	createLimiter     *security.RateLimiter
	claimLimiter      *security.RateLimiter
	lookupFailLimiter *security.RateLimiter
	signalLimiter     *security.RateLimiter
}

// New constructs a Server with security headers, rate limiters, and routes.
func New(cfg config.Config, st *store.Store, hub *p2p.Hub, staticFS fs.FS) (*Server, error) {
	indexHTML, err := fs.ReadFile(staticFS, "index.html")
	if err != nil {
		return nil, fmt.Errorf("read embedded index.html: %w", err)
	}

	st.SetCodeChecker(hub.HasCode)
	hub.SetCodeChecker(st.HasCode)

	s := &Server{
		cfg:               cfg,
		store:             st,
		hub:               hub,
		staticFS:          staticFS,
		indexHTML:         indexHTML,
		mux:               http.NewServeMux(),
		createLimiter:     security.NewRateLimiter(40, time.Minute),
		claimLimiter:      security.NewRateLimiter(30, time.Minute),
		lookupFailLimiter: security.NewRateLimiter(25, time.Minute),
		signalLimiter:     security.NewRateLimiter(240, time.Minute),
	}
	s.routes()
	return s, nil
}

// StartJanitors starts background cleanup for rate limiters.
func (s *Server) StartJanitors(ctx context.Context) {
	s.createLimiter.StartJanitor(ctx)
	s.claimLimiter.StartJanitor(ctx)
	s.lookupFailLimiter.StartJanitor(ctx)
	s.signalLimiter.StartJanitor(ctx)
}

// Handler returns the root HTTP handler wrapped with security headers.
func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", cspHeader)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
		s.mux.ServeHTTP(w, r)
	})
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /{$}", s.handleIndex)
	s.mux.HandleFunc("GET /s/{code}", s.handleIndex)
	s.mux.Handle("GET /static/", s.staticHandler())

	s.mux.HandleFunc("GET /healthz", s.handleHealth)
	s.mux.HandleFunc("GET /api/info", s.handleInfo)

	s.mux.HandleFunc("POST /api/uploads", s.handleCreateUploadOrText)
	s.mux.HandleFunc("PUT /api/uploads/{id}/chunks", s.handleUploadChunk)
	s.mux.HandleFunc("POST /api/uploads/{id}/complete", s.handleCompleteUpload)
	s.mux.HandleFunc("DELETE /api/uploads/{id}", s.handleAbortUpload)

	s.mux.HandleFunc("GET /api/transfers/{code}", s.handleLookupTransfer)
	s.mux.HandleFunc("POST /api/transfers/{code}/claim", s.handleClaimTransfer)
	s.mux.HandleFunc("GET /api/transfers/{code}/download", s.handleDownload)
	s.mux.HandleFunc("HEAD /api/transfers/{code}/download", s.handleDownload)
	s.mux.HandleFunc("GET /api/transfers/{code}/preview", s.handlePreview)
	s.mux.HandleFunc("DELETE /api/transfers/{code}", s.handleDeleteTransfer)

	s.mux.HandleFunc("GET /api/qr/{code}", s.handleQR)

	s.mux.HandleFunc("POST /api/p2p/rooms", s.handleCreateP2PRoom)
	s.mux.HandleFunc("POST /api/p2p/rooms/{code}/join", s.handleJoinP2PRoom)
	s.mux.HandleFunc("GET /api/p2p/rooms/{code}/events", s.handleP2PEvents)
	s.mux.HandleFunc("POST /api/p2p/rooms/{code}/signal", s.handleP2PSignal)
	s.mux.HandleFunc("DELETE /api/p2p/rooms/{code}", s.handleCloseP2PRoom)
}

func (s *Server) staticHandler() http.Handler {
	fileServer := http.StripPrefix("/static/", http.FileServer(http.FS(s.staticFS)))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/") {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "public, max-age=3600")
		fileServer.ServeHTTP(w, r)
	})
}

func (s *Server) handleIndex(w http.ResponseWriter, r *http.Request) {
	if code := r.PathValue("code"); code != "" && !security.IsValidCode(code) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(s.indexHTML)
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	var lanURLs []string
	if isLoopbackHost(r.Host) {
		scheme := s.requestScheme(r)
		port := hostPort(r.Host, s.cfg.Port)
		for _, ip := range DetectLANIPv4() {
			lanURLs = append(lanURLs, fmt.Sprintf("%s://%s:%s", scheme, ip, port))
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"maxFileBytes":        s.cfg.MaxFileBytes,
		"maxTextBytes":        s.cfg.MaxTextBytes,
		"chunkSize":           s.cfg.ChunkSize,
		"defaultTtlMinutes":   s.cfg.DefaultTTLMinutes,
		"minTtlMinutes":       s.cfg.MinTTLMinutes,
		"maxTtlMinutes":       s.cfg.MaxTTLMinutes,
		"maxFilesPerTransfer": s.cfg.MaxFilesPerTransfer,
		"stunServers":         s.cfg.STUNServers,
		"lanUrls":             lanURLs,
	})
}

type createUploadReq struct {
	Kind          string           `json:"kind"`
	Text          string           `json:"text"`
	Files         []uploadFileItem `json:"files"`
	TTLMinutes    int              `json:"ttlMinutes"`
	BurnAfterRead bool             `json:"burnAfterRead"`
	PIN           string           `json:"pin"`
}

type uploadFileItem struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
}

func (s *Server) handleCreateUploadOrText(w http.ResponseWriter, r *http.Request) {
	ip := security.ClientIP(r, s.cfg.TrustProxy)
	if !s.allowRate(w, s.createLimiter, ip) {
		return
	}

	var req createUploadReq
	limit := s.cfg.MaxTextBytes + 64<<10
	if err := decodeJSONLimit(w, r, limit, &req); err != nil {
		writeError(w, http.StatusBadRequest, "無效的請求格式")
		return
	}

	ttl := time.Duration(req.TTLMinutes) * time.Minute
	kind := strings.ToLower(strings.TrimSpace(req.Kind))
	if kind == "" {
		if len(req.Files) > 0 {
			kind = store.KindFile
		} else {
			kind = store.KindText
		}
	}

	if kind == store.KindText {
		tr, err := s.store.CreateTextTransfer(req.Text, req.PIN, ttl, req.BurnAfterRead)
		if err != nil {
			writeStoreError(w, err)
			return
		}
		writeJSON(w, http.StatusCreated, s.ticketResponse(r, tr))
		return
	}

	if kind != store.KindFile {
		writeError(w, http.StatusBadRequest, "不支援的傳輸類型")
		return
	}

	files := make([]store.UploadFileMeta, len(req.Files))
	for i, f := range req.Files {
		files[i] = store.UploadFileMeta{Name: f.Name, Size: f.Size}
	}
	sess, err := s.store.InitUpload(files, ttl, req.BurnAfterRead, req.PIN)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"uploadId":  sess.ID,
		"chunkSize": s.cfg.ChunkSize,
		"totalSize": sess.TotalSize,
		"fileCount": len(sess.Files),
	})
}

func (s *Server) handleUploadChunk(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeError(w, http.StatusBadRequest, "缺少上傳編號")
		return
	}
	fileIdx, err1 := strconv.Atoi(r.URL.Query().Get("fileIndex"))
	chunkIdx, err2 := strconv.Atoi(r.URL.Query().Get("chunkIndex"))
	if err1 != nil || err2 != nil {
		writeError(w, http.StatusBadRequest, "無效的分片參數")
		return
	}
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Now().Add(2 * time.Minute))

	received, err := s.store.WriteChunk(id, fileIdx, chunkIdx, r.Body)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"bytesReceived": received})
}

func (s *Server) handleCompleteUpload(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	tr, err := s.store.CompleteUpload(id)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, s.ticketResponse(r, tr))
}

func (s *Server) handleAbortUpload(w http.ResponseWriter, r *http.Request) {
	s.store.AbortUpload(r.PathValue("id"))
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleLookupTransfer(w http.ResponseWriter, r *http.Request) {
	code := r.PathValue("code")
	ip := security.ClientIP(r, s.cfg.TrustProxy)
	if !security.IsValidCode(code) {
		if !s.allowRate(w, s.lookupFailLimiter, ip) {
			return
		}
		writeError(w, http.StatusBadRequest, "取件碼需為 6 位數字")
		return
	}

	if tr, ok := s.store.GetMetadata(code); ok {
		resp := map[string]any{
			"exists":        true,
			"channel":       "relay",
			"code":          tr.Code,
			"kind":          tr.Kind,
			"requiresPin":   tr.HasPIN(),
			"burnAfterRead": tr.BurnAfterRead,
			"claimed":       tr.Claimed,
			"expiresAt":     tr.ExpiresAt.UTC().Format(time.RFC3339),
		}
		if !tr.HasPIN() {
			resp["fileName"] = tr.FileName
			resp["size"] = tr.Size
			resp["fileCount"] = tr.FileCount
			resp["mime"] = tr.Mime
			resp["canPreviewImage"] = tr.CanPreviewImage
		}
		writeJSON(w, http.StatusOK, resp)
		return
	}

	if exists, hasPIN, exp := s.hub.GetRoomInfo(code); exists {
		writeJSON(w, http.StatusOK, map[string]any{
			"exists":      true,
			"channel":     "p2p",
			"code":        code,
			"requiresPin": hasPIN,
			"expiresAt":   exp.UTC().Format(time.RFC3339),
		})
		return
	}

	if !s.allowRate(w, s.lookupFailLimiter, ip) {
		return
	}
	writeError(w, http.StatusNotFound, store.ErrNotFound.Error())
}

type claimReq struct {
	PIN string `json:"pin"`
}

func (s *Server) handleClaimTransfer(w http.ResponseWriter, r *http.Request) {
	ip := security.ClientIP(r, s.cfg.TrustProxy)
	if !s.allowRate(w, s.claimLimiter, ip) {
		return
	}
	code := r.PathValue("code")
	if !security.IsValidCode(code) {
		writeError(w, http.StatusBadRequest, "取件碼需為 6 位數字")
		return
	}
	var req claimReq
	if r.ContentLength > 0 {
		if err := decodeJSONLimit(w, r, 4096, &req); err != nil {
			writeError(w, http.StatusBadRequest, "無效的請求格式")
			return
		}
	}

	grant, tr, err := s.store.Claim(code, req.PIN)
	if err != nil {
		writeStoreError(w, err)
		return
	}

	if tr.Kind == store.KindText {
		writeJSON(w, http.StatusOK, map[string]any{
			"kind":          tr.Kind,
			"text":          tr.Text,
			"burnAfterRead": tr.BurnAfterRead,
			"expiresAt":     tr.ExpiresAt.UTC().Format(time.RFC3339),
		})
		return
	}

	resp := map[string]any{
		"kind":            tr.Kind,
		"fileName":        tr.FileName,
		"size":            tr.Size,
		"fileCount":       tr.FileCount,
		"mime":            tr.Mime,
		"canPreviewImage": tr.CanPreviewImage,
		"burnAfterRead":   tr.BurnAfterRead,
		"grant":           grant,
		"downloadUrl":     fmt.Sprintf("/api/transfers/%s/download?grant=%s", tr.Code, grant),
		"expiresAt":       tr.ExpiresAt.UTC().Format(time.RFC3339),
	}
	if tr.CanPreviewImage {
		resp["previewUrl"] = fmt.Sprintf("/api/transfers/%s/preview?grant=%s", tr.Code, grant)
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	code := r.PathValue("code")
	if !security.IsValidCode(code) {
		writeError(w, http.StatusBadRequest, "取件碼需為 6 位數字")
		return
	}
	grant := r.URL.Query().Get("grant")
	f, meta, cleanup, err := s.store.OpenDownload(code, grant, false)
	if err != nil {
		writeStoreError(w, err)
		return
	}

	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Time{})

	h := w.Header()
	h.Set("Content-Type", "application/octet-stream")
	h.Set("Content-Disposition", security.ContentDispositionAttachment(meta.FileName))
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")

	cw := &downloadStatusWriter{ResponseWriter: w, status: http.StatusOK}
	http.ServeContent(cw, r, meta.FileName, meta.ModTime, f)

	completed := false
	if r.Method == http.MethodGet && r.Context().Err() == nil {
		if cw.status == http.StatusOK && cw.written == meta.Size {
			completed = true
		} else if cw.status == http.StatusPartialContent && isFinalRange(cw.Header().Get("Content-Range"), cw.written) {
			completed = true
		}
	}
	cleanup(completed)
}

func (s *Server) handlePreview(w http.ResponseWriter, r *http.Request) {
	code := r.PathValue("code")
	if !security.IsValidCode(code) {
		writeError(w, http.StatusBadRequest, "取件碼需為 6 位數字")
		return
	}
	grant := r.URL.Query().Get("grant")
	f, meta, cleanup, err := s.store.OpenDownload(code, grant, true)
	if err != nil {
		writeStoreError(w, err)
		return
	}
	defer cleanup(false)

	h := w.Header()
	h.Set("Content-Type", meta.Mime)
	h.Set("Content-Disposition", "inline")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	http.ServeContent(w, r, meta.FileName, meta.ModTime, f)
}

func (s *Server) handleDeleteTransfer(w http.ResponseWriter, r *http.Request) {
	code := r.PathValue("code")
	if !security.IsValidCode(code) {
		writeError(w, http.StatusBadRequest, "取件碼需為 6 位數字")
		return
	}
	token := strings.TrimSpace(r.Header.Get("X-Delete-Token"))
	if token == "" {
		writeError(w, http.StatusForbidden, "缺少刪除憑證")
		return
	}
	if err := s.store.DeleteByToken(code, token); err != nil {
		writeStoreError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleQR(w http.ResponseWriter, r *http.Request) {
	code := r.PathValue("code")
	if !security.IsValidCode(code) {
		writeError(w, http.StatusBadRequest, "取件碼需為 6 位數字")
		return
	}
	_, inRelay := s.store.GetMetadata(code)
	inP2P, _, _ := s.hub.GetRoomInfo(code)
	if !inRelay && !inP2P {
		writeError(w, http.StatusNotFound, store.ErrNotFound.Error())
		return
	}

	scheme := s.requestScheme(r)
	host := r.Host
	if rawIdx := r.URL.Query().Get("lan"); rawIdx != "" && isLoopbackHost(r.Host) {
		if idx, err := strconv.Atoi(rawIdx); err == nil {
			ips := DetectLANIPv4()
			if idx >= 0 && idx < len(ips) {
				host = net.JoinHostPort(ips[idx], hostPort(r.Host, s.cfg.Port))
			}
		}
	}

	shareURL := fmt.Sprintf("%s://%s/s/%s", scheme, host, code)
	svg, err := renderQRSVG(shareURL)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "產生二維碼失敗")
		return
	}
	w.Header().Set("Content-Type", "image/svg+xml; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(svg)
}

type createRoomReq struct {
	PIN        string `json:"pin"`
	TTLMinutes int    `json:"ttlMinutes"`
}

func (s *Server) handleCreateP2PRoom(w http.ResponseWriter, r *http.Request) {
	ip := security.ClientIP(r, s.cfg.TrustProxy)
	if !s.allowRate(w, s.createLimiter, ip) {
		return
	}
	var req createRoomReq
	if r.ContentLength > 0 {
		if err := decodeJSONLimit(w, r, 4096, &req); err != nil {
			writeError(w, http.StatusBadRequest, "無效的請求格式")
			return
		}
	}
	ttl := time.Duration(req.TTLMinutes) * time.Minute
	code, senderToken, exp, err := s.hub.CreateRoom(req.PIN, ttl)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	shareURL := fmt.Sprintf("%s://%s/s/%s", s.requestScheme(r), r.Host, code)
	writeJSON(w, http.StatusCreated, map[string]any{
		"code":        code,
		"senderToken": senderToken,
		"shareUrl":    shareURL,
		"sharePath":   "/s/" + code,
		"qrUrl":       "/api/qr/" + code,
		"expiresAt":   exp.UTC().Format(time.RFC3339),
		"stunServers": s.cfg.STUNServers,
		"hasPin":      req.PIN != "",
	})
}

func (s *Server) handleJoinP2PRoom(w http.ResponseWriter, r *http.Request) {
	ip := security.ClientIP(r, s.cfg.TrustProxy)
	if !s.allowRate(w, s.claimLimiter, ip) {
		return
	}
	code := r.PathValue("code")
	if !security.IsValidCode(code) {
		writeError(w, http.StatusBadRequest, "取件碼需為 6 位數字")
		return
	}
	var req claimReq
	if r.ContentLength > 0 {
		if err := decodeJSONLimit(w, r, 4096, &req); err != nil {
			writeError(w, http.StatusBadRequest, "無效的請求格式")
			return
		}
	}
	recvToken, err := s.hub.JoinRoom(code, req.PIN)
	if err != nil {
		writeP2PError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"code":          code,
		"receiverToken": recvToken,
		"stunServers":   s.cfg.STUNServers,
	})
}

func (s *Server) handleP2PEvents(w http.ResponseWriter, r *http.Request) {
	code := r.PathValue("code")
	role := r.URL.Query().Get("role")
	token := r.URL.Query().Get("token")
	if !security.IsValidCode(code) {
		writeError(w, http.StatusBadRequest, "取件碼需為 6 位數字")
		return
	}

	ch, cancel, err := s.hub.Subscribe(code, role, token)
	if err != nil {
		writeP2PError(w, err)
		return
	}
	defer cancel()

	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "伺服器不支援串流回應")
		return
	}
	rc := http.NewResponseController(w)
	_ = rc.SetWriteDeadline(time.Time{})

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")

	_, _ = io.WriteString(w, ": connected\n\n")
	flusher.Flush()

	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
				return
			}
			flusher.Flush()
		case ev, open := <-ch:
			if !open {
				_, _ = io.WriteString(w, "event: room-closed\ndata: {}\n\n")
				flusher.Flush()
				return
			}
			payload := ev.Payload
			if len(payload) == 0 {
				payload = json.RawMessage(`{}`)
			}
			if _, err := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, payload); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

type signalReq struct {
	Role    string          `json:"role"`
	Token   string          `json:"token"`
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

func (s *Server) handleP2PSignal(w http.ResponseWriter, r *http.Request) {
	ip := security.ClientIP(r, s.cfg.TrustProxy)
	if !s.allowRate(w, s.signalLimiter, ip) {
		return
	}
	code := r.PathValue("code")
	if !security.IsValidCode(code) {
		writeError(w, http.StatusBadRequest, "取件碼需為 6 位數字")
		return
	}
	var req signalReq
	if err := decodeJSONLimit(w, r, 64<<10, &req); err != nil {
		writeError(w, http.StatusBadRequest, "信令格式錯誤或過大")
		return
	}
	err := s.hub.RelaySignal(code, req.Role, req.Token, p2p.SignalMessage{
		Type:    req.Type,
		Payload: req.Payload,
	})
	if err != nil {
		writeP2PError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleCloseP2PRoom(w http.ResponseWriter, r *http.Request) {
	code := r.PathValue("code")
	if !security.IsValidCode(code) {
		writeError(w, http.StatusBadRequest, "取件碼需為 6 位數字")
		return
	}
	token := strings.TrimSpace(r.Header.Get("X-Sender-Token"))
	if token == "" {
		writeError(w, http.StatusForbidden, "缺少房間憑證")
		return
	}
	if err := s.hub.CloseRoom(code, token); err != nil {
		writeP2PError(w, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) ticketResponse(r *http.Request, tr *store.Transfer) map[string]any {
	shareURL := fmt.Sprintf("%s://%s/s/%s", s.requestScheme(r), r.Host, tr.Code)
	return map[string]any{
		"code":          tr.Code,
		"kind":          tr.Kind,
		"fileName":      tr.FileName,
		"size":          tr.Size,
		"fileCount":     tr.FileCount,
		"hasPin":        tr.HasPIN(),
		"burnAfterRead": tr.BurnAfterRead,
		"deleteToken":   tr.DeleteToken,
		"shareUrl":      shareURL,
		"sharePath":     "/s/" + tr.Code,
		"qrUrl":         "/api/qr/" + tr.Code,
		"expiresAt":     tr.ExpiresAt.UTC().Format(time.RFC3339),
	}
}

func (s *Server) requestScheme(r *http.Request) string {
	if s.cfg.TrustProxy {
		if proto := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0]); proto == "https" || proto == "http" {
			return proto
		}
	}
	if r.TLS != nil {
		return "https"
	}
	return "http"
}

func (s *Server) allowRate(w http.ResponseWriter, lim *security.RateLimiter, ip string) bool {
	ok, wait := lim.Allow(ip)
	if ok {
		return true
	}
	w.Header().Set("Retry-After", strconv.Itoa(int(wait.Seconds())))
	writeError(w, http.StatusTooManyRequests, "操作過於頻繁，請稍後再試")
	return false
}

func decodeJSONLimit(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		return err
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func writeStoreError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, store.ErrInvalidPIN):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, store.ErrPINLocked):
		writeError(w, http.StatusLocked, err.Error())
	case errors.Is(err, store.ErrAlreadyClaimed):
		writeError(w, http.StatusGone, err.Error())
	case errors.Is(err, store.ErrGrantRequired), errors.Is(err, store.ErrForbidden):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, store.ErrStorageFull):
		writeError(w, http.StatusInsufficientStorage, err.Error())
	case errors.Is(err, store.ErrTooLarge):
		writeError(w, http.StatusRequestEntityTooLarge, err.Error())
	case errors.Is(err, store.ErrInvalidInput), errors.Is(err, store.ErrInvalidChunk), errors.Is(err, store.ErrIncomplete):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, "伺服器處理失敗，請稍後再試")
	}
}

func writeP2PError(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, p2p.ErrNotFound):
		writeError(w, http.StatusNotFound, err.Error())
	case errors.Is(err, p2p.ErrInvalidPIN):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, p2p.ErrPINLocked):
		writeError(w, http.StatusLocked, err.Error())
	case errors.Is(err, p2p.ErrForbidden):
		writeError(w, http.StatusForbidden, err.Error())
	case errors.Is(err, p2p.ErrRoomFull):
		writeError(w, http.StatusConflict, err.Error())
	case errors.Is(err, p2p.ErrInvalidSignal):
		writeError(w, http.StatusBadRequest, err.Error())
	default:
		writeError(w, http.StatusInternalServerError, "直連信令處理失敗")
	}
}

type downloadStatusWriter struct {
	http.ResponseWriter
	status  int
	written int64
}

func (w *downloadStatusWriter) WriteHeader(code int) {
	w.status = code
	w.ResponseWriter.WriteHeader(code)
}

func (w *downloadStatusWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	w.written += int64(n)
	return n, err
}

func isFinalRange(contentRange string, written int64) bool {
	// Format: "bytes start-end/total"
	if !strings.HasPrefix(contentRange, "bytes ") {
		return false
	}
	spec := strings.TrimPrefix(contentRange, "bytes ")
	parts := strings.SplitN(spec, "/", 2)
	if len(parts) != 2 || parts[1] == "*" {
		return false
	}
	total, err := strconv.ParseInt(parts[1], 10, 64)
	if err != nil || total <= 0 {
		return false
	}
	bounds := strings.SplitN(parts[0], "-", 2)
	if len(bounds) != 2 {
		return false
	}
	start, err1 := strconv.ParseInt(bounds[0], 10, 64)
	end, err2 := strconv.ParseInt(bounds[1], 10, 64)
	if err1 != nil || err2 != nil || end < start {
		return false
	}
	return end == total-1 && written == (end-start+1)
}

func isLoopbackHost(hostport string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func hostPort(hostport, fallback string) string {
	if _, p, err := net.SplitHostPort(hostport); err == nil && p != "" {
		return p
	}
	return fallback
}

// DetectLANIPv4 returns non-loopback private/LAN IPv4 addresses for self-hosted discovery.
func DetectLANIPv4() []string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	var out []string
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipNet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip := ipNet.IP.To4()
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
				continue
			}
			if ip.IsPrivate() {
				out = append(out, ip.String())
			}
		}
	}
	return out
}
