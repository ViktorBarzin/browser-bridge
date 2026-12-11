// Package store is browser-bridge's Redis layer. It owns every key in section
// 8 of docs/protocol.md and every conditional write, which are all Lua scripts
// that check an integer version field.
//
// The rule that shapes the whole package: no script ever compares a serialised
// JSON string against a previous serialised JSON string. Compare-and-set on
// serialised JSON is correct only while every encoder round trip is
// byte-identical, and the moment one is not, every write conflicts, every
// retry conflicts, and the system spins at full speed reporting nothing. An
// integer version cannot fail that way.
package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/redis/go-redis/v9"
)

// Store is the Redis-backed state of one browser-bridge server.
type Store struct {
	rdb     redis.UniversalClient
	scripts map[string]*redis.Script
	clock   func() int64
}

// Option configures a Store.
type Option func(*Store)

// WithClock replaces the clock, in milliseconds since the epoch. Tests use it
// to hold time still; nothing else should.
func WithClock(f func() int64) Option {
	return func(s *Store) { s.clock = f }
}

// New builds a Store over an already configured Redis client and compiles
// every Lua script. It does not talk to the server, so a Redis that is down at
// boot does not stop the process from starting; Ping is what reports that.
func New(rdb redis.UniversalClient, opts ...Option) (*Store, error) {
	scripts, err := loadScripts()
	if err != nil {
		return nil, err
	}
	s := &Store{
		rdb:     rdb,
		scripts: scripts,
		clock:   func() int64 { return time.Now().UnixMilli() },
	}
	for _, o := range opts {
		o(s)
	}
	return s, nil
}

// Scripts names every loaded script, for a boot log line.
func (s *Store) Scripts() []string { return scriptList() }

// Now is the store's clock, in milliseconds since the epoch.
func (s *Store) Now() int64 { return s.clock() }

// Ping reports whether Redis is reachable. GET /v1/status turns a failure here
// into storeOk false, and every action route answers store_unavailable.
func (s *Store) Ping(ctx context.Context) error {
	if err := s.rdb.Ping(ctx).Err(); err != nil {
		return &StoreError{Op: "ping", Err: err}
	}
	return nil
}

// Close releases the client.
func (s *Store) Close() error { return s.rdb.Close() }

// --- script plumbing --------------------------------------------------------

// scriptReply is the {status, payload...} array every script returns.
type scriptReply struct {
	status string
	args   []string
	list   []string
}

func (r scriptReply) arg(i int) string {
	if i < len(r.args) {
		return r.args[i]
	}
	return ""
}

func (r scriptReply) argInt(i int) int64 { return atoi64(r.arg(i)) }

// runScript evaluates one script and flattens its reply. Lua returns strings
// for every number, because a Lua number is a double and the host's float
// formatting is not something to depend on for a 13 digit timestamp.
func (s *Store) runScript(ctx context.Context, name string, keys []string, argv ...interface{}) (scriptReply, error) {
	script, ok := s.scripts[name]
	if !ok {
		return scriptReply{}, fmt.Errorf("no such script %q", name)
	}
	raw, err := script.Run(ctx, s.rdb, keys, argv...).Result()
	if err != nil {
		return scriptReply{}, &StoreError{Op: name, Err: err}
	}
	parts, ok := raw.([]interface{})
	if !ok || len(parts) == 0 {
		return scriptReply{}, &StoreError{Op: name, Err: fmt.Errorf("unexpected reply %#v", raw)}
	}
	out := scriptReply{status: toString(parts[0])}
	for _, p := range parts[1:] {
		switch v := p.(type) {
		case []interface{}:
			for _, item := range v {
				out.list = append(out.list, toString(item))
			}
		default:
			out.args = append(out.args, toString(p))
		}
	}
	return out, nil
}

func toString(v interface{}) string {
	switch t := v.(type) {
	case string:
		return t
	case []byte:
		return string(t)
	case int64:
		return fmt.Sprintf("%d", t)
	case nil:
		return ""
	default:
		return fmt.Sprintf("%v", t)
	}
}

// hgetall reads a hash, distinguishing "not there" from "there and empty".
func (s *Store) hgetall(ctx context.Context, op, key string) (map[string]string, bool, error) {
	h, err := s.rdb.HGetAll(ctx, key).Result()
	if err != nil {
		if errors.Is(err, redis.Nil) {
			return nil, false, nil
		}
		return nil, false, &StoreError{Op: op, Err: err}
	}
	if len(h) == 0 {
		return nil, false, nil
	}
	return h, true, nil
}

func boolArg(b bool) string {
	if b {
		return "1"
	}
	return "0"
}
