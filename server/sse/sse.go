// Package sse writes server-sent events, and nothing else.
//
// Two rules from docs/protocol.md section 6 are enforced here rather than left
// to each caller. Every frame carries an explicit event name, because the
// extension dispatches on the name alone and there is no unnamed default
// event. Every frame is flushed the moment it is written, because an SSE frame
// sitting in a buffer is invisible to the extension and to any intermediary
// deciding whether the connection is alive.
package sse

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
)

// Writer sends frames down one open response. It is not safe for concurrent
// use: one goroutine owns a stream and does all of its writing.
type Writer struct {
	buf   *bufio.Writer
	flush http.Flusher
}

// NewWriter wraps a response. A ResponseWriter that cannot flush is refused,
// because every frame would then sit in a buffer until the handler returned,
// which for a stream is never.
func NewWriter(w http.ResponseWriter) (*Writer, error) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		return nil, errors.New("sse: this ResponseWriter cannot flush, so no frame would reach the client")
	}
	return &Writer{buf: bufio.NewWriterSize(w, 4096), flush: flusher}, nil
}

// SetHeaders writes the headers an event stream needs. The last two are what
// stop Cloudflare, Traefik and anything else in the path from buffering the
// response into chunks of its own choosing, which would hold a heartbeat back
// past the point where the extension gives up on the stream.
func SetHeaders(h http.Header) {
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache, no-transform")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
}

// Send encodes data as JSON and writes one frame. The data argument is
// genuinely a union here: seven frame types in internal/wire go down the same
// stream and this package does not know which. id may be empty; event may not.
func (w *Writer) Send(id, event string, data interface{}) error {
	body, err := json.Marshal(data)
	if err != nil {
		return fmt.Errorf("sse: encoding a %s frame: %w", event, err)
	}
	return w.SendRaw(id, event, body)
}

// SendRaw writes one frame from an already encoded body. A newline inside the
// body is split across several data lines rather than passed through, because
// a bare newline would end the frame and let the rest of the body pose as the
// next one.
func (w *Writer) SendRaw(id, event string, body []byte) error {
	if event == "" {
		return errors.New("sse: a frame needs an event name, the protocol has no default event")
	}
	if strings.ContainsAny(event, "\r\n") {
		return fmt.Errorf("sse: event name %q carries a line break", event)
	}
	if strings.ContainsAny(id, "\r\n") {
		return fmt.Errorf("sse: event id %q carries a line break", id)
	}

	if id != "" {
		if _, err := fmt.Fprintf(w.buf, "id: %s\n", id); err != nil {
			return err
		}
	}
	if _, err := fmt.Fprintf(w.buf, "event: %s\n", event); err != nil {
		return err
	}
	for _, line := range bytes.Split(normaliseBreaks(body), []byte("\n")) {
		if _, err := w.buf.WriteString("data: "); err != nil {
			return err
		}
		if _, err := w.buf.Write(line); err != nil {
			return err
		}
		if err := w.buf.WriteByte('\n'); err != nil {
			return err
		}
	}
	return w.end()
}

// Comment writes an SSE comment. The protocol uses named heartbeat frames
// rather than comments, so this is for the one line written before any frame
// and for debugging.
func (w *Writer) Comment(text string) error {
	if _, err := fmt.Fprintf(w.buf, ": %s\n", strings.ReplaceAll(text, "\n", " ")); err != nil {
		return err
	}
	return w.end()
}

func (w *Writer) end() error {
	if err := w.buf.WriteByte('\n'); err != nil {
		return err
	}
	if err := w.buf.Flush(); err != nil {
		return err
	}
	w.flush.Flush()
	return nil
}

// normaliseBreaks turns a bare carriage return into a newline so the split
// below sees every line break, whichever form it arrived in.
func normaliseBreaks(body []byte) []byte {
	if !bytes.ContainsAny(body, "\r") {
		return body
	}
	out := bytes.ReplaceAll(body, []byte("\r\n"), []byte("\n"))
	return bytes.ReplaceAll(out, []byte("\r"), []byte("\n"))
}
