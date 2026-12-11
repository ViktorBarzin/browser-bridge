// Package httpx is the thin HTTP layer every browser-bridge handler shares:
// one JSON writer, one error writer, and the mapping from a store error to a
// status. It exists so no handler has to remember which code belongs to which
// status.
package httpx

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/store"
)

// retryable names the codes a client may repeat unchanged. Everything else is
// a permanent answer to that request.
var retryable = map[wire.ErrorCode]bool{
	wire.CodeBadCode:          true,
	wire.CodeVersionConflict:  true,
	wire.CodeQueueFull:        true,
	wire.CodeNoBrowserLive:    true,
	wire.CodeRateLimited:      true,
	wire.CodeInternal:         true,
	wire.CodeStoreUnavailable: true,
}

// hints are the default "what to do" lines. A handler that knows something
// more specific passes its own.
var hints = map[wire.ErrorCode]string{
	wire.CodeNoCredential:     "this route needs a credential, see docs/protocol.md section 2",
	wire.CodeBadCredential:    "check the token or the browser key",
	wire.CodeNoBrowser:        "enrol a browser at /enrol",
	wire.CodeNoBrowserLive:    "open Chrome on the machine you enrolled, the extension reconnects within about 30 seconds",
	wire.CodeNoDefaultBrowser: "pass --browser, or mark one default in the web UI",
	wire.CodeVersionConflict:  "read the record again and re-apply the change",
	wire.CodeStopped:          "resume from the toolbar popup",
	wire.CodeStoreUnavailable: "the server cannot reach Redis, it is failing closed rather than guessing",
	wire.CodeAdminRequired:    "ask someone in that group to run it for you",
	wire.CodeLengthRequired:   "send Content-Length, a chunked upload cannot be size checked",
}

// WriteJSON writes one JSON body. The body is genuinely arbitrary here: each
// route has its own response type in internal/wire and this is the one place
// that does not know which.
func WriteJSON(w http.ResponseWriter, status int, body interface{}) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if body == nil {
		return
	}
	if err := json.NewEncoder(w).Encode(body); err != nil {
		slog.Warn("browser-bridge: could not write a response body", "err", err)
	}
}

// WriteError writes the protocol's error envelope with the status the code
// belongs to.
func WriteError(w http.ResponseWriter, code wire.ErrorCode, message, hint string) {
	status := code.HTTPStatus()
	if status == 0 {
		status = http.StatusInternalServerError
		code = wire.CodeInternal
	}
	if hint == "" {
		hint = hints[code]
	}
	if message == "" {
		message = string(code)
	}
	WriteJSON(w, status, wire.ErrorEnvelope{Error: &wire.Error{
		Code:      code,
		Message:   message,
		Hint:      hint,
		Retryable: retryable[code],
	}})
}

// WriteErrorFrom turns any error the store returned into its response. An
// error this package does not recognise answers 500 internal and is logged
// with its real text, which never reaches the client.
func WriteErrorFrom(w http.ResponseWriter, r *http.Request, err error) {
	code := store.ErrorCode(err)
	if code == wire.CodeInternal {
		slog.Error("browser-bridge: unhandled error",
			"method", r.Method, "path", r.URL.Path, "err", err)
		WriteError(w, wire.CodeInternal, "the server hit a bug handling this request", "")
		return
	}
	var coded store.Coded
	msg := ""
	if errors.As(err, &coded) {
		msg = coded.Error()
	}
	if code == wire.CodeStoreUnavailable {
		slog.Error("browser-bridge: store unavailable",
			"method", r.Method, "path", r.URL.Path, "err", err)
		msg = "the server cannot reach its store"
	}
	WriteError(w, code, msg, "")
}

// WriteRateLimited answers 429 with a Retry-After a client can act on.
func WriteRateLimited(w http.ResponseWriter, retryAfter time.Duration) {
	secs := int(retryAfter.Seconds())
	if secs < 1 {
		secs = 1
	}
	w.Header().Set("Retry-After", strconv.Itoa(secs))
	WriteError(w, wire.CodeRateLimited, "too many requests", "wait "+strconv.Itoa(secs)+" seconds and try again")
}

// DecodeJSON reads a request body into v, refusing unknown fields, because a
// silently ignored flag is worse than a failed command. It writes the error
// response itself and reports whether the caller should carry on.
func DecodeJSON(w http.ResponseWriter, r *http.Request, v interface{}, maxBytes int64) bool {
	if ct := r.Header.Get("Content-Type"); ct != "" && !isJSON(ct) {
		WriteError(w, wire.CodeBadRequest, "this route takes application/json", "")
		return false
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil {
		WriteError(w, wire.CodeBadRequest, "the request body did not parse: "+err.Error(), "")
		return false
	}
	return true
}

func isJSON(contentType string) bool {
	for i := 0; i < len(contentType); i++ {
		if contentType[i] == ';' {
			contentType = contentType[:i]
			break
		}
	}
	return trimSpace(contentType) == "application/json"
}

func trimSpace(s string) string {
	start, end := 0, len(s)
	for start < end && (s[start] == ' ' || s[start] == '\t') {
		start++
	}
	for end > start && (s[end-1] == ' ' || s[end-1] == '\t') {
		end--
	}
	return s[start:end]
}
