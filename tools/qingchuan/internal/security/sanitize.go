package security

import (
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

const maxFilenameRunes = 180

// SanitizeFilename strips directory traversal components, control characters,
// and leading dots, truncates to 180 UTF-8 runes, and defaults to "file".
func SanitizeFilename(name string) string {
	// Normalize Windows and POSIX path separators before taking base name.
	name = strings.ReplaceAll(name, "\\", "/")
	name = filepath.Base(name)

	var b strings.Builder
	b.Grow(len(name))
	for _, r := range name {
		if r == 0 || r == '/' || r == '\\' || r == '"' || unicode.IsControl(r) {
			continue
		}
		b.WriteRune(r)
	}

	cleaned := strings.TrimSpace(b.String())
	cleaned = strings.TrimLeft(cleaned, ".")
	cleaned = strings.TrimSpace(cleaned)
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return "file"
	}

	if utf8.RuneCountInString(cleaned) > maxFilenameRunes {
		cleaned = truncatePreserveExt(cleaned, maxFilenameRunes)
	}
	return cleaned
}

func truncatePreserveExt(name string, limit int) string {
	ext := filepath.Ext(name)
	extRunes := utf8.RuneCountInString(ext)
	if extRunes > 0 && extRunes < 20 && extRunes < limit-1 {
		base := strings.TrimSuffix(name, ext)
		runes := []rune(base)
		keep := limit - extRunes
		if keep > 0 && len(runes) > keep {
			return string(runes[:keep]) + ext
		}
	}
	runes := []rune(name)
	if len(runes) > limit {
		return string(runes[:limit])
	}
	return name
}

// ContentDispositionAttachment formats an RFC 5987 attachment header safe for UTF-8 filenames.
func ContentDispositionAttachment(filename string) string {
	safe := SanitizeFilename(filename)
	var ascii strings.Builder
	for _, r := range safe {
		if r >= 0x20 && r <= 0x7e && r != '"' && r != '\\' && r != ';' && r != '%' {
			ascii.WriteRune(r)
		} else if r > 0x7e {
			ascii.WriteByte('_')
		}
	}
	fallback := strings.TrimSpace(ascii.String())
	if fallback == "" {
		fallback = "download"
	}
	encoded := url.PathEscape(safe)
	return fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, fallback, encoded)
}

// IsSafePreviewImage returns true only for safe raster image formats (never SVG/HTML).
func IsSafePreviewImage(mime string) bool {
	base := strings.ToLower(strings.TrimSpace(strings.Split(mime, ";")[0]))
	switch base {
	case "image/jpeg", "image/png", "image/gif", "image/webp":
		return true
	default:
		return false
	}
}

// IsValidCode returns true iff s is exactly 6 ASCII digits.
func IsValidCode(s string) bool {
	if len(s) != 6 {
		return false
	}
	for i := 0; i < 6; i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
