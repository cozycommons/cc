/**
 * Loads the engine from the bytes of its `.wasm` or a compiled `WebAssembly.Module`. It needs no
 * imports, so it works in a page, a worker and Node. Calls block until the search is done, so in a
 * browser run them in a worker. A call throws an `Error` if the engine refuses the request. After
 * a `WebAssembly.RuntimeError`, which means a bug in the engine, load a new one.
 */
export async function loadEngine(source) {
  const module = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source)
  const { exports: wasm } = await WebAssembly.instantiate(module)

  const call = (name) => (request) => {
    const bytes = new TextEncoder().encode(JSON.stringify(request))
    const pointer = wasm.alloc(bytes.length)
    // Memory can move whenever the engine allocates, so take a new view every time.
    new Uint8Array(wasm.memory.buffer, pointer, bytes.length).set(bytes)
    const packed = BigInt.asUintN(64, wasm[name](pointer, bytes.length))
    wasm.dealloc(pointer, bytes.length)
    const [at, length] = [Number(packed >> 32n), Number(packed & 0xffffffffn)]
    const reply = new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, at, length))
    wasm.dealloc(at, length)
    const { ok, error } = JSON.parse(reply)
    if (error !== undefined) throw new Error(error)
    return ok
  }
  return {
    search: call('search_json'),
    analyzeChoice: call('analyze_choice_json'),
    explainMove: call('explain_move_json'),
    play: call('play_json'),
  }
}
