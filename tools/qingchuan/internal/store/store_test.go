package store

import (
	"archive/zip"
	"bytes"
	"errors"
	"io"
	"os"
	"testing"
	"time"

	"qingchuan/internal/config"
)

func testConfig(t *testing.T) config.Config {
	t.Helper()
	return config.Config{
		DataDir:             t.TempDir(),
		MaxFileBytes:        10 << 20,
		MaxTextBytes:        64 << 10,
		MaxTotalBytes:       12 << 20,
		ChunkSize:           4, // small chunk for thorough chunk-retry testing
		MaxAcceptedChunk:    16,
		DefaultTTL:          10 * time.Minute,
		DefaultTTLMinutes:   10,
		MinTTLMinutes:       1,
		MaxTTLMinutes:       60,
		MaxFilesPerTransfer: 10,
	}
}

func TestTextTransferAndBurnAfterRead(t *testing.T) {
	s, err := New(testConfig(t))
	if err != nil {
		t.Fatal(err)
	}

	tr, err := s.CreateTextTransfer("hello 世界", "", 5*time.Minute, true)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := s.GetMetadata(tr.Code); !ok {
		t.Fatalf("expected metadata lookup to succeed without burning")
	}
	_, claimed, err := s.Claim(tr.Code, "")
	if err != nil {
		t.Fatalf("claim failed: %v", err)
	}
	if claimed.Text != "hello 世界" {
		t.Fatalf("unexpected text: %q", claimed.Text)
	}
	if _, ok := s.GetMetadata(tr.Code); ok {
		t.Fatalf("expected burned text transfer to be deleted")
	}
}

func TestSingleFileChunkedUploadRetryAndBurnDownload(t *testing.T) {
	s, err := New(testConfig(t))
	if err != nil {
		t.Fatal(err)
	}

	payload := []byte("0123456789") // 10 bytes => chunks: 4, 4, 2
	sess, err := s.InitUpload([]UploadFileMeta{{Name: "../evil/demo.txt", Size: int64(len(payload))}}, 5*time.Minute, true, "")
	if err != nil {
		t.Fatal(err)
	}

	// Write chunk 0 twice (idempotent retry), chunk 2, chunk 1 out-of-order.
	if _, err := s.WriteChunk(sess.ID, 0, 0, bytes.NewReader(payload[0:4])); err != nil {
		t.Fatal(err)
	}
	if _, err := s.WriteChunk(sess.ID, 0, 0, bytes.NewReader(payload[0:4])); err != nil {
		t.Fatal(err)
	}
	if _, err := s.WriteChunk(sess.ID, 0, 2, bytes.NewReader(payload[8:10])); err != nil {
		t.Fatal(err)
	}
	if _, err := s.CompleteUpload(sess.ID); !errors.Is(err, ErrIncomplete) {
		t.Fatalf("expected ErrIncomplete, got %v", err)
	}
	if _, err := s.WriteChunk(sess.ID, 0, 1, bytes.NewReader(payload[4:8])); err != nil {
		t.Fatal(err)
	}

	tr, err := s.CompleteUpload(sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tr.FileName != "demo.txt" {
		t.Fatalf("filename not sanitized: %q", tr.FileName)
	}

	// Missing grant must fail on burn-after-read.
	if _, _, _, err := s.OpenDownload(tr.Code, "", false); !errors.Is(err, ErrGrantRequired) {
		t.Fatalf("expected ErrGrantRequired, got %v", err)
	}

	grant, _, err := s.Claim(tr.Code, "")
	if err != nil {
		t.Fatal(err)
	}
	// Second claim must fail.
	if _, _, err := s.Claim(tr.Code, ""); !errors.Is(err, ErrAlreadyClaimed) {
		t.Fatalf("expected ErrAlreadyClaimed, got %v", err)
	}

	f, meta, cleanup, err := s.OpenDownload(tr.Code, grant, false)
	if err != nil {
		t.Fatal(err)
	}
	got, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	cleanup(true)
	if !bytes.Equal(got, payload) {
		t.Fatalf("got %q want %q", got, payload)
	}
	if meta.Size != int64(len(payload)) {
		t.Fatalf("unexpected size: %d", meta.Size)
	}
	if _, ok := s.GetMetadata(tr.Code); ok {
		t.Fatalf("expected burn-after-read file to be removed after completed download")
	}
}

func TestMultiFileAutoZipIntegrity(t *testing.T) {
	s, err := New(testConfig(t))
	if err != nil {
		t.Fatal(err)
	}
	sess, err := s.InitUpload([]UploadFileMeta{
		{Name: "note.txt", Size: 3},
		{Name: "note.txt", Size: 4},
	}, 5*time.Minute, false, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.WriteChunk(sess.ID, 0, 0, bytes.NewReader([]byte("abc"))); err != nil {
		t.Fatal(err)
	}
	if _, err := s.WriteChunk(sess.ID, 1, 0, bytes.NewReader([]byte("wxyz"))); err != nil {
		t.Fatal(err)
	}
	tr, err := s.CompleteUpload(sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	if tr.Mime != "application/zip" || tr.FileCount != 2 {
		t.Fatalf("unexpected zip meta: %+v", tr)
	}

	zr, err := zip.OpenReader(tr.FilePath)
	if err != nil {
		t.Fatalf("invalid zip: %v", err)
	}
	defer zr.Close()
	if len(zr.File) != 2 {
		t.Fatalf("expected 2 entries, got %d", len(zr.File))
	}
	if zr.File[0].Name == zr.File[1].Name {
		t.Fatalf("expected deduplicated names, both %q", zr.File[0].Name)
	}
}

func TestPINProtectionAndLockout(t *testing.T) {
	s, err := New(testConfig(t))
	if err != nil {
		t.Fatal(err)
	}
	tr, err := s.CreateTextTransfer("secret", "1234", 5*time.Minute, false)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		if _, _, err := s.Claim(tr.Code, "9999"); !errors.Is(err, ErrInvalidPIN) {
			t.Fatalf("attempt %d: expected ErrInvalidPIN, got %v", i+1, err)
		}
	}
	if _, _, err := s.Claim(tr.Code, "9999"); !errors.Is(err, ErrPINLocked) {
		t.Fatalf("attempt 5: expected ErrPINLocked, got %v", err)
	}
	if _, ok := s.GetMetadata(tr.Code); ok {
		t.Fatalf("expected locked transfer to be destroyed")
	}

	// Verify correct PIN works.
	tr2, err := s.CreateTextTransfer("ok", "5678", 5*time.Minute, false)
	if err != nil {
		t.Fatal(err)
	}
	_, claimed, err := s.Claim(tr2.Code, "5678")
	if err != nil || claimed.Text != "ok" {
		t.Fatalf("expected successful PIN claim, got %v %v", claimed, err)
	}
}

func TestQuotaEvictionAndDeleteByToken(t *testing.T) {
	cfg := testConfig(t)
	cfg.MaxTotalBytes = 10
	cfg.MaxFileBytes = 6
	cfg.MaxTextBytes = 6
	s, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}

	t1, err := s.CreateTextTransfer("123456", "", 5*time.Minute, false)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(10 * time.Millisecond)
	t2, err := s.CreateTextTransfer("abcdef", "", 5*time.Minute, false)
	if err != nil {
		t.Fatalf("expected eviction to make space, got %v", err)
	}
	if _, ok := s.GetMetadata(t1.Code); ok {
		t.Fatalf("expected oldest transfer to be evicted")
	}
	if err := s.DeleteByToken(t2.Code, "wrong"); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden, got %v", err)
	}
	if err := s.DeleteByToken(t2.Code, t2.DeleteToken); err != nil {
		t.Fatalf("delete failed: %v", err)
	}
	if _, ok := s.GetMetadata(t2.Code); ok {
		t.Fatalf("expected deleted transfer to be gone")
	}
	// Make sure no stray temp file created.
	entries, _ := os.ReadDir(s.uploadsDir)
	if len(entries) != 0 {
		t.Fatalf("expected empty uploads dir, got %d", len(entries))
	}
}
