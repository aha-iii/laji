// Command seed-hash-password prints an Argon2id hash for dev seed scripts.
package main

import (
	"fmt"
	"os"

	"github.com/laji/agent-control/internal/auth"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: seed-hash-password <plain>")
		os.Exit(2)
	}
	h, err := auth.HashPassword(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	fmt.Print(h)
}
