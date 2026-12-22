package server

import (
	"fmt"
	"strings"

	qrcode "github.com/skip2/go-qrcode"
)

// renderQRSVG generates a compact, standards-compliant SVG QR code with quiet zone.
func renderQRSVG(content string) ([]byte, error) {
	qr, err := qrcode.New(content, qrcode.Medium)
	if err != nil {
		return nil, err
	}
	qr.DisableBorder = true
	matrix := qr.Bitmap()
	n := len(matrix)
	if n == 0 {
		return nil, fmt.Errorf("empty qr matrix")
	}

	const quiet = 3
	size := n + quiet*2

	var b strings.Builder
	b.Grow(n * n * 4)
	fmt.Fprintf(&b, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" width="240" height="240" shape-rendering="crispEdges">`, size, size)
	fmt.Fprintf(&b, `<rect width="%d" height="%d" fill="#FFFFFF"/>`, size, size)
	b.WriteString(`<path fill="#1B202C" d="`)
	for y := 0; y < n; y++ {
		row := matrix[y]
		x := 0
		for x < n {
			if !row[x] {
				x++
				continue
			}
			start := x
			for x < n && row[x] {
				x++
			}
			w := x - start
			fmt.Fprintf(&b, "M%d %dh%dv1h-%dz", start+quiet, y+quiet, w, w)
		}
	}
	b.WriteString(`"/></svg>`)
	return []byte(b.String()), nil
}
