package crx

import (
	"encoding/xml"
	"strings"
	"testing"
)

func TestUpdateXML(t *testing.T) {
	got, err := UpdateXML(Update{
		ID:       pinnedID,
		Codebase: "https://browser-bridge.viktorbarzin.me/crx/browser_bridge.crx",
		Version:  "0.1.0",
	})
	if err != nil {
		t.Fatalf("UpdateXML: %v", err)
	}
	// Chrome parses this, so it has to be well formed before anything else.
	var doc struct {
		XMLName xml.Name `xml:"gupdate"`
		App     struct {
			AppID       string `xml:"appid,attr"`
			UpdateCheck struct {
				Codebase string `xml:"codebase,attr"`
				Version  string `xml:"version,attr"`
			} `xml:"updatecheck"`
		} `xml:"app"`
	}
	if err := xml.Unmarshal([]byte(got), &doc); err != nil {
		t.Fatalf("the update manifest is not well formed XML: %v\n%s", err, got)
	}
	if doc.App.AppID != pinnedID {
		t.Fatalf("appid = %q, want %q", doc.App.AppID, pinnedID)
	}
	if doc.App.UpdateCheck.Version != "0.1.0" {
		t.Fatalf("version = %q", doc.App.UpdateCheck.Version)
	}
	if !strings.Contains(doc.App.UpdateCheck.Codebase, "/crx/browser_bridge.crx") {
		t.Fatalf("codebase = %q", doc.App.UpdateCheck.Codebase)
	}
	if !strings.Contains(got, "http://www.google.com/update2/response") {
		t.Fatal("the gupdate namespace is missing, which is what Chrome matches on")
	}
}

func TestUpdateXMLRejects(t *testing.T) {
	ok := Update{ID: pinnedID, Codebase: "https://example.com/crx/browser_bridge.crx", Version: "0.1.0"}
	tests := []struct {
		name string
		in   Update
		want string
	}{
		{"badID", func() Update { u := ok; u.ID = "nope"; return u }(), "extension id"},
		{"badVersion", func() Update { u := ok; u.Version = "v0.1.0"; return u }(), "version"},
		{"noCodebase", func() Update { u := ok; u.Codebase = ""; return u }(), "codebase"},
		{"relativeCodebase", func() Update { u := ok; u.Codebase = "/crx/x.crx"; return u }(), "codebase"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := UpdateXML(tt.in)
			if err == nil {
				t.Fatal("expected an error")
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("error %q does not mention %q", err, tt.want)
			}
		})
	}
}
