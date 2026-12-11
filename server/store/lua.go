package store

import (
	"embed"
	"fmt"
	"sort"
	"strings"

	"github.com/redis/go-redis/v9"
)

//go:embed lua/*.lua
var luaFS embed.FS

// Script names. Each maps to lua/<name>.lua, and common.lua is prepended to
// all of them.
const (
	scriptEnqueueAction = "enqueue_action"
	scriptClaimAction   = "claim_action"
	scriptCompleteAcion = "complete_action"
	scriptCancelAction  = "cancel_action"
	scriptSweepExpired  = "sweep_expired"
	scriptMergeSettings = "merge_settings"
	scriptBindSession   = "bind_session"
	scriptTouchLiveness = "touch_liveness"
	scriptDropLiveness  = "drop_liveness"
	scriptPullStop      = "pull_stop"
	scriptEnrolBrowser  = "enrol_browser"
	scriptRedeemPair    = "redeem_pair_code"
	scriptRevokeBrowser = "revoke_browser"
	scriptSetDefault    = "set_default"
	scriptMintToken     = "mint_token"
	scriptRevokeToken   = "revoke_token"
	scriptRateLimit     = "rate_limit"
	scriptMarkResumed   = "mark_resumed"
	scriptMarkDelivered = "mark_delivered"
)

var scriptNames = []string{
	scriptEnqueueAction,
	scriptClaimAction,
	scriptCompleteAcion,
	scriptCancelAction,
	scriptSweepExpired,
	scriptMergeSettings,
	scriptBindSession,
	scriptTouchLiveness,
	scriptDropLiveness,
	scriptPullStop,
	scriptEnrolBrowser,
	scriptRedeemPair,
	scriptRevokeBrowser,
	scriptSetDefault,
	scriptMintToken,
	scriptRevokeToken,
	scriptRateLimit,
	scriptMarkResumed,
	scriptMarkDelivered,
}

// loadScripts reads every script off the embedded filesystem and compiles it.
// go-redis sends EVALSHA first and falls back to EVAL on NOSCRIPT, so a Redis
// that restarted under us recovers without a reconnect.
func loadScripts() (map[string]*redis.Script, error) {
	common, err := luaFS.ReadFile("lua/common.lua")
	if err != nil {
		return nil, fmt.Errorf("read lua/common.lua: %w", err)
	}
	out := make(map[string]*redis.Script, len(scriptNames))
	for _, name := range scriptNames {
		body, err := luaFS.ReadFile("lua/" + name + ".lua")
		if err != nil {
			return nil, fmt.Errorf("read lua/%s.lua: %w", name, err)
		}
		var src strings.Builder
		src.Write(common)
		src.WriteString("\n")
		src.Write(body)
		out[name] = redis.NewScript(src.String())
	}
	return out, nil
}

// scriptList names every script, sorted, for a boot log line.
func scriptList() []string {
	names := append([]string(nil), scriptNames...)
	sort.Strings(names)
	return names
}
