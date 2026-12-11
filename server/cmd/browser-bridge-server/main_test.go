package main

import (
	"context"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// The shared homelab Redis gives each consumer its own ACL user, so the
// server must send a username as well as a password (B40 R2).
func TestRedisOptionsCarryUsernameAndPassword(t *testing.T) {
	opts := redisOptions(config{
		redisAddr:     "redis-master.redis.svc.cluster.local:6379",
		redisUsername: "browser-bridge",
		redisPassword: "pw",
		redisDB:       3,
	})
	if opts.Addr != "redis-master.redis.svc.cluster.local:6379" {
		t.Errorf("Addr = %q", opts.Addr)
	}
	if opts.Username != "browser-bridge" {
		t.Errorf("Username = %q, want browser-bridge", opts.Username)
	}
	if opts.Password != "pw" {
		t.Errorf("Password not passed through")
	}
	if opts.DB != 3 {
		t.Errorf("DB = %d, want 3", opts.DB)
	}
}

// With no username, go-redis sends AUTH <password> as the default user, which
// is what a Redis with only requirepass expects.
func TestRedisOptionsWithoutUsername(t *testing.T) {
	opts := redisOptions(config{redisAddr: "redis:6379", redisPassword: "pw"})
	if opts.Username != "" {
		t.Errorf("Username = %q, want empty", opts.Username)
	}
	if opts.Password != "pw" {
		t.Errorf("Password not passed through")
	}
}

// Against a Redis that requires an ACL user: the options log in and PING.
func TestRedisOptionsLogInAsAnACLUser(t *testing.T) {
	mr := miniredis.RunT(t)
	mr.RequireUserAuth("browser-bridge", "pw")

	rdb := redis.NewClient(redisOptions(config{redisAddr: mr.Addr(), redisUsername: "browser-bridge", redisPassword: "pw"}))
	defer func() { _ = rdb.Close() }()
	if err := rdb.Ping(context.Background()).Err(); err != nil {
		t.Fatalf("PING as browser-bridge: %v", err)
	}

	wrong := redis.NewClient(redisOptions(config{redisAddr: mr.Addr(), redisPassword: "pw"}))
	defer func() { _ = wrong.Close() }()
	if err := wrong.Ping(context.Background()).Err(); err == nil {
		t.Fatal("PING as default succeeded against a Redis that has only the browser-bridge user")
	}
}
