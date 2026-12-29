package main

import (
	"fmt"
	"path"
	"strings"
)

// options is the parameter of the plugin.
type options struct {
	// ext is what the import of a generated module ends with.
	ext string
	// runtime is the module EntityDesc is imported from, as it is written.
	runtime string
	// esPath and contractPath are the directories protoc-gen-es writes the
	// schema's and the contracts' modules under, relative to the file this
	// plugin writes.
	esPath       string
	contractPath string
}

// parseOptions reads the parameter as protoc passes it: every opt of the
// invocation joined with commas. An option nobody knows is refused, since
// ignoring one would hide a misspelled path behind an import of nothing.
func parseOptions(parameter string) (options, error) {
	o := options{
		ext:     ".js",
		runtime: "@protobuf-orm/runtime",
		esPath:  ".",
	}
	for _, opt := range strings.Split(parameter, ",") {
		opt = strings.TrimSpace(opt)
		if opt == "" {
			continue
		}

		name, value, _ := strings.Cut(opt, "=")
		switch name {
		case "import_extension":
			// The spellings protoc-gen-es takes, so that one value serves both.
			switch value {
			case "js", ".js":
				o.ext = ".js"
			case "ts", ".ts":
				o.ext = ".ts"
			case "none", "":
				o.ext = ""
			default:
				return options{}, fmt.Errorf("import_extension: %q is none of js, ts and none", value)
			}
		case "runtime":
			if value == "" {
				return options{}, fmt.Errorf("runtime: name the module EntityDesc is imported from, or leave the option out")
			}
			o.runtime = value
		case "es_path", "contract_path":
			if value == "" || path.IsAbs(value) {
				return options{}, fmt.Errorf("%s: %q is not a directory relative to the generated file", name, value)
			}
			if name == "es_path" {
				o.esPath = value
			} else {
				o.contractPath = value
			}
		default:
			return options{}, fmt.Errorf("unexpected plugin parameter %q", opt)
		}
	}
	if o.contractPath == "" {
		o.contractPath = o.esPath
	}
	return o, nil
}
