package store

import (
	"errors"
	"fmt"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// Coded is anything that knows which protocol error code it is. The HTTP layer
// maps a store error to a status by asking for the code, so a new error kind
// does not need a new case in a handler.
type Coded interface {
	error
	Code() wire.ErrorCode
}

// ConflictError is the one a caller retries. It carries both versions, which
// is what makes a livelock visible: an integer that never moves is a bug, an
// integer that keeps moving is contention.
type ConflictError struct {
	Kind     string
	ID       string
	Expected int64
	Actual   int64
}

func (e *ConflictError) Error() string {
	return fmt.Sprintf("%s %s changed under the write, expected version %d, found %d",
		e.Kind, e.ID, e.Expected, e.Actual)
}

// Code gives version_conflict.
func (e *ConflictError) Code() wire.ErrorCode { return wire.CodeVersionConflict }

// MissingError means the record is not there.
type MissingError struct {
	Kind string
	ID   string
	// As lets one kind report a more specific code, so a missing action is
	// no_action rather than a generic miss.
	As wire.ErrorCode
}

func (e *MissingError) Error() string { return fmt.Sprintf("no %s %s", e.Kind, e.ID) }

// Code gives the record-specific code, defaulting to no_browser for a browser.
func (e *MissingError) Code() wire.ErrorCode {
	if e.As != "" {
		return e.As
	}
	return wire.CodeNoBrowser
}

// NotOwnerError means the credential is valid and the object belongs to
// someone else. The answer is 403 rather than 404, because the caller is
// authenticated and hiding existence buys nothing.
type NotOwnerError struct {
	Kind  string
	ID    string
	Owner string
}

func (e *NotOwnerError) Error() string {
	return fmt.Sprintf("%s %s belongs to another user", e.Kind, e.ID)
}

// Code gives not_owner.
func (e *NotOwnerError) Code() wire.ErrorCode { return wire.CodeNotOwner }

// RevokedError means the enrolment was revoked in the UI.
type RevokedError struct {
	BrowserID string
}

func (e *RevokedError) Error() string {
	return fmt.Sprintf("enrolment %s was revoked", e.BrowserID)
}

// Code gives revoked.
func (e *RevokedError) Code() wire.ErrorCode { return wire.CodeRevoked }

// QueueFullError means the browser already has MaxQueueDepth actions queued.
type QueueFullError struct {
	BrowserID string
	Depth     int
	Max       int
}

func (e *QueueFullError) Error() string {
	return fmt.Sprintf("browser %s has %d actions queued, the cap is %d", e.BrowserID, e.Depth, e.Max)
}

// Code gives queue_full.
func (e *QueueFullError) Code() wire.ErrorCode { return wire.CodeQueueFull }

// CredentialError covers a credential that did not resolve: an unknown token,
// a browser key that did not match, a pair code that is not there.
type CredentialError struct {
	What string
	As   wire.ErrorCode
}

func (e *CredentialError) Error() string { return e.What }

// Code gives the specific credential code.
func (e *CredentialError) Code() wire.ErrorCode {
	if e.As != "" {
		return e.As
	}
	return wire.CodeBadCredential
}

// StoreError wraps anything the Redis client itself reported. The server fails
// closed on these, which is what store_unavailable means to a caller.
type StoreError struct {
	Op  string
	Err error
}

func (e *StoreError) Error() string { return fmt.Sprintf("redis %s: %v", e.Op, e.Err) }

// Unwrap gives the underlying client error.
func (e *StoreError) Unwrap() error { return e.Err }

// Code gives store_unavailable.
func (e *StoreError) Code() wire.ErrorCode { return wire.CodeStoreUnavailable }

// BadInputError is a caller mistake the store caught, such as an id with the
// wrong prefix.
type BadInputError struct {
	What string
	As   wire.ErrorCode
}

func (e *BadInputError) Error() string { return e.What }

// Code gives the specific input code, bad_request by default.
func (e *BadInputError) Code() wire.ErrorCode {
	if e.As != "" {
		return e.As
	}
	return wire.CodeBadRequest
}

// AlreadyCompleteError means a second, different result arrived for an action
// that has already finished.
type AlreadyCompleteError struct {
	ActionID string
}

func (e *AlreadyCompleteError) Error() string {
	return fmt.Sprintf("action %s already has a different result", e.ActionID)
}

// Code gives already_complete.
func (e *AlreadyCompleteError) Code() wire.ErrorCode { return wire.CodeAlreadyComplete }

// ExpiredError means the action passed its zombie cutoff before a result
// arrived.
type ExpiredError struct {
	ActionID string
}

func (e *ExpiredError) Error() string {
	return fmt.Sprintf("action %s expired before its result arrived", e.ActionID)
}

// Code gives expired.
func (e *ExpiredError) Code() wire.ErrorCode { return wire.CodeExpired }

// ErrorCode gives the protocol code for any error this package returns, and
// internal for anything else. It is the whole mapping the HTTP layer needs.
func ErrorCode(err error) wire.ErrorCode {
	if err == nil {
		return ""
	}
	var coded Coded
	if errors.As(err, &coded) {
		return coded.Code()
	}
	return wire.CodeInternal
}

// IsConflict reports whether err is a version conflict, which is the one a
// caller retries.
func IsConflict(err error) bool {
	var c *ConflictError
	return errors.As(err, &c)
}

// IsMissing reports whether err is a missing record.
func IsMissing(err error) bool {
	var m *MissingError
	return errors.As(err, &m)
}

// IsGone reports whether err says the browser this call names no longer
// exists in a usable form: revoked in the settings page, or expired out of
// Redis. It is what an open stream branches on, because those are the two
// errors a retry cannot clear.
func IsGone(err error) bool {
	var r *RevokedError
	if errors.As(err, &r) {
		return true
	}
	var m *MissingError
	return errors.As(err, &m)
}
