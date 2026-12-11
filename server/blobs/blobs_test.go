package blobs

import (
	"strconv"
	"sync"
	"testing"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
)

const testNow = int64(1758380000000)

func newTestStore(t *testing.T, now *int64) *Store {
	t.Helper()
	return New(WithClock(func() int64 { return *now }))
}

func put(t *testing.T, s *Store, id, owner string, n int) *Blob {
	t.Helper()
	b, err := s.Put(PutInput{
		BlobID:      id,
		Owner:       owner,
		ActionID:    "a_MnBvCxZlKjHgFdSaPoIu",
		ContentType: "image/png",
		Body:        make([]byte, n),
	})
	if err != nil {
		t.Fatalf("Put %s: %v", id, err)
	}
	return b
}

func TestPutAndGetRoundTripTheBytes(t *testing.T) {
	now := testNow
	s := newTestStore(t, &now)

	b, err := s.Put(PutInput{
		BlobID: "bl_MnBvCxZlKjHgFdSaPoIu", Owner: "wizard",
		ActionID: "a_MnBvCxZlKjHgFdSaPoIu", ContentType: "image/png",
		Body: []byte("not really a png"),
	})
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if b.Bytes != int64(len("not really a png")) {
		t.Fatalf("Bytes is %d", b.Bytes)
	}
	if want := testNow + int64(TTLMs); b.ExpiresAt != want {
		t.Fatalf("ExpiresAt is %d, want %d", b.ExpiresAt, want)
	}
	got, ok := s.Get("bl_MnBvCxZlKjHgFdSaPoIu")
	if !ok {
		t.Fatal("the blob is not there right after Put")
	}
	if string(got.Body) != "not really a png" || got.Owner != "wizard" || got.ContentType != "image/png" {
		t.Fatalf("round trip lost something: %+v", got)
	}
}

func TestABlobOverThePerBlobCapIsRefused(t *testing.T) {
	now := testNow
	s := New(WithClock(func() int64 { return now }), WithLimits(1024, 1<<20))

	_, err := s.Put(PutInput{BlobID: "bl_1", Owner: "wizard", Body: make([]byte, 1025)})
	var tooLarge *TooLargeError
	if !asTooLarge(err, &tooLarge) {
		t.Fatalf("Put over the cap gave %v, want a TooLargeError", err)
	}
	if tooLarge.Code() != wire.CodeTooLarge {
		t.Fatalf("code is %s", tooLarge.Code())
	}
	if n, _ := s.Stats(); n != 0 {
		t.Fatalf("%d blobs stored after a refusal", n)
	}
}

func TestABlobOverTheTotalCapIsRefused(t *testing.T) {
	now := testNow
	s := New(WithClock(func() int64 { return now }), WithLimits(1024, 2048))

	put(t, s, "bl_1", "wizard", 1024)
	put(t, s, "bl_2", "wizard", 1024)

	_, err := s.Put(PutInput{BlobID: "bl_3", Owner: "wizard", Body: make([]byte, 1)})
	var tooLarge *TooLargeError
	if !asTooLarge(err, &tooLarge) {
		t.Fatalf("the third Put gave %v, want a TooLargeError", err)
	}
	if _, total := s.Stats(); total != 2048 {
		t.Fatalf("total is %d, want 2048", total)
	}
}

func TestDeletingABlobFreesTheTotal(t *testing.T) {
	now := testNow
	s := New(WithClock(func() int64 { return now }), WithLimits(1024, 2048))

	put(t, s, "bl_1", "wizard", 1024)
	put(t, s, "bl_2", "wizard", 1024)
	s.Delete("bl_1")

	if _, total := s.Stats(); total != 1024 {
		t.Fatalf("total after a delete is %d, want 1024", total)
	}
	if _, err := s.Put(PutInput{BlobID: "bl_3", Owner: "wizard", Body: make([]byte, 1024)}); err != nil {
		t.Fatalf("the freed room was not reusable: %v", err)
	}
}

func TestABlobIsDroppedSixtySecondsAfterItsFirstFetch(t *testing.T) {
	now := testNow
	s := newTestStore(t, &now)
	put(t, s, "bl_1", "wizard", 16)

	s.Fetched("bl_1")
	now += int64(FetchGraceMs) - 1
	if _, ok := s.Get("bl_1"); !ok {
		t.Fatal("the blob went early, a retry inside the grace has to work")
	}
	now += 2
	if _, ok := s.Get("bl_1"); ok {
		t.Fatal("the blob outlived its fetch grace")
	}
	if _, total := s.Stats(); total != 0 {
		t.Fatalf("total is %d after the drop, want 0", total)
	}
}

func TestASecondFetchDoesNotExtendTheGrace(t *testing.T) {
	now := testNow
	s := newTestStore(t, &now)
	put(t, s, "bl_1", "wizard", 16)

	s.Fetched("bl_1")
	now += int64(FetchGraceMs) / 2
	s.Fetched("bl_1")
	now += int64(FetchGraceMs)/2 + 1
	if _, ok := s.Get("bl_1"); ok {
		t.Fatal("a second fetch pushed the drop out, so a polling client could hold a blob forever")
	}
}

func TestABlobIsDroppedAtItsTTLWithNoFetch(t *testing.T) {
	now := testNow
	s := newTestStore(t, &now)
	put(t, s, "bl_1", "wizard", 16)

	now += int64(TTLMs) - 1
	if _, ok := s.Get("bl_1"); !ok {
		t.Fatal("the blob went before its TTL")
	}
	now += 2
	if _, ok := s.Get("bl_1"); ok {
		t.Fatal("the blob outlived its TTL")
	}
}

func TestAnExpiredBlobStopsCountingAgainstTheTotal(t *testing.T) {
	now := testNow
	s := New(WithClock(func() int64 { return now }), WithLimits(1024, 1024))
	put(t, s, "bl_1", "wizard", 1024)

	now += int64(TTLMs) + 1
	if _, err := s.Put(PutInput{BlobID: "bl_2", Owner: "wizard", Body: make([]byte, 1024)}); err != nil {
		t.Fatalf("an expired blob is still holding room: %v", err)
	}
}

func TestPutNeedsAnIDAndAnOwner(t *testing.T) {
	now := testNow
	s := newTestStore(t, &now)
	if _, err := s.Put(PutInput{Owner: "wizard", Body: []byte("x")}); err == nil {
		t.Fatal("a blob with no id was accepted")
	}
	if _, err := s.Put(PutInput{BlobID: "bl_1", Body: []byte("x")}); err == nil {
		t.Fatal("a blob with no owner was accepted, so nothing could decide who may fetch it")
	}
}

func TestConcurrentPutsNeverExceedTheTotalCap(t *testing.T) {
	now := testNow
	const each = 1024
	s := New(WithClock(func() int64 { return now }), WithLimits(each, 8*each))

	var wg sync.WaitGroup
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, _ = s.Put(PutInput{BlobID: "bl_" + strconv.Itoa(i), Owner: "wizard", Body: make([]byte, each)})
		}(i)
	}
	wg.Wait()

	n, total := s.Stats()
	if total > 8*each {
		t.Fatalf("%d bytes stored over a cap of %d", total, 8*each)
	}
	if n != 8 {
		t.Fatalf("%d blobs stored, want exactly the 8 the cap allows", n)
	}
}

func asTooLarge(err error, target **TooLargeError) bool {
	t, ok := err.(*TooLargeError)
	if ok {
		*target = t
	}
	return ok
}
