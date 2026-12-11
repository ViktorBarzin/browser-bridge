package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"sort"
	"time"

	"github.com/ViktorBarzin/browser-bridge/internal/wire"
	"github.com/ViktorBarzin/browser-bridge/server/auth"
	"github.com/ViktorBarzin/browser-bridge/server/httpx"
	"github.com/ViktorBarzin/browser-bridge/server/sse"
)

// GET /v1/ui/stream, the dashboard's half of the SSE surface. It carries the
// browser list, the live agent sessions and the action feed, and nothing
// else; the extension's stream in stream.go is a different contract with a
// different credential.
//
// It polls Redis rather than being pushed to. Everything it reports is
// already written by another process on its own cadence: the extension
// pushes activity in batches every two seconds and queue state every ten, and
// the liveness key is refreshed every thirty. A push path would add hooks
// across four handlers to shave a delay that the writers themselves impose.
//
// The snapshot is sent only when it differs from the last one, compared as
// encoded bytes, so an idle dashboard costs one heartbeat every fifteen
// seconds.

// Event names on the dashboard stream. They do not overlap with the
// extension's frame names by accident: snapshot is the only one this stream
// invents, and heartbeat and error mean the same thing on both.
const (
	uiEventSnapshot  = "snapshot"
	uiEventHeartbeat = "heartbeat"
	uiEventError     = "error"
)

// uiSnapshotVersion is bumped when a field changes meaning, so a page left
// open across a deploy can tell.
const uiSnapshotVersion = 1

// uiFeedLimit is how many activity entries the dashboard carries, merged
// across every browser. The mirror itself holds 50 per browser for an hour;
// this is what fits on a phone screen without scrolling forever.
const uiFeedLimit = 25

// Dashboard stream defaults.
const (
	defaultUIPoll      = 2 * time.Second
	defaultUIHeartbeat = 15 * time.Second
)

// uiSnapshot is the whole dashboard state in one frame. The page renders it
// on first paint from the server-side template and re-renders the same three
// regions from every later frame.
type uiSnapshot struct {
	V        int          `json:"v"`
	At       int64        `json:"at"`
	User     string       `json:"user"`
	Browsers []uiBrowser  `json:"browsers"`
	Sessions []uiSession  `json:"sessions"`
	Feed     []uiFeedItem `json:"feed"`
}

// uiBrowser is one enrolled Chrome as the dashboard shows it. It is a
// superset of wire.Browser: the queue-state fields come from what the
// extension last reported and have no place on the agent-facing type.
type uiBrowser struct {
	BrowserID  string `json:"browserId"`
	Label      string `json:"label"`
	Default    bool   `json:"default"`
	Live       bool   `json:"live"`
	Stopped    bool   `json:"stopped"`
	LastSeenAt int64  `json:"lastSeenAt"`
	EnrolledAt int64  `json:"enrolledAt"`
	// EverConnected separates a browser last seen an hour ago from one that
	// has never opened a stream. Enrolment stamps lastSeenAt, so without
	// this a browser that has never run reads as seen just now.
	EverConnected bool   `json:"everConnected"`
	ExpiresAt     int64  `json:"expiresAt"`
	ExtVersion    string `json:"extensionVersion,omitempty"`
	// QueueDepth is what the server still owes this browser, from the
	// active index. ExtQueueDepth is what the extension last said it had in
	// hand, which lags by up to ten seconds and counts the same work from
	// the other end.
	QueueDepth    int    `json:"queueDepth"`
	ExtQueueDepth int    `json:"extQueueDepth"`
	OffQueueCount int    `json:"offQueueCount"`
	AttachedTabs  int    `json:"attachedTabs"`
	CurrentAction string `json:"currentAction,omitempty"`
}

// uiSession is one running agent. Stopping it stops every agent on its
// browser, because the kill switch is per browser; the page says so rather
// than implying a narrower blast radius than the button has.
type uiSession struct {
	SessionID    string `json:"sessionId"`
	BrowserID    string `json:"browserId"`
	BrowserLabel string `json:"browserLabel"`
	BrowserLive  bool   `json:"browserLive"`
	OSUser       string `json:"osUser,omitempty"`
	CurrentTab   string `json:"currentTab,omitempty"`
	GroupColor   string `json:"groupColor,omitempty"`
	CreatedAt    int64  `json:"createdAt"`
	ExpiresAt    int64  `json:"expiresAt"`
	// Actions counts the entries in the mirror this session produced. The
	// mirror holds the last 50 per browser, so this is a recent count and
	// not a total.
	Actions int `json:"actions"`
}

// uiFeedItem is one activity entry with the browser it came from, because
// the dashboard merges several browsers into one feed and the popup does
// not.
type uiFeedItem struct {
	BrowserID    string `json:"browserId"`
	BrowserLabel string `json:"browserLabel"`
	wire.ActivityEntry
}

// Borrowed reports whether this entry touched a tab the human had open,
// rather than one the agent created. The template marks those, because a
// borrowed tab is the case the visibility rules exist for.
func (i uiFeedItem) Borrowed() bool { return i.Owner == wire.OwnerUser }

// uiSnapshotFor assembles the dashboard state for one signed-in user.
func (s *Server) uiSnapshotFor(ctx context.Context, user string) (*uiSnapshot, error) {
	rows, err := s.browserRows(ctx, user)
	if err != nil {
		return nil, err
	}
	out := &uiSnapshot{
		V:        uiSnapshotVersion,
		At:       s.now(),
		User:     user,
		Browsers: rows,
		Sessions: []uiSession{},
		Feed:     []uiFeedItem{},
	}

	labels := make(map[string]string, len(rows))
	live := make(map[string]bool, len(rows))
	// perSession counts every entry the mirrors hold, before the feed is
	// truncated, so a session's count does not shrink as other browsers push.
	perSession := make(map[string]int)

	for _, row := range rows {
		labels[row.BrowserID] = row.Label
		live[row.BrowserID] = row.Live

		entries, err := s.store.Activity(ctx, row.BrowserID, wire.MaxActivityLimit)
		if err != nil {
			// One browser's mirror being unreadable must not blank the
			// whole dashboard. The rest of the snapshot is still true.
			slog.Warn("browser-bridge: could not read an activity mirror",
				"browserId", row.BrowserID, "err", err)
			continue
		}
		for _, e := range entries {
			if e.SessionID != "" {
				perSession[e.SessionID]++
			}
			out.Feed = append(out.Feed, uiFeedItem{
				BrowserID: row.BrowserID, BrowserLabel: row.Label, ActivityEntry: e,
			})
		}
	}

	// Newest first across every browser. Seq is per browser, so it only
	// breaks a tie within one of them; the browser id keeps the order
	// stable when two browsers stamp the same millisecond.
	sort.SliceStable(out.Feed, func(a, b int) bool {
		x, y := out.Feed[a], out.Feed[b]
		if x.At != y.At {
			return x.At > y.At
		}
		if x.BrowserID == y.BrowserID {
			return x.Seq > y.Seq
		}
		return x.BrowserID < y.BrowserID
	})
	if len(out.Feed) > uiFeedLimit {
		out.Feed = out.Feed[:uiFeedLimit]
	}

	sessions, err := s.store.ListSessions(ctx, user)
	if err != nil {
		return nil, err
	}
	for _, sess := range sessions {
		out.Sessions = append(out.Sessions, uiSession{
			SessionID:    sess.SessionID,
			BrowserID:    sess.BrowserID,
			BrowserLabel: labels[sess.BrowserID],
			BrowserLive:  live[sess.BrowserID],
			OSUser:       sess.OSUser,
			CurrentTab:   sess.CurrentTab,
			GroupColor:   sess.GroupColor,
			CreatedAt:    sess.CreatedAt,
			ExpiresAt:    sess.DeadlineAt,
			Actions:      perSession[sess.SessionID],
		})
	}
	return out, nil
}

// handleUIStream holds the dashboard's stream open.
func (s *Server) handleUIStream(w http.ResponseWriter, r *http.Request) {
	id := auth.MustFrom(r.Context())

	enc, err := sse.NewWriter(w)
	if err != nil {
		httpx.WriteError(w, wire.CodeInternal, "this server cannot stream to you", "")
		return
	}
	sse.SetHeaders(w.Header())
	w.WriteHeader(http.StatusOK)
	// One comment before any frame, so an intermediary that buffers until it
	// sees bytes releases the response now rather than on the first poll.
	if err := enc.Comment("browser-bridge dashboard stream"); err != nil {
		return
	}

	poll := time.NewTicker(s.timings.UIPoll)
	defer poll.Stop()
	beat := time.NewTicker(s.timings.UIHeartbeat)
	defer beat.Stop()

	var lastSent []byte
	send := func() error {
		snap, err := s.uiSnapshotFor(r.Context(), id.User)
		if err != nil {
			// A store blip is reported and the stream stays open. Closing it
			// would make the page reconnect into the same failure on every
			// poll.
			return enc.Send("", uiEventError, wire.ErrorEnvelope{Error: &wire.Error{
				Code:      wire.CodeStoreUnavailable,
				Message:   "the server cannot reach its store",
				Hint:      "the dashboard is showing the last state it read",
				Retryable: true,
			}})
		}
		// The comparison runs with the timestamp zeroed, because At moves on
		// every poll and would make an idle dashboard look like it changed.
		at := snap.At
		snap.At = 0
		body, err := json.Marshal(snap)
		if err != nil {
			return err
		}
		if bytes.Equal(body, lastSent) {
			return nil
		}
		lastSent = body
		snap.At = at
		return enc.Send("", uiEventSnapshot, snap)
	}

	if err := send(); err != nil {
		return
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-poll.C:
			if err := send(); err != nil {
				return
			}
		case <-beat.C:
			if err := enc.Send("", uiEventHeartbeat, uiHeartbeat{At: s.now()}); err != nil {
				return
			}
		}
	}
}

type uiHeartbeat struct {
	At int64 `json:"at"`
}
