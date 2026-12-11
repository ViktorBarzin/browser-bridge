package sse

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// recorder is an http.ResponseWriter that counts flushes, because "the frame
// was written" and "the frame left the process" are different claims and only
// the second one keeps an MV3 service worker alive.
type recorder struct {
	*httptest.ResponseRecorder
	flushes int
}

func (r *recorder) Flush() { r.flushes++; r.ResponseRecorder.Flush() }

func newRecorder() *recorder {
	return &recorder{ResponseRecorder: httptest.NewRecorder()}
}

type frame struct {
	Seq int    `json:"seq"`
	Op  string `json:"op"`
}

func TestAFrameCarriesAnIDAnEventNameAndOneDataLine(t *testing.T) {
	rec := newRecorder()
	w, err := NewWriter(rec)
	if err != nil {
		t.Fatalf("NewWriter: %v", err)
	}
	if err := w.Send("1758380000000.7", "control", frame{Seq: 7, Op: "stop"}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	want := "id: 1758380000000.7\nevent: control\ndata: {\"seq\":7,\"op\":\"stop\"}\n\n"
	if got := rec.Body.String(); got != want {
		t.Fatalf("frame bytes are %q, want %q", got, want)
	}
	if rec.flushes != 1 {
		t.Fatalf("%d flushes, want 1", rec.flushes)
	}
}

func TestAnUnnamedEventIsRefused(t *testing.T) {
	rec := newRecorder()
	w, _ := NewWriter(rec)
	if err := w.Send("1.1", "", frame{Seq: 1}); err == nil {
		t.Fatal("an empty event name was accepted, but the protocol has no default event")
	}
	if rec.Body.Len() != 0 {
		t.Fatalf("a refused frame still wrote %q", rec.Body.String())
	}
}

func TestAFrameWithNoIDStillCarriesItsEventName(t *testing.T) {
	rec := newRecorder()
	w, _ := NewWriter(rec)
	if err := w.Send("", "heartbeat", frame{Seq: 2}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	want := "event: heartbeat\ndata: {\"seq\":2,\"op\":\"\"}\n\n"
	if got := rec.Body.String(); got != want {
		t.Fatalf("frame bytes are %q, want %q", got, want)
	}
}

func TestANewlineInTheEventNameOrTheIDIsRefused(t *testing.T) {
	cases := []struct {
		name  string
		id    string
		event string
	}{
		{"a newline in the event name", "1.1", "action\ndata: injected"},
		{"a newline in the id", "1.1\nevent: action", "heartbeat"},
		{"a carriage return in the id", "1.1\revent: action", "heartbeat"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := newRecorder()
			w, _ := NewWriter(rec)
			if err := w.Send(tc.id, tc.event, frame{}); err == nil {
				t.Fatalf("accepted %q / %q, which would forge a second frame", tc.id, tc.event)
			}
			if rec.Body.Len() != 0 {
				t.Fatalf("a refused frame still wrote %q", rec.Body.String())
			}
		})
	}
}

func TestAMultiLineDataValueBecomesSeveralDataLines(t *testing.T) {
	// encoding/json escapes a newline, so this cannot happen through Send's
	// own encoder. SendRaw is the path a pre-encoded body takes, and one
	// unescaped newline there would end the frame early and let the rest of
	// the body pose as a new one.
	rec := newRecorder()
	w, _ := NewWriter(rec)
	if err := w.SendRaw("3.4", "error", []byte("first\nsecond")); err != nil {
		t.Fatalf("SendRaw: %v", err)
	}
	want := "id: 3.4\nevent: error\ndata: first\ndata: second\n\n"
	if got := rec.Body.String(); got != want {
		t.Fatalf("frame bytes are %q, want %q", got, want)
	}
}

func TestACommentIsWrittenAndFlushed(t *testing.T) {
	rec := newRecorder()
	w, _ := NewWriter(rec)
	if err := w.Comment("open"); err != nil {
		t.Fatalf("Comment: %v", err)
	}
	if got, want := rec.Body.String(), ": open\n\n"; got != want {
		t.Fatalf("comment bytes are %q, want %q", got, want)
	}
	if rec.flushes != 1 {
		t.Fatalf("%d flushes, want 1", rec.flushes)
	}
}

func TestAWriterNeedsAFlusher(t *testing.T) {
	if _, err := NewWriter(noFlush{httptest.NewRecorder()}); err == nil {
		t.Fatal("a ResponseWriter with no Flusher was accepted, so every frame would sit in a buffer")
	}
}

type noFlush struct{ http.ResponseWriter }

func TestSetHeadersNamesTheAntiBufferingOnes(t *testing.T) {
	h := http.Header{}
	SetHeaders(h)
	want := map[string]string{
		"Content-Type":      "text/event-stream; charset=utf-8",
		"Cache-Control":     "no-cache, no-transform",
		"Connection":        "keep-alive",
		"X-Accel-Buffering": "no",
	}
	for name, value := range want {
		if got := h.Get(name); got != value {
			t.Errorf("%s is %q, want %q", name, got, value)
		}
	}
}

func TestAFrameThatCannotBeEncodedWritesNothing(t *testing.T) {
	rec := newRecorder()
	w, _ := NewWriter(rec)
	if err := w.Send("1.1", "action", make(chan int)); err == nil {
		t.Fatal("a value encoding/json cannot marshal was accepted")
	}
	if rec.Body.Len() != 0 {
		t.Fatalf("a refused frame still wrote %q", rec.Body.String())
	}
}

func TestWritesGoOutInOrder(t *testing.T) {
	rec := newRecorder()
	w, _ := NewWriter(rec)
	for i := 1; i <= 3; i++ {
		if err := w.Send("", "heartbeat", frame{Seq: i}); err != nil {
			t.Fatalf("Send %d: %v", i, err)
		}
	}
	body := rec.Body.String()
	first, second, third := strings.Index(body, `"seq":1`), strings.Index(body, `"seq":2`), strings.Index(body, `"seq":3`)
	if !(first < second && second < third) {
		t.Fatalf("frames are out of order in %q", body)
	}
	if rec.flushes != 3 {
		t.Fatalf("%d flushes, want 3", rec.flushes)
	}
}
