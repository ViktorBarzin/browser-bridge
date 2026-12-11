package crx

import (
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"strings"
)

// Update is what one line of a Chrome update manifest says.
type Update struct {
	// ID is the 32 character extension id.
	ID string
	// Codebase is the absolute URL of the CRX.
	Codebase string
	// Version is the version inside that CRX. Chrome installs it when it is
	// higher than the one it has.
	Version string
}

// UpdateXML renders the gupdate document Chrome's extension updater polls.
// The namespace and the element names are what Chrome matches on, so they
// are fixed; everything a caller supplies is validated and escaped.
func UpdateXML(u Update) (string, error) {
	if !ValidID(u.ID) {
		return "", fmt.Errorf("%q is not an extension id, so the update manifest would name nothing Chrome has", u.ID)
	}
	if !ValidVersion(u.Version) {
		return "", fmt.Errorf("%q is not a version Chrome can compare, so it would never update", u.Version)
	}
	if u.Codebase == "" {
		return "", errors.New("the update manifest needs a codebase, the absolute URL of the CRX")
	}
	if !strings.HasPrefix(u.Codebase, "https://") && !strings.HasPrefix(u.Codebase, "http://") {
		return "", fmt.Errorf("the codebase %q is not an absolute http or https URL", u.Codebase)
	}
	return `<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='` + escape(u.ID) + `'>
    <updatecheck codebase='` + escape(u.Codebase) + `' version='` + escape(u.Version) + `' />
  </app>
</gupdate>
`, nil
}

func escape(s string) string {
	var buf bytes.Buffer
	_ = xml.EscapeText(&buf, []byte(s))
	return buf.String()
}
