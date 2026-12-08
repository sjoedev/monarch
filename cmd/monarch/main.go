// Command monarch is a forward-only SQL migration tool for Postgres.
package main

import (
	"fmt"
	"os"
	"time"

	"github.com/sjoedev/monarch/internal/cli"
)

func main() {
	os.Exit(run())
}

func run() int {
	dir, err := os.Getwd()
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		return 1
	}
	return cli.Run(os.Args[1:], cli.Env{
		Stdout:    os.Stdout,
		Stderr:    os.Stderr,
		Dir:       dir,
		LookupEnv: os.LookupEnv,
		Now:       time.Now,
	})
}
