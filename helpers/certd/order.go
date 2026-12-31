package main

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"sync/atomic"
	"time"

	"github.com/go-acme/lego/v4/acme"
	"github.com/go-acme/lego/v4/acme/api"
	"github.com/go-acme/lego/v4/certcrypto"
	"github.com/go-acme/lego/v4/certificate"
)

type checkpoint struct {
	URL string `json:"url"`
	Key string `json:"key"`
}

type orderFailure struct {
	error
	retryAfter int64
}

func (e *orderFailure) Unwrap() error { return e.error }

type retryTransport struct {
	http.RoundTripper
	after atomic.Int64
}

func (t *retryTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	resp, err := t.RoundTripper.RoundTrip(r)
	if err == nil && resp.StatusCode >= 400 {
		if d, e := api.ParseRetryAfter(resp.Header.Get("Retry-After")); e == nil && d > 0 {
			t.after.Store(int64(d/time.Second) + 1)
		}
	}
	return resp, err
}

// No new order is possible after the intent has been acknowledged until the
// console has either persisted a checkpoint or seen a definitive rejection.
func issueOrder(ctx context.Context, core *api.Core, solver interface {
	Solve([]acme.Authorization) error
}, session *protocolSession, p acmeParams, replaces string, keyType certcrypto.KeyType) (*certificate.Resource, error) {
	emit := func(event string, state *checkpoint) error {
		if !p.Durable {
			return nil
		}
		return session.event(map[string]any{"event": event, "checkpoint": state})
	}
	var order acme.ExtendedOrder
	var err error
	state := p.Resume
	if state == nil {
		key, e := certcrypto.GeneratePrivateKey(keyType)
		if e != nil {
			return nil, e
		}
		if e = emit("order.intent", nil); e != nil {
			return nil, e
		}
		order, err = core.Orders.NewWithOptions(p.Domains, &api.OrderOptions{ReplacesCertID: replaces})
		var problem *acme.ProblemDetails
		if replaces != "" && errors.As(err, &problem) && problem.HTTPStatus == 400 && problem.URL == core.GetDirectory().NewOrderURL {
			order, err = core.Orders.New(p.Domains)
		}
		if err != nil {
			problem = nil
			if errors.As(err, &problem) && problem.HTTPStatus >= 400 && problem.HTTPStatus < 500 && problem.URL == core.GetDirectory().NewOrderURL {
				if e = emit("order.rejected", nil); e != nil {
					return nil, e
				}
			}
			return nil, err
		}
		state = &checkpoint{URL: order.Location, Key: string(certcrypto.PEMEncode(key))}
		if state.URL == "" {
			return nil, errors.New("missing order URL")
		}
		if err = emit("order.created", state); err != nil {
			return nil, err
		}
	} else {
		u, e := url.Parse(state.URL)
		if e != nil || u.Scheme != "https" || u.Host == "" || u.User != nil {
			return nil, errors.New("invalid order URL")
		}
		order, err = core.Orders.Get(state.URL)
		if err != nil {
			return nil, err
		}
	}
	got := make([]string, 0, len(order.Identifiers))
	for _, id := range order.Identifiers {
		if id.Type != "dns" {
			return nil, errors.New("invalid identifier")
		}
		got = append(got, id.Value)
	}
	want := slices.Clone(p.Domains)
	slices.Sort(want)
	slices.Sort(got)
	if !slices.Equal(got, want) {
		return nil, errors.New("order identifier mismatch")
	}
	solved, submitted := false, false
	for {
		switch order.Status {
		case acme.StatusInvalid:
			if err = emit("order.invalid", nil); err != nil {
				return nil, err
			}
			return nil, errors.New("invalid order")
		case acme.StatusValid:
			chain, _, e := core.Certificates.Get(order.Certificate, true)
			if e != nil {
				return nil, e
			}
			return &certificate.Resource{Certificate: chain, PrivateKey: []byte(state.Key)}, nil
		case acme.StatusPending:
			if !solved {
				var pending []acme.Authorization
				for _, link := range order.Authorizations {
					auth, e := core.Authorizations.Get(link)
					if e != nil {
						return nil, e
					}
					if auth.Status == acme.StatusPending {
						pending = append(pending, auth)
					}
				}
				if len(pending) > 0 {
					if e := solver.Solve(pending); e != nil {
						return nil, e
					}
				}
				solved = true
			}
		case acme.StatusReady:
			if !submitted {
				key, e := certcrypto.ParsePEMPrivateKey([]byte(state.Key))
				if e != nil {
					return nil, e
				}
				csr, e := certcrypto.CreateCSR(key, certcrypto.CSROptions{SAN: p.Domains})
				if e != nil {
					return nil, e
				}
				if err = emit("order.finalizing", nil); err != nil {
					return nil, err
				}
				order, err = core.Orders.UpdateForCSR(order.Finalize, csr)
				if err != nil {
					return nil, err
				}
				submitted = true
				continue
			}
		case acme.StatusProcessing:
		default:
			return nil, errors.New("unknown order status")
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(time.Second):
		}
		order, err = core.Orders.Get(state.URL)
		if err != nil {
			return nil, err
		}
	}
}
