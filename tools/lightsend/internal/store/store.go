package store

import (
	"archive/zip"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"qingchuan/internal/config"
	"qingchuan/internal/security"
)

var (
	ErrNotFound       = errors.New("找不到對應的取件碼或已過期")
	ErrAlreadyClaimed = errors.New("此內容已設定閱後即焚並已被領取")
	ErrInvalidPIN     = errors.New("取件密碼錯誤")
	ErrPINLocked      = errors.New("密碼錯誤次數過多，內容已自動銷毀")
	ErrGrantRequired  = errors.New("需要有效的下載授權")
	ErrStorageFull    = errors.New("伺服器暫存空間已滿，請稍後再試")
	ErrTooLarge       = errors.New("檔案或文字超過大小上限")
	ErrInvalidInput   = errors.New("無效的傳輸參數")
	ErrInvalidChunk   = errors.New("無效的檔案分片")
	ErrIncomplete     = errors.New("檔案尚未完整上傳")
	ErrForbidden      = errors.New("無效的操作憑證")
	ErrCodeCollision  = errors.New("無法產生唯一取件碼，請重試")
)

const (
	KindFile            = "file"
	KindText            = "text"
	burnGrantTTL        = 2 * time.Minute
	staleUploadDuration = 10 * time.Minute
)

// UploadFileMeta describes one file inside an upload session.
type UploadFileMeta struct {
	Name   string `json:"name"`
	Size   int64  `json:"size"`
	Chunks map[int]int64
}

// UploadSession tracks an active chunked upload.
type UploadSession struct {
	ID            string
	Files         []UploadFileMeta
	TotalSize     int64
	BytesReceived int64
	TTL           time.Duration
	BurnAfterRead bool
	PIN           string
	Dir           string
	CreatedAt     time.Time
	LastActivity  time.Time
}

// Transfer represents a completed ephemeral file or text transfer.
type Transfer struct {
	Code              string
	Kind              string
	FileName          string
	Size              int64
	FileCount         int
	Mime              string
	CanPreviewImage   bool
	Text              string
	FilePath          string
	DeleteToken       string
	PINSalt           string
	PINHash           string
	PINFailures       int
	BurnAfterRead     bool
	Claimed           bool
	ClaimedAt         time.Time
	CompletedDownload bool
	ActiveDownloads   int
	CreatedAt         time.Time
	ExpiresAt         time.Time
	Grants            map[string]time.Time
}

// HasPIN reports whether the transfer requires a PIN.
func (t *Transfer) HasPIN() bool {
	return t.PINHash != ""
}

// DownloadMeta provides safe metadata for serving a download or preview.
type DownloadMeta struct {
	FileName        string
	Size            int64
	Mime            string
	CanPreviewImage bool
	ModTime         time.Time
}

// CodeChecker reports whether a 6-digit code is already used externally (e.g. by P2P hub).
type CodeChecker func(code string) bool

// Store manages ephemeral disk-backed transfers and chunked upload sessions.
type Store struct {
	cfg          config.Config
	transfersDir string
	uploadsDir   string

	mu          sync.Mutex
	transfers   map[string]*Transfer
	sessions    map[string]*UploadSession
	codeChecker CodeChecker
}

// New initializes a Store and prepares its working directories.
func New(cfg config.Config) (*Store, error) {
	transfersDir := filepath.Join(cfg.DataDir, "transfers")
	uploadsDir := filepath.Join(cfg.DataDir, "uploads")

	// Start clean on boot for ephemeral storage so stale crashes do not consume quota.
	_ = os.RemoveAll(transfersDir)
	_ = os.RemoveAll(uploadsDir)
	if err := os.MkdirAll(transfersDir, 0700); err != nil {
		return nil, fmt.Errorf("create transfers dir: %w", err)
	}
	if err := os.MkdirAll(uploadsDir, 0700); err != nil {
		return nil, fmt.Errorf("create uploads dir: %w", err)
	}

	return &Store{
		cfg:          cfg,
		transfersDir: transfersDir,
		uploadsDir:   uploadsDir,
		transfers:    make(map[string]*Transfer),
		sessions:     make(map[string]*UploadSession),
	}, nil
}

// SetCodeChecker registers a callback to prevent collisions with active P2P rooms.
func (s *Store) SetCodeChecker(fn CodeChecker) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.codeChecker = fn
}

// HasCode reports whether code is currently active in the relay store.
func (s *Store) HasCode(code string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.transfers[code]
	if !ok {
		return false
	}
	return time.Now().Before(t.ExpiresAt)
}

func (s *Store) generateCodeLocked() (string, error) {
	max := big.NewInt(1000000)
	for i := 0; i < 64; i++ {
		n, err := rand.Int(rand.Reader, max)
		if err != nil {
			return "", err
		}
		code := fmt.Sprintf("%06d", n.Int64())
		if _, exists := s.transfers[code]; exists {
			continue
		}
		if s.codeChecker != nil && s.codeChecker(code) {
			continue
		}
		return code, nil
	}
	return "", ErrCodeCollision
}

func (s *Store) clampTTL(ttl time.Duration) time.Duration {
	if ttl <= 0 {
		return s.cfg.DefaultTTL
	}
	minD := time.Duration(s.cfg.MinTTLMinutes) * time.Minute
	maxD := time.Duration(s.cfg.MaxTTLMinutes) * time.Minute
	if ttl < minD {
		return minD
	}
	if ttl > maxD {
		return maxD
	}
	return ttl
}

func (s *Store) currentUsageLocked() (storedBytes, reservedBytes int64) {
	for _, t := range s.transfers {
		storedBytes += t.Size
	}
	for _, sess := range s.sessions {
		reservedBytes += sess.TotalSize
	}
	return storedBytes, reservedBytes
}

func (s *Store) purgeExpiredLocked(now time.Time) {
	for code, t := range s.transfers {
		expired := !now.Before(t.ExpiresAt)
		staleBurn := t.BurnAfterRead && t.Claimed && t.ActiveDownloads == 0 && now.Sub(t.ClaimedAt) > burnGrantTTL
		if (expired || staleBurn) && t.ActiveDownloads == 0 {
			s.removeTransferLocked(code)
		}
	}
	for id, sess := range s.sessions {
		if now.Sub(sess.LastActivity) > staleUploadDuration {
			_ = os.RemoveAll(sess.Dir)
			delete(s.sessions, id)
		}
	}
}

func (s *Store) ensureSpaceLocked(needed int64, now time.Time) error {
	s.purgeExpiredLocked(now)
	stored, reserved := s.currentUsageLocked()
	if stored+reserved+needed <= s.cfg.MaxTotalBytes {
		return nil
	}

	// Evict oldest completed transfers without active downloads.
	var candidates []*Transfer
	for _, t := range s.transfers {
		if t.ActiveDownloads == 0 {
			candidates = append(candidates, t)
		}
	}
	sort.Slice(candidates, func(i, j int) bool {
		return candidates[i].CreatedAt.Before(candidates[j].CreatedAt)
	})
	for _, c := range candidates {
		if stored+reserved+needed <= s.cfg.MaxTotalBytes {
			break
		}
		stored -= c.Size
		s.removeTransferLocked(c.Code)
	}
	if stored+reserved+needed > s.cfg.MaxTotalBytes {
		return ErrStorageFull
	}
	return nil
}

func (s *Store) removeTransferLocked(code string) {
	t, ok := s.transfers[code]
	if !ok {
		return
	}
	if t.FilePath != "" {
		_ = os.Remove(t.FilePath)
	}
	delete(s.transfers, code)
}

func cloneTransfer(t *Transfer) *Transfer {
	cp := *t
	cp.Grants = nil
	return &cp
}

// CreateTextTransfer stores a text/clipboard transfer directly in memory.
func (s *Store) CreateTextTransfer(text, pin string, ttl time.Duration, burn bool) (*Transfer, error) {
	if strings.TrimSpace(text) == "" {
		return nil, ErrInvalidInput
	}
	size := int64(len(text))
	if size > s.cfg.MaxTextBytes {
		return nil, ErrTooLarge
	}
	if err := security.ValidatePIN(pin); err != nil {
		return nil, fmt.Errorf("%w: %s", ErrInvalidInput, err.Error())
	}
	salt, hash, err := security.HashPIN(pin)
	if err != nil {
		return nil, err
	}
	delToken, err := security.RandomHex(24)
	if err != nil {
		return nil, err
	}

	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()

	if err := s.ensureSpaceLocked(size, now); err != nil {
		return nil, err
	}
	code, err := s.generateCodeLocked()
	if err != nil {
		return nil, err
	}

	t := &Transfer{
		Code:          code,
		Kind:          KindText,
		FileName:      "text.txt",
		Size:          size,
		FileCount:     1,
		Mime:          "text/plain; charset=utf-8",
		Text:          text,
		DeleteToken:   delToken,
		PINSalt:       salt,
		PINHash:       hash,
		BurnAfterRead: burn,
		CreatedAt:     now,
		ExpiresAt:     now.Add(s.clampTTL(ttl)),
		Grants:        make(map[string]time.Time),
	}
	s.transfers[code] = t
	return cloneTransfer(t), nil
}

// InitUpload validates metadata, reserves disk quota, and creates an UploadSession.
func (s *Store) InitUpload(files []UploadFileMeta, ttl time.Duration, burn bool, pin string) (*UploadSession, error) {
	if len(files) == 0 || len(files) > s.cfg.MaxFilesPerTransfer {
		return nil, ErrInvalidInput
	}
	if err := security.ValidatePIN(pin); err != nil {
		return nil, fmt.Errorf("%w: %s", ErrInvalidInput, err.Error())
	}

	var total int64
	cleaned := make([]UploadFileMeta, len(files))
	for i, f := range files {
		if f.Size < 0 {
			return nil, ErrInvalidInput
		}
		total += f.Size
		if total > s.cfg.MaxFileBytes {
			return nil, ErrTooLarge
		}
		cleaned[i] = UploadFileMeta{
			Name:   security.SanitizeFilename(f.Name),
			Size:   f.Size,
			Chunks: make(map[int]int64),
		}
	}

	id, err := security.RandomHex(16)
	if err != nil {
		return nil, err
	}
	now := time.Now()

	s.mu.Lock()
	defer s.mu.Unlock()

	if err := s.ensureSpaceLocked(total, now); err != nil {
		return nil, err
	}

	dir := filepath.Join(s.uploadsDir, id)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}

	sess := &UploadSession{
		ID:            id,
		Files:         cleaned,
		TotalSize:     total,
		TTL:           s.clampTTL(ttl),
		BurnAfterRead: burn,
		PIN:           pin,
		Dir:           dir,
		CreatedAt:     now,
		LastActivity:  now,
	}
	s.sessions[id] = sess

	// Return a safe copy of immutable fields.
	cp := *sess
	cp.Files = append([]UploadFileMeta(nil), cleaned...)
	return &cp, nil
}

// WriteChunk streams a binary chunk directly to disk at chunkIndex * ChunkSize.
// It is idempotent on retries and rejects non-canonical chunk lengths.
func (s *Store) WriteChunk(uploadID string, fileIndex, chunkIndex int, r io.Reader) (int64, error) {
	if chunkIndex < 0 {
		return 0, ErrInvalidChunk
	}

	s.mu.Lock()
	sess, ok := s.sessions[uploadID]
	if !ok {
		s.mu.Unlock()
		return 0, ErrNotFound
	}
	if fileIndex < 0 || fileIndex >= len(sess.Files) {
		s.mu.Unlock()
		return 0, ErrInvalidChunk
	}
	fileSize := sess.Files[fileIndex].Size
	dir := sess.Dir
	sess.LastActivity = time.Now()
	s.mu.Unlock()

	offset := int64(chunkIndex) * s.cfg.ChunkSize
	if fileSize == 0 {
		if chunkIndex != 0 {
			return 0, ErrInvalidChunk
		}
	} else if offset >= fileSize {
		return 0, ErrInvalidChunk
	}

	expectedLen := s.cfg.ChunkSize
	if fileSize == 0 {
		expectedLen = 0
	} else if offset+expectedLen > fileSize {
		expectedLen = fileSize - offset
	}
	if expectedLen > s.cfg.MaxAcceptedChunk {
		return 0, ErrInvalidChunk
	}

	data, err := io.ReadAll(io.LimitReader(r, expectedLen+1))
	if err != nil {
		return 0, err
	}
	if int64(len(data)) != expectedLen {
		return 0, ErrInvalidChunk
	}

	partPath := filepath.Join(dir, fmt.Sprintf("f%d.part", fileIndex))
	f, err := os.OpenFile(partPath, os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return 0, err
	}
	if len(data) > 0 {
		if _, err := f.WriteAt(data, offset); err != nil {
			_ = f.Close()
			return 0, err
		}
	}
	if err := f.Close(); err != nil {
		return 0, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	sess, ok = s.sessions[uploadID]
	if !ok {
		_ = os.RemoveAll(dir)
		return 0, ErrNotFound
	}
	fm := &sess.Files[fileIndex]
	prev := fm.Chunks[chunkIndex]
	fm.Chunks[chunkIndex] = int64(len(data))
	sess.BytesReceived += int64(len(data)) - prev
	sess.LastActivity = time.Now()
	return sess.BytesReceived, nil
}

// CompleteUpload verifies all chunks, packages multi-file uploads into a ZIP (Store),
// and promotes the upload into an active Transfer.
func (s *Store) CompleteUpload(uploadID string) (*Transfer, error) {
	s.mu.Lock()
	sess, ok := s.sessions[uploadID]
	if !ok {
		s.mu.Unlock()
		return nil, ErrNotFound
	}
	for _, fm := range sess.Files {
		var sum int64
		for _, n := range fm.Chunks {
			sum += n
		}
		if sum != fm.Size {
			s.mu.Unlock()
			return nil, ErrIncomplete
		}
	}
	// Detach session while doing disk I/O (ZIP/move), keeping code reservation atomic afterward.
	files := make([]UploadFileMeta, len(sess.Files))
	copy(files, sess.Files)
	dir := sess.Dir
	totalSize := sess.TotalSize
	ttl := sess.TTL
	burn := sess.BurnAfterRead
	pin := sess.PIN
	delete(s.sessions, uploadID)
	s.mu.Unlock()

	cleanupDir := true
	defer func() {
		if cleanupDir {
			_ = os.RemoveAll(dir)
		}
	}()

	// Ensure zero-byte files exist on disk.
	for i, fm := range files {
		partPath := filepath.Join(dir, fmt.Sprintf("f%d.part", i))
		if _, err := os.Stat(partPath); errors.Is(err, os.ErrNotExist) && fm.Size == 0 {
			f, createErr := os.OpenFile(partPath, os.O_CREATE|os.O_WRONLY, 0600)
			if createErr != nil {
				return nil, createErr
			}
			_ = f.Close()
		}
	}

	salt, hash, err := security.HashPIN(pin)
	if err != nil {
		return nil, err
	}
	delToken, err := security.RandomHex(24)
	if err != nil {
		return nil, err
	}

	s.mu.Lock()
	code, err := s.generateCodeLocked()
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}

	destPath := filepath.Join(s.transfersDir, code+".dat")
	var fileName, mime string
	var finalSize int64
	var canPreview bool

	if len(files) == 1 {
		partPath := filepath.Join(dir, "f0.part")
		if err := os.Rename(partPath, destPath); err != nil {
			// Fallback copy across filesystems if needed.
			if copyErr := copyFile(partPath, destPath); copyErr != nil {
				return nil, copyErr
			}
		}
		fileName = files[0].Name
		finalSize = files[0].Size
		mime = sniffFileMime(destPath)
		canPreview = security.IsSafePreviewImage(mime)
	} else {
		zipSize, err := buildZipArchive(destPath, dir, files)
		if err != nil {
			_ = os.Remove(destPath)
			return nil, err
		}
		fileName = fmt.Sprintf("qingchuan-%d-files.zip", len(files))
		finalSize = zipSize
		mime = "application/zip"
		canPreview = false
	}

	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	// Re-check collision just in case another goroutine grabbed code during ZIP build.
	if _, exists := s.transfers[code]; exists || (s.codeChecker != nil && s.codeChecker(code)) {
		newCode, genErr := s.generateCodeLocked()
		if genErr != nil {
			_ = os.Remove(destPath)
			return nil, genErr
		}
		newPath := filepath.Join(s.transfersDir, newCode+".dat")
		if renameErr := os.Rename(destPath, newPath); renameErr != nil {
			_ = os.Remove(destPath)
			return nil, renameErr
		}
		code = newCode
		destPath = newPath
	}

	t := &Transfer{
		Code:            code,
		Kind:            KindFile,
		FileName:        fileName,
		Size:            finalSize,
		FileCount:       len(files),
		Mime:            mime,
		CanPreviewImage: canPreview,
		FilePath:        destPath,
		DeleteToken:     delToken,
		PINSalt:         salt,
		PINHash:         hash,
		BurnAfterRead:   burn,
		CreatedAt:       now,
		ExpiresAt:       now.Add(ttl),
		Grants:          make(map[string]time.Time),
	}
	// Avoid unused warning while keeping quota accurate to final file/zip size.
	_ = totalSize
	s.transfers[code] = t
	return cloneTransfer(t), nil
}

// AbortUpload removes an incomplete upload session and its temporary files.
func (s *Store) AbortUpload(uploadID string) {
	s.mu.Lock()
	sess, ok := s.sessions[uploadID]
	if ok {
		delete(s.sessions, uploadID)
	}
	s.mu.Unlock()
	if ok {
		_ = os.RemoveAll(sess.Dir)
	}
}

// GetMetadata performs a non-destructive lookup of a transfer.
func (s *Store) GetMetadata(code string) (*Transfer, bool) {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	t, ok := s.transfers[code]
	if !ok {
		return nil, false
	}
	if !now.Before(t.ExpiresAt) {
		if t.ActiveDownloads == 0 {
			s.removeTransferLocked(code)
		}
		return nil, false
	}
	if t.BurnAfterRead && t.Claimed && t.ActiveDownloads == 0 && now.Sub(t.ClaimedAt) > burnGrantTTL {
		s.removeTransferLocked(code)
		return nil, false
	}
	return cloneTransfer(t), true
}

// Claim verifies PIN (if required) and returns a download grant (for files) or text content.
func (s *Store) Claim(code, pin string) (grantToken string, t *Transfer, err error) {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()

	tr, ok := s.transfers[code]
	if !ok || !now.Before(tr.ExpiresAt) {
		if ok && tr.ActiveDownloads == 0 {
			s.removeTransferLocked(code)
		}
		return "", nil, ErrNotFound
	}

	if tr.HasPIN() {
		if !security.VerifyPIN(pin, tr.PINSalt, tr.PINHash) {
			tr.PINFailures++
			if tr.PINFailures >= security.MaxPINFailures {
				s.removeTransferLocked(code)
				return "", nil, ErrPINLocked
			}
			return "", nil, ErrInvalidPIN
		}
		tr.PINFailures = 0
	}

	if tr.BurnAfterRead {
		if tr.Claimed {
			return "", nil, ErrAlreadyClaimed
		}
		tr.Claimed = true
		tr.ClaimedAt = now
	}

	if tr.Kind == KindText {
		snap := cloneTransfer(tr)
		if tr.BurnAfterRead {
			s.removeTransferLocked(code)
		}
		return "", snap, nil
	}

	token, err := security.RandomHex(32)
	if err != nil {
		return "", nil, err
	}
	grantExp := tr.ExpiresAt
	if tr.BurnAfterRead {
		candidate := now.Add(burnGrantTTL)
		if candidate.Before(grantExp) {
			grantExp = candidate
		}
	}
	tr.Grants[token] = grantExp
	return token, cloneTransfer(tr), nil
}

// OpenDownload opens a transfer file for download or safe raster preview.
// Callers MUST invoke cleanup(completed) when finished serving.
func (s *Store) OpenDownload(code, grant string, requirePreviewSafe bool) (*os.File, DownloadMeta, func(completed bool), error) {
	now := time.Now()
	s.mu.Lock()
	tr, ok := s.transfers[code]
	if !ok || tr.Kind != KindFile || !now.Before(tr.ExpiresAt) {
		if ok && tr.ActiveDownloads == 0 && !now.Before(tr.ExpiresAt) {
			s.removeTransferLocked(code)
		}
		s.mu.Unlock()
		return nil, DownloadMeta{}, nil, ErrNotFound
	}

	if requirePreviewSafe && !tr.CanPreviewImage {
		s.mu.Unlock()
		return nil, DownloadMeta{}, nil, ErrForbidden
	}

	if tr.HasPIN() || tr.BurnAfterRead {
		if !validGrantLocked(tr, grant, now) {
			s.mu.Unlock()
			return nil, DownloadMeta{}, nil, ErrGrantRequired
		}
	}

	f, err := os.Open(tr.FilePath)
	if err != nil {
		s.mu.Unlock()
		return nil, DownloadMeta{}, nil, ErrNotFound
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		s.mu.Unlock()
		return nil, DownloadMeta{}, nil, ErrNotFound
	}

	tr.ActiveDownloads++
	meta := DownloadMeta{
		FileName:        tr.FileName,
		Size:            info.Size(),
		Mime:            tr.Mime,
		CanPreviewImage: tr.CanPreviewImage,
		ModTime:         info.ModTime(),
	}
	s.mu.Unlock()

	var once sync.Once
	cleanup := func(completed bool) {
		once.Do(func() {
			_ = f.Close()
			s.mu.Lock()
			defer s.mu.Unlock()
			cur, exists := s.transfers[code]
			if !exists || cur != tr {
				return
			}
			cur.ActiveDownloads--
			if completed {
				cur.CompletedDownload = true
			}
			if cur.ActiveDownloads == 0 {
				if (cur.BurnAfterRead && cur.CompletedDownload) || !time.Now().Before(cur.ExpiresAt) {
					s.removeTransferLocked(code)
				}
			}
		})
	}
	return f, meta, cleanup, nil
}

func validGrantLocked(tr *Transfer, grant string, now time.Time) bool {
	if grant == "" {
		return false
	}
	matched := false
	for tok, exp := range tr.Grants {
		if !now.Before(exp) {
			delete(tr.Grants, tok)
			continue
		}
		if security.ConstantTimeEqual(tok, grant) {
			matched = true
		}
	}
	return matched
}

// DeleteByToken manually deletes a transfer if deleteToken matches.
func (s *Store) DeleteByToken(code, deleteToken string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	tr, ok := s.transfers[code]
	if !ok {
		return ErrNotFound
	}
	if !security.ConstantTimeEqual(tr.DeleteToken, deleteToken) {
		return ErrForbidden
	}
	s.removeTransferLocked(code)
	return nil
}

// StartJanitor runs periodic expiry and stale-session cleanup.
func (s *Store) StartJanitor(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				s.mu.Lock()
				s.purgeExpiredLocked(time.Now())
				s.mu.Unlock()
			}
		}
	}()
}

// ExpireForTest force-expires a transfer timestamp (exported only for white-box/integration tests via helper).
func (s *Store) SweepNow() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.purgeExpiredLocked(time.Now())
}

func sniffFileMime(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return "application/octet-stream"
	}
	defer f.Close()
	buf := make([]byte, 512)
	n, _ := f.Read(buf)
	if n == 0 {
		return "application/octet-stream"
	}
	return http.DetectContentType(buf[:n])
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		_ = os.Remove(dst)
		return err
	}
	return out.Close()
}

func buildZipArchive(destPath, dir string, files []UploadFileMeta) (int64, error) {
	out, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return 0, err
	}
	zw := zip.NewWriter(out)
	used := make(map[string]int, len(files))

	for i, fm := range files {
		entryName := uniqueZipName(fm.Name, used)
		hdr := &zip.FileHeader{
			Name:     entryName,
			Method:   zip.Store,
			Modified: time.Now(),
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			_ = zw.Close()
			_ = out.Close()
			return 0, err
		}
		partPath := filepath.Join(dir, fmt.Sprintf("f%d.part", i))
		in, err := os.Open(partPath)
		if err != nil {
			_ = zw.Close()
			_ = out.Close()
			return 0, err
		}
		_, copyErr := io.Copy(w, in)
		_ = in.Close()
		if copyErr != nil {
			_ = zw.Close()
			_ = out.Close()
			return 0, copyErr
		}
	}

	if err := zw.Close(); err != nil {
		_ = out.Close()
		return 0, err
	}
	info, err := out.Stat()
	if err != nil {
		_ = out.Close()
		return 0, err
	}
	if err := out.Close(); err != nil {
		return 0, err
	}
	return info.Size(), nil
}

func uniqueZipName(name string, used map[string]int) string {
	lower := strings.ToLower(name)
	count, exists := used[lower]
	if !exists {
		used[lower] = 1
		return name
	}
	ext := filepath.Ext(name)
	base := strings.TrimSuffix(name, ext)
	for {
		count++
		candidate := fmt.Sprintf("%s (%d)%s", base, count, ext)
		candLower := strings.ToLower(candidate)
		if _, taken := used[candLower]; !taken {
			used[lower] = count
			used[candLower] = 1
			return candidate
		}
	}
}
