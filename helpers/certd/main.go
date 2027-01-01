// Command edgeweir-certd is the console's ACME / DNS helper.
//
// The console (a pg-boss job) runs it as a short-lived process and talks to
// it with one JSON request on stdin and one JSON response on stdout, so no
// secrets ever appear on the command line or in the environment of other
// processes. Certificates are obtained with lego (ACME, ARI, DNS-01; HTTP-01
// through the console, all names of an order at once); DNS
// records are managed through the provider adapters in providers/, one per
// entry of the console's provider catalog (catalog.json).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"golang.org/x/net/publicsuffix"
	"io"
	"os"
	"strings"
	"time"

	"github.com/marvinli001/edgeweir/helpers/certd/internal/dnsx"
)

// Version is set at build time with -ldflags "-X main.Version=...".
var Version = "dev"

// Request is the single JSON document read from stdin.
type Request struct {
	Command string          `json:"command"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// Response is the single JSON document written to stdout.
type Response struct {
	RetryAfter int64  `json:"retryAfter,omitempty"`
	OK         bool   `json:"ok"`
	Error      string `json:"error,omitempty"`
	// Code classifies failures: DNS commands by provider error kind
	// (dns_auth_failed, dns_zone_not_found, ...), ACME commands by
	// failureCode (acme_unauthorized, dns_propagation_timeout, ...).
	Code   string `json:"code,omitempty"`
	Result any    `json:"result,omitempty"`
}

func handle(req Request, session *protocolSession) Response {
	switch req.Command {
	case "version":
		return Response{OK: true, Result: map[string]string{"version": Version}}
	case "registered-domains":
		var names []string
		if json.Unmarshal(req.Params, &names) != nil || len(names) > 500 {
			return Response{Code: "invalid_names"}
		}
		domains := map[string]string{}
		for _, name := range names {
			if domain, err := publicsuffix.EffectiveTLDPlusOne(strings.TrimPrefix(name, "*.")); err == nil {
				domains[name] = domain
			}
		}
		return Response{OK: true, Result: domains}
	case "providers":
		return Response{OK: true, Result: providerIDs()}
	case "obtain", "renew", "revoke", "renewal-info", "dns.list", "dns.set", "dns.present", "dns.cleanup", "dns.zones", "dns.test":
		// The console stops an issuance after 8 minutes (it retakes one after 10).
		timeout := 8 * time.Minute
		if strings.HasPrefix(req.Command, "dns.") {
			// Some APIs page slowly (one request per record) or apply changes asynchronously.
			timeout = 2 * time.Minute
		}
		ctx, cancel := context.WithTimeout(context.Background(), timeout)
		defer cancel()
		var result any
		var err error
		switch {
		case strings.HasPrefix(req.Command, "dns."):
			result, err = dnsCommand(ctx, req.Command, req.Params)
		case req.Command == "renewal-info":
			result, err = renewalInfoCommand(req.Params)
		default:
			result, err = acmeCommand(ctx, req.Command, req.Params, session)
		}
		if err != nil {
			resp := Response{Error: err.Error()}
			switch {
			case strings.HasPrefix(req.Command, "dns."):
				resp.Code = dnsx.Code(err)
			case req.Command != "renewal-info":
				resp.Code = failureCode(err)
				var failure *orderFailure
				if errors.As(err, &failure) {
					resp.RetryAfter = failure.retryAfter
				}
			}
			return resp
		}
		return Response{OK: true, Result: result}
	default:
		return Response{OK: false, Error: fmt.Sprintf("unknown command %q", req.Command)}
	}
}

func run(in io.Reader, out io.Writer) int {
	var req Request
	dec := json.NewDecoder(io.LimitReader(in, 1<<20))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		_ = json.NewEncoder(out).Encode(Response{Error: "invalid request: " + err.Error()})
		return 2
	}
	resp := handle(req, &protocolSession{input: dec, output: json.NewEncoder(out)})
	if err := json.NewEncoder(out).Encode(resp); err != nil {
		return 1
	}
	if !resp.OK {
		return 1
	}
	return 0
}

func main() {
	if len(os.Args) > 1 && (os.Args[1] == "version" || os.Args[1] == "--version") {
		fmt.Println(Version)
		return
	}
	os.Exit(run(os.Stdin, os.Stdout))
}
