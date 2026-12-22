package security

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"strings"
)

const MaxPINFailures = 5

// ValidatePIN checks that an optional PIN is either empty or 4-12 printable ASCII characters.
func ValidatePIN(pin string) error {
	if pin == "" {
		return nil
	}
	if len(pin) < 4 || len(pin) > 12 {
		return errors.New("取件密碼長度需為 4 到 12 位")
	}
	for i := 0; i < len(pin); i++ {
		if pin[i] < 0x21 || pin[i] > 0x7e {
			return errors.New("取件密碼僅支援可見字元（不含空白）")
		}
	}
	return nil
}

// HashPIN generates a 16-byte random salt and computes SHA-256(salt || pin).
func HashPIN(pin string) (saltHex, hashHex string, err error) {
	if pin == "" {
		return "", "", nil
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", "", err
	}
	sum := computePINHash(salt, pin)
	return hex.EncodeToString(salt), hex.EncodeToString(sum[:]), nil
}

// VerifyPIN compares pin against saltHex and hashHex in constant time.
func VerifyPIN(pin, saltHex, hashHex string) bool {
	if saltHex == "" || hashHex == "" {
		return pin == ""
	}
	salt, err := hex.DecodeString(strings.TrimSpace(saltHex))
	if err != nil || len(salt) == 0 {
		return false
	}
	expected, err := hex.DecodeString(strings.TrimSpace(hashHex))
	if err != nil || len(expected) != sha256.Size {
		return false
	}
	actual := computePINHash(salt, pin)
	return subtle.ConstantTimeCompare(actual[:], expected) == 1
}

func computePINHash(salt []byte, pin string) [sha256.Size]byte {
	h := sha256.New()
	h.Write(salt)
	h.Write([]byte{':'})
	h.Write([]byte(pin))
	var out [sha256.Size]byte
	h.Sum(out[:0])
	return out
}

// RandomHex returns n cryptographically random bytes encoded as lowercase hex.
func RandomHex(n int) (string, error) {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

// ConstantTimeEqual compares two strings in constant time.
func ConstantTimeEqual(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}
