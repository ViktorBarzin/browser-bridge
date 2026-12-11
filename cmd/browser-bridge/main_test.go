package main

import "testing"

func TestStripDomain(t *testing.T) {
	cases := map[string]string{
		`CORP\alice`:    "alice",
		`alice`:         "alice",
		`A\B\carol`:     "carol",
		`DESKTOP-1\bob`: "bob",
		``:              "",
		`trailing\`:     "",
	}
	for in, want := range cases {
		if got := stripDomain(in); got != want {
			t.Errorf("stripDomain(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestAgentLabel(t *testing.T) {
	cases := []struct{ user, host, want string }{
		{"alice", "laptop", "alice@laptop"},
		{"alice", "", "alice"},
		{"", "laptop", "laptop"},
	}
	for _, c := range cases {
		if got := agentLabel(c.user, c.host); got != c.want {
			t.Errorf("agentLabel(%q, %q) = %q, want %q", c.user, c.host, got, c.want)
		}
	}
}
