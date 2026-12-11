package auth

import "testing"

// Every human account in this Authentik uses the full email address as its
// username, so the forward-auth header arrives as "erin@example.com" while
// roster.yaml, and therefore the CLI token the provisioner mints, carries
// "erin". Nothing joined the two, so an enrolled browser was stored under
// one identity and looked up under the other: the browser was live and the
// CLI reported "no browser enrolled for you".
//
// terminal-lobby's authuser package already settled this convention, in
// file-api/auth_test.go TestResolveOSUserHappyAndDomainStrip, which accepts
// both "alice" and "alice@corp.example.com" and strips the domain before the
// lookup. The roster short form is canonical and consumers normalise to it.
func TestCanonicalUserStripsTheDomain(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		{"erin@example.com", "erin"},
		{"dave.example@example.com", "dave.example"},
		{"erin", "erin"},
		{"dave.example", "dave.example"},
		{"  erin@example.com  ", "erin"},
		{"Erin@Example.com", "erin"},
		{"akadmin", "akadmin"},
		{"svc-agent", "svc-agent"},
		// Degenerate shapes must not produce an empty owner, which would
		// make every such request look like a different anonymous person.
		{"@example.com", ""},
		{"", ""},
		{"a@b@c", ""},
	} {
		if got := CanonicalUser(tc.in); got != tc.want {
			t.Errorf("CanonicalUser(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

// Both forms must land on the same owner, or a token minted from the roster
// can never see a browser enrolled through the browser.
func TestBothFormsAgree(t *testing.T) {
	for _, pair := range [][2]string{
		{"erin", "erin@example.com"},
		{"dave.example", "dave.example@example.com"},
	} {
		if CanonicalUser(pair[0]) != CanonicalUser(pair[1]) {
			t.Errorf("%q and %q canonicalise differently: %q vs %q",
				pair[0], pair[1], CanonicalUser(pair[0]), CanonicalUser(pair[1]))
		}
	}
}
