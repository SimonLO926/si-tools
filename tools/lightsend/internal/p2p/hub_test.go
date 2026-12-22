package p2p

import (
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func TestRoomCreateJoinRelayAndClose(t *testing.T) {
	h := NewHub(10*time.Minute, 1, 60)

	code, senderTok, _, err := h.CreateRoom("", 5*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	senderCh, cancelSender, err := h.Subscribe(code, RoleSender, senderTok)
	if err != nil {
		t.Fatal(err)
	}
	defer cancelSender()

	recvTok, err := h.JoinRoom(code, "")
	if err != nil {
		t.Fatal(err)
	}
	recvCh, cancelRecv, err := h.Subscribe(code, RoleReceiver, recvTok)
	if err != nil {
		t.Fatal(err)
	}
	defer cancelRecv()

	select {
	case ev := <-senderCh:
		if ev.Type != "peer-joined" {
			t.Fatalf("expected peer-joined, got %q", ev.Type)
		}
	case <-time.After(time.Second):
		t.Fatal("timeout waiting for peer-joined")
	}

	// Second receiver rejected while active subscriber is connected.
	if _, err := h.JoinRoom(code, ""); !errors.Is(err, ErrRoomFull) {
		t.Fatalf("expected ErrRoomFull, got %v", err)
	}

	offerPayload := json.RawMessage(`{"sdp":"dummy-offer"}`)
	if err := h.RelaySignal(code, RoleSender, senderTok, SignalMessage{Type: "offer", Payload: offerPayload}); err != nil {
		t.Fatal(err)
	}
	select {
	case ev := <-recvCh:
		if ev.Type != "offer" || string(ev.Payload) != string(offerPayload) {
			t.Fatalf("unexpected event: %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatal("timeout waiting for offer")
	}

	if err := h.CloseRoom(code, senderTok); err != nil {
		t.Fatal(err)
	}
	select {
	case ev := <-recvCh:
		if ev.Type != "room-closed" {
			t.Fatalf("expected room-closed, got %q", ev.Type)
		}
	case <-time.After(time.Second):
		t.Fatal("timeout waiting for room-closed")
	}
}

func TestRoomPINLockout(t *testing.T) {
	h := NewHub(10*time.Minute, 1, 60)
	code, _, _, err := h.CreateRoom("2468", 5*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		if _, err := h.JoinRoom(code, "0000"); !errors.Is(err, ErrInvalidPIN) {
			t.Fatalf("attempt %d: expected ErrInvalidPIN, got %v", i+1, err)
		}
	}
	if _, err := h.JoinRoom(code, "0000"); !errors.Is(err, ErrPINLocked) {
		t.Fatalf("attempt 5: expected ErrPINLocked, got %v", err)
	}
	if exists, _, _ := h.GetRoomInfo(code); exists {
		t.Fatal("expected locked room to be closed")
	}
}
