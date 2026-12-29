// protoc-gen-orm-ts writes one TypeScript declaration for each entity of a
// protobuf-orm schema: what protobuf does not carry about it, and no behaviour.
package main

import (
	"fmt"
	"io"
	"os"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/pluginpb"
)

func main() {
	if err := run(os.Stdin, os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "protoc-gen-orm-ts:", err)
		os.Exit(1)
	}
}

func run(in io.Reader, out, warn io.Writer) error {
	data, err := io.ReadAll(in)
	if err != nil {
		return err
	}
	req := &pluginpb.CodeGeneratorRequest{}
	if err := proto.Unmarshal(data, req); err != nil {
		return err
	}
	data, err = proto.Marshal(respond(req, warn))
	if err != nil {
		return err
	}
	_, err = out.Write(data)
	return err
}
