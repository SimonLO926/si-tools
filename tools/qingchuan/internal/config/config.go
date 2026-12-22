package config

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	ChunkSize          int64 = 2 << 20 // 2 MiB
	MaxAcceptedChunk   int64 = 4 << 20 // 4 MiB
	DefaultSTUNServers       = "stun:stun.qq.com:3478,stun:stun.miwifi.com:3478,stun:stun.chat.bilibili.com:3478"
)

// Config holds runtime settings loaded from environment variables.
type Config struct {
	Port                string
	DataDir             string
	MaxFileBytes        int64
	MaxTextBytes        int64
	MaxTotalBytes       int64
	ChunkSize           int64
	MaxAcceptedChunk    int64
	DefaultTTL          time.Duration
	DefaultTTLMinutes   int
	MinTTLMinutes       int
	MaxTTLMinutes       int
	TrustProxy          bool
	STUNServers         []string
	MaxFilesPerTransfer int
}

// Load reads environment variables and returns a validated Config.
func Load() Config {
	port := strings.TrimSpace(os.Getenv("PORT"))
	if port == "" {
		port = "8080"
	}

	dataDir := strings.TrimSpace(os.Getenv("DATA_DIR"))
	if dataDir == "" {
		dataDir = filepath.Join(os.TempDir(), "qingchuan-data")
	}

	maxFileBytes := envInt64("MAX_FILE_BYTES", 100<<20)
	if maxFileBytes <= 0 {
		maxFileBytes = 100 << 20
	}

	maxTextBytes := envInt64("MAX_TEXT_BYTES", 1<<20)
	if maxTextBytes <= 0 {
		maxTextBytes = 1 << 20
	}

	maxTotalBytes := envInt64("MAX_TOTAL_BYTES", 400<<20)
	if maxTotalBytes < maxFileBytes {
		maxTotalBytes = maxFileBytes
	}

	minTTL := 1
	maxTTL := 60
	defaultTTLMin := int(envInt64("DEFAULT_TTL_MINUTES", 10))
	if defaultTTLMin < minTTL {
		defaultTTLMin = minTTL
	}
	if defaultTTLMin > maxTTL {
		defaultTTLMin = maxTTL
	}

	trustProxy := envBool("TRUST_PROXY", true)

	rawSTUN := strings.TrimSpace(os.Getenv("STUN_SERVERS"))
	if rawSTUN == "" {
		rawSTUN = DefaultSTUNServers
	}
	var stunServers []string
	for _, s := range strings.Split(rawSTUN, ",") {
		s = strings.TrimSpace(s)
		if s != "" {
			stunServers = append(stunServers, s)
		}
	}

	maxFiles := int(envInt64("MAX_FILES_PER_TRANSFER", 50))
	if maxFiles <= 0 {
		maxFiles = 50
	}

	return Config{
		Port:                port,
		DataDir:             dataDir,
		MaxFileBytes:        maxFileBytes,
		MaxTextBytes:        maxTextBytes,
		MaxTotalBytes:       maxTotalBytes,
		ChunkSize:           ChunkSize,
		MaxAcceptedChunk:    MaxAcceptedChunk,
		DefaultTTL:          time.Duration(defaultTTLMin) * time.Minute,
		DefaultTTLMinutes:   defaultTTLMin,
		MinTTLMinutes:       minTTL,
		MaxTTLMinutes:       maxTTL,
		TrustProxy:          trustProxy,
		STUNServers:         stunServers,
		MaxFilesPerTransfer: maxFiles,
	}
}

func envInt64(key string, fallback int64) int64 {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		return fallback
	}
	return v
}

func envBool(key string, fallback bool) bool {
	raw := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	switch raw {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	default:
		return fallback
	}
}
