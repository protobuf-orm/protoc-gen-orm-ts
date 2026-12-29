package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"maps"
	"slices"
	"strings"

	"github.com/protobuf-orm/protobuf-orm/graph"
	"github.com/protobuf-orm/protobuf-orm/ormpb"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/pluginpb"

	"github.com/protobuf-orm/protoc-gen-orm-ts/internal/es"
)

// output is the one file a run writes.
const output = "entities.g.ts"

// respond answers the request, with the error in the response as protoc wants
// it. What is odd and not wrong is said on `warn`, which buf and protoc show.
//
// The request is read here and not by protogen, which refuses a file that says
// no `go_package`: there is no Go in what this writes.
func respond(req *pluginpb.CodeGeneratorRequest, warn io.Writer) *pluginpb.CodeGeneratorResponse {
	res := &pluginpb.CodeGeneratorResponse{
		SupportedFeatures: proto.Uint64(uint64(0 |
			pluginpb.CodeGeneratorResponse_FEATURE_PROTO3_OPTIONAL |
			pluginpb.CodeGeneratorResponse_FEATURE_SUPPORTS_EDITIONS,
		)),
		MinimumEdition: proto.Int32(int32(descriptorpb.Edition_EDITION_PROTO2)),
		MaximumEdition: proto.Int32(int32(descriptorpb.Edition_EDITION_2024)),
	}

	content, err := generate(req, warn)
	if err != nil {
		res.Error = proto.String(err.Error())
		return res
	}
	if content != "" {
		res.File = append(res.File, &pluginpb.CodeGeneratorResponse_File{
			Name:    proto.String(output),
			Content: proto.String(content),
		})
	}
	return res
}

// generate answers the content of the output, or nothing where the run has no
// entity: under buf's default strategy a directory without one has a run too,
// and what it wrote would be in the place of another's.
func generate(req *pluginpb.CodeGeneratorRequest, warn io.Writer) (string, error) {
	opts, err := parseOptions(req.GetParameter())
	if err != nil {
		return "", err
	}
	files, err := protodesc.NewFiles(&descriptorpb.FileDescriptorSet{File: req.GetProtoFile()})
	if err != nil {
		return "", err
	}

	g := graph.NewGraph()
	generated := map[string]bool{}
	sources := []protoreflect.FileDescriptor{}
	for _, name := range slices.Sorted(slices.Values(req.GetFileToGenerate())) {
		f, err := files.FindFileByPath(name)
		if err != nil {
			return "", err
		}
		if err := graph.Parse(context.Background(), g, f); err != nil {
			return "", fmt.Errorf("parse entities: %s: %w", name, err)
		}
		generated[name] = true
		sources = append(sources, f)
	}

	// The graph has the target of every edge as well, wherever it is declared.
	entities := []graph.Entity{}
	for _, name := range slices.Sorted(maps.Keys(g.Entities)) {
		if v := g.Entities[name]; generated[v.Path()] {
			entities = append(entities, v)
		}
	}
	if len(entities) == 0 {
		return "", nil
	}

	if err := refuse(entities, generated); err != nil {
		return "", err
	}
	warnPartial(warn, files, generated)

	w := &work{opts: opts, names: map[string]es.Names{}}
	unserved := []string{}
	for _, v := range entities {
		d := w.declare(v, sources)
		if d.service == nil && hasVerb(v.Rpcs()) {
			unserved = append(unserved, string(v.FullName()))
		}
		w.decls = append(w.decls, d)
	}
	if len(unserved) > 0 {
		fmt.Fprintf(warn, "protoc-gen-orm-ts: %s: verbs are asked for and this run has no service with them, so the declaration has no `ref`, `select` or `service`: generate the contracts with protoc-gen-orm-service first, and have them among the inputs of this run\n",
			strings.Join(unserved, ", "))
	}
	return w.print(), nil
}

// refuse says everything about the entities that cannot be written correctly.
func refuse(entities []graph.Entity, generated map[string]bool) error {
	errs := []error{}

	named := map[string]graph.Entity{}
	for _, v := range entities {
		if u, ok := named[v.Name()]; ok {
			errs = append(errs, fmt.Errorf("%s: it would be exported as %s, which %s is already: name one of them otherwise, or generate their packages in runs of their own, each to an `out` of its own",
				v.FullName(), v.Name(), u.FullName()))
			continue
		}
		named[v.Name()] = v
	}

	partial := false
	for _, v := range entities {
		// What a declaration names is read off the row, and the member of a
		// oneof is not there: the row has the oneof.
		for _, p := range []struct {
			what  string
			field graph.Field
		}{
			{"key", v.Key()},
			{"version", v.GetVersionField()},
			{"erased field", v.GetErasedField()},
		} {
			if p.field == nil || !es.InOneof(p.field.Descriptor()) {
				continue
			}
			errs = append(errs, fmt.Errorf("%s: it is the %s of %s and a member of the oneof %q, and protobuf-es gives a row no property for one: declare it outside of the oneof",
				p.field.FullName(), p.what, v.FullName(), p.field.Descriptor().ContainingOneof().Name()))
		}

		// An edge that leads out of the run is the sign of a run that is a part
		// of the schema. The file would lack the entity the edge names, and the
		// run that has it would write a file of the same name.
		for e := range v.Edges() {
			if t := e.Target(); !generated[t.Path()] {
				partial = true
				errs = append(errs, fmt.Errorf("%s: the edge points at %s, and this run does not generate %s, which declares it", e.FullName(), t.FullName(), t.Path()))
			}
		}
	}
	if partial {
		errs = append(errs, fmt.Errorf("one run writes %s with every entity of the schema: set `strategy: all` for this plugin in buf.gen.yaml, and have the files that declare them among the inputs (`include_imports: true`, if they are of a dependency)", output))
	}

	return errors.Join(errs...)
}

// warnPartial says that files of the request which this run does not generate
// have entities. No edge leads to them, or the run would be refused, so what is
// written is right as far as it goes; but another run may write the same file.
func warnPartial(warn io.Writer, files *protoregistry.Files, generated map[string]bool) {
	vs := []string{}
	files.RangeFiles(func(f protoreflect.FileDescriptor) bool {
		if generated[f.Path()] {
			return true
		}
		for i := range f.Messages().Len() {
			m := f.Messages().Get(i)
			if o, ok := proto.GetExtension(m.Options(), ormpb.E_Message).(*ormpb.MessageOptions); ok && o != nil && !o.GetDisabled() {
				vs = append(vs, fmt.Sprintf("%s (%s)", m.FullName(), f.Path()))
			}
		}
		return true
	})
	if len(vs) == 0 {
		return
	}
	slices.Sort(vs)
	fmt.Fprintf(warn, "protoc-gen-orm-ts: %s has no declaration of %s, imported and not generated by this run: if another run generates it, one of the two files is lost; set `strategy: all` for this plugin in buf.gen.yaml\n",
		output, strings.Join(vs, ", "))
}

func hasVerb(m graph.RpcMap) bool {
	return m.HasAdd() || m.HasGet() || m.HasPatch() || m.HasApply() || m.HasErase()
}
