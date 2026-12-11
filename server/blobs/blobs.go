// Package blobs holds the large result payloads in the server's own memory:
// screenshots, a truncated read, a captured response body.
//
// Two decisions from docs/protocol.md section 3.3 shape it. Bytes never
// travel through the SSE stream and never go into Redis, because a multi
// megabyte base64 string on the action stream would block every other frame
// behind it. And the bytes live in the process rather than in Redis or on
// disk, which is what pins the deployment to one replica: scaling out needs
// blobs moved to object storage first.
package blobs

import (
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// Lifetimes, in milliseconds.
const (
	// TTLMs is how long a blob lives with nobody fetching it.
	TTLMs = 600000
	// FetchGraceMs is how long a blob survives its first successful fetch. A
	// retry after a dropped connection still works; a client polling the same
	// id cannot hold the bytes open forever.
	FetchGraceMs = 60000
)

// Blob is one stored payload.
type Blob struct {
	BlobID      string
	Owner       string
	ActionID    string
	ContentType string
	Body        []byte
	Bytes       int64
	CreatedAt   int64
	// ExpiresAt is the TTL cutoff. DropAt is set by the first fetch and is
	// earlier whenever it is set.
	ExpiresAt int64
	DropAt    int64
}

// deadline is the moment this blob stops being readable.
func (b *Blob) deadline() int64 {
	if b.DropAt > 0 && b.DropAt < b.ExpiresAt {
		return b.DropAt
	}
	return b.ExpiresAt
}

// TooLargeError means the upload is over the per-blob or the total cap. It
// carries a protocol code, so the HTTP layer maps it without a special case.
type TooLargeError struct {
	Bytes int64
	Cap   int64
	// What names which cap was hit, for the message a person reads.
	What string
}

func (e *TooLargeError) Error() string {
	return fmt.Sprintf("%d bytes is over the %s cap of %d", e.Bytes, e.What, e.Cap)
}

// Code gives too_large.
func (e *TooLargeError) Code() wire.ErrorCode { return wire.CodeTooLarge }

// Store keeps blobs for one server process.
type Store struct {
	mu      sync.Mutex
	blobs   map[string]*Blob
	total   int64
	perBlob int64
	maxTotl int64
	clock   func() int64
}

// Option configures a Store.
type Option func(*Store)

// WithClock replaces the clock, in milliseconds since the epoch. Tests use it
// to hold time still; nothing else should.
func WithClock(f func() int64) Option {
	return func(s *Store) { s.clock = f }
}

// WithLimits replaces the per-blob and total caps. The defaults are the
// protocol's 16 MB and 256 MB.
func WithLimits(perBlob, total int64) Option {
	return func(s *Store) {
		if perBlob > 0 {
			s.perBlob = perBlob
		}
		if total > 0 {
			s.maxTotl = total
		}
	}
}

// New builds an empty store.
func New(opts ...Option) *Store {
	s := &Store{
		blobs:   make(map[string]*Blob),
		perBlob: wire.MaxBlobBytes,
		maxTotl: wire.MaxBlobTotalBytes,
		clock:   func() int64 { return time.Now().UnixMilli() },
	}
	for _, o := range opts {
		o(s)
	}
	return s
}

// PutInput is one upload.
type PutInput struct {
	BlobID string
	// Owner is the Authentik username that may fetch it, taken from the
	// action the blob belongs to rather than from the uploader.
	Owner       string
	ActionID    string
	ContentType string
	Body        []byte
}

// Put stores one payload. The caller mints the id, so this package stays a
// container and does not need the id scheme.
func (s *Store) Put(in PutInput) (*Blob, error) {
	if in.BlobID == "" {
		return nil, errors.New("blobs: an upload needs a blob id")
	}
	if in.Owner == "" {
		return nil, errors.New("blobs: an upload needs an owner, or nothing could decide who may fetch it")
	}
	size := int64(len(in.Body))
	if size > s.perBlob {
		return nil, &TooLargeError{Bytes: size, Cap: s.perBlob, What: "per blob"}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.clock()
	s.sweepLocked(now)

	if s.total+size > s.maxTotl {
		return nil, &TooLargeError{Bytes: size, Cap: s.maxTotl, What: "server wide"}
	}
	if old, ok := s.blobs[in.BlobID]; ok {
		s.total -= old.Bytes
	}
	b := &Blob{
		BlobID:      in.BlobID,
		Owner:       in.Owner,
		ActionID:    in.ActionID,
		ContentType: in.ContentType,
		Body:        in.Body,
		Bytes:       size,
		CreatedAt:   now,
		ExpiresAt:   now + TTLMs,
	}
	s.blobs[in.BlobID] = b
	s.total += size
	return b, nil
}

// Get reads one blob. It does not start the drop timer; Fetched does, once
// the bytes have actually gone out.
func (s *Store) Get(id string) (*Blob, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.clock()
	s.sweepLocked(now)
	b, ok := s.blobs[id]
	if !ok {
		return nil, false
	}
	return b, true
}

// Fetched records a successful fetch, which drops the blob FetchGraceMs
// later. Calling it again does not push that moment out, so a client polling
// the same id cannot keep the bytes alive.
func (s *Store) Fetched(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	b, ok := s.blobs[id]
	if !ok || b.DropAt > 0 {
		return
	}
	b.DropAt = s.clock() + FetchGraceMs
}

// Delete drops one blob now.
func (s *Store) Delete(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.deleteLocked(id)
}

// Stats gives the live blob count and the bytes they hold, for a status line.
func (s *Store) Stats() (int, int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweepLocked(s.clock())
	return len(s.blobs), s.total
}

// Sweep drops everything past its deadline. Put, Get and Stats already do it,
// so this is for a caller that wants the memory back on a timer.
func (s *Store) Sweep() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sweepLocked(s.clock())
}

func (s *Store) sweepLocked(now int64) {
	for id, b := range s.blobs {
		if now > b.deadline() {
			s.deleteLocked(id)
		}
	}
}

func (s *Store) deleteLocked(id string) {
	b, ok := s.blobs[id]
	if !ok {
		return
	}
	s.total -= b.Bytes
	delete(s.blobs, id)
}
