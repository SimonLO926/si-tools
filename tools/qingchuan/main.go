package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"qingchuan/internal/config"
	"qingchuan/internal/p2p"
	"qingchuan/internal/server"
	"qingchuan/internal/store"
	"qingchuan/web"
)

func main() {
	cfg := config.Load()

	portExplicit := strings.TrimSpace(os.Getenv("PORT")) != ""
	ln, actualPort, err := listenWithFallback(cfg.Port, portExplicit)
	if err != nil {
		log.Fatalf("listen: %v", err)
	}
	cfg.Port = actualPort

	st, err := store.New(cfg)
	if err != nil {
		_ = ln.Close()
		log.Fatalf("init store: %v", err)
	}
	hub := p2p.NewHub(cfg.DefaultTTL, cfg.MinTTLMinutes, cfg.MaxTTLMinutes)

	srv, err := server.New(cfg, st, hub, web.StaticFS())
	if err != nil {
		_ = ln.Close()
		log.Fatalf("init server: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	st.StartJanitor(ctx)
	hub.StartJanitor(ctx)
	srv.StartJanitors(ctx)

	httpSrv := &http.Server{
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       2 * time.Minute,
		WriteTimeout:      2 * time.Minute,
		IdleTimeout:       60 * time.Second,
	}

	localURL := "http://localhost:" + cfg.Port

	go func() {
		fmt.Println("========================================")
		fmt.Println("  輕傳 (QingChuan) 已啟動")
		fmt.Printf("  本機存取: %s\n", localURL)
		for _, ip := range server.DetectLANIPv4() {
			fmt.Printf("  區網存取: http://%s:%s\n", ip, cfg.Port)
		}
		fmt.Println("  傳送期間請勿關閉此視窗，按 Ctrl+C 可停止")
		fmt.Println("========================================")
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("serve: %v", err)
		}
	}()

	if os.Getenv("NO_BROWSER") == "" && (runtime.GOOS == "windows" || runtime.GOOS == "darwin") {
		go func() {
			time.Sleep(300 * time.Millisecond)
			openBrowser(localURL)
		}()
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh
	log.Println("正在關閉服務...")
	cancel()

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer shutdownCancel()
	if err := httpSrv.Shutdown(shutdownCtx); err != nil {
		log.Printf("graceful shutdown error: %v", err)
	}
}

func listenWithFallback(preferred string, explicit bool) (net.Listener, string, error) {
	ln, err := net.Listen("tcp", "0.0.0.0:"+preferred)
	if err == nil {
		return ln, strconv.Itoa(ln.Addr().(*net.TCPAddr).Port), nil
	}
	if explicit {
		return nil, "", err
	}
	for p := 8081; p <= 8099; p++ {
		ln, tryErr := net.Listen("tcp", fmt.Sprintf("0.0.0.0:%d", p))
		if tryErr == nil {
			return ln, strconv.Itoa(ln.Addr().(*net.TCPAddr).Port), nil
		}
	}
	ln, err = net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		return nil, "", err
	}
	return ln, strconv.Itoa(ln.Addr().(*net.TCPAddr).Port), nil
}

func openBrowser(url string) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", url)
	case "windows":
		cmd = exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	default:
		return
	}
	_ = cmd.Start()
}
