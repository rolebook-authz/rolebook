// Sends the contract checks with the installed Go client and prints each typed result.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"strconv"
	"time"

	rolebook "github.com/rolebook-authz/rolebook/sdks/go"
)

func describe(outcome rolebook.Outcome) string {
	switch o := outcome.(type) {
	case rolebook.Allowed:
		return "allowed " + o.Code + " " + o.RequestID
	case rolebook.Denied:
		return "denied " + o.Code + " " + o.RequestID
	case rolebook.Unavailable:
		// A timeout, redirect or dropped connection is a *TransportError.
		var protocol *rolebook.ProtocolError
		if errors.As(o.Cause, &protocol) {
			return "unavailable protocol"
		}
		return "unavailable other"
	}
	return "unexpected"
}

func enforced(outcome rolebook.Outcome) string {
	err := rolebook.Enforce(outcome)
	if err == nil {
		return "permit"
	}
	var refused *rolebook.DecisionRefusedError
	if errors.As(err, &refused) && refused.Outcome == outcome {
		return "refuse"
	}
	return "unexpected"
}

func main() {
	log.SetFlags(0)
	if len(os.Args) != 10 {
		log.Fatal("expected 9 arguments")
	}
	args := os.Args[1:]
	count, err := strconv.Atoi(args[2])
	if err != nil {
		log.Fatal(err)
	}
	client, err := rolebook.NewDecisionClient(rolebook.DecisionOptions{
		BaseURL: args[0],
		Token:   args[1],
		Timeout: 10 * time.Second,
	})
	if err != nil {
		log.Fatal(err)
	}
	for range count {
		outcome, err := client.Check(context.Background(), args[3], rolebook.CheckRequest{
			Subject:  rolebook.Ref{Type: args[4], ID: args[5]},
			Resource: rolebook.Ref{Type: args[6], ID: args[7]},
			Action:   args[8],
		})
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(describe(outcome), enforced(outcome))
	}
}
