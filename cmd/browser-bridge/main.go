// Command browser-bridge drives the Chrome a human is sitting at, through a
// browser-bridge server and the extension in that Chrome. Run it with no
// arguments for the help.
package main

import (
	"context"
	"fmt"
	"os"
	"os/user"
	"strings"

	"github.com/ViktorBarzin/browser-bridge/cli"
	"github.com/ViktorBarzin/browser-bridge/client"
)

// version is the release this binary reports. A build may override it:
//
//	go build -ldflags "-X main.version=0.3.0" ./cmd/browser-bridge
var version = client.Version

func main() {
	args := os.Args[1:]
	if len(args) == 1 && args[0] == "--version" {
		fmt.Println("browser-bridge " + version)
		return
	}
	name := currentUser()
	os.Exit(cli.Run(context.Background(), args, cli.Options{
		Stdout:      os.Stdout,
		Stderr:      os.Stderr,
		Stdin:       os.Stdin,
		UserAgent:   "browser-bridge-cli/" + version,
		AgentLabel:  agentLabel(name, hostname()),
		User:        name,
		ProgramName: "browser-bridge",
		Version:     version,
	}))
}

// currentUser is the OS user's name, without the DOMAIN\ prefix Windows puts
// on it. It falls back to the environment when the lookup fails.
func currentUser() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return stripDomain(u.Username)
	}
	for _, env := range []string{"USER", "USERNAME"} {
		if v := strings.TrimSpace(os.Getenv(env)); v != "" {
			return stripDomain(v)
		}
	}
	return ""
}

// stripDomain turns "CORP\alice" into "alice".
func stripDomain(name string) string {
	if i := strings.LastIndex(name, `\`); i >= 0 {
		return name[i+1:]
	}
	return name
}

func hostname() string {
	h, err := os.Hostname()
	if err != nil {
		return ""
	}
	return h
}

// agentLabel is what the popup feed and the tab overlay name, so a human
// watching can tell who is driving: "<user>@<hostname>".
func agentLabel(name, host string) string {
	switch {
	case name == "":
		return host
	case host == "":
		return name
	}
	return name + "@" + host
}
