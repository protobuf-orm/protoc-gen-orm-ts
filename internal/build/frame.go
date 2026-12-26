package build

import (
	"path/filepath"
	"strings"

	"github.com/protobuf-orm/protobuf-orm/graph"
	"google.golang.org/protobuf/compiler/protogen"
	"google.golang.org/protobuf/reflect/protoreflect"
)

// Frame is one package, which has its files written in a directory of its own.
type Frame struct {
	G *graph.Graph

	// Path is the directory: `path/to/package` for `path.to.package`, wherever
	// the package's `.proto` are. It is empty for a file of no package.
	Path string

	Entities []*EntityInfo
	Services []*ServiceInfo
}

// Import is how a file of this frame imports the one at `path`, which is where
// protobuf-es puts it: beside its `.proto`, and so not always in this directory
// or below it.
func (f *Frame) Import(path string) string {
	// Both are relative to the root of the output, so there is always a way
	// from one to the other.
	v, err := filepath.Rel(filepath.FromSlash(f.Path), filepath.FromSlash(path))
	if err != nil {
		v = path
	}
	v = filepath.ToSlash(v)
	if !strings.HasPrefix(v, "../") {
		v = "./" + v
	}
	return v
}

type EntityInfo struct {
	Def  graph.Entity
	File *protogen.File
	Path string

	Service *ServiceInfo
}

func (i *EntityInfo) Name() string {
	return strings.ToLower(i.Def.Name())
}

type ServiceInfo struct {
	Def  *protogen.Service
	File *protogen.File
	Path string

	Entity *EntityInfo
}

// ParseFrames reads the files to generate, and is a frame for each package they
// are of, in the order the packages are met.
//
// A package is what is written together, and not a run of the plugin, since a
// run may be of any files: buf gives it those of one directory at a time, where
// two packages may be, or all there are if it is told `strategy: all`.
func ParseFrames(p *protogen.Plugin, g *graph.Graph) []*Frame {
	frames := []*Frame{}
	by := map[protoreflect.FullName]*Frame{}
	frameOf := func(f *protogen.File) *Frame {
		pkg := f.Desc.Package()
		frame, ok := by[pkg]
		if !ok {
			frame = &Frame{
				G: g,
				// path/to/package
				Path: strings.ReplaceAll(string(pkg), ".", "/"),
			}
			by[pkg] = frame
			frames = append(frames, frame)
		}
		return frame
	}

	entities := map[protoreflect.FullName]*EntityInfo{}
	for _, f := range p.Files {
		if !f.Generate {
			continue
		}

		frame := frameOf(f)
		for _, m := range f.Messages {
			entity, ok := g.Entities[m.Desc.FullName()]
			if !ok {
				continue
			}

			// path/to/package/xxx.proto
			p := f.Desc.Path()
			name_f, _ := strings.CutSuffix(p, filepath.Ext(p))

			info := &EntityInfo{
				Def:  entity,
				File: f,
				Path: name_f + "_pb.ts",
			}
			entities[entity.FullName()] = info
			frame.Entities = append(frame.Entities, info)
		}
	}

	for _, f := range p.Files {
		if !f.Generate {
			continue
		}

		frame := frameOf(f)
		for _, s := range f.Services {
			// XxxService, which is how the contract of an entity names its
			// service. Any other is somebody else's, in a file that happens to
			// be generated with the entities, and is passed over; one named
			// `Service` alone is the service of nothing.
			name, ok := strings.CutSuffix(string(s.Desc.Name()), "Service")
			if !ok || name == "" {
				continue
			}

			// path/to/package/xxx_svc.g.proto
			p := f.Desc.Path()
			name_f, _ := strings.CutSuffix(p, filepath.Ext(p))

			info := &ServiceInfo{
				Def:  s,
				File: f,
				Path: name_f + "_pb.ts",
			}
			frame.Services = append(frame.Services, info)

			// The service of an entity is in the package of the entity.
			entity_info, ok := entities[f.Desc.Package().Append(protoreflect.Name(name))]
			if ok {
				entity_info.Service = info
				info.Entity = entity_info
			}
		}
	}

	return frames
}
