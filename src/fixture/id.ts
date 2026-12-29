/** newId is sixteen bytes no other call answers. */
export function newId(): Uint8Array<ArrayBuffer> {
	const b = new Uint8Array(16)
	b[0] = 0xf1
	new DataView(b.buffer).setUint32(12, ++n)

	return b
}

let n = 0
