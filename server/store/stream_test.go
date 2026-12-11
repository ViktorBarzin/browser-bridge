package store

import (
	"context"
	"testing"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

// What the action stream needs from the store beyond the enqueue and complete
// paths: reading a whole index in one round trip, knowing where an action sits
// in the queue, and recording that an extension reconnected after a stop.

func mustSession(t *testing.T, s *Store, owner, browserID string) *SessionRecord {
	t.Helper()
	sess, err := s.CreateSession(context.Background(), CreateSessionInput{
		Owner: owner, BrowserID: browserID, OSUser: owner, GroupColor: "cyan",
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	return sess
}

func enqueueN(t *testing.T, s *Store, sess *SessionRecord, owner, browserID string, n int) []string {
	t.Helper()
	ids := make([]string, 0, n)
	for i := 0; i < n; i++ {
		out, err := s.EnqueueAction(context.Background(), EnqueueInput{
			Session: sess, BrowserID: browserID, Owner: owner,
			Type: wire.ActionNavURL, ParamsJSON: []byte(`{}`),
		})
		if err != nil {
			t.Fatalf("EnqueueAction %d: %v", i, err)
		}
		sess.Version = out.SessionVersion
		ids = append(ids, out.ActionID)
	}
	return ids
}

func TestGetActionsReadsAWholeIndexInOrder(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")
	sess := mustSession(t, s, "wizard", e.BrowserID)
	ids := enqueueN(t, s, sess, "wizard", e.BrowserID, 4)

	recs, err := s.GetActions(ctx, ids)
	if err != nil {
		t.Fatalf("GetActions: %v", err)
	}
	if len(recs) != 4 {
		t.Fatalf("%d records, want 4", len(recs))
	}
	for i, rec := range recs {
		if rec.ActionID != ids[i] {
			t.Fatalf("record %d is %s, want %s: the order the index gave has to survive", i, rec.ActionID, ids[i])
		}
		if rec.State != wire.StateQueued || rec.Type != wire.ActionNavURL {
			t.Fatalf("record %d decoded wrong: %+v", i, rec)
		}
	}
}

func TestGetActionsSkipsARecordThatExpiredOutOfTheIndex(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")
	sess := mustSession(t, s, "wizard", e.BrowserID)
	ids := enqueueN(t, s, sess, "wizard", e.BrowserID, 3)

	// The record's own TTL ran out while the index member lingered. The
	// stream must send two frames, not one frame and one panic.
	mr.Del(ActionKey(ids[1]))

	recs, err := s.GetActions(ctx, ids)
	if err != nil {
		t.Fatalf("GetActions: %v", err)
	}
	if len(recs) != 2 {
		t.Fatalf("%d records, want 2", len(recs))
	}
	if recs[0].ActionID != ids[0] || recs[1].ActionID != ids[2] {
		t.Fatalf("got %s and %s", recs[0].ActionID, recs[1].ActionID)
	}
}

func TestGetActionsOnNoIDsIsNotARoundTrip(t *testing.T) {
	s, _ := newTestStore(t)
	recs, err := s.GetActions(context.Background(), nil)
	if err != nil || len(recs) != 0 {
		t.Fatalf("GetActions(nil) gave %v, %v", recs, err)
	}
}

func TestIndexRankIsTheQueuePosition(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")
	sess := mustSession(t, s, "wizard", e.BrowserID)
	enqueueN(t, s, sess, "wizard", e.BrowserID, 3)

	// The index is scored by createdAt, so the order to trust is the one
	// ZRANGE gives, which is what the stream delivers in.
	members, err := s.IndexMembers(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("IndexMembers: %v", err)
	}
	for want, id := range members {
		rank, ok, err := s.IndexRank(ctx, e.BrowserID, id)
		if err != nil || !ok {
			t.Fatalf("IndexRank(%s): %v, %v", id, ok, err)
		}
		if rank != want {
			t.Fatalf("%s is at position %d, want %d", id, rank, want)
		}
	}

	if _, ok, err := s.IndexRank(ctx, e.BrowserID, "a_MnBvCxZlKjHgFdSaPoIuXy"); err != nil || ok {
		t.Fatalf("an action that is not queued reported ok=%v, err=%v", ok, err)
	}
}

func TestAStopLeavesTheBrowserStoppedUntilTheExtensionReconnects(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	rec, err := s.GetBrowser(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("GetBrowser: %v", err)
	}
	if rec.Stopped() {
		t.Fatal("a fresh enrolment reads as stopped")
	}

	if _, _, err := s.PullStop(ctx, e.BrowserID); err != nil {
		t.Fatalf("PullStop: %v", err)
	}
	rec, _ = s.GetBrowser(ctx, e.BrowserID)
	if !rec.Stopped() {
		t.Fatal("the browser is not stopped after the kill switch")
	}

	epoch, err := s.MarkResumed(ctx, e.BrowserID)
	if err != nil {
		t.Fatalf("MarkResumed: %v", err)
	}
	if epoch != 1 {
		t.Fatalf("MarkResumed reported epoch %d, want 1", epoch)
	}
	rec, _ = s.GetBrowser(ctx, e.BrowserID)
	if rec.Stopped() {
		t.Fatal("the browser is still stopped after the extension reconnected")
	}

	// A second stop makes it stopped again, so the flag tracks the latest
	// epoch rather than "was ever stopped".
	if _, _, err := s.PullStop(ctx, e.BrowserID); err != nil {
		t.Fatalf("PullStop again: %v", err)
	}
	rec, _ = s.GetBrowser(ctx, e.BrowserID)
	if !rec.Stopped() {
		t.Fatal("the second stop did not take")
	}
}

func TestMarkResumedOnAnUnknownBrowserIsMissing(t *testing.T) {
	s, _ := newTestStore(t)
	if _, err := s.MarkResumed(context.Background(), "b_MnBvCxZlKjHgFdSaPoIuXy"); !IsMissing(err) {
		t.Fatalf("MarkResumed on an unknown browser gave %v", err)
	}
}

func TestMarkResumedDoesNotRefreshTheEnrolmentTTL(t *testing.T) {
	s, mr := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")

	advance(t, s, mr, 60000)
	before := mr.TTL(BrowserKey(e.BrowserID))
	if _, err := s.MarkResumed(ctx, e.BrowserID); err != nil {
		t.Fatalf("MarkResumed: %v", err)
	}
	if after := mr.TTL(BrowserKey(e.BrowserID)); after != before {
		t.Fatalf("the enrolment TTL moved from %v to %v: only touch_liveness refreshes it", before, after)
	}
}

func TestMarkDeliveredStampsTheFirstReadAndLeavesTheSecond(t *testing.T) {
	s, _ := newTestStore(t)
	ctx := context.Background()
	e := mustEnrol(t, s, "wizard", "laptop")
	sess := mustSession(t, s, "wizard", e.BrowserID)
	id := enqueueN(t, s, sess, "wizard", e.BrowserID, 1)[0]

	rec, err := s.GetAction(ctx, id)
	if err != nil {
		t.Fatalf("GetAction: %v", err)
	}
	if _, err := s.CompleteAction(ctx, CompleteInput{
		ActionID: id, BrowserID: e.BrowserID, ExpectedVer: rec.Version,
		Ok: true, ResultJSON: []byte(`{"url":"https://example.com"}`), FinishedAt: testNow + 5,
	}); err != nil {
		t.Fatalf("CompleteAction: %v", err)
	}

	// complete_action writes deliveredAt as 0, so "not yet delivered" is a
	// value rather than an absent field.
	res, _ := s.GetResult(ctx, id)
	if res.DeliveredAt != 0 {
		t.Fatalf("a fresh result is already marked delivered at %d", res.DeliveredAt)
	}
	if err := s.MarkDelivered(ctx, id); err != nil {
		t.Fatalf("MarkDelivered: %v", err)
	}
	res, _ = s.GetResult(ctx, id)
	if res.DeliveredAt != testNow {
		t.Fatalf("deliveredAt is %d, want %d", res.DeliveredAt, testNow)
	}

	// A later read keeps the first stamp.
	s.clock = func() int64 { return testNow + 60000 }
	if err := s.MarkDelivered(ctx, id); err != nil {
		t.Fatalf("MarkDelivered again: %v", err)
	}
	res, _ = s.GetResult(ctx, id)
	if res.DeliveredAt != testNow {
		t.Fatalf("the second read moved deliveredAt to %d", res.DeliveredAt)
	}
}

func TestMarkDeliveredOnAnExpiredResultCreatesNothing(t *testing.T) {
	s, mr := newTestStore(t)
	id := "a_MnBvCxZlKjHgFdSaPoIuXy"
	if err := s.MarkDelivered(context.Background(), id); err != nil {
		t.Fatalf("MarkDelivered on a missing result: %v", err)
	}
	if mr.Exists(ResultKey(id)) {
		t.Fatal("a result record with no deadline was created by a read")
	}
}

func TestAStoppedBrowserReadsAsStoppedInTheList(t *testing.T) {
	// BrowserView declares its own Stopped field, which shadows the method
	// on the embedded record. Left unset it reads false for a browser whose
	// kill switch was pulled, which is the one answer that matters.
	st, _ := newTestStore(t)
	ctx := context.Background()

	e, err := st.EnrolBrowser(ctx, EnrolInput{Owner: "wizard", Label: "laptop"})
	if err != nil {
		t.Fatalf("EnrolBrowser: %v", err)
	}
	before, err := st.ListBrowsers(ctx, "wizard")
	if err != nil {
		t.Fatalf("ListBrowsers: %v", err)
	}
	if before[0].Stopped {
		t.Fatal("a fresh browser reads as stopped")
	}

	if _, _, err := st.PullStop(ctx, e.BrowserID); err != nil {
		t.Fatalf("PullStop: %v", err)
	}
	after, err := st.ListBrowsers(ctx, "wizard")
	if err != nil {
		t.Fatalf("ListBrowsers: %v", err)
	}
	if !after[0].Stopped {
		t.Fatal("a browser whose kill switch was pulled still reads as running")
	}
	if !after[0].Wire().Stopped {
		t.Fatal("GET /v1/browsers would report that browser as running")
	}
}
