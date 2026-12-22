package p2p

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"sync"
	"time"

	"qingchuan/internal/security"
)

var (
	ErrNotFound      = errors.New("找不到對應的直連房間或已過期")
	ErrInvalidPIN    = errors.New("取件密碼錯誤")
	ErrPINLocked     = errors.New("密碼錯誤次數過多，房間已關閉")
	ErrForbidden     = errors.New("無效的房間憑證")
	ErrRoomFull      = errors.New("已有其他裝置正在接收此直連傳輸")
	ErrCodeCollision = errors.New("無法產生唯一取件碼，請重試")
	ErrInvalidSignal = errors.New("無效的信令類型")
)

const (
	RoleSender   = "sender"
	RoleReceiver = "receiver"
	signalBufLen = 128
)

// SignalMessage is relayed between peers over SSE.
type SignalMessage struct {
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

// SignalEvent is delivered to SSE subscribers.
type SignalEvent struct {
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload,omitempty"`
}

type subscriber struct {
	ch     chan SignalEvent
	closed bool
}

// Room represents an active WebRTC signaling room.
type Room struct {
	Code          string
	SenderToken   string
	ReceiverToken string
	PINSalt       string
	PINHash       string
	PINFailures   int
	CreatedAt     time.Time
	ExpiresAt     time.Time

	senderSub   *subscriber
	receiverSub *subscriber
}

// HasPIN reports whether the room requires a PIN.
func (r *Room) HasPIN() bool {
	return r.PINHash != ""
}

// CodeChecker reports whether a 6-digit code is already used externally.
type CodeChecker func(code string) bool

// Hub coordinates P2P WebRTC signaling rooms using SSE + HTTP POST.
type Hub struct {
	defaultTTL  time.Duration
	minTTL      time.Duration
	maxTTL      time.Duration
	mu          sync.Mutex
	rooms       map[string]*Room
	codeChecker CodeChecker
}

// NewHub initializes a P2P signaling Hub.
func NewHub(defaultTTL time.Duration, minTTLMin, maxTTLMin int) *Hub {
	return &Hub{
		defaultTTL: defaultTTL,
		minTTL:     time.Duration(minTTLMin) * time.Minute,
		maxTTL:     time.Duration(maxTTLMin) * time.Minute,
		rooms:      make(map[string]*Room),
	}
}

// SetCodeChecker registers a callback to avoid collisions with relay store codes.
func (h *Hub) SetCodeChecker(fn CodeChecker) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.codeChecker = fn
}

// HasCode reports whether code is currently an active room.
func (h *Hub) HasCode(code string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.rooms[code]
	if !ok {
		return false
	}
	return time.Now().Before(r.ExpiresAt)
}

func (h *Hub) clampTTL(ttl time.Duration) time.Duration {
	if ttl <= 0 {
		return h.defaultTTL
	}
	if ttl < h.minTTL {
		return h.minTTL
	}
	if ttl > h.maxTTL {
		return h.maxTTL
	}
	return ttl
}

func (h *Hub) generateCodeLocked() (string, error) {
	max := big.NewInt(1000000)
	for i := 0; i < 64; i++ {
		n, err := rand.Int(rand.Reader, max)
		if err != nil {
			return "", err
		}
		code := fmt.Sprintf("%06d", n.Int64())
		if _, exists := h.rooms[code]; exists {
			continue
		}
		if h.codeChecker != nil && h.codeChecker(code) {
			continue
		}
		return code, nil
	}
	return "", ErrCodeCollision
}

// CreateRoom opens a new signaling room with a unique 6-digit code.
func (h *Hub) CreateRoom(pin string, ttl time.Duration) (code, senderToken string, expiresAt time.Time, err error) {
	if err := security.ValidatePIN(pin); err != nil {
		return "", "", time.Time{}, err
	}
	salt, hash, err := security.HashPIN(pin)
	if err != nil {
		return "", "", time.Time{}, err
	}
	sTok, err := security.RandomHex(24)
	if err != nil {
		return "", "", time.Time{}, err
	}

	now := time.Now()
	exp := now.Add(h.clampTTL(ttl))

	h.mu.Lock()
	defer h.mu.Unlock()
	code, err = h.generateCodeLocked()
	if err != nil {
		return "", "", time.Time{}, err
	}
	h.rooms[code] = &Room{
		Code:        code,
		SenderToken: sTok,
		PINSalt:     salt,
		PINHash:     hash,
		CreatedAt:   now,
		ExpiresAt:   exp,
	}
	return code, sTok, exp, nil
}

// GetRoomInfo returns non-destructive room metadata.
func (h *Hub) GetRoomInfo(code string) (exists bool, hasPIN bool, expiresAt time.Time) {
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.rooms[code]
	if !ok {
		return false, false, time.Time{}
	}
	if !now.Before(r.ExpiresAt) {
		h.closeRoomLocked(code)
		return false, false, time.Time{}
	}
	return true, r.HasPIN(), r.ExpiresAt
}

// JoinRoom authenticates a receiver and assigns a receiver token.
func (h *Hub) JoinRoom(code, pin string) (receiverToken string, err error) {
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()

	r, ok := h.rooms[code]
	if !ok || !now.Before(r.ExpiresAt) {
		if ok {
			h.closeRoomLocked(code)
		}
		return "", ErrNotFound
	}

	if r.HasPIN() {
		if !security.VerifyPIN(pin, r.PINSalt, r.PINHash) {
			r.PINFailures++
			if r.PINFailures >= security.MaxPINFailures {
				h.closeRoomLocked(code)
				return "", ErrPINLocked
			}
			return "", ErrInvalidPIN
		}
		r.PINFailures = 0
	}

	// Only allow 1 actively subscribed receiver at a time; allow replacing a disconnected receiver.
	if r.receiverSub != nil && !r.receiverSub.closed {
		return "", ErrRoomFull
	}

	tok, err := security.RandomHex(24)
	if err != nil {
		return "", err
	}
	r.ReceiverToken = tok
	return tok, nil
}

// Subscribe attaches an SSE event channel for either sender or receiver.
func (h *Hub) Subscribe(code, role, token string) (<-chan SignalEvent, func(), error) {
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()

	r, ok := h.rooms[code]
	if !ok || !now.Before(r.ExpiresAt) {
		if ok {
			h.closeRoomLocked(code)
		}
		return nil, nil, ErrNotFound
	}

	sub := &subscriber{ch: make(chan SignalEvent, signalBufLen)}
	switch role {
	case RoleSender:
		if !security.ConstantTimeEqual(r.SenderToken, token) {
			return nil, nil, ErrForbidden
		}
		if r.senderSub != nil && !r.senderSub.closed {
			r.senderSub.closed = true
			close(r.senderSub.ch)
		}
		r.senderSub = sub
		// If a receiver already subscribed before sender reconnected, inform sender.
		if r.ReceiverToken != "" && r.receiverSub != nil && !r.receiverSub.closed {
			pushLocked(sub, SignalEvent{Type: "peer-joined"})
		}
	case RoleReceiver:
		if r.ReceiverToken == "" || !security.ConstantTimeEqual(r.ReceiverToken, token) {
			return nil, nil, ErrForbidden
		}
		if r.receiverSub != nil && !r.receiverSub.closed {
			r.receiverSub.closed = true
			close(r.receiverSub.ch)
		}
		r.receiverSub = sub
		// Notify sender only once receiver SSE is attached so initial offer is never lost.
		pushLocked(r.senderSub, SignalEvent{Type: "peer-joined"})
	default:
		return nil, nil, ErrForbidden
	}

	cancel := func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		cur, exists := h.rooms[code]
		if !exists {
			return
		}
		if role == RoleSender && cur.senderSub == sub {
			sub.closed = true
			close(sub.ch)
			cur.senderSub = nil
		} else if role == RoleReceiver && cur.receiverSub == sub {
			sub.closed = true
			close(sub.ch)
			cur.receiverSub = nil
		}
	}
	return sub.ch, cancel, nil
}

// RelaySignal forwards a WebRTC signaling message to the opposite peer.
func (h *Hub) RelaySignal(code, role, token string, msg SignalMessage) error {
	switch msg.Type {
	case "offer", "answer", "ice", "meta", "fallback":
	default:
		return ErrInvalidSignal
	}

	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()

	r, ok := h.rooms[code]
	if !ok || !now.Before(r.ExpiresAt) {
		if ok {
			h.closeRoomLocked(code)
		}
		return ErrNotFound
	}

	var target *subscriber
	switch role {
	case RoleSender:
		if !security.ConstantTimeEqual(r.SenderToken, token) {
			return ErrForbidden
		}
		target = r.receiverSub
	case RoleReceiver:
		if r.ReceiverToken == "" || !security.ConstantTimeEqual(r.ReceiverToken, token) {
			return ErrForbidden
		}
		target = r.senderSub
	default:
		return ErrForbidden
	}

	pushLocked(target, SignalEvent{
		Type:    msg.Type,
		Payload: msg.Payload,
	})
	return nil
}

// CloseRoom notifies any connected receiver and deletes the room.
func (h *Hub) CloseRoom(code, senderToken string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.rooms[code]
	if !ok {
		return ErrNotFound
	}
	if !security.ConstantTimeEqual(r.SenderToken, senderToken) {
		return ErrForbidden
	}
	h.closeRoomLocked(code)
	return nil
}

func (h *Hub) closeRoomLocked(code string) {
	r, ok := h.rooms[code]
	if !ok {
		return
	}
	if r.receiverSub != nil && !r.receiverSub.closed {
		pushLocked(r.receiverSub, SignalEvent{Type: "room-closed"})
		r.receiverSub.closed = true
		close(r.receiverSub.ch)
		r.receiverSub = nil
	}
	if r.senderSub != nil && !r.senderSub.closed {
		r.senderSub.closed = true
		close(r.senderSub.ch)
		r.senderSub = nil
	}
	delete(h.rooms, code)
}

func pushLocked(sub *subscriber, ev SignalEvent) {
	if sub == nil || sub.closed {
		return
	}
	select {
	case sub.ch <- ev:
	default:
		// Drop oldest event to avoid blocking slow SSE clients.
		select {
		case <-sub.ch:
		default:
		}
		select {
		case sub.ch <- ev:
		default:
		}
	}
}

// StartJanitor periodically reaps expired P2P signaling rooms.
func (h *Hub) StartJanitor(ctx context.Context) {
	ticker := time.NewTicker(30 * time.Second)
	go func() {
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				h.SweepNow()
			}
		}
	}()
}

// SweepNow deletes all expired rooms.
func (h *Hub) SweepNow() {
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	for code, r := range h.rooms {
		if !now.Before(r.ExpiresAt) {
			h.closeRoomLocked(code)
		}
	}
}
