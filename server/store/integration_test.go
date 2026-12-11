package store

import (
	"context"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/redis/go-redis/v9"
)

// The rest of the suite runs against miniredis, which needs no daemon. This
// file runs the parts where a real server could behave differently against a
// real one: cjson in a Lua script, PEXPIREAT and PTTL, ZRANGE inside the
// sweep, and the atomicity the concurrency test depends on.
//
//	BB_TEST_REDIS=127.0.0.1:6379 go test ./server/store/ -run Integration
//
// With the variable unset the file skips, so the offline suite stays green.

func integrationStore(t *testing.T) *Store {
	t.Helper()
	addr := strings.TrimSpace(os.Getenv("BB_TEST_REDIS"))
	if addr == "" {
		t.Skip("set BB_TEST_REDIS to a real Redis to run this")
	}
	rdb := redis.NewClient(&redis.Options{Addr: addr})
	ctx := context.Background()
	if err := rdb.Ping(ctx).Err(); err != nil {
		t.Fatalf("cannot reach the Redis at %s: %v", addr, err)
	}
	s, err := New(rdb)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	// Each run owns its own namespace inside the shared prefix, so a run
	// never disturbs a live server pointed at the same instance.
	tag := fmt.Sprintf("it%d", time.Now().UnixNano())
	t.Cleanup(func() {
		keys, err := rdb.Keys(ctx, Prefix+"*").Result()
		if err == nil {
			for _, k := range keys {
				if strings.Contains(k, tag) {
					rdb.Del(ctx, k)
				}
			}
		}
		_ = rdb.Close()
	})
	t.Setenv("BB_TEST_TAG", tag)
	return s
}

func integrationOwner(t *testing.T) string {
	return "itest-" + strings.ReplaceAll(os.Getenv("BB_TEST_TAG"), "it", "")
}

func TestIntegrationEveryScriptRunsOnARealRedis(t *testing.T) {
	s := integrationStore(t)
	ctx := context.Background()
	owner := integrationOwner(t)

	e, err := s.EnrolBrowser(ctx, EnrolInput{Owner: owner, Label: "integration"})
	if err != nil {
		t.Fatalf("enrol_browser.lua: %v", err)
	}
	t.Cleanup(func() {
		_ = s.RevokeBrowser(ctx, owner, e.BrowserID)
	})

	if _, err := s.AuthenticateBrowser(ctx, e.BrowserID, e.BrowserKey); err != nil {
		t.Fatalf("AuthenticateBrowser: %v", err)
	}

	// merge_settings.lua is the one that runs cjson.
	colour := "magenta"
	rec, err := s.MergeBrowserSettingsRetry(ctx, e.BrowserID, SettingsPatch{
		Patch: wire.SettingsPatch{GroupColor: &colour},
	})
	if err != nil {
		t.Fatalf("merge_settings.lua: %v", err)
	}
	if rec.Settings.GroupColor != "magenta" || !rec.Settings.CursorOverlay {
		t.Fatalf("cjson merge lost a field: %+v", rec.Settings)
	}

	if _, err := s.TouchLiveness(ctx, e.BrowserID, owner, "nonce", "0.1.0"); err != nil {
		t.Fatalf("touch_liveness.lua: %v", err)
	}
	live, nonce, err := s.Live(ctx, e.BrowserID)
	if err != nil || !live || nonce != "nonce" {
		t.Fatalf("liveness: live=%v nonce=%q err=%v", live, nonce, err)
	}

	if err := s.SetDefaultBrowser(ctx, owner, e.BrowserID); err != nil {
		t.Fatalf("set_default.lua: %v", err)
	}

	sess, err := s.CreateSession(ctx, CreateSessionInput{
		Owner: owner, BrowserID: e.BrowserID, OSUser: owner, GroupColor: "cyan",
	})
	if err != nil {
		t.Fatalf("bind_session.lua: %v", err)
	}

	out, err := s.EnqueueAction(ctx, EnqueueInput{
		Session: sess, BrowserID: e.BrowserID, Owner: owner,
		Type: wire.ActionInputClick, ParamsJSON: []byte(`{"selector":"#submit"}`),
		Tab: "t_4k2p9xqa", Lane: wire.LaneSerial,
	})
	if err != nil {
		t.Fatalf("enqueue_action.lua: %v", err)
	}
	sess.Version = out.SessionVersion

	ver, err := s.ClaimAction(ctx, out.ActionID, 1, s.Now(), s.Now())
	if err != nil {
		t.Fatalf("claim_action.lua: %v", err)
	}
	outcome, err := s.CompleteAction(ctx, CompleteInput{
		ActionID: out.ActionID, BrowserID: e.BrowserID, ExpectedVer: ver,
		Ok: true, ResultJSON: []byte(`{"clicked":true}`), FinishedAt: s.Now(),
	})
	if err != nil || outcome != CompleteStored {
		t.Fatalf("complete_action.lua: %v (%v)", err, outcome)
	}
	res, err := s.GetResult(ctx, out.ActionID)
	if err != nil || res == nil || !res.Ok {
		t.Fatalf("result %+v %v", res, err)
	}

	// sweep_expired.lua reads the index and derives its own keys.
	zombie, err := s.EnqueueAction(ctx, EnqueueInput{
		Session: sess, BrowserID: e.BrowserID, Owner: owner,
		Type: wire.ActionReadText, ParamsJSON: []byte(`{}`), Lane: wire.LaneSerial,
		TimeoutMs: wire.MinActionTimeoutMs,
	})
	if err != nil {
		t.Fatalf("enqueue for the sweep: %v", err)
	}
	sess.Version = zombie.SessionVersion
	expired, err := s.SweepExpired(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("sweep_expired.lua: %v", err)
	}
	if len(expired) != 0 {
		t.Fatalf("a fresh action was swept: %v", expired)
	}

	// pull_stop.lua clears whatever is left.
	epoch, cancelled, err := s.PullStop(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("pull_stop.lua: %v", err)
	}
	if epoch != 1 || cancelled != 1 {
		t.Fatalf("stop: epoch %d cancelled %d, want 1 and 1", epoch, cancelled)
	}

	// mint_token.lua and revoke_token.lua.
	token, err := s.MintCLIToken(ctx, owner, owner)
	if err != nil {
		t.Fatalf("mint_token.lua: %v", err)
	}
	if _, err := s.LookupToken(ctx, token); err != nil {
		t.Fatalf("LookupToken: %v", err)
	}
	if err := s.RevokeCLIToken(ctx, owner); err != nil {
		t.Fatalf("revoke_token.lua: %v", err)
	}

	// redeem_pair_code.lua.
	pair, err := s.CreatePairCode(ctx, owner, "integration")
	if err != nil {
		t.Fatalf("CreatePairCode: %v", err)
	}
	second, gotOwner, err := s.RedeemPairCode(ctx, pair.Code, "")
	if err != nil {
		t.Fatalf("redeem_pair_code.lua: %v", err)
	}
	if gotOwner != owner {
		t.Fatalf("the enrolment inherited %q, want %q", gotOwner, owner)
	}
	t.Cleanup(func() { _ = s.RevokeBrowser(ctx, owner, second.BrowserID) })

	// rate_limit.lua.
	for i := 0; i < 3; i++ {
		if a, err := s.RateLimit(ctx, "itest:"+owner, 3, time.Minute); err != nil || !a.Allowed {
			t.Fatalf("rate_limit.lua request %d: allowed=%v err=%v", i, a.Allowed, err)
		}
	}
	if a, err := s.RateLimit(ctx, "itest:"+owner, 3, time.Minute); err != nil || a.Allowed {
		t.Fatalf("the fourth request was allowed: %+v %v", a, err)
	}

	// revoke_browser.lua.
	if err := s.RevokeBrowser(ctx, owner, e.BrowserID); err != nil {
		t.Fatalf("revoke_browser.lua: %v", err)
	}
	if _, err := s.AuthenticateBrowser(ctx, e.BrowserID, e.BrowserKey); ErrorCode(err) != wire.CodeRevoked {
		t.Fatalf("the key still works after a revoke: %v", err)
	}
}

func TestIntegrationConcurrentWritersProduceOneWinnerOnARealRedis(t *testing.T) {
	s := integrationStore(t)
	ctx := context.Background()
	owner := integrationOwner(t)

	e, err := s.EnrolBrowser(ctx, EnrolInput{Owner: owner, Label: "integration"})
	if err != nil {
		t.Fatalf("EnrolBrowser: %v", err)
	}
	t.Cleanup(func() { _ = s.RevokeBrowser(ctx, owner, e.BrowserID) })

	rec, err := s.GetBrowser(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}

	const writers = 32
	var (
		wg       sync.WaitGroup
		mu       sync.Mutex
		wins     int
		losses   int
		barrier  = make(chan struct{})
		unwanted []error
	)
	for i := 0; i < writers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-barrier
			colour := fmt.Sprintf("colour-%d", i)
			_, err := s.MergeBrowserSettings(ctx, e.BrowserID, rec.Version, SettingsPatch{
				Patch: wire.SettingsPatch{GroupColor: &colour},
			})
			mu.Lock()
			defer mu.Unlock()
			switch {
			case err == nil:
				wins++
			case IsConflict(err):
				losses++
			default:
				unwanted = append(unwanted, err)
			}
		}(i)
	}
	close(barrier)
	wg.Wait()

	if len(unwanted) > 0 {
		t.Fatalf("unexpected errors: %v", unwanted)
	}
	if wins != 1 || losses != writers-1 {
		t.Fatalf("%d winners and %d losers, want 1 and %d", wins, losses, writers-1)
	}
}
