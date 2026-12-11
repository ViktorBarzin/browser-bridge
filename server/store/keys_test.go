package store

import "testing"

func TestKeyBuildersMatchTheSchema(t *testing.T) {
	cases := []struct {
		name string
		got  string
		want string
	}{
		{"token", TokenKey("deadbeef"), "bb:token:deadbeef"},
		{"tokenUser", TokenUserKey("dave"), "bb:tokenuser:dave"},
		{"browser", BrowserKey("b_abc"), "bb:browser:b_abc"},
		{"userBrowsers", UserBrowsersKey("wizard"), "bb:user:wizard:browsers"},
		{"userDefault", UserDefaultKey("wizard"), "bb:user:wizard:default"},
		{"live", LiveKey("b_abc"), "bb:live:b_abc"},
		{"queueState", QueueStateKey("b_abc"), "bb:queuestate:b_abc"},
		{"session", SessionKey("s_abc"), "bb:sess:s_abc"},
		{"userSessions", UserSessionsKey("wizard"), "bb:user:wizard:sessions"},
		{"action", ActionKey("a_abc"), "bb:act:a_abc"},
		{"index", IndexKey("b_abc"), "bb:index:b_abc"},
		{"result", ResultKey("a_abc"), "bb:res:a_abc"},
		{"idem", IdemKey("s_abc", "k1"), "bb:idem:s_abc:k1"},
		{"pair", PairKey("K7M2QX"), "bb:pair:K7M2QX"},
		{"activity", ActivityKey("b_abc"), "bb:activity:b_abc"},
		{"rate", RateKey("crx:1.2.3.4"), "bb:rate:crx:1.2.3.4"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if c.got != c.want {
				t.Fatalf("got %q, want %q", c.got, c.want)
			}
		})
	}
}

func TestEveryKeyCarriesThePrefix(t *testing.T) {
	all := []string{
		TokenKey("x"), TokenUserKey("x"), BrowserKey("x"), UserBrowsersKey("x"),
		UserDefaultKey("x"), LiveKey("x"), QueueStateKey("x"), SessionKey("x"),
		UserSessionsKey("x"), ActionKey("x"), IndexKey("x"), ResultKey("x"),
		IdemKey("x", "y"), PairKey("x"), ActivityKey("x"), RateKey("x"),
	}
	for _, k := range all {
		if len(k) < len(Prefix) || k[:len(Prefix)] != Prefix {
			t.Fatalf("key %q does not start with %q", k, Prefix)
		}
	}
}
