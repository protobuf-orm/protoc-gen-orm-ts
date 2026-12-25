package app

import (
	"context"
	"iter"
	"slices"
	"strings"
	"testing"

	"google.golang.org/protobuf/compiler/protogen"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/pluginpb"

	"github.com/protobuf-orm/protobuf-orm/graph"
	"github.com/protobuf-orm/protobuf-orm/ormpb"
	"github.com/protobuf-orm/protoc-gen-orm-ts/internal/build"
)

// strange is an entity with a key of a kind the generator does not know, as
// the graph may come to have.
type strange struct{ graph.Entity }

type unknown struct{ graph.Elem }

type id struct{ graph.Field }

func (id) Name() string     { return "id" }
func (id) Type() ormpb.Type { return ormpb.Type_TYPE_STRING }

func (strange) Name() string                    { return "Strange" }
func (strange) FullName() protoreflect.FullName { return "t.Strange" }
func (strange) Key() graph.Field                { return id{} }
func (strange) Keys() iter.Seq[graph.Elem]      { return slices.Values([]graph.Elem{unknown{}}) }

func TestAnErrorOfOneTableIsTheErrorOfTheRun(t *testing.T) {
	p, err := protogen.Options{}.New(&pluginpb.CodeGeneratorRequest{})
	if err != nil {
		t.Fatal(err)
	}

	info := &build.EntityInfo{Def: strange{}, Service: &build.ServiceInfo{}}
	err = (&App{}).Run(context.Background(), p, &build.Frame{
		Path:     "t",
		Entities: []*build.EntityInfo{info},
	})
	if err == nil || !strings.Contains(err.Error(), "t.Strange: ") {
		t.Errorf("err = %v, want one that names the entity", err)
	}
}
