package store

// Prefix namespaces every key this server owns. The homelab Redis is shared,
// so nothing outside this prefix belongs to browser-bridge.
const Prefix = "bb:"

// The key schema is section 8.1 of docs/protocol.md. One builder per key, so
// a typo is a compile error rather than a silent miss.
//
// TokenUserKey is the one addition. The schema gives no way to find a token
// record from an OS user, and DELETE /v1/admin/tokens/{osUser} needs exactly
// that. It holds the token's hash and nothing else.

// TokenKey addresses a CLI token record. The hash is sha256 of the token with
// no salt, because there is no id to salt with and the token itself is what
// the caller presents.
func TokenKey(tokenHash string) string { return Prefix + "token:" + tokenHash }

// TokenUserKey maps an OS user to the hash of their current token.
func TokenUserKey(osUser string) string { return Prefix + "tokenuser:" + osUser }

// BrowserKey addresses one enrolment record.
func BrowserKey(browserID string) string { return Prefix + "browser:" + browserID }

// UserBrowsersKey addresses a user's zset of browsers, scored by lastSeenAt.
func UserBrowsersKey(owner string) string { return Prefix + "user:" + owner + ":browsers" }

// UserDefaultKey addresses the browserId an agent gets when it names none.
func UserDefaultKey(owner string) string { return Prefix + "user:" + owner + ":default" }

// LiveKey is the only thing that decides whether a browser is connected. The
// enrolment record's existence must never be read as liveness.
func LiveKey(browserID string) string { return Prefix + "live:" + browserID }

// QueueStateKey holds the extension's last queue report, with a short TTL so
// it clears itself when the extension stops reporting.
func QueueStateKey(browserID string) string { return Prefix + "queuestate:" + browserID }

// SessionKey addresses one agent session.
func SessionKey(sessionID string) string { return Prefix + "sess:" + sessionID }

// UserSessionsKey addresses a user's zset of sessions, scored by createdAt.
func UserSessionsKey(owner string) string { return Prefix + "user:" + owner + ":sessions" }

// ActionKey addresses one action record.
func ActionKey(actionID string) string { return Prefix + "act:" + actionID }

// IndexKey addresses a browser's active index, a zset of actionIds scored by
// createdAt.
func IndexKey(browserID string) string { return Prefix + "index:" + browserID }

// ResultKey addresses one action's result record.
func ResultKey(actionID string) string { return Prefix + "res:" + actionID }

// IdemKey addresses the idempotency mapping for one session and one caller
// supplied key.
func IdemKey(sessionID, key string) string { return Prefix + "idem:" + sessionID + ":" + key }

// PairKey addresses one outstanding pair code.
func PairKey(code string) string { return Prefix + "pair:" + code }

// ActivityKey addresses a browser's activity mirror, capped at 50 entries and
// one hour. It is live state for the web UI, not history.
func ActivityKey(browserID string) string { return Prefix + "activity:" + browserID }

// RateKey addresses one rate-limit counter bucket.
func RateKey(bucket string) string { return Prefix + "rate:" + bucket }
