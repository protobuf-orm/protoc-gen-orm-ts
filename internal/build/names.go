package build

import "strings"

// PropName is what protobuf-es calls the property of a message that is the
// field `name`, which is also the `case` of a oneof whose member it is.
//
// Everything the plugin writes names a field by it: what is stored is the
// message with its keys converted, so the schema of the table, the conversions
// and the queries all speak of the properties of that message, and a name of
// their own is one nothing is stored under.
//
// It is not the field's JSON name, though it is as a rule the same: protobuf-es
// goes by the field's name whatever `json_name` says, and has a `$` after a
// name every object already has. It is `protoCamelCase` and
// `safeObjectProperty` of @bufbuild/protobuf, and not a camel-casing of our
// own choosing, which would find words where that one finds none (`userID`).
func PropName(name string) string {
	b := strings.Builder{}
	upper := false
	for _, c := range []byte(name) {
		if c == '_' {
			upper = true
			continue
		}
		if upper && 'a' <= c && c <= 'z' {
			c -= 'a' - 'A'
		}
		upper = false
		b.WriteByte(c)
	}

	v := b.String()
	switch v {
	case "constructor", "toString", "toJSON", "valueOf":
		return v + "$"
	}
	return v
}
